import { Injectable, Scope } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AccessToken,
  RoomServiceClient,
  TrackSource,
  TrackType,
} from 'livekit-server-sdk';

const DEFAULT_MAX_PARTICIPANTS = 300;
const DEFAULT_MAX_VIDEO_PUBLISHERS = 30;

@Injectable({ scope: Scope.DEFAULT })
export class LivekitService {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly httpUrl: string;
  private readonly wsUrl: string;
  // Server 2 configuration
  private readonly httpUrl2: string;
  private readonly wsUrl2: string;
  private readonly config: ConfigService;
  private readonly basePublishSources: TrackSource[] = [
    TrackSource.MICROPHONE,
    TrackSource.SCREEN_SHARE,
    TrackSource.SCREEN_SHARE_AUDIO,
  ];

  constructor(config: ConfigService) {
    this.config = config;
    this.apiKey = config.get<string>('LIVEKIT_API_KEY')!;
    this.apiSecret = config.get<string>('LIVEKIT_API_SECRET')!;
    
    // Server 1 configuration
    const base = config.get<string>('LIVEKIT_URL')!; // https://...
    this.httpUrl = base.replace(/\/$/, '');
    this.wsUrl = this.httpUrl.replace('http', 'ws'); // wss://...
    
    // Server 2 configuration
    const base2 = config.get<string>('LIVEKIT2_URL')!; // https://...
    this.httpUrl2 = base2.replace(/\/$/, '');
    this.wsUrl2 = this.httpUrl2.replace('http', 'ws'); // wss://...
    
    // Log configuration on startup
  }

  private getConfigNumber(key: string, fallback: number): number {
    const rawValue = this.config.get<string | number>(key);
    const parsed = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return fallback;
    }
    return parsed;
  }

  getMaxParticipants(): number {
    return this.getConfigNumber('LIVEKIT_MAX_PARTICIPANTS', DEFAULT_MAX_PARTICIPANTS);
  }

  getMaxVideoPublishers(): number {
    return this.getConfigNumber('LIVEKIT_MAX_VIDEO_PUBLISHERS', DEFAULT_MAX_VIDEO_PUBLISHERS);
  }

  private getPublishSources(allowCamera: boolean): TrackSource[] {
    if (allowCamera) {
      return [...this.basePublishSources, TrackSource.CAMERA];
    }
    return this.basePublishSources;
  }

  /**
   * Get WebSocket URL for the appropriate server based on room ID
   * Even rooms (last digit 0,2,4,6,8) → Server 1
   * Odd rooms (last digit 1,3,5,7,9) → Server 2
   */
  getWsUrl(roomId?: string): string {
    if (!roomId) return this.wsUrl; // Fallback to Server 1 for backwards compatibility
    
    const lastChar = roomId.slice(-1);
    const isEven = parseInt(lastChar) % 2 === 0;
    const selectedServer = isEven ? 'Server 1' : 'Server 2';
    const selectedUrl = isEven ? this.wsUrl : this.wsUrl2;
    
    
    return selectedUrl;
  }
  
  /**
   * Get HTTP URL for the appropriate server based on room ID
   */
  private getHttpUrl(roomId: string): string {
    const lastChar = roomId.slice(-1);
    const isEven = parseInt(lastChar) % 2 === 0;
    const selectedServer = isEven ? 'Server 1' : 'Server 2';
    const selectedUrl = isEven ? this.httpUrl : this.httpUrl2;
    
    
    return selectedUrl;
  }
  
  /**
   * Get appropriate RoomServiceClient for the room
   */
  private getRoomServiceClient(roomId: string): RoomServiceClient {
    const httpUrl = this.getHttpUrl(roomId);
    return new RoomServiceClient(httpUrl, this.apiKey, this.apiSecret);
  }

  generateAccessToken(opts: {
    room: string;
    identity: string;
    name: string;
    meetingRole: 'HOST' | 'CO_HOST' | 'PRESENTER' | 'PARTICIPANT' | 'VIEWER';
  }): string | Promise<string> {

    try {
      const at = new AccessToken(this.apiKey, this.apiSecret, {
        identity: opts.identity,
        name: opts.name,
        metadata: JSON.stringify({ meetingRole: opts.meetingRole }),
      });

      const canPublish = opts.meetingRole !== 'VIEWER';
      const includeCamera = opts.meetingRole !== 'VIEWER';
      const grants = {
        roomJoin: true,
        room: opts.room,
        canPublish,
        canSubscribe: true,
        canPublishData: true,
        canUpdateOwnMetadata: true,
        canPublishSources: canPublish ? this.getPublishSources(includeCamera) : undefined,
        roomAdmin: ['HOST', 'CO_HOST'].includes(opts.meetingRole),
        roomCreate: ['HOST', 'CO_HOST'].includes(opts.meetingRole),
        roomList: ['HOST', 'CO_HOST'].includes(opts.meetingRole),
      };

      at.addGrant(grants);

      const token = at.toJwt();

      // Check if it's a Promise and handle accordingly
      if (token instanceof Promise) {
        return token;
      } else {
        const tokenString = token as string;
        return tokenString;
      }
    } catch (error) {
      throw error;
    }
  }

  // Admin ops
  createRoom(name: string, maxParticipants = this.getMaxParticipants()) {
    const roomsClient = this.getRoomServiceClient(name);
    return roomsClient.createRoom({ name, maxParticipants, emptyTimeout: 600 });
  }
  deleteRoom(name: string) {
    const roomsClient = this.getRoomServiceClient(name);
    return roomsClient.deleteRoom(name);
  }
  getRoom(name: string) {
    const roomsClient = this.getRoomServiceClient(name);
    return roomsClient
      .listRooms()
      .then((rooms) => rooms.find((r) => r.name === name));
  }
  listParticipants(room: string) {
    const roomsClient = this.getRoomServiceClient(room);
    return roomsClient.listParticipants(room);
  }
  removeParticipant(room: string, identity: string) {
    const roomsClient = this.getRoomServiceClient(room);
    return roomsClient.removeParticipant(room, identity);
  }
  muteTrack(room: string, identity: string, trackSid: string, muted: boolean) {
    const roomsClient = this.getRoomServiceClient(room);
    return roomsClient.mutePublishedTrack(room, identity, trackSid, muted);
  }
  updateParticipantMetadata(room: string, identity: string, metadata: string) {
    const roomsClient = this.getRoomServiceClient(room);
    return roomsClient.updateParticipant(room, identity, { metadata });
  }

  async getCameraPublisherStats(roomId: string, identity?: string) {
    const roomsClient = this.getRoomServiceClient(roomId);
    const participants = await roomsClient.listParticipants(roomId);
    let cameraPublisherCount = 0;
    let isParticipantPublishing = false;

    for (const participant of participants) {
      const hasCameraTrack = participant.tracks?.some(
        (track) =>
          track.type === TrackType.VIDEO &&
          track.source === TrackSource.CAMERA &&
          !track.muted,
      );
      if (hasCameraTrack) {
        cameraPublisherCount += 1;
        if (identity && participant.identity === identity) {
          isParticipantPublishing = true;
        }
      }
    }

    return { cameraPublisherCount, isParticipantPublishing };
  }

  async setCameraPublishPermission(roomId: string, identity: string, allowCamera: boolean) {
    const roomsClient = this.getRoomServiceClient(roomId);
    return roomsClient.updateParticipant(roomId, identity, {
      permission: {
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        canUpdateMetadata: true,
        canPublishSources: this.getPublishSources(allowCamera),
      },
    });
  }

  // Client-side recording support (no server-side egress needed)
  // All recording is handled by the frontend and uploaded via the recording-upload controller

  // Get VOD server URL
  getVodServerUrl(): string {
    return process.env.VOD_SERVER_URL || 'https://i-vod1.hrdeedu.co.kr';
  }

  // Get VOD server recordings URL
  getVodRecordingsUrl(): string {
    return process.env.VOD_SERVER_RECORDINGS_URL || 'https://i-vod1.hrdeedu.co.kr/recordings';
  }
}
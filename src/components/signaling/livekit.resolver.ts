import { Resolver, Mutation, Args, Query } from '@nestjs/graphql';
import { UseGuards, Logger, ForbiddenException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { LivekitService } from './livekit.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role, SystemRole } from '../../libs/enums/enums';
import { AuthMember } from '../auth/decorators/authMember.decorator';
import {
  StartLivekitRecordingInput,
  StopRecordingInput,
} from '../../libs/DTO/signaling/livekit.input';
import { RecordingInfo } from '../../libs/DTO/signaling/livekit.query';
import { Meeting } from '../../schemas/Meeting.model';
import { Participant } from '../../schemas/Participant.model';

@Resolver()
export class LivekitResolver {
  private readonly logger = new Logger(LivekitResolver.name);

  constructor(
    private readonly lk: LivekitService,
    @InjectModel(Meeting.name) private meetingModel: Model<Meeting>,
    @InjectModel(Participant.name) private participantModel: Model<Participant>,
  ) {}

  @UseGuards(AuthGuard)
  @Mutation(() => String, { name: 'createLivekitToken' })
  async createLivekitToken(
    @Args('meetingId') meetingId: string,
    @Args('identity') clientIdentity: string,
    @AuthMember() me: any,
  ) {
    
    try {
      // CRITICAL FIX: Validate user data before token creation
      if (!me || !me._id) {
        throw new Error('User not authenticated or missing user ID');
      }
      
      // Canonical identity contract: LiveKit identity always matches authenticated user ID.
      const userId = String(me._id);
      const userName = me.displayName || me.email || `User_${userId}`;
      
      // 1) verify member can join the meeting & load meetingRole (HOST/CO_HOST/…)
      let meetingRole: 'HOST' | 'CO_HOST' | 'PRESENTER' | 'PARTICIPANT' | 'VIEWER' = 'PARTICIPANT';
      
      try {
        // Check if user is the meeting host (using original authenticated user ID)
        const meeting = await this.meetingModel.findById(meetingId);
        if (!meeting) {
          throw new Error('Meeting not found');
        }
        
        // Check if user is banned from this meeting
        const userId = String(me._id);
        if (meeting.bannedUserIds && meeting.bannedUserIds.includes(userId)) {
          this.logger.warn(`[CREATE_LIVEKIT_TOKEN] Banned user ${userId} attempted to get token for meeting ${meetingId}`);
          throw new ForbiddenException('You have been removed from this meeting and cannot rejoin');
        }
        
        if (meeting && meeting.hostId && meeting.hostId.toString() === userId) {
          meetingRole = 'HOST';
        } else {
          // Check participant record for role (using original authenticated user ID)
          const participant = await this.participantModel
            .findOne({ meetingId: meetingId, userId: userId, status: { $ne: 'LEFT' } })
            .exec();
          
          if (participant && participant.role) {
            meetingRole = participant.role as any;
          }
        }
      } catch (roleError) {
        throw roleError;
      }
      
      const token = await this.lk.generateAccessToken({
        room: meetingId,
        identity: userId,
        name: userName,
        meetingRole,
      });

      const wsUrl = this.lk.getWsUrl(meetingId);
      
      // Determine server number (1 or 2) based on room ID
      const lastChar = meetingId.slice(-1);
      const isEven = parseInt(lastChar) % 2 === 0;
      const serverNumber = isEven ? 1 : 2;

      const tokenData = { wsUrl, token, serverNumber };

      const result = JSON.stringify(tokenData);

      
      return result;
    } catch (error) {
      this.logger.error(
        `[CREATE_LIVEKIT_TOKEN] Failed - Meeting ID: ${meetingId}, User ID: ${me._id}, Error: ${error.message}`,
      );
      throw error;
    }
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles(SystemRole.ADMIN, SystemRole.TUTOR)
  @Mutation(() => String, { name: 'endLivekitRoom' })
  async endLivekitRoom(@Args('meetingId') meetingId: string) {
    await this.lk.deleteRoom(meetingId);
    return JSON.stringify({ success: true, message: 'Room ended successfully' });
  }

  @UseGuards(AuthGuard, RolesGuard)
  @Roles(SystemRole.ADMIN, SystemRole.TUTOR)
  @Mutation(() => String, { name: 'kickLivekitParticipant' })
  async kickLivekitParticipant(
    @Args('meetingId') meetingId: string,
    @Args('identity') identity: string,
  ) {
    await this.lk.removeParticipant(meetingId, identity);
    return JSON.stringify({ success: true, message: 'Participant kicked successfully' });
  }

  @UseGuards(AuthGuard)
  @Mutation(() => String, { name: 'requestVideoPublishSlot' })
  async requestVideoPublishSlot(
    @Args('meetingId') meetingId: string,
    @Args('identity') identity: string,
    @AuthMember() me: any,
  ) {
    try {
      if (!me || !me._id) {
        throw new ForbiddenException('User not authenticated or missing user ID');
      }

      const userId = String(me._id);
      if (identity && identity !== userId) {
        throw new ForbiddenException('You can only request a camera slot for yourself');
      }

      const meeting = await this.meetingModel.findById(meetingId);
      if (!meeting) {
        return JSON.stringify({ success: false, message: 'Meeting not found' });
      }

      const isHost =
        meeting.hostId?.toString() === userId ||
        meeting.currentHostId?.toString() === userId;

      if (isHost) {
        try {
          await this.lk.setCameraPublishPermission(meetingId, userId, true);
        } catch (permErr) {
          this.logger.warn(`[REQUEST_VIDEO_PUBLISH_SLOT] Could not set camera permission for host ${userId}: ${permErr.message}`);
        }
        return JSON.stringify({ success: true, message: 'Host camera always allowed' });
      }

      const participant = await this.participantModel.findOne({
        meetingId: meetingId,
        userId: userId,
      });
      const role = participant?.role || Role.PARTICIPANT;
      if (participant?.role === Role.VIEWER) {
        return JSON.stringify({
          success: false,
          message: '카메라 사용 권한이 없습니다.',
        });
      }

      let cameraPublisherCount = 0;
      let isParticipantPublishing = false;
      const maxVideoPublishers = this.lk.getMaxVideoPublishers();

      try {
        const stats = await this.lk.getCameraPublisherStats(meetingId, userId);
        cameraPublisherCount = stats.cameraPublisherCount;
        isParticipantPublishing = stats.isParticipantPublishing;
      } catch (statsErr) {
        this.logger.warn(`[REQUEST_VIDEO_PUBLISH_SLOT] LiveKit stats unavailable for meeting ${meetingId}: ${statsErr.message}`);
      }

      if (!isParticipantPublishing && cameraPublisherCount >= maxVideoPublishers) {
        try {
          await this.lk.setCameraPublishPermission(meetingId, userId, false);
        } catch (_) {}
        return JSON.stringify({
          success: false,
          message: '현재 카메라 사용자가 30명입니다. 잠시만 기다려 주세요. 곧 카메라를 켤 수 있습니다!',
        });
      }

      try {
        await this.lk.setCameraPublishPermission(meetingId, userId, true);
      } catch (permErr) {
        this.logger.warn(`[REQUEST_VIDEO_PUBLISH_SLOT] Could not set camera permission for ${userId}: ${permErr.message}`);
      }
      return JSON.stringify({
        success: true,
        message: 'Camera slot granted',
      });
    } catch (error) {
      this.logger.error(
        `[REQUEST_VIDEO_PUBLISH_SLOT] Failed - Meeting ID: ${meetingId}, User ID: ${me?._id}, Error: ${error.message}`,
      );
      return JSON.stringify({
        success: false,
        message: '서버 상태를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.',
      });
    }
  }

  // Recording mutations
  // Client-side recording - no server-side egress methods needed
  // All recording is handled by the frontend and uploaded via the recording-upload controller
}

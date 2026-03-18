import { Controller, Post, UseInterceptors, UploadedFile, Body, Logger, BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Vod, VodDocument } from '../../schemas/Vod.model';
import { Meeting, MeetingDocument } from '../../schemas/Meeting.model';
import { VodSourceType } from '../../libs/enums/enums';

const execAsync = promisify(exec);

// Fix for Multer type
interface MulterFile {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  destination: string;
  filename: string;
  path: string;
  buffer: Buffer;
}

interface RecordingUploadDto {
  meetingId: string;
  userId: string;
  recordingName?: string;
  duration?: number;
}

@Controller('recording-upload')
export class RecordingUploadController {
  private readonly logger = new Logger(RecordingUploadController.name);

  constructor(
    @InjectModel(Vod.name) private vodModel: Model<VodDocument>,
    @InjectModel(Meeting.name) private meetingModel: Model<MeetingDocument>,
  ) {}

  @Post('client-recording')
  @UseInterceptors(FileInterceptor('recording', {
    storage: diskStorage({
      destination: '/tmp/recordings',
      filename: (req, file, cb) => {
        const uniqueName = `${randomUUID()}`;
        cb(null, uniqueName);
      },
    }),
    limits: {
      fileSize: 500 * 1024 * 1024, // 500MB limit
    },
  }))
  async uploadClientRecording(
    @UploadedFile() file: MulterFile,
    @Body() body: RecordingUploadDto,
  ) {
    try {
      this.logger.log(`[CLIENT_RECORDING] Upload started:`, {
        meetingId: body.meetingId,
        userId: body.userId,
        fileName: file.filename,
        originalName: file.originalname,
        size: file.size,
      });

      if (!file) {
        throw new BadRequestException('No recording file provided');
      }

      if (!body.meetingId || !body.userId) {
        throw new BadRequestException('Meeting ID and User ID are required');
      }

      // Generate final filename with readable format
      const now = new Date();
      const dateStr = now.toISOString().split('T')[0]; // YYYY-MM-DD
      const timeStr = now.toTimeString().split(' ')[0].replace(/:/g, '-'); // HH-MM-SS
      const originalExtension = file.originalname.split('.').pop() || 'webm';
      const isWebM = originalExtension.toLowerCase() === 'webm';
      
      // Create readable filename: MeetingName_YYYY-MM-DD_HH-MM-SS.mp4 (always MP4 for better seeking)
      const meetingName = body.recordingName || body.meetingId || 'Meeting';
      const finalFileName = `${meetingName}_${dateStr}_${timeStr}.mp4`;
      
      this.logger.log(`[CLIENT_RECORDING] Generated filename: ${finalFileName}`);
      this.logger.log(`[CLIENT_RECORDING] Original file: ${file.originalname}, isWebM: ${isWebM}`);

      // Convert WebM to MP4 for better seeking support
      let finalFilePath = file.path;
      if (isWebM) {
        try {
          finalFilePath = await this.convertWebMToMP4(file.path, finalFileName);
          this.logger.log(`[CLIENT_RECORDING] ✅ Converted WebM to MP4: ${finalFilePath}`);
        } catch (conversionError) {
          this.logger.warn(`[CLIENT_RECORDING] ⚠️ WebM to MP4 conversion failed, using original: ${conversionError.message}`);
        }
      }

      // Ensure local recordings directory exists (symlink to VOD server)
      const localRecordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
      if (!fs.existsSync(localRecordingsDir)) {
        fs.mkdirSync(localRecordingsDir, { recursive: true });
      }
      
      // Move/copy the final file to local recordings folder (which is symlinked to VOD)
      const localFilePath = path.join(localRecordingsDir, finalFileName);
      try {
        if (fs.existsSync(finalFilePath)) {
          // Move file instead of copy (more efficient)
          fs.renameSync(finalFilePath, localFilePath);
          this.logger.log(`[CLIENT_RECORDING] ✅ Recording saved locally: ${localFilePath}`);
        } else {
          throw new Error('Converted file not found');
        }
      } catch (moveError) {
        // If rename fails (cross-device), try copy + delete
        try {
          fs.copyFileSync(finalFilePath, localFilePath);
          fs.unlinkSync(finalFilePath);
          this.logger.log(`[CLIENT_RECORDING] ✅ Recording copied locally: ${localFilePath}`);
        } catch (copyError) {
          throw new BadRequestException(`Failed to save recording locally: ${copyError.message}`);
        }
      }

      // Get final file size
      const finalFileSize = fs.existsSync(localFilePath) 
        ? fs.statSync(localFilePath).size 
        : file.size;

      // Clean up original temp file if it still exists
      try {
        if (fs.existsSync(file.path)) {
          fs.unlinkSync(file.path);
          this.logger.log(`[CLIENT_RECORDING] Original temp file cleaned up: ${file.path}`);
        }
      } catch (cleanupError) {
        this.logger.warn(`[CLIENT_RECORDING] Warning: Could not clean up temp file: ${cleanupError.message}`);
      }

      // Generate recording URLs (both local and VOD server URL)
      const recordingUrl = `/uploads/recordings/${finalFileName}`;
      const vodServerUrl = process.env.VOD_SERVER_RECORDINGS_URL || 'https://i-vod1.hrdeedu.co.kr/recordings';
      const vodUrl = `${vodServerUrl}/${finalFileName}`;

      this.logger.log(`[CLIENT_RECORDING] ✅ Recording saved successfully: ${localFilePath}`);
      this.logger.log(`[CLIENT_RECORDING] Final file size: ${finalFileSize} bytes (original: ${file.size} bytes)`);

      // Auto-create VOD entry in database with VOD URL
      try {
        const meeting = await this.meetingModel.findById(body.meetingId);
        const recordingDuration = body.duration || 0; // Duration in seconds
        
        const newVod = new this.vodModel({
          title: `${meeting?.title || 'Meeting'} - Recording`,
          notes: `Automatically created from client recording on ${new Date().toLocaleDateString()}. Saved to VOD server.${isWebM ? ' Converted from WebM to MP4 for better seeking support.' : ''}`,
          meetingId: body.meetingId,
          source: VodSourceType.FILE,
          storageKey: `recordings/${finalFileName}`,
          sizeBytes: finalFileSize,
          durationSec: recordingDuration,
          url: vodUrl,
        });

        await newVod.save();
        this.logger.log(`[CLIENT_RECORDING] ✅ VOD entry created: ${newVod._id} for meeting ${body.meetingId}`);
      } catch (vodError) {
        this.logger.error(`[CLIENT_RECORDING] ❌ Failed to create VOD entry: ${vodError.message}`);
        // Don't fail the upload if VOD creation fails
      }

      return {
        success: true,
        message: 'Recording saved to VOD server successfully!',
        recordingId: finalFileName.split('.')[0],
        recordingUrl: recordingUrl,
        vodUrl: vodUrl,
        localPath: localFilePath,
        size: finalFileSize,
        meetingId: body.meetingId,
        userId: body.userId,
      };

    } catch (error) {
      this.logger.error(`[CLIENT_RECORDING] ❌ Upload failed:`, error.message);
      
      // Clean up local files on error
      if (file?.path && fs.existsSync(file.path)) {
        try {
          fs.unlinkSync(file.path);
        } catch (cleanupError) {
          this.logger.warn(`[CLIENT_RECORDING] Could not clean up original file on error: ${cleanupError.message}`);
        }
      }

      throw error;
    }
  }

  /**
   * Convert WebM file to MP4 using FFmpeg for better seeking support
   * MP4 format has proper metadata structure that allows video players to seek
   */
  private async convertWebMToMP4(inputPath: string, outputFileName: string): Promise<string> {
    const outputPath = path.join('/tmp/recordings', outputFileName);
    
    // Check if FFmpeg is available
    try {
      await execAsync('which ffmpeg');
    } catch (error) {
      throw new Error('FFmpeg is not installed. Please install FFmpeg to enable video conversion.');
    }

    // Ensure output directory exists
    const outputDir = path.dirname(outputPath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // FFmpeg command to convert WebM to MP4 with proper metadata for seeking
    // -movflags +faststart: Moves metadata to the beginning of the file for better streaming/seeking
    // -c:v libx264: Use H.264 codec (widely supported)
    // -c:a aac: Use AAC audio codec (widely supported)
    // -preset medium: Balance between speed and compression
    // -crf 23: Good quality setting (lower = better quality, higher = smaller file)
    const ffmpegCommand = `ffmpeg -i "${inputPath}" -c:v libx264 -c:a aac -preset medium -crf 23 -movflags +faststart -y "${outputPath}"`;
    
    this.logger.log(`[FFMPEG] Converting WebM to MP4: ${inputPath} -> ${outputPath}`);
    
    try {
      const { stdout, stderr } = await execAsync(ffmpegCommand, {
        maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large outputs
        timeout: 600000, // 10 minutes timeout for long videos
      });
      
      if (stderr) {
        this.logger.log(`[FFMPEG] FFmpeg stderr: ${stderr}`);
      }
      
      if (!fs.existsSync(outputPath)) {
        throw new Error('FFmpeg conversion completed but output file not found');
      }
      
      const inputStats = fs.statSync(inputPath);
      const outputStats = fs.statSync(outputPath);
      this.logger.log(`[FFMPEG] ✅ Conversion complete. Input: ${inputStats.size} bytes, Output: ${outputStats.size} bytes`);
      
      return outputPath;
    } catch (error) {
      this.logger.error(`[FFMPEG] ❌ Conversion failed: ${error.message}`);
      throw error;
    }
  }
}

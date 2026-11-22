import { HeadObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { r2Client, r2BucketName } from './r2';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Readable } from 'stream';

// Backend compression threshold & hard limits: 15MB (15,728,640 bytes)
export const VIDEO_COMPRESSION_THRESHOLD_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_SIZE_BYTES = 15 * 1024 * 1024;

/**
 * Checks R2 object metadata to inspect the size of an uploaded video.
 */
export async function getR2ObjectMetadata(key: string): Promise<{ size: number; contentType: string } | null> {
  try {
    const res = await r2Client.send(
      new HeadObjectCommand({
        Bucket: r2BucketName,
        Key: key,
      })
    );

    return {
      size: res.ContentLength ?? 0,
      contentType: res.ContentType ?? 'video/mp4',
    };
  } catch (err) {
    console.error(`[getR2ObjectMetadata Error] for key ${key}:`, err);
    return null;
  }
}

/**
 * Downloads a video from R2 to local temp directory, compresses it using ffmpeg,
 * uploads the compressed file back to R2 overwriting or replacing the key,
 * and cleans up temp files.
 */
export async function compressR2VideoIfNeeded(key: string): Promise<{ compressed: boolean; oldSize?: number; newSize?: number }> {
  const metadata = await getR2ObjectMetadata(key);
  if (!metadata) {
    return { compressed: false };
  }

  // If size is under threshold, no compression needed
  if (metadata.size <= VIDEO_COMPRESSION_THRESHOLD_BYTES) {
    return { compressed: false, oldSize: metadata.size, newSize: metadata.size };
  }

  // Check if ffmpeg is available
  const hasFfmpeg = await checkFfmpegAvailable();
  if (!hasFfmpeg) {
    console.warn('[compressR2VideoIfNeeded] ffmpeg not available in environment, skipping server-side recompression.');
    return { compressed: false, oldSize: metadata.size };
  }

  const tmpDir = os.tmpdir();
  const inputTempPath = path.join(tmpDir, `orig_${Date.now()}_${path.basename(key)}`);
  const outputTempPath = path.join(tmpDir, `comp_${Date.now()}_${path.basename(key)}`);

  try {
    console.log(`[R2 Compression] Video ${key} is ${(metadata.size / 1024 / 1024).toFixed(2)}MB. Downloading to ${inputTempPath}...`);

    // 1. Download file from R2
    const getRes = await r2Client.send(
      new GetObjectCommand({
        Bucket: r2BucketName,
        Key: key,
      })
    );

    if (!getRes.Body) {
      throw new Error('Empty body returned from R2');
    }

    const writeStream = fs.createWriteStream(inputTempPath);
    await new Promise<void>((resolve, reject) => {
      (getRes.Body as Readable).pipe(writeStream);
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });

    // 2. Compress via ffmpeg (720p, CRF 26, AAC audio)
    console.log(`[R2 Compression] Starting ffmpeg compression...`);
    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputTempPath)
        .output(outputTempPath)
        .videoCodec('libx264')
        .size('?x720')
        .autopad(false)
        .addOption('-crf', '26')
        .addOption('-preset', 'fast')
        .audioCodec('aac')
        .audioBitrate('128k')
        .on('end', () => resolve())
        .on('error', (err) => reject(err))
        .run();
    });

    const newStats = fs.statSync(outputTempPath);
    console.log(`[R2 Compression] Compressed from ${(metadata.size / 1024 / 1024).toFixed(2)}MB to ${(newStats.size / 1024 / 1024).toFixed(2)}MB`);

    // 3. Upload compressed video back to R2
    const fileStream = fs.createReadStream(outputTempPath);
    await r2Client.send(
      new PutObjectCommand({
        Bucket: r2BucketName,
        Key: key,
        Body: fileStream,
        ContentType: 'video/mp4',
        ContentLength: newStats.size,
      })
    );

    return {
      compressed: true,
      oldSize: metadata.size,
      newSize: newStats.size,
    };
  } catch (err) {
    console.error(`[R2 Video Compression Failed for ${key}]:`, err);
    return { compressed: false, oldSize: metadata.size };
  } finally {
    // Clean up temporary files
    try {
      if (fs.existsSync(inputTempPath)) fs.unlinkSync(inputTempPath);
    } catch {}
    try {
      if (fs.existsSync(outputTempPath)) fs.unlinkSync(outputTempPath);
    } catch {}
  }
}

async function checkFfmpegAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    ffmpeg.getAvailableCodecs((err) => {
      if (err) resolve(false);
      else resolve(true);
    });
  });
}


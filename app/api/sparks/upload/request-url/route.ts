import { NextRequest } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { generateR2UploadUrl } from '@/lib/r2';
import { MAX_VIDEO_SIZE_BYTES, VIDEO_COMPRESSION_THRESHOLD_BYTES } from '@/lib/video-compress';
import crypto from 'crypto';

/**
 * POST /api/sparks/upload/request-url
 * Secure endpoint to request a pre-signed Cloudflare R2 upload URL.
 * Requires authenticated user JWT.
 *
 * Payload:
 * - contentType: e.g. 'video/mp4' (required)
 * - fileSize: number in bytes (optional, max 100MB)
 * - durationMs: number in ms (optional, max 300000ms = 5 mins)
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to request upload URL.');
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid JSON request body.');
  }

  const contentType = (
    typeof body.contentType === 'string'
      ? body.contentType
      : typeof body.content_type === 'string'
      ? body.content_type
      : 'video/mp4'
  ).trim().toLowerCase();

  if (!contentType.startsWith('video/')) {
    return jsonError('Only video content types (e.g. video/mp4) are allowed.');
  }

  const fileSize =
    typeof body.fileSize === 'number'
      ? body.fileSize
      : typeof body.file_size === 'number'
      ? body.file_size
      : undefined;

  const durationMs =
    typeof body.durationMs === 'number'
      ? body.durationMs
      : typeof body.duration_ms === 'number'
      ? body.duration_ms
      : undefined;
  if (fileSize && (fileSize <= 0 || fileSize > MAX_VIDEO_SIZE_BYTES)) {
    return jsonError(`Video size (${(fileSize / (1024 * 1024)).toFixed(1)}MB) exceeds max allowed limit of ${MAX_VIDEO_SIZE_BYTES / (1024 * 1024)}MB. Please compress before uploading.`);
  }

  // Generate unique secure object key: sparks/{creator_id}/{timestamp}_{random}.mp4
  const ext = contentType.includes('webm') ? 'webm' : contentType.includes('quicktime') ? 'mov' : 'mp4';
  const fileHash = crypto.randomBytes(8).toString('hex');
  const timestamp = Date.now();
  const key = `sparks/${authUser.id}/${timestamp}_${fileHash}.${ext}`;

  try {
    const uploadUrl = await generateR2UploadUrl({
      key,
      contentType,
      contentLength: fileSize,
    });

    return jsonSuccess({
      key,
      uploadUrl,
      expiresInSeconds: 900,
      compressionThresholdBytes: VIDEO_COMPRESSION_THRESHOLD_BYTES,
      maxSizeBytes: MAX_VIDEO_SIZE_BYTES,
      headers: {
        'Content-Type': contentType,
      },
    });
  } catch (err: any) {
    console.error('[R2 Presign Upload Error]:', err);
    return jsonError('Failed to generate secure upload credentials.', 500, err?.message);
  }
}

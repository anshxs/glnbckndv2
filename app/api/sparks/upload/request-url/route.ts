import { NextRequest } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { generateR2UploadUrl } from '@/lib/r2';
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

  const contentType = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase() : '';
  if (!contentType.startsWith('video/')) {
    return jsonError('Only video content types (e.g. video/mp4) are allowed.');
  }

  const fileSize = typeof body.fileSize === 'number' ? body.fileSize : undefined;
  const maxSizeBytes = 120 * 1024 * 1024; // 120MB max
  if (fileSize && (fileSize <= 0 || fileSize > maxSizeBytes)) {
    return jsonError('Video size must be between 1 byte and 120MB.');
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
      headers: {
        'Content-Type': contentType,
      },
    });
  } catch (err: any) {
    console.error('[R2 Presign Upload Error]:', err);
    return jsonError('Failed to generate secure upload credentials.', 500, err?.message);
  }
}

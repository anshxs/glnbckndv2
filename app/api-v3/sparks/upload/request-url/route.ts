import crypto from 'crypto';
import { NextRequest } from 'next/server';

import { jsonError, jsonSuccess, jsonUnauthorized } from '@/lib/api-response';
import { requireAuth } from '@/lib/auth';
import { generateR2UploadUrl, getR2PublicUrl } from '@/lib/r2';
import {
  MAX_VIDEO_SIZE_BYTES,
  VIDEO_COMPRESSION_THRESHOLD_BYTES,
} from '@/lib/video-compress';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api-v3/sparks/upload/request-url
 *
 * Cloudflare R2-only versioned upload endpoint. Issues a presigned PUT URL to
 * R2 and returns the permanent custom-domain CDN URL (`R2_PUBLIC_BASE_URL`,
 * e.g. `https://media.glennesports.app/sparks/...`) so clients stream straight
 * from Cloudflare's edge cache in India with zero egress cost and zero SigV4
 * URL churn. Legacy apps on `/api/sparks/*` keep working untouched.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication token required to upload video.');
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError('Invalid JSON body.', 400);
  }

  const contentType = String(
    body.contentType ?? body.content_type ?? 'video/mp4',
  ).trim();
  if (!contentType.startsWith('video/')) {
    return jsonError('Only video content types are allowed.', 400);
  }

  const rawSize = body.fileSize ?? body.file_size;
  const fileSize =
    rawSize !== undefined && rawSize !== null ? Number(rawSize) : undefined;
  if (fileSize !== undefined) {
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return jsonError('Invalid fileSize.', 400);
    }
    if (fileSize > MAX_VIDEO_SIZE_BYTES) {
      return jsonError(
        `Video exceeds maximum allowed size of ${Math.round(MAX_VIDEO_SIZE_BYTES / (1024 * 1024))} MB.`,
        400,
      );
    }
  }

  let ext = 'mp4';
  if (contentType.includes('webm')) ext = 'webm';
  else if (contentType.includes('quicktime')) ext = 'mov';

  const key = `sparks/${authUser.id}/${Date.now()}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
  try {
    const uploadUrl = await generateR2UploadUrl({
      key,
      contentType,
      contentLength: fileSize,
    });
    const fallbackEndpoint = `https://${process.env.R2_ACCOUNT_ID || 'account'}.r2.cloudflarestorage.com/${process.env.R2_BUCKET_NAME || 'glenn-sparks'}/${key}`;
    const cdnUrl = getR2PublicUrl(key);
    const recordUrl = cdnUrl || fallbackEndpoint;

    return jsonSuccess({
      key,
      r2Uri: `r2://${key}`,
      uploadUrl,
      publicUrl: recordUrl,
      publicEndpointUrl: recordUrl,
      isPublicCdn: Boolean(cdnUrl),
      storageProvider: 'r2',
      expiresInSeconds: 900,
      compressionThresholdBytes: VIDEO_COMPRESSION_THRESHOLD_BYTES,
      maxSizeBytes: MAX_VIDEO_SIZE_BYTES,
      headers: {
        'Content-Type': contentType,
      },
    });
  } catch (err: unknown) {
    console.error('[api-v3/sparks/upload/request-url] R2 error:', err);
    return jsonError(
      'Failed to generate R2 upload URL.',
      500,
      err instanceof Error ? err.message : undefined,
    );
  }
}

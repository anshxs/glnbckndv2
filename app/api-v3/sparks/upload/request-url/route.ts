import crypto from 'crypto';
import { NextRequest } from 'next/server';

import { jsonError, jsonSuccess, jsonUnauthorized } from '@/lib/api-response';
import { requireAuth } from '@/lib/auth';
import { generateR2UploadUrl, getR2PublicUrl } from '@/lib/r2';
import { supabaseAdmin } from '@/lib/supabase';
import {
  MAX_VIDEO_SIZE_BYTES,
  VIDEO_COMPRESSION_THRESHOLD_BYTES,
} from '@/lib/video-compress';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const DEFAULT_SUPABASE_SPARKS_BUCKET =
  process.env.SUPABASE_SPARKS_BUCKET?.trim() ||
  process.env.SUPABASE_STORAGE_BUCKET?.trim() ||
  'media';

/**
 * POST /api-v3/sparks/upload/request-url
 *
 * Versioned upload ticket endpoint so legacy apps on /api/sparks/* keep working
 * untouched. Defaults to zero-egress Cloudflare R2 (`SPARKS_V3_STORAGE=r2`)
 * with permanent public CDN URLs when `R2_PUBLIC_BASE_URL` is configured.
 * Can still be switched to Supabase Storage via `SPARKS_V3_STORAGE=supabase`.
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

  const provider = (
    process.env.SPARKS_V3_STORAGE || 'r2'
  )
    .trim()
    .toLowerCase();
  const uniqueName = `${Date.now()}_${crypto.randomBytes(8).toString('hex')}.${ext}`;

  if (provider === 'r2') {
    const key = `sparks/${authUser.id}/${uniqueName}`;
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

  // Default: Supabase Storage signed upload URL (prefix `sparks_v3/` keeps paths cleanly separated)
  const bucket = DEFAULT_SUPABASE_SPARKS_BUCKET;
  const objectPath = `sparks_v3/${authUser.id}/${uniqueName}`;

  try {
    const { data: signed, error: signErr } = await supabaseAdmin.storage
      .from(bucket)
      .createSignedUploadUrl(objectPath);

    if (signErr || !signed?.signedUrl) {
      console.error(
        '[api-v3/sparks/upload/request-url] Supabase sign error:',
        signErr,
      );
      return jsonError(
        signErr?.message || 'Failed to create Supabase Storage upload ticket.',
        500,
      );
    }

    const { data: pub } = supabaseAdmin.storage
      .from(bucket)
      .getPublicUrl(objectPath);

    return jsonSuccess({
      key: objectPath,
      bucket,
      token: signed.token,
      uploadUrl: signed.signedUrl,
      publicUrl: pub.publicUrl,
      publicEndpointUrl: pub.publicUrl,
      storageProvider: 'supabase',
      expiresInSeconds: 7200,
      compressionThresholdBytes: VIDEO_COMPRESSION_THRESHOLD_BYTES,
      maxSizeBytes: MAX_VIDEO_SIZE_BYTES,
      headers: {
        'Content-Type': contentType,
        'x-upsert': 'true',
        'cache-control': 'max-age=31536000',
      },
    });
  } catch (err: unknown) {
    console.error('[api-v3/sparks/upload/request-url] Supabase error:', err);
    return jsonError(
      'Failed to create Supabase Storage upload URL.',
      500,
      err instanceof Error ? err.message : undefined,
    );
  }
}

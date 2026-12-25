import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { generateR2PlaybackUrl, generateR2UploadUrl } from '@/lib/r2';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_CHAT_VIDEO_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB hard limit
const PLAYBACK_TTL_SECONDS = 21_600; // 6 hours
const UPLOAD_TTL_SECONDS = 900; // 15 minutes

function normalizeChatVideoKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let key = trimmed;
  if (key.startsWith('r2://')) {
    key = key.slice('r2://'.length);
  } else if (key.includes('/chat/')) {
    const idx = key.indexOf('/chat/');
    key = key.slice(idx + 1).split('?')[0];
  } else {
    key = key.split('?')[0];
  }

  if (!key.startsWith('chat/') || key.includes('..') || key.includes('\\')) {
    return null;
  }
  return key;
}

/**
 * POST /api-v2/upload/chat-video
 * Generates a presigned Cloudflare R2 PUT URL for DM and Group chat videos.
 */
export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    contentType?: string;
    content_type?: string;
    fileSize?: number;
    file_size?: number;
  }>(request);

  const rawContentType =
    typeof body.contentType === 'string'
      ? body.contentType
      : typeof body.content_type === 'string'
        ? body.content_type
        : 'video/mp4';
  const contentType = rawContentType.trim().toLowerCase() || 'video/mp4';

  if (!contentType.startsWith('video/')) {
    return NextResponse.json(
      { ok: false, success: false, error: 'Only video content types are allowed.' },
      { status: 400 },
    );
  }

  const rawSize =
    typeof body.fileSize === 'number'
      ? body.fileSize
      : typeof body.file_size === 'number'
        ? body.file_size
        : undefined;

  if (
    rawSize !== undefined &&
    (!Number.isFinite(rawSize) || rawSize <= 0 || rawSize > MAX_CHAT_VIDEO_SIZE_BYTES)
  ) {
    return NextResponse.json(
      {
        ok: false,
        success: false,
        error: `Video must be between 1 byte and ${Math.round(MAX_CHAT_VIDEO_SIZE_BYTES / (1024 * 1024))} MB.`,
      },
      { status: 400 },
    );
  }

  const ext = contentType.includes('webm')
    ? 'webm'
    : contentType.includes('quicktime')
      ? 'mov'
      : 'mp4';
  const fileHash = crypto.randomBytes(8).toString('hex');
  const key = `chat/${auth.user.id}/${Date.now()}_${fileHash}.${ext}`;

  try {
    const uploadUrl = await generateR2UploadUrl({
      key,
      contentType,
      contentLength: rawSize,
    });
    const playbackUrl = await generateR2PlaybackUrl({
      key,
      expiresIn: PLAYBACK_TTL_SECONDS,
    });

    return NextResponse.json({
      ok: true,
      success: true,
      data: {
        key,
        r2Uri: `r2://${key}`,
        uploadUrl,
        playbackUrl,
        expiresInSeconds: UPLOAD_TTL_SECONDS,
        maxSizeBytes: MAX_CHAT_VIDEO_SIZE_BYTES,
        headers: {
          'Content-Type': contentType,
        },
      },
    });
  } catch (err: unknown) {
    console.error('[api-v2/upload/chat-video] POST failed:', err);
    return NextResponse.json(
      {
        ok: false,
        success: false,
        error: 'Failed to generate secure video upload URL.',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

/**
 * GET /api-v2/upload/chat-video?key=chat/... (or r2://chat/...)
 * Returns a fresh signed playback URL for an R2 chat video object.
 */
export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const rawKey = searchParams.get('key') ?? '';
  const key = normalizeChatVideoKey(rawKey);

  if (!key) {
    return NextResponse.json(
      { ok: false, success: false, error: 'Invalid or missing chat video key.' },
      { status: 400 },
    );
  }

  try {
    const signedUrl = await generateR2PlaybackUrl({
      key,
      expiresIn: PLAYBACK_TTL_SECONDS,
    });

    return NextResponse.json({
      ok: true,
      success: true,
      data: {
        key,
        url: signedUrl,
        playbackUrl: signedUrl,
        expiresInSeconds: PLAYBACK_TTL_SECONDS,
      },
    });
  } catch (err: unknown) {
    console.error('[api-v2/upload/chat-video] GET failed:', err);
    return NextResponse.json(
      {
        ok: false,
        success: false,
        error: 'Failed to generate playback URL.',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

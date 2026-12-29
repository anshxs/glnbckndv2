import { NextRequest } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { generateR2PlaybackUrl } from '@/lib/r2';
import {
  isSupabaseStorageUrl,
  resolveVideoPlaybackUrl,
} from '@/lib/r2-utils';
import { supabaseAdmin } from '@/lib/supabase';

/**
 * GET /api/sparks/playback?videoId=... or ?key=...
 * Generates an authorized, time-limited playback stream URL.
 * Only authenticated users can access the stream URL.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication token required to stream video.');
  }

  const { searchParams } = new URL(req.url);
  const videoId = searchParams.get('videoId');
  const keyParam = searchParams.get('key');

  let objectKey = keyParam;

  if (videoId && !objectKey) {
    const { data: video, error } = await supabaseAdmin
      .from('sparks_videos')
      .select('id, video_url, creator_id, visibility, status, moderation_status')
      .eq('id', videoId)
      .single();

    if (error || !video) {
      return jsonError('Video not found.', 404);
    }

    if (video.status !== 'active' || video.moderation_status === 'rejected') {
      return jsonError('This video is not currently available.', 403);
    }

    if (video.visibility === 'private' && video.creator_id !== authUser.id) {
      return jsonError('This video is private.', 403);
    }

    const rawUrl = video.video_url || '';
    if (isSupabaseStorageUrl(rawUrl)) {
      return jsonSuccess({
        playbackUrl: rawUrl,
        expiresInSeconds: 21600,
        isSigned: false,
      });
    }

    const resolvedUrl = await resolveVideoPlaybackUrl(rawUrl);
    if (resolvedUrl && resolvedUrl !== rawUrl) {
      return jsonSuccess({
        playbackUrl: resolvedUrl,
        expiresInSeconds: 21600,
        isSigned: resolvedUrl.includes('X-Amz-Signature'),
      });
    }

    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      return jsonSuccess({
        playbackUrl: rawUrl,
        expiresInSeconds: 21600,
        isSigned: rawUrl.includes('X-Amz-Signature'),
      });
    }

    objectKey = rawUrl.replace(/^r2:\/\//, '').split('?')[0];
  }

  if (!objectKey) {
    return jsonError('Missing videoId or object key parameter.', 400);
  }

  try {
    const resolvedUrl = await generateR2PlaybackUrl({
      key: objectKey,
      expiresIn: 21600, // 6 hours
    });

    return jsonSuccess({
      playbackUrl: resolvedUrl,
      expiresInSeconds: 21600,
      isSigned: resolvedUrl.includes('X-Amz-Signature'),
    });
  } catch (err: any) {
    console.error('[R2 Playback Sign Error]:', err);
    return jsonError('Failed to generate playback stream URL.', 500, err?.message);
  }
}

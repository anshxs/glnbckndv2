import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { enrichVideoRecords } from '@/lib/algorithm';
import { deleteR2Object, r2PublicBaseUrl } from '@/lib/r2';
import {
  extractSupabaseStorageInfo,
  isSupabaseStorageUrl,
} from '@/lib/r2-utils';

/**
 * GET /api/sparks/videos/[id]
 * Retrieves details for a specific video including creator, metrics, and signed stream URL if R2.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to view video details.');
  }

  const { id } = await params;
  if (!id) {
    return jsonError('Missing video ID.', 400);
  }

  const { data: video, error } = await supabaseAdmin
    .from('sparks_videos')
    .select('*')
    .eq('id', id)
    .single();

  if (error || !video) {
    return jsonError('Video not found or unavailable.', 404);
  }

  // Check visibility if not creator
  if (video.creator_id !== authUser.id && video.visibility === 'private') {
    return jsonError('This video is private.', 403);
  }

  const [enriched] = await enrichVideoRecords([video], authUser.id);
  return jsonSuccess(enriched);
}

/**
 * DELETE /api/sparks/videos/[id]
 * Deletes a video. Only the creator or admin can delete it.
 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required.');
  }

  const { id } = await params;
  if (!id) {
    return jsonError('Missing video ID.', 400);
  }

  const { data: video, error: fetchErr } = await supabaseAdmin
    .from('sparks_videos')
    .select('id, creator_id, video_url')
    .eq('id', id)
    .single();

  if (fetchErr || !video) {
    return jsonError('Video not found.', 404);
  }

  if (video.creator_id !== authUser.id && authUser.role !== 'service_role') {
    return jsonError('You do not have permission to delete this video.', 403);
  }

  const { error: delErr } = await supabaseAdmin
    .from('sparks_videos')
    .delete()
    .eq('id', id);

  if (delErr) {
    return jsonError('Failed to delete video.', 500, delErr.message);
  }

  // Delete video file from whichever storage provider holds it (Supabase Storage or R2)
  if (video.video_url) {
    if (isSupabaseStorageUrl(video.video_url)) {
      const info = extractSupabaseStorageInfo(video.video_url);
      if (info) {
        supabaseAdmin.storage
          .from(info.bucket)
          .remove([info.objectPath])
          .catch((e) => {
            console.error('[Delete Spark Supabase Storage Error]:', e);
          });
      }
    } else {
      let r2Key = video.video_url.split('?')[0];
      if (r2Key.startsWith('r2://')) {
        r2Key = r2Key.replace('r2://', '');
      } else if (r2PublicBaseUrl && r2Key.startsWith(`${r2PublicBaseUrl}/`)) {
        r2Key = r2Key.slice(r2PublicBaseUrl.length + 1);
      } else if (r2Key.includes('sparks/')) {
        r2Key = r2Key.substring(r2Key.indexOf('sparks/'));
      } else if (r2Key.includes('.r2.cloudflarestorage.com/')) {
        const parts = r2Key.split('.r2.cloudflarestorage.com/')[1];
        r2Key = parts.includes('/') ? parts.substring(parts.indexOf('/') + 1) : parts;
      }
      deleteR2Object({ key: r2Key }).catch((e) => {
        console.error('[Delete Spark R2 Error]:', e);
      });
    }
  }

  return jsonSuccess({ message: 'Video deleted successfully', id });
}

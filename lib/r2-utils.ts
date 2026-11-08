import { generateR2PlaybackUrl } from './r2';

/**
 * Checks if a video_url is stored in Cloudflare R2 (e.g. starts with r2:// or contains r2.cloudflarestorage.com or custom domain)
 * and resolves it to a secure, signed temporary playback URL if needed.
 */
export async function resolveVideoPlaybackUrl(rawUrl: string): Promise<string> {
  if (!rawUrl) return '';

  // 1. If stored as an R2 key or URI: e.g. "r2://sparks/creator_id/xyz.mp4" or "sparks/creator_id/xyz.mp4"
  if (rawUrl.startsWith('r2://')) {
    const key = rawUrl.replace('r2://', '');
    try {
      return await generateR2PlaybackUrl({ key });
    } catch (e) {
      console.error('[R2 Playback URL Error]:', e);
      return rawUrl;
    }
  }

  // 2. If stored as an R2 endpoint URL or custom endpoint with key in path
  if (rawUrl.includes('.r2.cloudflarestorage.com/')) {
    try {
      const parts = rawUrl.split('.r2.cloudflarestorage.com/')[1];
      // strip bucket name if path-style
      const key = parts.includes('/') ? parts.substring(parts.indexOf('/') + 1) : parts;
      return await generateR2PlaybackUrl({ key });
    } catch {
      return rawUrl;
    }
  }

  return rawUrl;
}

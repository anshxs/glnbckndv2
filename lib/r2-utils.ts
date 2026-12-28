import { generateR2PlaybackUrl } from './r2';

/**
 * Checks if a video_url is stored in Cloudflare R2 (e.g. starts with r2://, contains r2.cloudflarestorage.com,
 * or starts with sparks/) and resolves it to a secure, signed temporary playback URL.
 */
export async function resolveVideoPlaybackUrl(rawUrl: string): Promise<string> {
  if (!rawUrl) return '';

  // 1. If stored as an R2 key or URI: e.g. "r2://sparks/...", "r2://chat/...", "sparks/...", or "chat/..."
  if (rawUrl.startsWith('r2://')) {
    const key = rawUrl.replace('r2://', '');
    try {
      return await generateR2PlaybackUrl({ key });
    } catch (e) {
      console.error('[R2 Playback URL Error]:', e);
      return rawUrl;
    }
  }

  if (rawUrl.startsWith('sparks/') || rawUrl.startsWith('chat/')) {
    try {
      return await generateR2PlaybackUrl({ key: rawUrl });
    } catch (e) {
      console.error('[R2 Playback URL Error]:', e);
      return rawUrl;
    }
  }

  // 2. If stored as an R2 endpoint URL or custom endpoint with key in path (including dummy fallback)
  if (
    rawUrl.includes('cloudflarestorage.com/') ||
    rawUrl.includes('/sparks/') ||
    rawUrl.includes('/chat/')
  ) {
    try {
      let key = '';
      if (rawUrl.includes('/sparks/')) {
        key = 'sparks/' + rawUrl.split('/sparks/')[1].split('?')[0];
      } else if (rawUrl.includes('/chat/')) {
        key = 'chat/' + rawUrl.split('/chat/')[1].split('?')[0];
      } else if (rawUrl.includes('.r2.cloudflarestorage.com/')) {
        const parts = rawUrl.split('.r2.cloudflarestorage.com/')[1].split('?')[0];
        key = parts.includes('/') ? parts.substring(parts.indexOf('/') + 1) : parts;
      }

      if (key) {
        return await generateR2PlaybackUrl({ key });
      }
    } catch (e) {
      console.error('[R2 Playback URL Error]:', e);
      return rawUrl;
    }
  }

  return rawUrl;
}

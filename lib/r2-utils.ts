import { generateR2PlaybackUrl } from './r2';

export function isSupabaseStorageUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  return (
    rawUrl.includes('.supabase.co/storage/v1/object/') ||
    rawUrl.includes('/storage/v1/object/public/') ||
    rawUrl.includes('/storage/v1/object/sign/')
  );
}

/**
 * Extracts `{ bucket, objectPath }` from a Supabase Storage public or signed URL.
 */
export function extractSupabaseStorageInfo(
  rawUrl: string,
): { bucket: string; objectPath: string } | null {
  if (!rawUrl) return null;
  const clean = rawUrl.split('?')[0];
  const match = clean.match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)$/);
  if (!match || !match[1] || !match[2]) return null;
  return {
    bucket: decodeURIComponent(match[1]),
    objectPath: decodeURIComponent(match[2]),
  };
}

/**
 * Checks if a video_url is stored in Cloudflare R2 and resolves it to either a
 * permanent public CDN URL (when R2_PUBLIC_BASE_URL is set) or a signed GET URL.
 * Supabase Storage URLs and external CDN URLs are returned untouched so they
 * are never mistakenly treated as R2 object keys.
 */
export async function resolveVideoPlaybackUrl(rawUrl: string): Promise<string> {
  if (!rawUrl) return '';

  // Never treat Supabase Storage URLs as R2 keys even if path contains "/sparks/"
  if (isSupabaseStorageUrl(rawUrl)) {
    return rawUrl;
  }

  // Already a permanent R2 public custom-domain URL
  const envBase = (
    process.env.R2_PUBLIC_BASE_URL ||
    process.env.R2_CUSTOM_DOMAIN ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  if (envBase && rawUrl.startsWith(envBase)) {
    return rawUrl;
  }

  // 1. If stored as an R2 key or URI: e.g. "r2://sparks/...", "r2://chat/...", "sparks/...", or "chat/..."
  if (rawUrl.startsWith('r2://')) {
    const key = rawUrl.replace('r2://', '').split('?')[0];
    try {
      return await generateR2PlaybackUrl({ key });
    } catch (e) {
      console.error('[R2 Playback URL Error]:', e);
      return rawUrl;
    }
  }

  if (rawUrl.startsWith('sparks/') || rawUrl.startsWith('chat/')) {
    try {
      return await generateR2PlaybackUrl({ key: rawUrl.split('?')[0] });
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

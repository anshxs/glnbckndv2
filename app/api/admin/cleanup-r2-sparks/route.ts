import { NextRequest } from 'next/server';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { supabaseAdmin } from '@/lib/supabase';
import { listR2Objects, deleteR2Object } from '@/lib/r2';

/**
 * Helper to extract R2 key from raw video_url or thumbnail_url.
 */
function extractKeyFromUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  const clean = url.trim();

  if (clean.startsWith('r2://')) {
    return clean.replace('r2://', '');
  }
  if (clean.startsWith('sparks/')) {
    return clean;
  }
  if (clean.includes('/sparks/')) {
    return 'sparks/' + clean.split('/sparks/')[1];
  }
  if (clean.includes('.r2.cloudflarestorage.com/')) {
    const after = clean.split('.r2.cloudflarestorage.com/')[1];
    return after.includes('/') ? after.substring(after.indexOf('/') + 1) : after;
  }
  return null;
}

/**
 * Scan all referenced video and thumbnail keys from `sparks_videos` table.
 */
async function getReferencedR2Keys(): Promise<Set<string>> {
  const referencedKeys = new Set<string>();

  let hasMore = true;
  let page = 0;
  const pageSize = 1000;

  while (hasMore) {
    const { data, error } = await supabaseAdmin
      .from('sparks_videos')
      .select('video_url, thumbnail_url')
      .range(page * pageSize, (page + 1) * pageSize - 1);

    if (error) {
      console.error('[Cleanup R2] Error querying sparks_videos:', error);
      throw error;
    }

    if (!data || data.length === 0) {
      hasMore = false;
      break;
    }

    for (const row of data) {
      const vKey = extractKeyFromUrl(row.video_url);
      if (vKey) referencedKeys.add(vKey);

      const tKey = extractKeyFromUrl(row.thumbnail_url);
      if (tKey) referencedKeys.add(tKey);
    }

    if (data.length < pageSize) {
      hasMore = false;
    } else {
      page++;
    }
  }

  return referencedKeys;
}

/**
 * List all objects in R2 under `sparks/` prefix.
 */
async function getAllR2SparksObjects() {
  const objects: Array<{ key: string; size: number; lastModified?: Date }> = [];
  let continuationToken: string | undefined = undefined;

  do {
    const res = await listR2Objects({
      prefix: 'sparks/',
      continuationToken,
      maxKeys: 1000,
    });

    if (res.Contents) {
      for (const item of res.Contents) {
        if (item.Key) {
          objects.push({
            key: item.Key,
            size: item.Size ?? 0,
            lastModified: item.LastModified,
          });
        }
      }
    }

    continuationToken = res.NextContinuationToken;
  } while (continuationToken);

  return objects;
}

/**
 * Handler for GET and POST requests.
 * Query / Body parameters:
 * - secret: must match SUPABASE_SERVICE_ROLE_KEY or ADMIN_CLEANUP_SECRET
 * - dryRun: boolean (default true)
 * - minAgeHours: number (default 2 hours, ignores files uploaded within this grace period)
 */
async function handleCleanup(req: NextRequest) {
  const url = new URL(req.url);
  const secretParam = url.searchParams.get('secret') || req.headers.get('x-admin-secret') || req.headers.get('authorization')?.replace('Bearer ', '');
  const expectedSecret = process.env.ADMIN_CLEANUP_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!expectedSecret || secretParam !== expectedSecret) {
    return jsonUnauthorized('Invalid or missing admin credentials.');
  }

  const dryRunParam = url.searchParams.get('dryRun');
  const dryRun = dryRunParam !== null ? dryRunParam.toLowerCase() !== 'false' : true;
  const minAgeHours = parseFloat(url.searchParams.get('minAgeHours') || '2') || 2;
  const minAgeMs = minAgeHours * 60 * 60 * 1000;
  const cutoffTime = new Date(Date.now() - minAgeMs);

  try {
    // 1. Fetch referenced keys from Supabase
    const referencedKeys = await getReferencedR2Keys();

    // 2. Fetch all objects from Cloudflare R2
    const allObjects = await getAllR2SparksObjects();

    // 3. Classify objects
    const orphans: Array<{ key: string; size: number; lastModified?: string }> = [];
    let totalR2SizeBytes = 0;
    let referencedSizeBytes = 0;
    let orphanSizeBytes = 0;
    let skippedRecentCount = 0;

    for (const obj of allObjects) {
      totalR2SizeBytes += obj.size;

      if (referencedKeys.has(obj.key)) {
        referencedSizeBytes += obj.size;
        continue;
      }

      // Check if file is within grace period
      if (obj.lastModified && obj.lastModified > cutoffTime) {
        skippedRecentCount++;
        continue;
      }

      // It's an orphan!
      orphans.push({
        key: obj.key,
        size: obj.size,
        lastModified: obj.lastModified?.toISOString(),
      });
      orphanSizeBytes += obj.size;
    }

    // 4. If not dryRun, delete the orphans
    let deletedCount = 0;
    const errors: Array<{ key: string; error: string }> = [];

    if (!dryRun && orphans.length > 0) {
      for (const orphan of orphans) {
        try {
          await deleteR2Object({ key: orphan.key });
          deletedCount++;
        } catch (err: any) {
          errors.push({ key: orphan.key, error: err?.message || String(err) });
        }
      }
    }

    return jsonSuccess({
      dryRun,
      summary: {
        totalR2Objects: allObjects.length,
        totalR2SizeMB: (totalR2SizeBytes / (1024 * 1024)).toFixed(2),
        referencedCount: referencedKeys.size,
        referencedSizeMB: (referencedSizeBytes / (1024 * 1024)).toFixed(2),
        orphanCount: orphans.length,
        orphanSizeMB: (orphanSizeBytes / (1024 * 1024)).toFixed(2),
        skippedRecentCount,
        gracePeriodHours: minAgeHours,
        deletedCount: dryRun ? 0 : deletedCount,
        errorCount: errors.length,
      },
      orphans: orphans.slice(0, 100), // Preview up to first 100
      totalOrphansListLength: orphans.length,
      errors: errors.slice(0, 20),
    });
  } catch (err: any) {
    console.error('[Cleanup R2 Sparks Error]:', err);
    return jsonError('Failed to execute R2 cleanup.', 500, err?.message);
  }
}

export async function GET(req: NextRequest) {
  return handleCleanup(req);
}

export async function POST(req: NextRequest) {
  return handleCleanup(req);
}

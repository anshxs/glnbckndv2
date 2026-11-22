#!/usr/bin/env node

/**
 * Glenn Sparks - Cloudflare R2 Duplicate & Orphan Video Cleanup Tool
 *
 * Scans Cloudflare R2 bucket for all objects under `sparks/`, queries
 * the Supabase `sparks_videos` table for all referenced `video_url` & `thumbnail_url`,
 * identifies unreferenced orphan/duplicate files, and purges them.
 *
 * Usage:
 *   node backend/scripts/cleanup-r2.mjs             # Dry run (safe, reports findings)
 *   node backend/scripts/cleanup-r2.mjs --dry-run   # Explicit dry run
 *   node backend/scripts/cleanup-r2.mjs --delete    # ACTUALLY deletes orphan files from R2
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');

// 1. Load backend/.env
const envPath = path.join(backendRoot, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'glenn-sparks';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://uihvridcuqcacpkoopru.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  console.error('❌ Missing R2 credentials in backend/.env (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY).');
  process.exit(1);
}

if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ Missing SUPABASE_SERVICE_ROLE_KEY in backend/.env.');
  process.exit(1);
}

const args = process.argv.slice(2);
const isDelete = args.includes('--delete') || args.includes('-d');
const isDryRun = !isDelete || args.includes('--dry-run');

console.log('='.repeat(60));
console.log('🚀 GLENN SPARKS - R2 STORAGE ORPHAN CLEANUP');
console.log(`Mode: ${isDryRun ? '🔍 DRY RUN (NO FILES WILL BE DELETED)' : '⚠️  LIVE DELETION (DELETING ORPHANS)'}`);
console.log(`Bucket: ${R2_BUCKET_NAME}`);
console.log('='.repeat(60));

const r2Client = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function extractKeyFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const clean = url.trim();
  if (clean.startsWith('r2://')) return clean.replace('r2://', '');
  if (clean.startsWith('sparks/')) return clean;
  if (clean.includes('/sparks/')) return 'sparks/' + clean.split('/sparks/')[1];
  if (clean.includes('.r2.cloudflarestorage.com/')) {
    const after = clean.split('.r2.cloudflarestorage.com/')[1];
    return after.includes('/') ? after.substring(after.indexOf('/') + 1) : after;
  }
  return null;
}

async function main() {
  // 1. Fetch all referenced keys in sparks_videos
  console.log('\n📡 Step 1: Fetching referenced video URLs from Supabase sparks_videos...');
  const referencedKeys = new Set();
  let hasMore = true;
  let page = 0;
  const pageSize = 1000;

  while (hasMore) {
    const { data, error } = await supabaseAdmin
      .from('sparks_videos')
      .select('video_url, thumbnail_url')
      .range(page * pageSize, (page + 1) * pageSize - 1);

    if (error) {
      console.error('❌ Supabase query error:', error);
      process.exit(1);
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

  console.log(`✅ Found ${referencedKeys.size} referenced media keys in database.`);

  // 2. Scan all R2 objects under sparks/
  console.log('\n☁️  Step 2: Scanning Cloudflare R2 bucket...');
  const allObjects = [];
  let continuationToken = undefined;

  do {
    const res = await r2Client.send(
      new ListObjectsV2Command({
        Bucket: R2_BUCKET_NAME,
        Prefix: 'sparks/',
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      })
    );

    if (res.Contents) {
      for (const item of res.Contents) {
        if (item.Key) {
          allObjects.push({
            key: item.Key,
            size: item.Size ?? 0,
            lastModified: item.LastModified,
          });
        }
      }
    }
    continuationToken = res.NextContinuationToken;
  } while (continuationToken);

  console.log(`✅ Found ${allObjects.length} total objects in R2 bucket under sparks/.`);

  // 3. Classify orphans (grace period 2 hours)
  const cutoffTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const orphans = [];
  let totalBytes = 0;
  let referencedBytes = 0;
  let orphanBytes = 0;
  let recentSkipped = 0;

  for (const obj of allObjects) {
    totalBytes += obj.size;
    if (referencedKeys.has(obj.key)) {
      referencedBytes += obj.size;
      continue;
    }

    // Grace period for very fresh uploads
    if (obj.lastModified && obj.lastModified > cutoffTime) {
      recentSkipped++;
      continue;
    }

    orphans.push(obj);
    orphanBytes += obj.size;
  }

  console.log('\n' + '='.repeat(60));
  console.log('📊 STORAGE AUDIT SUMMARY:');
  console.log(`  • Total Objects in R2:       ${allObjects.length} (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`  • Active / Referenced:       ${allObjects.length - orphans.length - recentSkipped} (${(referencedBytes / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`  • Skipped (< 2 hours old):   ${recentSkipped}`);
  console.log(`  • Orphan / Duplicate Files:  ${orphans.length} (${(orphanBytes / (1024 * 1024)).toFixed(2)} MB wasted)`);
  console.log('='.repeat(60));

  if (orphans.length === 0) {
    console.log('\n✨ Bucket is clean! No orphan or duplicate files found.');
    return;
  }

  console.log('\nSample orphan files found:');
  orphans.slice(0, 10).forEach((o, i) => {
    console.log(`  ${i + 1}. [${(o.size / (1024 * 1024)).toFixed(2)} MB] ${o.key} (${o.lastModified?.toISOString() || 'unknown date'})`);
  });
  if (orphans.length > 10) {
    console.log(`  ... and ${orphans.length - 10} more.`);
  }

  // 4. Deletion
  if (isDryRun) {
    console.log('\n💡 To permanently delete these orphan files from Cloudflare R2, run:');
    console.log('   node backend/scripts/cleanup-r2.mjs --delete\n');
  } else {
    console.log(`\n🗑️  Deleting ${orphans.length} orphan files from Cloudflare R2...`);
    let deletedCount = 0;
    let failedCount = 0;

    for (const orphan of orphans) {
      try {
        await r2Client.send(
          new DeleteObjectCommand({
            Bucket: R2_BUCKET_NAME,
            Key: orphan.key,
          })
        );
        deletedCount++;
        if (deletedCount % 10 === 0 || deletedCount === orphans.length) {
          process.stdout.write(`\rDeleted ${deletedCount}/${orphans.length}...`);
        }
      } catch (err) {
        failedCount++;
        console.error(`\nFailed to delete ${orphan.key}:`, err.message);
      }
    }

    console.log(`\n\n🎉 Done! Successfully deleted ${deletedCount} files.`);
    console.log(`💰 Freed approximately ${(orphanBytes / (1024 * 1024)).toFixed(2)} MB in Cloudflare R2.`);
    if (failedCount > 0) {
      console.log(`⚠️  ${failedCount} files failed to delete.`);
    }
  }
}

main().catch((err) => {
  console.error('\n❌ Unhandled error:', err);
  process.exit(1);
});

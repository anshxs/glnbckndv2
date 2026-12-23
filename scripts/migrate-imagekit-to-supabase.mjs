/**
 * Full-database migration script: auto-discovers EVERY table and column in
 * your Supabase `public` schema via the PostgREST OpenAPI spec, downloads any
 * referenced `ik.imagekit.io` URLs (strings, arrays, and nested JSON/JSONB),
 * uploads them to Supabase Storage (public bucket, default: "media"), and
 * updates the rows in place.
 *
 * Usage (from backend/):
 *   node ./scripts/migrate-imagekit-to-supabase.mjs --dry-run
 *   node ./scripts/migrate-imagekit-to-supabase.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env.local'));
loadEnvFile(path.resolve(process.cwd(), '.env'));

const DRY_RUN = process.argv.includes('--dry-run');
const BUCKET = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'media';
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()?.replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const urlCache = new Map();
const existingHashToUrl = new Map();
const IMAGEKIT_URL_RE = /https?:\/\/ik\.imagekit\.io\/[^\s"'<>\\)]+/g;

/**
 * Indexes all files already uploaded under `migrated/*` in Supabase Storage
 * by their 16-char SHA-1 filename hash so tables like `user_notifications`
 * reuse already-migrated avatars/posts/sparks with ZERO duplicate uploads.
 */
async function indexExistingMigratedFiles() {
  if (DRY_RUN) return;
  try {
    const { data: folders, error } = await supabase.storage
      .from(BUCKET)
      .list('migrated', { limit: 1000 });
    if (error || !folders) return;

    for (const entry of folders) {
      const folderName = entry.name;
      if (!folderName) continue;
      let offset = 0;
      const limit = 1000;
      while (true) {
        const { data: files, error: listErr } = await supabase.storage
          .from(BUCKET)
          .list(`migrated/${folderName}`, { limit, offset });
        if (listErr || !files || files.length === 0) break;
        for (const f of files) {
          const match = f.name?.match(/^([0-9a-f]{16})\./i);
          if (!match) continue;
          const hash = match[1].toLowerCase();
          if (existingHashToUrl.has(hash)) continue;
          const storagePath = `migrated/${folderName}/${f.name}`;
          const { data } = supabase.storage.from(BUCKET).getPublicUrl(storagePath);
          if (data?.publicUrl) {
            existingHashToUrl.set(hash, data.publicUrl);
          }
        }
        if (files.length < limit) break;
        offset += limit;
      }
    }
    console.log(`Indexed ${existingHashToUrl.size} already-migrated files in Storage (will reuse without re-uploading).`);
  } catch (e) {
    console.warn('[WARN] Could not index existing migrated files:', e.message);
  }
}

function cleanImageKitUrl(raw) {
  try {
    const u = new URL(raw);
    u.searchParams.delete('tr');
    u.pathname = u.pathname.replace(/\/tr:[^/]+/g, '');
    return u.toString();
  } catch {
    return raw;
  }
}

function guessExt(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('png')) return 'png';
  if (ct.includes('svg')) return 'svg';
  if (ct.includes('mp4')) return 'mp4';
  if (ct.includes('webm')) return 'webm';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  const m = url.split('?')[0].match(/\.(gif|webp|png|svg|mp4|webm|jpe?g)$/i);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

async function migrateUrl(rawUrl, folder) {
  const sourceUrl = cleanImageKitUrl(rawUrl);
  if (urlCache.has(sourceUrl)) return urlCache.get(sourceUrl);

  const hash = crypto.createHash('sha1').update(sourceUrl).digest('hex').slice(0, 16);

  // Reuse an already-uploaded file with the same URL hash from ANY table folder!
  if (existingHashToUrl.has(hash)) {
    const existingUrl = existingHashToUrl.get(hash);
    urlCache.set(sourceUrl, existingUrl);
    return existingUrl;
  }

  if (DRY_RUN) {
    const fakeUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/migrated/all/${hash}`;
    urlCache.set(sourceUrl, fakeUrl);
    return fakeUrl;
  }

  const res = await fetch(sourceUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${sourceUrl}`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const ext = guessExt(contentType, sourceUrl);
  const buffer = Buffer.from(await res.arrayBuffer());
  const storagePath = `migrated/all/${hash}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from(BUCKET)
    .upload(storagePath, buffer, {
      contentType,
      cacheControl: '31536000',
      upsert: true,
    });
  if (uploadErr) {
    throw new Error(`Upload failed (${storagePath}): ${uploadErr.message}`);
  }

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(storagePath);
  existingHashToUrl.set(hash, data.publicUrl);
  urlCache.set(sourceUrl, data.publicUrl);
  return data.publicUrl;
}

/**
 * Recursively replaces any `ik.imagekit.io` URLs inside strings, arrays, or
 * nested JSON/JSONB objects. Returns `{ value, count }`.
 */
async function replaceImageKitDeep(value, folder, contextLabel) {
  if (typeof value === 'string') {
    if (!value.includes('ik.imagekit.io')) return { value, count: 0 };
    const trimmed = value.trim();
    // If the entire string is a single ImageKit URL (no whitespace), migrate it
    // directly so characters like parentheses `(1)` or apostrophes `'` aren't truncated.
    if (/^https?:\/\/ik\.imagekit\.io\/\S+$/.test(trimmed)) {
      try {
        const replacement = await migrateUrl(trimmed, folder);
        return { value: value.replace(trimmed, replacement), count: 1 };
      } catch (e) {
        console.warn(`[ERR] ${contextLabel}: ${e.message}`);
        return { value, count: 0 };
      }
    }
    const matches = value.match(IMAGEKIT_URL_RE);
    if (!matches || matches.length === 0) return { value, count: 0 };

    let next = value;
    let count = 0;
    for (const match of new Set(matches)) {
      try {
        const replacement = await migrateUrl(match, folder);
        next = next.split(match).join(replacement);
        count++;
      } catch (e) {
        console.warn(`[ERR] ${contextLabel}: ${e.message}`);
      }
    }
    return { value: next, count };
  }

  if (Array.isArray(value)) {
    let changed = false;
    let count = 0;
    const next = [];
    for (const item of value) {
      const res = await replaceImageKitDeep(item, folder, contextLabel);
      if (res.count > 0) {
        changed = true;
        count += res.count;
      }
      next.push(res.value);
    }
    return { value: changed ? next : value, count };
  }

  if (value && typeof value === 'object') {
    let changed = false;
    let count = 0;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const res = await replaceImageKitDeep(v, folder, `${contextLabel}.${k}`);
      if (res.count > 0) {
        changed = true;
        count += res.count;
      }
      next[k] = res.value;
    }
    return { value: changed ? next : value, count };
  }

  return { value, count: 0 };
}

function detectPkColumn(def) {
  const props = def?.properties || {};
  for (const [col, meta] of Object.entries(props)) {
    const desc = String(meta?.description || '');
    if (desc.includes('<pk/>')) return col;
  }
  if (props.id) return 'id';
  if (props.user_id) return 'user_id';
  return null;
}

async function discoverTables() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      Accept: 'application/openapi+json',
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenAPI schema: HTTP ${res.status}`);
  }
  const spec = await res.json();
  const defs = spec.definitions || {};
  const tables = [];

  for (const [name, def] of Object.entries(defs)) {
    if (!name || name.startsWith('_')) continue;
    const props = def?.properties || {};
    const pkCol = detectPkColumn(def);
    if (!pkCol) continue;

    // Scan all string, array, and object (json/jsonb) columns
    const scanCols = [];
    for (const [col, meta] of Object.entries(props)) {
      if (col === pkCol) continue;
      const t = meta?.type;
      const fmt = String(meta?.format || '');
      if (fmt === 'timestamp' || fmt === 'timestamp with time zone' || fmt === 'timestamp without time zone' || fmt === 'date' || fmt === 'uuid') {
        continue;
      }
      if (t === 'string' || t === 'array' || t === 'object' || fmt === 'json' || fmt === 'jsonb' || !t) {
        scanCols.push(col);
      }
    }

    if (scanCols.length > 0) {
      tables.push({ table: name, pkCol, scanCols });
    }
  }

  return tables.sort((a, b) => a.table.localeCompare(b.table));
}

async function ensureBucket() {
  if (DRY_RUN) return;
  const { data } = await supabase.storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await supabase.storage.createBucket(BUCKET, { public: true });
    if (error && !/already exists/i.test(error.message)) throw error;
  }
}

async function processTable({ table, pkCol, scanCols }) {
  if (table.endsWith('_view')) return;
  const selectCols = [pkCol, ...scanCols].join(',');
  const pageSize = 200;
  let offset = 0;
  let updatedRows = 0;
  let migratedUrls = 0;
  const touchedCols = new Set();

  while (true) {
    const { data: rows, error } = await supabase
      .from(table)
      .select(selectCols)
      .range(offset, offset + pageSize - 1);

    if (error) {
      // Skip views / tables that don't allow row reads
      if (offset === 0) {
        console.warn(`[SKIP] ${table}: ${error.message}`);
      }
      return;
    }
    if (!rows || rows.length === 0) break;

    for (const row of rows) {
      const pkVal = row[pkCol];
      if (pkVal === undefined || pkVal === null) continue;

      const patch = {};
      for (const col of scanCols) {
        const val = row[col];
        if (val === null || val === undefined) continue;
        // Fast string check before recursing
        const serialized = typeof val === 'string' ? val : JSON.stringify(val);
        if (!serialized.includes('ik.imagekit.io')) continue;

        const { value: nextVal, count } = await replaceImageKitDeep(
          val,
          table,
          `${table}.${col}(${pkVal})`,
        );
        if (count > 0) {
          patch[col] = nextVal;
          migratedUrls += count;
          touchedCols.add(col);
        }
      }

      if (Object.keys(patch).length > 0) {
        if (!DRY_RUN) {
          const { error: updErr } = await supabase
            .from(table)
            .update(patch)
            .eq(pkCol, pkVal);
          if (updErr) {
            if (/cannot update view/i.test(updErr.message)) return;
            console.warn(`[UPDATE ERR] ${table}(${pkVal}): ${updErr.message}`);
            continue;
          }
        }
        updatedRows++;
      }
    }

    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  if (updatedRows > 0 || migratedUrls > 0) {
    console.log(
      `[FOUND] ${table} [${Array.from(touchedCols).join(', ')}]: ${updatedRows} rows, ${migratedUrls} URLs ${DRY_RUN ? '(dry-run)' : 'migrated'}`,
    );
  }
}

await ensureBucket();
await indexExistingMigratedFiles();
const tables = await discoverTables();
console.log(`Scanning ${tables.length} tables in public schema${DRY_RUN ? ' (DRY RUN)' : ''}...`);
for (const t of tables) {
  await processTable(t);
}
console.log(`Finished. Unique ImageKit URLs processed: ${urlCache.size}`);

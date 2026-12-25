import { supabaseAdmin } from '@/lib/supabase';

const DEFAULT_BUCKET = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'media';
let bucketEnsured = false;

async function ensurePublicBucket(bucket: string): Promise<void> {
  if (bucketEnsured) return;
  try {
    const { data: existing } = await supabaseAdmin.storage.getBucket(bucket);
    if (!existing) {
      const { error: createErr } = await supabaseAdmin.storage.createBucket(bucket, {
        public: true,
        fileSizeLimit: 20 * 1024 * 1024,
      });
      if (createErr && !/already exists/i.test(createErr.message)) {
        throw createErr;
      }
    }
    bucketEnsured = true;
  } catch (err) {
    // Non-fatal: bucket may already exist or key may lack bucket-create scope
    console.warn('[Supabase Storage] ensurePublicBucket warning:', err);
  }
}

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  return 'jpg';
}

function sanitizeFileName(name: string, mimeType: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return `image.${extensionFromMime(mimeType)}`;
  if (!/\.(jpe?g|png|webp|gif)$/i.test(cleaned)) {
    return `${cleaned}.${extensionFromMime(mimeType)}`;
  }
  return cleaned;
}

export async function uploadToSupabaseStorage(params: {
  file: File;
  folder: string;
  prefix?: string;
  bucket?: string;
}): Promise<{ url: string; fileId: string; filePath: string; provider: 'supabase' }> {
  const { file, folder, prefix = 'glenn', bucket = DEFAULT_BUCKET } = params;
  await ensurePublicBucket(bucket);

  const mimeType = file.type || 'image/jpeg';
  const safeFolder =
    folder
      .replace(/[^a-zA-Z0-9/_-]/g, '')
      .replace(/^\/+|\/+$/g, '') || 'avatars';
  const safeName = sanitizeFileName(file.name, mimeType);
  const filePath = `${safeFolder}/${prefix}_${Date.now()}_${safeName}`;
  const buffer = Buffer.from(await file.arrayBuffer());

  const { error: uploadError } = await supabaseAdmin.storage
    .from(bucket)
    .upload(filePath, buffer, {
      contentType: mimeType,
      cacheControl: '31536000',
      upsert: true,
    });

  if (uploadError) {
    throw new Error(`Supabase Storage upload failed: ${uploadError.message}`);
  }

  const { data: publicUrlData } = supabaseAdmin.storage
    .from(bucket)
    .getPublicUrl(filePath);

  if (!publicUrlData?.publicUrl) {
    throw new Error('Failed to generate Supabase Storage public URL');
  }

  return {
    url: publicUrlData.publicUrl,
    fileId: filePath,
    filePath: `/${bucket}/${filePath}`,
    provider: 'supabase',
  };
}

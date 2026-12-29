import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'glenn-sparks';
const R2_PUBLIC_BASE_URL = (
  process.env.R2_PUBLIC_BASE_URL ||
  process.env.R2_CUSTOM_DOMAIN ||
  ''
)
  .trim()
  .replace(/\/+$/, '');

// Initialize S3 client for Cloudflare R2
export const r2Client = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

export const r2BucketName = R2_BUCKET_NAME;
export const r2PublicBaseUrl = R2_PUBLIC_BASE_URL;

/**
 * Returns a permanent edge-cached public CDN URL when R2_PUBLIC_BASE_URL
 * (e.g. https://media.glennesports.app) is configured, else null.
 */
export function getR2PublicUrl(key: string): string | null {
  if (!R2_PUBLIC_BASE_URL || !key) return null;
  const cleanKey = key.replace(/^\/+/, '');
  return `${R2_PUBLIC_BASE_URL}/${cleanKey}`;
}

/**
 * Generate a pre-signed PUT URL for uploading video directly to Cloudflare R2.
 * Valid for 15 minutes.
 */
export async function generateR2UploadUrl({
  key,
  contentType,
  contentLength,
}: {
  key: string;
  contentType: string;
  contentLength?: number;
}): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: r2BucketName,
    Key: key,
    ContentType: contentType,
    CacheControl: 'public, max-age=31536000, immutable',
    ...(contentLength ? { ContentLength: contentLength } : {}),
  });

  return getSignedUrl(r2Client, command, { expiresIn: 900 }); // 15 minutes
}

/**
 * Generate a pre-signed GET URL for securely streaming or downloading video from Cloudflare R2.
 * Valid for 6 hours by default.
 */
export async function generateR2PlaybackUrl({
  key,
  expiresIn = 21600, // 6 hours
}: {
  key: string;
  expiresIn?: number;
}): Promise<string> {
  const publicUrl = getR2PublicUrl(key);
  if (publicUrl) return publicUrl;

  const command = new GetObjectCommand({
    Bucket: r2BucketName,
    Key: key,
    ResponseCacheControl: 'public, max-age=31536000, immutable',
  });

  return getSignedUrl(r2Client, command, { expiresIn });
}

/**
 * Delete an object from Cloudflare R2 bucket.
 */
export async function deleteR2Object({ key }: { key: string }): Promise<void> {
  try {
    const command = new DeleteObjectCommand({
      Bucket: r2BucketName,
      Key: key,
    });
    await r2Client.send(command);
  } catch (err) {
    console.error('[R2 Delete Object Error]:', err);
  }
}

/**
 * List objects in Cloudflare R2 bucket with pagination support.
 */
export async function listR2Objects({
  prefix = 'sparks/',
  continuationToken,
  maxKeys = 1000,
}: {
  prefix?: string;
  continuationToken?: string;
  maxKeys?: number;
} = {}) {
  const command = new ListObjectsV2Command({
    Bucket: r2BucketName,
    Prefix: prefix,
    ContinuationToken: continuationToken,
    MaxKeys: maxKeys,
  });
  return await r2Client.send(command);
}


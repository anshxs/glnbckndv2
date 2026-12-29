import { NextRequest } from 'next/server';

import { GET as legacyGetPlayback } from '@/app/api/sparks/playback/route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Versioned v3 playback resolver.
 * Returns permanent Supabase Storage public CDN URLs or R2_PUBLIC_BASE_URL
 * directly (zero SigV4 URL churn) and falls back to signed R2 URLs for
 * legacy uploads when no custom CDN domain is configured.
 */
export async function GET(req: NextRequest) {
  return legacyGetPlayback(req);
}

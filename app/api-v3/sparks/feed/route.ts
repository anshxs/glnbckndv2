import { NextRequest } from 'next/server';

import { GET as legacyGetFeed } from '@/app/api/sparks/feed/route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Versioned v3 Sparks feed route.
 * Serves the personalized feed with direct Supabase Storage / R2 CDN URLs
 * for instant byte-range streaming without rotating query signatures.
 */
export async function GET(req: NextRequest) {
  return legacyGetFeed(req);
}

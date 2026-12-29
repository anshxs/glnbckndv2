import { NextRequest } from 'next/server';

import {
  GET as legacyGetVideos,
  POST as legacyPostVideo,
} from '@/app/api/sparks/videos/route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Versioned v3 Sparks video creation & listing route.
 * Reuses the exact same validation, idempotency, tag extraction, and metrics
 * initialization as v1 while returning direct Supabase/R2 CDN URLs via the
 * updated `resolveVideoPlaybackUrl` helper.
 */
export async function POST(req: NextRequest) {
  return legacyPostVideo(req);
}

export async function GET(req: NextRequest) {
  return legacyGetVideos(req);
}

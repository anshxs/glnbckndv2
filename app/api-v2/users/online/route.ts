import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ONLINE_CACHE_KEY = 'users:online_ids';
const ONLINE_CACHE_TTL_MS = 15_000;

export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  try {
    const ids = await serverCache.getOrSet(
      ONLINE_CACHE_KEY,
      ONLINE_CACHE_TTL_MS,
      async () => {
        const cutoff = new Date(Date.now() - 4 * 60 * 1000).toISOString();
        const { data, error } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id')
          .eq('isonline', true)
          .gte('lastseen', cutoff)
          .limit(500);
        if (error) throw error;
        return (data ?? []).map((r) => r.id).filter(Boolean);
      },
    );

    return NextResponse.json(
      { ok: true, data: ids },
      {
        headers: {
          'Cache-Control': 'private, max-age=10, stale-while-revalidate=20',
        },
      },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Failed to load online users',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

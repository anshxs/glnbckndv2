import { NextResponse } from 'next/server';

import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CONFIG_CACHE_KEY = 'app_config:public';
const CONFIG_CACHE_TTL_MS = 60_000;

export async function GET() {
  try {
    const data = await serverCache.getOrSetStale(
      CONFIG_CACHE_KEY,
      CONFIG_CACHE_TTL_MS,
      10 * 60_000,
      async () => {
        const { data: row, error } = await supabaseAdmin
          .from('app_config')
          .select('*')
          .eq('id', 1)
          .single();
        if (error || !row) throw error || new Error('Missing app_config row');
        const r = row as Record<string, unknown>;
        return {
          maintenance_mode: r.maintenance_mode === true,
          maintenance_message: r.maintenance_message ?? null,
          minimum_version: r.minimum_version ?? '1.0.0',
          download_url: r.download_url ?? null,
          feature_flags:
            r.feature_flags && typeof r.feature_flags === 'object'
              ? r.feature_flags
              : {},
        };
      },
    );

    return NextResponse.json(
      { ok: true, data },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Failed to load app config',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

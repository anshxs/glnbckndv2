import { NextResponse } from 'next/server';

import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CONFIG_CACHE_KEY = 'app_config:public';
const CONFIG_CACHE_TTL_MS = 60_000;

export async function GET() {
  try {
    const data = await serverCache.getOrSet(
      CONFIG_CACHE_KEY,
      CONFIG_CACHE_TTL_MS,
      async () => {
        const { data: row, error } = await supabaseAdmin
          .from('app_config')
          .select(
            'maintenance_mode, maintenance_message, minimum_version, download_url',
          )
          .eq('id', 1)
          .single();
        if (error) throw error;
        return row;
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

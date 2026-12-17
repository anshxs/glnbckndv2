import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';
import { serverCache } from '@/lib/server-cache';

const CALENDAR_CACHE_KEY = 'api-v2:calendar_tournaments';
const CALENDAR_CACHE_TTL_MS = 30_000; // 30 seconds

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const tournaments = await serverCache.getOrSet(
    CALENDAR_CACHE_KEY,
    CALENDAR_CACHE_TTL_MS,
    async () => {
      const { data, error } = await supabaseAdmin
        .from('calendar_tournaments')
        .select('*')
        .eq('is_active', true)
        .order('start_time', { ascending: true });

      if (error) {
        throw error;
      }
      return data ?? [];
    },
  ).catch((error) => {
    console.error('[api-v2/tournaments/calendar] GET failed:', error);
    return null;
  });

  if (tournaments === null) {
    return NextResponse.json(
      { error: 'Failed to load calendar tournaments' },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: {
      tournaments,
    },
  });
}

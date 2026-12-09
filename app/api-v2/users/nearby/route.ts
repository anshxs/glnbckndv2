import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const latMin = Number(searchParams.get('latMin'));
  const latMax = Number(searchParams.get('latMax'));
  const lngMin = Number(searchParams.get('lngMin'));
  const lngMax = Number(searchParams.get('lngMax'));
  const rawLimit = Number(searchParams.get('limit') ?? '200');
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
    : 200;

  if (
    !Number.isFinite(latMin) ||
    !Number.isFinite(latMax) ||
    !Number.isFinite(lngMin) ||
    !Number.isFinite(lngMax)
  ) {
    return NextResponse.json(
      { error: 'latMin, latMax, lngMin, lngMax are required' },
      { status: 400 },
    );
  }

  const { data, error } = await supabaseAdmin
    .from('sensitive_userdata')
    .select(
      'id, username, avatarurl, location_lat, location_lng, location_updated_at, location_sharing_enabled',
    )
    .eq('location_sharing_enabled', true)
    .gte('location_lat', latMin)
    .lte('location_lat', latMax)
    .gte('location_lng', lngMin)
    .lte('location_lng', lngMax)
    .not('location_lat', 'is', null)
    .not('location_lng', 'is', null)
    .limit(limit);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load nearby users', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}

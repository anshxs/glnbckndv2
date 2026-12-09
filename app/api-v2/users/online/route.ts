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

  const cutoff = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('id')
    .eq('isonline', true)
    .gte('lastseen', cutoff);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load online users', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: (data ?? []).map((r) => r.id).filter(Boolean),
  });
}

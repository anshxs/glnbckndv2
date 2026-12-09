import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id } = await context.params;
  const userId = id?.trim();
  if (!userId) {
    return NextResponse.json({ error: 'Missing user id' }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('isonline, lastseen')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load presence', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}

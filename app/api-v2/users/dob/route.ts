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

  const { data, error } = await supabaseAdmin
    .from('user_dob')
    .select('date_of_birth')
    .eq('user_id', auth.user.id)
    .maybeSingle();

  if (error) {
    console.error('[api-v2/users/dob] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load date of birth', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: {
      date_of_birth: data?.date_of_birth ?? null,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  let body: { date_of_birth?: unknown } = {};
  try {
    body = (await request.json()) as { date_of_birth?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const dob = typeof body.date_of_birth === 'string'
    ? body.date_of_birth.trim()
    : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    return NextResponse.json(
      { error: 'Invalid date_of_birth format (expected YYYY-MM-DD)' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin.from('user_dob').upsert(
    {
      user_id: auth.user.id,
      date_of_birth: dob,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );

  if (error) {
    console.error('[api-v2/users/dob] POST failed:', error);
    return NextResponse.json(
      { error: 'Failed to save date of birth', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: {
      date_of_birth: dob,
    },
  });
}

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
    .from('sensitive_userdata')
    .select(
      '*, primary_game:games!sensitive_userdata_primary_game_id_fkey(id, name, slug, icon_url)',
    )
    .eq('id', auth.user.id)
    .maybeSingle();

  if (error) {
    console.error('[api-v2/users/me] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load user profile', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}

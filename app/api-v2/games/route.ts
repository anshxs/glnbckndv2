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
  const mode = searchParams.get('mode')?.trim() || 'games';

  if (mode === 'my_profiles') {
    const { data, error } = await supabaseAdmin
      .from('user_game_profiles')
      .select('game_id, player_uid, player_name')
      .eq('user_id', auth.user.id);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load user game profiles', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  const { data, error } = await supabaseAdmin
    .from('games')
    .select('id, slug, name, icon_url')
    .eq('is_active', true)
    .order('priority', { ascending: true })
    .order('name', { ascending: true });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load games', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}

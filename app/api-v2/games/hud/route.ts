import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api-v2/games/hud
 * Saves, updates, or clears the authenticated user's HUD code & finger layout
 * for one of their linked game profiles.
 */
export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    gameId?: string;
    hudCode?: string | null;
    hudLayout?: string | null;
  }>(request);

  const gameId = body.gameId?.trim() ?? '';
  if (!gameId) {
    return NextResponse.json({ error: 'gameId is required' }, { status: 400 });
  }

  const rawCode =
    typeof body.hudCode === 'string' ? body.hudCode.trim().slice(0, 120) : '';
  const rawLayout =
    typeof body.hudLayout === 'string'
      ? body.hudLayout.trim().slice(0, 32)
      : '';

  const hudCode = rawCode.length > 0 ? rawCode : null;
  const hudLayout = hudCode && rawLayout.length > 0 ? rawLayout : null;

  const { data: existing, error: existingErr } = await supabaseAdmin
    .from('user_game_profiles')
    .select('game_id')
    .eq('user_id', userId)
    .eq('game_id', gameId)
    .maybeSingle();

  if (existingErr) {
    return NextResponse.json(
      { error: 'Failed to check game profile', message: existingErr.message },
      { status: 500 },
    );
  }

  if (!existing) {
    return NextResponse.json(
      { error: 'Please link this game in Edit Profile first.' },
      { status: 404 },
    );
  }

  const { data, error } = await supabaseAdmin
    .from('user_game_profiles')
    .update({
      hud_code: hudCode,
      hud_layout: hudLayout,
    })
    .eq('user_id', userId)
    .eq('game_id', gameId)
    .select(
      'game_id, player_uid, player_name, hud_code, hud_layout, game:games(id, name, slug, icon_url)',
    )
    .single();

  if (error) {
    return NextResponse.json(
      {
        error: 'Failed to save HUD code',
        message: error.message,
      },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

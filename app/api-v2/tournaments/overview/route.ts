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

  const [scrimsRes, profileRes] = await Promise.all([
    supabaseAdmin
      .from('scrims')
      .select(
        'id, name, image_url, link_url, priority_order, verified_badge, is_active, created_at, updated_at',
      )
      .eq('is_active', true)
      .order('priority_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'primary_game:games!sensitive_userdata_primary_game_id_fkey(slug)',
      )
      .eq('id', auth.user.id)
      .maybeSingle(),
  ]);

  if (scrimsRes.error) {
    console.error('[api-v2/tournaments/overview] scrims GET failed:', scrimsRes.error);
    return NextResponse.json(
      { error: 'Failed to load scrims', message: scrimsRes.error.message },
      { status: 500 },
    );
  }

  const primaryGame = (profileRes.data as { primary_game?: { slug?: string } | null } | null)
    ?.primary_game;

  return NextResponse.json({
    ok: true,
    data: {
      scrims: scrimsRes.data ?? [],
      primaryGameSlug: primaryGame?.slug ?? null,
    },
  });
}

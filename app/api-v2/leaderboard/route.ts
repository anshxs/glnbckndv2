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

  const currentUserId = auth.user.id;
  const nowMs = Date.now();
  const selectCols =
    'id, username, name, avatarurl, rank, is_bluetick, is_redtick, isonline, lastseen, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)';

  const { data: rawUsers, error } = await supabaseAdmin
    .from('sensitive_userdata')
    .select(selectCols)
    .neq('username', 'glenn')
    .order('rank', { ascending: true, nullsFirst: false })
    .limit(100);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load leaderboard', message: error.message },
      { status: 500 },
    );
  }

  const withPresence = (row: Record<string, unknown>): Record<string, unknown> => {
    const lastSeenRaw = row.lastseen ? String(row.lastseen) : '';
    const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : NaN;
    const ageMinutes = Number.isFinite(lastSeenMs)
      ? Math.max(0, (nowMs - lastSeenMs) / 60_000)
      : Infinity;
    return {
      ...row,
      is_currently_online: row.isonline === true && ageMinutes < 4,
    };
  };

  const users = (rawUsers ?? [])
    .filter((u) => String(u.username ?? '').trim().toLowerCase() !== 'glenn')
    .map((u) => withPresence(u as Record<string, unknown>));

  let currentUserData: Record<string, unknown> | null = null;
  let currentUserPosition: number | null = null;

  const idx = users.findIndex((u) => String(u.id) === currentUserId);
  if (idx !== -1) {
    currentUserData = users[idx];
    currentUserPosition = idx + 1;
  } else {
    const { data: userData } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(selectCols)
      .eq('id', currentUserId)
      .neq('username', 'glenn')
      .maybeSingle();

    if (userData) {
      currentUserData = withPresence(userData as Record<string, unknown>);
      if (typeof userData.rank === 'number' && userData.rank > 0) {
        const { count } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id', { count: 'exact', head: true })
          .neq('username', 'glenn')
          .lt('rank', userData.rank);
        currentUserPosition = (count ?? 0) + 1;
      }
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      users,
      currentUserData,
      currentUserPosition,
    },
  });
}

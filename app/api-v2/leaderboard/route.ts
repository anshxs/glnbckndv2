import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RankedUser = Record<string, unknown> & {
  id: string;
  username?: string | null;
  isonline?: boolean | null;
  lastseen?: string | null;
  bio?: string | null;
  ffuid?: string | null;
  avatarurl?: string | null;
  squad?: unknown;
  activity_score: number;
  rank: number;
  is_currently_online: boolean;
};

let cachedRanking: {
  at: number;
  users: RankedUser[];
} | null = null;

const CACHE_TTL_MS = 60_000;

function countByUser(rows: Array<{ user_id?: unknown }> | null | undefined) {
  const counts = new Map<string, number>();
  for (const row of rows ?? []) {
    const uid = row?.user_id ? String(row.user_id) : '';
    if (!uid) continue;
    counts.set(uid, (counts.get(uid) ?? 0) + 1);
  }
  return counts;
}

function computeActivityScore(
  user: Record<string, unknown>,
  nowMs: number,
  postsCount: number,
  worldChatCount: number,
  strategiesCount: number,
  teamCount: number,
): { score: number; isCurrentlyOnline: boolean } {
  let score = 0;

  const lastSeenRaw = user.lastseen ? String(user.lastseen) : '';
  const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : NaN;
  const ageMinutes = Number.isFinite(lastSeenMs)
    ? Math.max(0, (nowMs - lastSeenMs) / 60_000)
    : Infinity;

  const isCurrentlyOnline = user.isonline === true && ageMinutes < 4;

  // Presence & recency score (rewards consistently active / online players)
  if (isCurrentlyOnline) score += 120;
  else if (ageMinutes <= 60) score += 85;
  else if (ageMinutes <= 60 * 6) score += 60;
  else if (ageMinutes <= 60 * 24) score += 40;
  else if (ageMinutes <= 60 * 24 * 3) score += 20;
  else if (ageMinutes <= 60 * 24 * 7) score += 10;

  // Feature engagement contributions (capped per feature so spam can't dominate)
  score += Math.min(postsCount, 40) * 18;
  score += Math.min(worldChatCount, 80) * 4;
  score += Math.min(strategiesCount, 20) * 25;
  score += Math.min(teamCount, 5) * 40;

  // Profile setup / completeness
  if (typeof user.avatarurl === 'string' && user.avatarurl.trim()) score += 15;
  if (typeof user.bio === 'string' && user.bio.trim()) score += 15;
  if (typeof user.ffuid === 'string' && user.ffuid.trim()) score += 20;
  if (
    user.squad &&
    ((Array.isArray(user.squad) && user.squad.length > 0) ||
      (typeof user.squad === 'object' && Object.keys(user.squad as object).length > 0))
  ) {
    score += 25;
  }

  return { score, isCurrentlyOnline };
}

async function loadRankedUsers(): Promise<RankedUser[]> {
  const nowMs = Date.now();
  if (cachedRanking && nowMs - cachedRanking.at < CACHE_TTL_MS) {
    return cachedRanking.users;
  }

  const selectCols =
    'id, username, name, avatarurl, rank, is_bluetick, is_redtick, isonline, lastseen, bio, ffuid, squad, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)';

  const thirtyDaysAgoIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [usersRes, postsRes, worldChatRes, strategiesRes, teamsRes] =
    await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(selectCols)
        .neq('username', 'glenn')
        .order('lastseen', { ascending: false, nullsFirst: false })
        .limit(300),
      supabaseAdmin
        .from('community_messages')
        .select('user_id')
        .gte('created_at', thirtyDaysAgoIso)
        .limit(2000),
      supabaseAdmin
        .from('world_chat_messages')
        .select('user_id')
        .gte('created_at', thirtyDaysAgoIso)
        .limit(2500),
      supabaseAdmin
        .from('user_map_strategies')
        .select('user_id')
        .limit(1500),
      supabaseAdmin
        .from('finder_team_members')
        .select('user_id')
        .limit(1500),
    ]);

  if (usersRes.error) {
    throw new Error(usersRes.error.message);
  }

  const postsByUser = countByUser(postsRes.data);
  const worldChatByUser = countByUser(worldChatRes.data);
  const strategiesByUser = countByUser(strategiesRes.data);
  const teamsByUser = countByUser(teamsRes.data);

  const ranked = (usersRes.data ?? [])
    .filter((u) => String(u.username ?? '').trim().toLowerCase() !== 'glenn')
    .map((u) => {
      const uid = String(u.id);
      const { score, isCurrentlyOnline } = computeActivityScore(
        u as Record<string, unknown>,
        nowMs,
        postsByUser.get(uid) ?? 0,
        worldChatByUser.get(uid) ?? 0,
        strategiesByUser.get(uid) ?? 0,
        teamsByUser.get(uid) ?? 0,
      );
      return {
        ...(u as Record<string, unknown>),
        id: uid,
        activity_score: score,
        is_currently_online: isCurrentlyOnline,
        rank: 0,
      } as RankedUser;
    })
    .sort((a, b) => {
      if (b.activity_score !== a.activity_score) {
        return b.activity_score - a.activity_score;
      }
      const aSeen = a.lastseen ? Date.parse(String(a.lastseen)) : 0;
      const bSeen = b.lastseen ? Date.parse(String(b.lastseen)) : 0;
      return bSeen - aSeen;
    })
    .slice(0, 100)
    .map((u, idx) => ({
      ...u,
      rank: idx + 1,
    }));

  cachedRanking = { at: nowMs, users: ranked };
  return ranked;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const currentUserId = auth.user.id;

  let users: RankedUser[];
  try {
    users = await loadRankedUsers();
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Failed to load leaderboard',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }

  let currentUserData: Record<string, unknown> | null = null;
  let currentUserPosition: number | null = null;

  const idx = users.findIndex((u) => u.id === currentUserId);
  if (idx !== -1) {
    currentUserData = users[idx];
    currentUserPosition = idx + 1;
  } else {
    const { data: userData } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'id, username, name, avatarurl, rank, is_bluetick, is_redtick, isonline, lastseen, bio, ffuid, squad, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
      )
      .eq('id', currentUserId)
      .neq('username', 'glenn')
      .maybeSingle();

    if (userData) {
      const { score, isCurrentlyOnline } = computeActivityScore(
        userData as Record<string, unknown>,
        Date.now(),
        0,
        0,
        0,
        0,
      );
      currentUserData = {
        ...(userData as Record<string, unknown>),
        activity_score: score,
        is_currently_online: isCurrentlyOnline,
      };
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      users,
      currentUserData,
      currentUserPosition,
      rankingBasis: 'activity',
    },
  });
}

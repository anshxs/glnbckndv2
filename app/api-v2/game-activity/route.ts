import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STREAK_MIN_SECONDS = 15 * 60;
const BADGE_MILESTONES = [7, 30, 60, 100];

interface GameBreakdownEntry {
  gameName: string;
  gameIconUrl?: string | null;
  seconds: number;
}

function toDateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(dateKey: string, delta: number): string {
  const dt = new Date(`${dateKey}T00:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return toDateKey(dt);
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const todayKey =
    searchParams.get('today')?.trim().slice(0, 10) || toDateKey(new Date());

  const [{ data: rows, error }, { data: gamesRows }] = await Promise.all([
    supabaseAdmin
      .from('game_activity_daily')
      .select(
        'activity_date, total_seconds, session_count, longest_session_seconds, games_breakdown',
      )
      .eq('user_id', auth.user.id)
      .order('activity_date', { ascending: false })
      .limit(365),
    supabaseAdmin
      .from('games')
      .select('id, slug, name, icon_url, is_active, priority')
      .eq('is_active', true)
      .order('priority', { ascending: false }),
  ]);

  const gamesList = gamesRows ?? [];
  const gameIconByKey = new Map<string, string>();
  for (const g of gamesList) {
    const icon = g.icon_url ? String(g.icon_url) : '';
    if (!icon) continue;
    if (g.id) gameIconByKey.set(String(g.id), icon);
    if (g.slug) gameIconByKey.set(String(g.slug).toLowerCase(), icon);
    if (g.name) gameIconByKey.set(String(g.name).toLowerCase(), icon);
  }

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load game activity', message: error.message },
      { status: 500 },
    );
  }

  const days = rows ?? [];
  const dailySeconds = new Map<string, number>();
  const dailyGames = new Map<
    string,
    Array<{ gameId: string; gameName: string; seconds: number }>
  >();
  const gameTotals = new Map<
    string,
    { gameId: string; gameName: string; gameIconUrl: string | null; seconds: number }
  >();

  let todaySeconds = 0;
  let todaySessions = 0;
  let totalSeconds = 0;
  let totalSessions = 0;
  let longestSessionSeconds = 0;

  for (const row of days) {
    const dateKey = String(row.activity_date ?? '').slice(0, 10);
    if (!dateKey) continue;
    const dur = Math.max(0, Number(row.total_seconds ?? 0));
    const sessCount = Math.max(0, Number(row.session_count ?? 0));
    const longest = Math.max(0, Number(row.longest_session_seconds ?? 0));

    dailySeconds.set(dateKey, dur);
    totalSeconds += dur;
    totalSessions += sessCount;
    if (longest > longestSessionSeconds) longestSessionSeconds = longest;

    if (dateKey === todayKey) {
      todaySeconds = dur;
      todaySessions = sessCount;
    }

    const breakdown =
      row.games_breakdown && typeof row.games_breakdown === 'object'
        ? (row.games_breakdown as Record<string, GameBreakdownEntry>)
        : {};
    const dayGameList: Array<{ gameId: string; gameName: string; seconds: number }> = [];
    for (const [gId, info] of Object.entries(breakdown)) {
      const gSec = Math.max(0, Number(info?.seconds ?? 0));
      const gName = String(info?.gameName ?? 'Game');
      if (gSec > 0) {
        dayGameList.push({ gameId: gId, gameName: gName, seconds: gSec });
      }
      const gIcon =
        (info?.gameIconUrl ? String(info.gameIconUrl) : null) ??
        gameIconByKey.get(gId) ??
        gameIconByKey.get(gId.toLowerCase()) ??
        gameIconByKey.get(gName.toLowerCase()) ??
        null;
      const prev = gameTotals.get(gId);
      if (prev) {
        prev.seconds += gSec;
        if (!prev.gameIconUrl && gIcon) prev.gameIconUrl = gIcon;
      } else {
        gameTotals.set(gId, {
          gameId: gId,
          gameName: gName,
          gameIconUrl: gIcon,
          seconds: gSec,
        });
      }
    }
    dayGameList.sort((a, b) => b.seconds - a.seconds);
    dailyGames.set(dateKey, dayGameList);
  }

  // Current week Mon..Sun relative to todayKey
  const todayDt = new Date(`${todayKey}T00:00:00.000Z`);
  const utcDay = todayDt.getUTCDay();
  const diffToMon = utcDay === 0 ? -6 : 1 - utcDay;
  const mondayKey = addDays(todayKey, diffToMon);
  const weeklyDays: Array<{
    date: string;
    label: string;
    seconds: number;
    games: Array<{ gameId: string; gameName: string; seconds: number }>;
  }> = [];
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  let weeklySeconds = 0;
  for (let i = 0; i < 7; i++) {
    const dKey = addDays(mondayKey, i);
    const sec = dailySeconds.get(dKey) ?? 0;
    weeklySeconds += sec;
    weeklyDays.push({
      date: dKey,
      label: labels[i],
      seconds: sec,
      games: dailyGames.get(dKey) ?? [],
    });
  }

  // Streaks (>= 15 mins per day)
  const qualifiedDays = Array.from(dailySeconds.entries())
    .filter(([, sec]) => sec >= STREAK_MIN_SECONDS)
    .map(([d]) => d)
    .sort();

  let longestStreak = 0;
  let run = 0;
  let prevDay: string | null = null;
  for (const d of qualifiedDays) {
    if (prevDay && addDays(prevDay, 1) === d) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longestStreak) longestStreak = run;
    prevDay = d;
  }

  const qualifiedSet = new Set(qualifiedDays);
  let currentStreak = 0;
  let cursor = qualifiedSet.has(todayKey)
    ? todayKey
    : qualifiedSet.has(addDays(todayKey, -1))
      ? addDays(todayKey, -1)
      : '';
  while (cursor && qualifiedSet.has(cursor)) {
    currentStreak += 1;
    cursor = addDays(cursor, -1);
  }

  const unlockedBadges = BADGE_MILESTONES.filter(
    (m) => longestStreak >= m || currentStreak >= m,
  );

  let mostPlayedGame: {
    gameId: string;
    gameName: string;
    gameIconUrl: string | null;
    seconds: number;
  } | null = null;
  for (const g of gameTotals.values()) {
    if (!mostPlayedGame || g.seconds > mostPlayedGame.seconds) {
      mostPlayedGame = g;
    }
  }

  const monthPrefix = todayKey.slice(0, 7);
  const monthlyCalendar: Record<string, number> = {};
  for (const [d, sec] of dailySeconds.entries()) {
    if (d.startsWith(monthPrefix)) {
      monthlyCalendar[d] = sec;
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      todaySeconds,
      todaySessions,
      weeklySeconds,
      totalSeconds,
      totalSessions,
      avgSessionSeconds:
        totalSessions > 0 ? Math.round(totalSeconds / totalSessions) : 0,
      longestSessionSeconds,
      currentStreak,
      longestStreak,
      streakMinSeconds: STREAK_MIN_SECONDS,
      unlockedBadges,
      mostPlayedGame,
      weeklyDays,
      monthlyCalendar,
      games: gamesList,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    summaries?: Array<{
      activityDate?: string;
      totalSeconds?: number;
      sessionCount?: number;
      longestSessionSeconds?: number;
      gamesBreakdown?: Record<string, GameBreakdownEntry>;
    }>;
    gameId?: string;
    gameName?: string;
    gameIconUrl?: string;
    durationSeconds?: number;
    activityDate?: string;
  }>(request);

  if (body.action === 'sync_daily' && Array.isArray(body.summaries)) {
    const nowIso = new Date().toISOString();
    const upserts = body.summaries
      .map((s) => {
        const dateKey = String(s.activityDate ?? '').trim().slice(0, 10);
        if (!dateKey) return null;
        return {
          user_id: auth.user.id,
          activity_date: dateKey,
          total_seconds: Math.min(Math.max(0, Math.round(Number(s.totalSeconds ?? 0))), 86400),
          session_count: Math.max(0, Math.round(Number(s.sessionCount ?? 0))),
          longest_session_seconds: Math.min(
            Math.max(0, Math.round(Number(s.longestSessionSeconds ?? 0))),
            86400,
          ),
          games_breakdown: s.gamesBreakdown ?? {},
          updated_at: nowIso,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    if (upserts.length > 0) {
      const { error } = await supabaseAdmin
        .from('game_activity_daily')
        .upsert(upserts, { onConflict: 'user_id,activity_date' });
      if (error) {
        return NextResponse.json(
          { error: 'Failed to sync daily summaries', message: error.message },
          { status: 500 },
        );
      }
    }
    return NextResponse.json({ ok: true });
  }

  // Incremental log (manual / train / casual) -> merge into that day's summary row
  const durationSeconds = Math.round(Number(body.durationSeconds ?? 0));
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return NextResponse.json(
      { error: 'durationSeconds must be > 0' },
      { status: 400 },
    );
  }

  const activityDate =
    body.activityDate?.trim().slice(0, 10) || toDateKey(new Date());
  const gameId = String(body.gameId ?? 'other').trim() || 'other';
  const gameName = String(body.gameName ?? 'Game').trim() || 'Game';
  const gameIconUrl = body.gameIconUrl?.trim() || null;

  const { data: existing } = await supabaseAdmin
    .from('game_activity_daily')
    .select(
      'total_seconds, session_count, longest_session_seconds, games_breakdown',
    )
    .eq('user_id', auth.user.id)
    .eq('activity_date', activityDate)
    .maybeSingle();

  const prevBreakdown =
    existing?.games_breakdown && typeof existing.games_breakdown === 'object'
      ? ({ ...existing.games_breakdown } as Record<string, GameBreakdownEntry>)
      : {};
  const prevGame = prevBreakdown[gameId];
  prevBreakdown[gameId] = {
    gameName,
    gameIconUrl: gameIconUrl ?? prevGame?.gameIconUrl ?? null,
    seconds: Math.max(0, Number(prevGame?.seconds ?? 0)) + durationSeconds,
  };

  const { error } = await supabaseAdmin.from('game_activity_daily').upsert(
    {
      user_id: auth.user.id,
      activity_date: activityDate,
      total_seconds: Math.min(
        86400,
        Math.max(0, Number(existing?.total_seconds ?? 0)) + durationSeconds,
      ),
      session_count: Math.max(0, Number(existing?.session_count ?? 0)) + 1,
      longest_session_seconds: Math.max(
        Math.max(0, Number(existing?.longest_session_seconds ?? 0)),
        durationSeconds,
      ),
      games_breakdown: prevBreakdown,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,activity_date' },
  );

  if (error) {
    return NextResponse.json(
      { error: 'Failed to update daily summary', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}

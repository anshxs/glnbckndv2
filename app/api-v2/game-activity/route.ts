import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STREAK_MIN_SECONDS = 15 * 60; // 15 minutes per day to maintain streak
const BADGE_MILESTONES = [7, 30, 60, 100];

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

  const { data: rows, error } = await supabaseAdmin
    .from('game_activity_sessions')
    .select(
      'id, game_id, game_name, game_icon_url, source, duration_seconds, started_at, ended_at, activity_date',
    )
    .eq('user_id', auth.user.id)
    .order('ended_at', { ascending: false })
    .limit(1000);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load game activity', message: error.message },
      { status: 500 },
    );
  }

  const sessions = rows ?? [];
  const dailySeconds = new Map<string, number>();
  const gameTotals = new Map<
    string,
    { gameId: string; gameName: string; gameIconUrl: string | null; seconds: number }
  >();

  let todaySeconds = 0;
  let todaySessions = 0;
  let totalSeconds = 0;
  let longestSessionSeconds = 0;

  for (const s of sessions) {
    const dur = Math.max(0, Number(s.duration_seconds ?? 0));
    const dateKey = String(s.activity_date ?? '').slice(0, 10);
    if (!dateKey) continue;

    totalSeconds += dur;
    if (dur > longestSessionSeconds) longestSessionSeconds = dur;
    dailySeconds.set(dateKey, (dailySeconds.get(dateKey) ?? 0) + dur);

    if (dateKey === todayKey) {
      todaySeconds += dur;
      todaySessions += 1;
    }

    const gId = String(s.game_id ?? 'other');
    const gName = String(s.game_name ?? 'Game');
    const gIcon = s.game_icon_url ? String(s.game_icon_url) : null;
    const prev = gameTotals.get(gId);
    if (prev) {
      prev.seconds += dur;
    } else {
      gameTotals.set(gId, {
        gameId: gId,
        gameName: gName,
        gameIconUrl: gIcon,
        seconds: dur,
      });
    }
  }

  // Current week Mon..Sun relative to todayKey
  const todayDt = new Date(`${todayKey}T00:00:00.000Z`);
  const utcDay = todayDt.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = utcDay === 0 ? -6 : 1 - utcDay;
  const mondayKey = addDays(todayKey, diffToMon);
  const weeklyDays: Array<{ date: string; label: string; seconds: number }> = [];
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  let weeklySeconds = 0;
  for (let i = 0; i < 7; i++) {
    const dKey = addDays(mondayKey, i);
    const sec = dailySeconds.get(dKey) ?? 0;
    weeklySeconds += sec;
    weeklyDays.push({ date: dKey, label: labels[i], seconds: sec });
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

  // Monthly calendar for todayKey's month
  const monthPrefix = todayKey.slice(0, 7); // YYYY-MM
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
      totalSessions: sessions.length,
      avgSessionSeconds:
        sessions.length > 0 ? Math.round(totalSeconds / sessions.length) : 0,
      longestSessionSeconds,
      currentStreak,
      longestStreak,
      streakMinSeconds: STREAK_MIN_SECONDS,
      unlockedBadges,
      mostPlayedGame,
      weeklyDays,
      monthlyCalendar,
      recentSessions: sessions.slice(0, 15),
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    gameId?: string;
    gameName?: string;
    gameIconUrl?: string;
    source?: string;
    durationSeconds?: number;
    startedAt?: string;
    endedAt?: string;
    activityDate?: string;
  }>(request);

  const durationSeconds = Math.round(Number(body.durationSeconds ?? 0));
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return NextResponse.json(
      { error: 'durationSeconds must be > 0' },
      { status: 400 },
    );
  }

  const endedAt = body.endedAt ? new Date(body.endedAt) : new Date();
  const startedAt = body.startedAt
    ? new Date(body.startedAt)
    : new Date(endedAt.getTime() - durationSeconds * 1000);
  const activityDate =
    body.activityDate?.trim().slice(0, 10) || toDateKey(endedAt);

  const { error } = await supabaseAdmin.from('game_activity_sessions').insert({
    user_id: auth.user.id,
    game_id: String(body.gameId ?? 'other').trim() || 'other',
    game_name: String(body.gameName ?? 'Game').trim() || 'Game',
    game_icon_url: body.gameIconUrl?.trim() || null,
    source: String(body.source ?? 'casual').trim() || 'casual',
    duration_seconds: Math.min(durationSeconds, 86400),
    started_at: startedAt.toISOString(),
    ended_at: endedAt.toISOString(),
    activity_date: activityDate,
  });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to log game activity', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}

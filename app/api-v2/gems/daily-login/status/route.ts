import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function indiaTodayDate(): Date {
  const nowUtc = new Date();
  const istMs = nowUtc.getTime() + (5 * 60 + 30) * 60 * 1000;
  const ist = new Date(istMs);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

function dateKey(date: Date): string {
  const y = date.getUTCFullYear().toString().padStart(4, '0');
  const m = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = date.getUTCDate().toString().padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shortWeekdayLabel(date: Date): string {
  const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return labels[date.getUTCDay()] ?? '';
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const today = indiaTodayDate();
  const isoWeekday = today.getUTCDay() === 0 ? 7 : today.getUTCDay();
  const weekStart = new Date(today.getTime() - (isoWeekday - 1) * 86400000);
  const oldestStreakDate = new Date(today.getTime() - 366 * 86400000);

  const [walletRes, checkinRes] = await Promise.all([
    supabaseAdmin
      .from('wallets')
      .select('balance')
      .eq('user_id', auth.user.id)
      .maybeSingle(),
    supabaseAdmin
      .from('user_gem_checkins')
      .select('checkin_date')
      .eq('user_id', auth.user.id)
      .gte('checkin_date', dateKey(oldestStreakDate))
      .order('checkin_date', { ascending: false }),
  ]);

  if (walletRes.error || checkinRes.error) {
    const err = walletRes.error ?? checkinRes.error;
    console.error('[api-v2/gems/daily-login/status] GET failed:', err);
    return NextResponse.json(
      { error: 'Failed to load daily login status', message: err?.message },
      { status: 500 },
    );
  }

  const checkedDates = new Set(
    (checkinRes.data ?? [])
      .map((row) => row.checkin_date?.toString())
      .filter((v): v is string => Boolean(v)),
  );

  const todayKey = dateKey(today);
  const todayCheckedIn = checkedDates.has(todayKey);
  const streakAnchor = todayCheckedIn
    ? today
    : new Date(today.getTime() - 86400000);

  let currentStreak = 0;
  for (let offset = 0; offset <= 365; offset++) {
    const key = dateKey(new Date(streakAnchor.getTime() - offset * 86400000));
    if (!checkedDates.has(key)) break;
    currentStreak++;
  }

  const weekDays = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(weekStart.getTime() + index * 86400000);
    const key = dateKey(date);
    return {
      date: key,
      short_label: shortWeekdayLabel(date),
      day_number: date.getUTCDate(),
      checked_in: checkedDates.has(key),
      is_today: key === todayKey,
      is_sunday: date.getUTCDay() === 0,
    };
  });

  return NextResponse.json({
    ok: true,
    data: {
      gems_balance: Number(walletRes.data?.balance ?? 0),
      daily_reward: 5,
      today: todayKey,
      week_start: dateKey(weekStart),
      current_streak: currentStreak,
      today_checked_in: todayCheckedIn,
      is_sunday: today.getUTCDay() === 0,
      sunday_spin_available: false,
      sunday_spin_claimed: false,
      sunday_spin_reward: null,
      claimed_now: false,
      spun_now: false,
      awarded_gems: 0,
      message: null,
      week_days: weekDays,
    },
  });
}

import { NextRequest, NextResponse } from 'next/server';

import {
  guardApiV2Request,
  readJsonBody,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { supabaseAdmin } from '@/lib/supabase';
import {
  TIER_SCRIM_TOP1_GEMS,
  ensureTop1GemsAwardedForScrim,
  fetchTeamTiersMap,
  getUserPlayedGameIds,
  getUserTeamIds,
  isTierEligible,
  tierLabel,
} from '@/lib/tier-scrims';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function isUserRegisteredForScrim(
  scrimId: string,
  userId: string,
): Promise<{ registered: boolean; teamIds: string[] }> {
  const myTeamIds = await getUserTeamIds(userId);
  if (myTeamIds.length === 0) return { registered: false, teamIds: [] };
  const { data } = await supabaseAdmin
    .from('tier_scrim_registrations')
    .select('team_id')
    .eq('scrim_id', scrimId)
    .eq('status', 'registered')
    .in('team_id', myTeamIds);
  const regIds = (data ?? []).map((r) => String(r.team_id));
  return { registered: regIds.length > 0, teamIds: regIds };
}

async function findActiveScrimConflictForTeams(
  teamIds: string[],
  excludeScrimId: string,
): Promise<{
  teamId: string;
  teamName: string;
  scrimId: string;
  scrimTitle: string;
} | null> {
  if (teamIds.length === 0) return null;
  const { data, error } = await supabaseAdmin
    .from('tier_scrim_registrations')
    .select(
      'team_id, team_name_snapshot, scrim_id, scrim:tier_scrims(id, title, status, scheduled_at, finalized_at)',
    )
    .in('team_id', teamIds)
    .eq('status', 'registered')
    .neq('scrim_id', excludeScrimId);

  if (error || !data) return null;

  const nowMs = Date.now();
  for (const row of data as Array<Record<string, unknown>>) {
    const sc = row.scrim as Record<string, unknown> | null;
    if (!sc) continue;
    const status = String(sc.status ?? '').toLowerCase();
    if (status !== 'upcoming' || sc.finalized_at != null) continue;
    const matchStartMs = sc.scheduled_at
      ? Date.parse(String(sc.scheduled_at))
      : NaN;
    // Allow joining another scrim once this scrim's matches have already started.
    const hasStarted = Number.isFinite(matchStartMs) && nowMs >= matchStartMs;
    if (!hasStarted) {
      return {
        teamId: String(row.team_id),
        teamName: String(row.team_name_snapshot ?? 'One of your teams'),
        scrimId: String(row.scrim_id),
        scrimTitle: String(sc.title ?? 'another scrim'),
      };
    }
  }
  return null;
}

export async function GET(request: NextRequest) {
  const auth = await guardApiV2Request(request);
  if (auth.response) return auth.response;
  const userId = auth.user.id;

  const { searchParams } = new URL(request.url);
  const mode = (searchParams.get('mode') || 'list').trim().toLowerCase();

  try {
    // ── Lightweight batch tier lookup for Team Builder / Profile cards ──
    if (mode === 'team_tiers') {
      const rawIds = (searchParams.get('teamIds') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 50);
      const tiersMap = await fetchTeamTiersMap(rawIds);
      const out: Record<string, unknown[]> = {};
      tiersMap.forEach((value, key) => {
        out[key] = value;
      });
      return NextResponse.json({ ok: true, data: out });
    }

    // ── Isolated scrim chat ──
    if (mode === 'chat') {
      const scrimId = (searchParams.get('scrimId') || '').trim();
      if (!scrimId) {
        return NextResponse.json({ error: 'scrimId is required' }, { status: 400 });
      }
      const { data: scrim } = await supabaseAdmin
        .from('tier_scrims')
        .select('id, host_user_id')
        .eq('id', scrimId)
        .maybeSingle();
      if (!scrim) {
        return NextResponse.json({ error: 'Scrim not found' }, { status: 404 });
      }
      const regInfo = await isUserRegisteredForScrim(scrimId, userId);
      const isHost = scrim.host_user_id === userId;
      if (!regInfo.registered && !isHost) {
        return NextResponse.json(
          { error: 'Only registered participants or the assigned host can access this scrim chat.' },
          { status: 403 },
        );
      }

      const limit = Math.min(Math.max(Number(searchParams.get('limit') || 60), 1), 150);
      const before = (searchParams.get('before') || '').trim();
      let msgQuery = supabaseAdmin
        .from('tier_scrim_messages')
        .select('*')
        .eq('scrim_id', scrimId);
      if (before) {
        msgQuery = msgQuery.lt('created_at', before);
      }
      const { data: rawMsgs, error: msgErr } = await msgQuery
        .order('created_at', { ascending: false })
        .limit(limit + 1);
      if (msgErr) {
        return NextResponse.json(
          { error: 'Failed to load chat', message: msgErr.message },
          { status: 500 },
        );
      }
      const hasMoreChat = (rawMsgs ?? []).length > limit;
      const msgs = (hasMoreChat ? (rawMsgs ?? []).slice(0, limit) : (rawMsgs ?? [])).reverse();

      const senderIds = Array.from(
        new Set((msgs ?? []).map((m) => String(m.sender_id ?? '')).filter(Boolean)),
      );
      const senderMap = new Map<string, Record<string, unknown>>();
      if (senderIds.length > 0) {
        const { data: profiles } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl, is_bluetick, is_redtick')
          .in('id', senderIds);
        for (const p of profiles ?? []) {
          senderMap.set(String(p.id), p as Record<string, unknown>);
        }
      }

      const hydrated = (msgs ?? []).map((m) => ({
        ...m,
        sender: senderMap.get(String(m.sender_id ?? '')) ?? null,
      }));
      return NextResponse.json({ ok: true, data: hydrated, has_more: hasMoreChat });
    }

    // ── Team tier dashboard & scrim history (paginated) ──
    if (mode === 'history') {
      const teamId = (searchParams.get('teamId') || '').trim();
      const gameId = (searchParams.get('gameId') || '').trim();
      const limit = Math.min(Math.max(Number(searchParams.get('limit') || 20), 1), 50);
      const offset = Math.max(Math.trunc(Number(searchParams.get('offset') || 0) || 0), 0);
      if (!teamId) {
        return NextResponse.json({ error: 'teamId is required' }, { status: 400 });
      }
      const tiers =
        offset === 0
          ? (await fetchTeamTiersMap([teamId])).get(teamId) ?? []
          : [];

      const { data: standingsRaw } = await supabaseAdmin
        .from('tier_scrim_final_standings')
        .select(
          '*, scrim:tier_scrims(id, title, game_id, target_tier, scheduled_at, match_count, finalized_at, game:games(id, name, slug, icon_url))',
        )
        .eq('team_id', teamId)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit);

      const rawList = (standingsRaw ?? []) as Array<Record<string, unknown>>;
      const hasMoreHistory = rawList.length > limit;
      const standingsSlice = hasMoreHistory ? rawList.slice(0, limit) : rawList;

      const filteredHistory = standingsSlice.filter((row) => {
        if (!gameId) return true;
        const sc = row.scrim as Record<string, unknown> | null;
        return String(sc?.game_id ?? '') === gameId;
      });

      let audit: Array<Record<string, unknown>> = [];
      if (offset === 0) {
        let auditQuery = supabaseAdmin
          .from('tier_scrim_change_audit')
          .select('*')
          .eq('team_id', teamId)
          .order('created_at', { ascending: false })
          .limit(30);
        if (gameId) auditQuery = auditQuery.eq('game_id', gameId);
        const { data: auditRows } = await auditQuery;
        audit = (auditRows ?? []) as Array<Record<string, unknown>>;
      }

      return NextResponse.json({
        ok: true,
        data: {
          tiers,
          history: filteredHistory,
          audit,
          has_more: hasMoreHistory,
          next_offset: offset + standingsSlice.length,
        },
      });
    }

    // ── Single scrim session detail ──
    if (mode === 'detail') {
      const scrimId = (searchParams.get('scrimId') || '').trim();
      if (!scrimId) {
        return NextResponse.json({ error: 'scrimId is required' }, { status: 400 });
      }

      const [scrimRes, regsRes, resultsRes, standingsRes, myTeamIds] =
        await Promise.all([
          supabaseAdmin
            .from('tier_scrims')
            .select('*, game:games(id, name, slug, icon_url)')
            .eq('id', scrimId)
            .maybeSingle(),
          supabaseAdmin
            .from('tier_scrim_registrations')
            .select('*')
            .eq('scrim_id', scrimId)
            .eq('status', 'registered')
            .order('created_at', { ascending: true }),
          supabaseAdmin
            .from('tier_scrim_match_results')
            .select('*')
            .eq('scrim_id', scrimId)
            .order('match_number', { ascending: true })
            .order('placement', { ascending: true }),
          supabaseAdmin
            .from('tier_scrim_final_standings')
            .select('*')
            .eq('scrim_id', scrimId)
            .order('overall_rank', { ascending: true }),
          getUserTeamIds(userId),
        ]);

      if (scrimRes.error || !scrimRes.data) {
        return NextResponse.json({ error: 'Scrim not found' }, { status: 404 });
      }

      const scrim = scrimRes.data as Record<string, unknown>;
      const isHost = scrim.host_user_id === userId;
      const regs = (regsRes.data ?? []) as Array<Record<string, unknown>>;
      const myTeamSet = new Set(myTeamIds);
      const myReg = regs.find((r) => myTeamSet.has(String(r.team_id))) ?? null;
      const canSeePrivate = Boolean(myReg) || isHost;

      // Verify Top 1 50-gem payout on finalized scrims; if missing, award now once.
      const scrimCfg =
        scrim.scoring_config && typeof scrim.scoring_config === 'object'
          ? (scrim.scoring_config as Record<string, unknown>)
          : {};
      const isScrimFinalized =
        scrim.finalized_at != null ||
        String(scrim.status ?? '').toLowerCase() === 'completed';
      let top1GemsAwarded = scrimCfg.top1_gems_awarded_complete === true;
      let top1GemsAwardedAt = scrimCfg.top1_gems_awarded_at
        ? String(scrimCfg.top1_gems_awarded_at)
        : null;
      let top1GemsAwardedCount = Array.isArray(scrimCfg.top1_gems_awarded_user_ids)
        ? scrimCfg.top1_gems_awarded_user_ids.length
        : 0;
      if (isScrimFinalized && !top1GemsAwarded) {
        const awardResult = await ensureTop1GemsAwardedForScrim(scrimId);
        if (awardResult.eligibleUserIds.length > 0 || awardResult.complete) {
          top1GemsAwarded = awardResult.complete;
          top1GemsAwardedAt = awardResult.awardedAt;
          top1GemsAwardedCount =
            awardResult.awardedNowUserIds.length +
            awardResult.alreadyAwardedUserIds.length;
        }
      }

      // Host profile
      let host: Record<string, unknown> | null = null;
      if (scrim.host_user_id) {
        const { data: h } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl, is_bluetick, is_redtick')
          .eq('id', String(scrim.host_user_id))
          .maybeSingle();
        host = (h as Record<string, unknown>) ?? null;
      }

      // Reports: assigned host sees all, registered users see their own submitted reports
      let reports: Array<Record<string, unknown>> = [];
      if (canSeePrivate) {
        let repQuery = supabaseAdmin
          .from('tier_scrim_result_reports')
          .select('*')
          .eq('scrim_id', scrimId)
          .order('created_at', { ascending: false });
        if (!isHost) {
          repQuery = repQuery.eq('reported_by', userId);
        }
        const { data: repRows } = await repQuery;
        reports = (repRows ?? []) as Array<Record<string, unknown>>;
      }

      // Hide room credentials from non-registered users
      let detailDescription = scrim.description ? String(scrim.description) : null;
      if (!myReg && myTeamIds.length > 0 && scrim.status === 'upcoming') {
        const conflict = await findActiveScrimConflictForTeams(myTeamIds, scrimId);
        if (conflict) {
          const notice =
            `🚨 "${conflict.teamName}" is already in another scrim ${conflict.scrimTitle}. ` +
            'Wait until those matches start or withdraw from it before joining another scrim.';
          detailDescription = detailDescription ? `${notice}\n\n${detailDescription}` : notice;
        }
      }

      const safeScrim = {
        ...scrim,
        description: detailDescription,
        room_id: canSeePrivate ? scrim.room_id : null,
        room_password: canSeePrivate ? scrim.room_password : null,
        room_instructions: canSeePrivate ? scrim.room_instructions : null,
        target_tier_name: tierLabel(Number(scrim.target_tier ?? 10)),
        registered_count: regs.length,
        is_host: isHost,
        is_admin: false,
        can_access_chat: canSeePrivate,
        top1_reward_gems: TIER_SCRIM_TOP1_GEMS,
        top1_gems_awarded: top1GemsAwarded,
        top1_gems_awarded_count: top1GemsAwardedCount,
        top1_gems_awarded_at: top1GemsAwardedAt,
        host,
      };

      // Live combined standings preview (computed server-side from match results)
      const regByTeam = new Map<string, Record<string, unknown>>();
      for (const r of regs) regByTeam.set(String(r.team_id), r);

      const agg = new Map<
        string,
        {
          team_id: string;
          team_name: string;
          team_icon: string | null;
          tier: number;
          matches_played: number;
          total_kills: number;
          total_placement_points: number;
          total_points: number;
          best_placement: number;
        }
      >();
      for (const r of regs) {
        const tid = String(r.team_id);
        agg.set(tid, {
          team_id: tid,
          team_name: String(r.team_name_snapshot ?? 'Team'),
          team_icon: r.team_icon_snapshot ? String(r.team_icon_snapshot) : null,
          tier: Number(r.tier_at_registration ?? 10),
          matches_played: 0,
          total_kills: 0,
          total_placement_points: 0,
          total_points: 0,
          best_placement: 99,
        });
      }
      for (const mr of (resultsRes.data ?? []) as Array<Record<string, unknown>>) {
        const tid = String(mr.team_id);
        const cur = agg.get(tid);
        if (!cur) continue;
        cur.matches_played += 1;
        cur.total_kills += Number(mr.kills ?? 0);
        cur.total_placement_points += Number(mr.placement_points ?? 0);
        cur.total_points += Number(mr.total_points ?? 0);
        cur.best_placement = Math.min(cur.best_placement, Number(mr.placement ?? 99));
      }
      const combinedStandings = Array.from(agg.values())
        .sort(
          (a, b) =>
            b.total_points - a.total_points ||
            b.total_kills - a.total_kills ||
            a.best_placement - b.best_placement,
        )
        .map((row, idx) => ({ ...row, overall_rank: idx + 1 }));

      return NextResponse.json({
        ok: true,
        data: {
          scrim: safeScrim,
          registrations: regs,
          my_registration: myReg,
          match_results: resultsRes.data ?? [],
          combined_standings: combinedStandings,
          final_standings: (standingsRes.data ?? []).map((s) => {
            const reg = regByTeam.get(String(s.team_id));
            return {
              ...s,
              team_name: reg?.team_name_snapshot ?? 'Team',
              team_icon: reg?.team_icon_snapshot ?? null,
            };
          }),
          reports,
        },
      });
    }

    // ── Default: mode=list (strictly game-filtered to user's played games) ──
    const [playedGameIds, myTeamIds, hostedRes] = await Promise.all([
      getUserPlayedGameIds(userId),
      getUserTeamIds(userId),
      supabaseAdmin
        .from('tier_scrims')
        .select('id')
        .eq('host_user_id', userId)
        .limit(1),
    ]);

    const isAnyHost = !hostedRes.error && (hostedRes.data ?? []).length > 0;

    // Fetch played games details
    const playedGamesRes =
      playedGameIds.length > 0
        ? await supabaseAdmin
            .from('games')
            .select('id, name, slug, icon_url')
            .in('id', playedGameIds)
        : { data: [] as Array<Record<string, unknown>> };

    // Fetch user's teams with independent per-game tiers
    let myTeams: Array<Record<string, unknown>> = [];
    if (myTeamIds.length > 0) {
      const [teamRowsRes, memberCountRes, tiersMap] = await Promise.all([
        supabaseAdmin
          .from('finder_teams')
          .select('id, name, icon_url, leader_id, max_players')
          .in('id', myTeamIds)
          .order('created_at', { ascending: false }),
        supabaseAdmin
          .from('finder_team_members')
          .select('team_id, user_id')
          .in('team_id', myTeamIds),
        fetchTeamTiersMap(myTeamIds),
      ]);
      const rosterSets = new Map<string, Set<string>>();
      for (const t of teamRowsRes.data ?? []) {
        const tid = String(t.id);
        const set = new Set<string>();
        if (t.leader_id) set.add(String(t.leader_id));
        rosterSets.set(tid, set);
      }
      for (const m of memberCountRes.data ?? []) {
        const tid = String(m.team_id);
        const uid = m.user_id ? String(m.user_id) : '';
        if (!uid) continue;
        const set = rosterSets.get(tid) ?? new Set<string>();
        set.add(uid);
        rosterSets.set(tid, set);
      }
      myTeams = (teamRowsRes.data ?? []).map((t) => {
        const tid = String(t.id);
        return {
          ...t,
          member_count: rosterSets.get(tid)?.size ?? 1,
          is_leader: String(t.leader_id) === userId,
          tiers: tiersMap.get(tid) ?? [],
        };
      });
    }

    // Strict game-based scrim visibility: only return scrims for user's selected games
    const listLimit = Math.min(Math.max(Number(searchParams.get('limit') || 20), 1), 80);
    const listOffset = Math.max(Math.trunc(Number(searchParams.get('offset') || 0) || 0), 0);
    let scrimRows: Array<Record<string, unknown>> = [];
    let hasMoreScrims = false;
    let basePageCount = 0;
    if (playedGameIds.length > 0) {
      const { data } = await supabaseAdmin
        .from('tier_scrims')
        .select('*, game:games(id, name, slug, icon_url)')
        .in('game_id', playedGameIds)
        .neq('status', 'cancelled')
        .order('scheduled_at', { ascending: true })
        .range(listOffset, listOffset + listLimit);
      const raw = (data ?? []) as Array<Record<string, unknown>>;
      hasMoreScrims = raw.length > listLimit;
      scrimRows = hasMoreScrims ? raw.slice(0, listLimit) : raw;
      basePageCount = scrimRows.length;
    }

    // Always include user's hosted scrims on first page if they are a host
    if (isAnyHost && listOffset === 0) {
      const { data: hostScrims } = await supabaseAdmin
        .from('tier_scrims')
        .select('*, game:games(id, name, slug, icon_url)')
        .eq('host_user_id', userId)
        .neq('status', 'cancelled')
        .order('scheduled_at', { ascending: true })
        .limit(40);
      const seen = new Set(scrimRows.map((s) => String(s.id)));
      for (const hs of (hostScrims ?? []) as Array<Record<string, unknown>>) {
        if (!seen.has(String(hs.id))) scrimRows.push(hs);
      }
    }

    // Always sort chronologically by scheduled_at ascending (earliest first)
    scrimRows.sort((a, b) => {
      const ta = a.scheduled_at ? Date.parse(String(a.scheduled_at)) : Number.MAX_SAFE_INTEGER;
      const tb = b.scheduled_at ? Date.parse(String(b.scheduled_at)) : Number.MAX_SAFE_INTEGER;
      return (Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER) -
        (Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER);
    });

    const scrimIds = scrimRows.map((s) => String(s.id));
    const hostIds = Array.from(
      new Set(
        scrimRows
          .map((s) => (s.host_user_id ? String(s.host_user_id) : ''))
          .filter(Boolean),
      ),
    );

    const [regsCountRes, hostProfilesRes] = await Promise.all([
      scrimIds.length > 0
        ? supabaseAdmin
            .from('tier_scrim_registrations')
            .select('scrim_id, team_id, team_name_snapshot, tier_at_registration, status')
            .in('scrim_id', scrimIds)
            .eq('status', 'registered')
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
      hostIds.length > 0
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select('id, name, username, avatarurl, is_bluetick, is_redtick')
            .in('id', hostIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    ]);

    const regCountByScrim = new Map<string, number>();
    const myRegByScrim = new Map<string, Record<string, unknown>>();
    const myTeamSet = new Set(myTeamIds);
    for (const r of (regsCountRes.data ?? []) as Array<Record<string, unknown>>) {
      const sid = String(r.scrim_id);
      regCountByScrim.set(sid, (regCountByScrim.get(sid) ?? 0) + 1);
      if (myTeamSet.has(String(r.team_id))) {
        myRegByScrim.set(sid, r);
      }
    }
    const hostMap = new Map<string, Record<string, unknown>>();
    for (const h of (hostProfilesRes.data ?? []) as Array<Record<string, unknown>>) {
      hostMap.set(String(h.id), h);
    }

    const enrichedScrims = scrimRows.map((s) => {
      const sid = String(s.id);
      const regCount = regCountByScrim.get(sid) ?? 0;
      const maxTeams = Number(s.max_teams ?? 12);
      const schedMs = s.scheduled_at ? Date.parse(String(s.scheduled_at)) : 0;
      const timeoutMs = Number(s.matchmaking_timeout_minutes ?? 15) * 60_000;
      const isFull = regCount >= maxTeams;
      const matchmakingStatus =
        s.status === 'completed'
          ? 'completed'
          : s.status === 'live'
            ? 'live'
            : isFull
              ? 'ready'
              : Date.now() > schedMs - timeoutMs && regCount > 0
                ? 'adjacent_window'
                : 'filling';

      const listCfg =
        s.scoring_config && typeof s.scoring_config === 'object'
          ? (s.scoring_config as Record<string, unknown>)
          : {};
      return {
        ...s,
        room_id: null,
        room_password: null,
        room_instructions: null,
        target_tier_name: tierLabel(Number(s.target_tier ?? 10)),
        registered_count: regCount,
        is_full: isFull,
        matchmaking_status: matchmakingStatus,
        top1_reward_gems: TIER_SCRIM_TOP1_GEMS,
        top1_gems_awarded: listCfg.top1_gems_awarded_complete === true,
        my_registration: myRegByScrim.get(sid) ?? null,
        is_host: s.host_user_id === userId,
        host: s.host_user_id ? (hostMap.get(String(s.host_user_id)) ?? null) : null,
      };
    });

    return NextResponse.json({
      ok: true,
      data: {
        scrims: enrichedScrims,
        my_teams: myTeams,
        played_games: playedGamesRes.data ?? [],
        is_any_host: isAnyHost,
        is_admin: false,
        has_more: hasMoreScrims,
        next_offset: listOffset + basePageCount,
      },
    });
  } catch (err) {
    console.error('[api-v2/tier-scrims] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load Glenn Tier Scrims',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const [auth, body] = await Promise.all([
    guardApiV2Request(request),
    readJsonBody<Record<string, unknown>>(request),
  ]);
  if (auth.response) return auth.response;
  const userId = auth.user.id;
  const action = String(body.action ?? '').trim();

  try {
    // ── Register Team into Scrim (tier-locked & roster-snapshotted) ──
    if (action === 'register_team') {
      const scrimId = String(body.scrimId ?? '').trim();
      const teamId = String(body.teamId ?? '').trim();
      if (!scrimId || !teamId) {
        return NextResponse.json(
          { error: 'scrimId and teamId are required.' },
          { status: 400 },
        );
      }

      const [scrimRes, teamRes, membersRes, regRowsRes] = await Promise.all([
        supabaseAdmin
          .from('tier_scrims')
          .select('*')
          .eq('id', scrimId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_teams')
          .select('*')
          .eq('id', teamId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_team_members')
          .select('user_id, role')
          .eq('team_id', teamId),
        supabaseAdmin
          .from('tier_scrim_registrations')
          .select('id, team_id, status')
          .eq('scrim_id', scrimId),
      ]);

      const scrim = scrimRes.data as Record<string, unknown> | null;
      if (!scrim) {
        return NextResponse.json({ error: 'Scrim not found.' }, { status: 404 });
      }
      if (scrim.status !== 'upcoming' || scrim.registration_open !== true) {
        return NextResponse.json(
          { error: 'Registration is closed for this scrim session.' },
          { status: 400 },
        );
      }
      const matchStartMs = scrim.scheduled_at
        ? Date.parse(String(scrim.scheduled_at))
        : NaN;
      if (Number.isFinite(matchStartMs) && Date.now() >= matchStartMs) {
        return NextResponse.json(
          { error: 'Matches have already started. Registration is closed.' },
          { status: 400 },
        );
      }
      if (
        scrim.registration_closes_at &&
        Date.parse(String(scrim.registration_closes_at)) <= Date.now()
      ) {
        return NextResponse.json(
          { error: 'Registration deadline has passed.' },
          { status: 400 },
        );
      }

      const team = teamRes.data as Record<string, unknown> | null;
      if (!team) {
        return NextResponse.json({ error: 'Team not found.' }, { status: 404 });
      }
      const members = (membersRes.data ?? []) as Array<Record<string, unknown>>;
      const isLeader = String(team.leader_id) === userId;
      const isMember = isLeader || members.some((m) => String(m.user_id) === userId);
      if (!isMember) {
        return NextResponse.json(
          { error: 'You must be a member of this team to register it.' },
          { status: 403 },
        );
      }

      // Game visibility check
      const playedIds = await getUserPlayedGameIds(userId);
      if (playedIds.length > 0 && !playedIds.includes(String(scrim.game_id))) {
        return NextResponse.json(
          { error: 'Add this game in your profile before joining its scrims.' },
          { status: 400 },
        );
      }

      // Existing registration & slot checks
      const allRegs = (regRowsRes.data ?? []) as Array<Record<string, unknown>>;
      const activeRegs = allRegs.filter((r) => r.status === 'registered');
      const existingForTeam = allRegs.find((r) => String(r.team_id) === teamId);
      if (existingForTeam && existingForTeam.status === 'registered') {
        return NextResponse.json(
          { error: 'This team is already entered in this scrim.' },
          { status: 409 },
        );
      }
      if (activeRegs.length >= Number(scrim.max_teams ?? 12)) {
        return NextResponse.json(
          { error: 'This scrim session is already full.' },
          { status: 409 },
        );
      }

      // Enforce at most 1 unstarted upcoming scrim per team at a time
      const activeConflict = await findActiveScrimConflictForTeams([teamId], scrimId);
      if (activeConflict) {
        const conflictMsg =
          `"${String(team.name ?? 'This team')}" is already in another scrim ("${activeConflict.scrimTitle}"). ` +
          'Wait until those matches start or withdraw from it before joining another scrim.';
        return NextResponse.json(
          { error: conflictMsg, message: conflictMsg },
          { status: 409 },
        );
      }

      // Authoritative server-side tier eligibility check
      const { data: tierRow } = await supabaseAdmin
        .from('team_game_tiers')
        .select('tier')
        .eq('team_id', teamId)
        .eq('game_id', String(scrim.game_id))
        .maybeSingle();

      const teamTier = Number(tierRow?.tier ?? 10);
      const targetTier = Number(scrim.target_tier ?? 10);
      const allowAdjacent = scrim.allow_adjacent_tiers === true;

      if (!isTierEligible(teamTier, targetTier, allowAdjacent)) {
        return NextResponse.json(
          {
            error: allowAdjacent
              ? `Tier ${teamTier} is not eligible for this Tier ${targetTier} (±1) lobby.`
              : `Only Tier ${targetTier} teams can join this lobby. "${team.name}" is currently Tier ${teamTier}.`,
          },
          { status: 403 },
        );
      }

      // Build immutable roster snapshot and allow 4 to 6 players
      const rosterIds = Array.from(
        new Set([
          String(team.leader_id),
          ...members.map((m) => String(m.user_id)),
        ].filter(Boolean)),
      );
      if (rosterIds.length < 4 || rosterIds.length > 6) {
        return NextResponse.json(
          {
            error: `Teams must have 4 to 6 players to register. "${team.name}" currently has ${rosterIds.length} player${rosterIds.length === 1 ? '' : 's'}.`,
          },
          { status: 400 },
        );
      }
      const { data: rosterProfiles } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, ffuid, ffname')
        .in('id', rosterIds);
      const rosterSnapshot = (rosterProfiles ?? []).map((p) => ({
        user_id: String(p.id),
        name: p.name ?? p.username ?? 'Player',
        username: p.username ?? '',
        avatarurl: p.avatarurl ?? null,
        ffuid: p.ffuid ?? null,
        ffname: p.ffname ?? null,
        role: String(p.id) === String(team.leader_id) ? 'leader' : 'member',
      }));

      const payload = {
        scrim_id: scrimId,
        team_id: teamId,
        registered_by: userId,
        team_name_snapshot: String(team.name ?? 'Team'),
        team_icon_snapshot: team.icon_url ? String(team.icon_url) : null,
        tier_at_registration: teamTier,
        roster_snapshot: rosterSnapshot,
        status: 'registered',
        updated_at: new Date().toISOString(),
      };

      const { data: saved, error: insErr } = existingForTeam
        ? await supabaseAdmin
            .from('tier_scrim_registrations')
            .update(payload)
            .eq('id', String(existingForTeam.id))
            .select()
            .single()
        : await supabaseAdmin
            .from('tier_scrim_registrations')
            .insert(payload)
            .select()
            .single();

      if (insErr) {
        return NextResponse.json(
          { error: 'Could not register team', message: insErr.message },
          { status: 500 },
        );
      }

      // Ensure team_game_tiers baseline row exists at Tier 10
      await supabaseAdmin.from('team_game_tiers').upsert(
        {
          team_id: teamId,
          game_id: String(scrim.game_id),
          tier: teamTier,
        },
        { onConflict: 'team_id,game_id', ignoreDuplicates: true },
      );

      return NextResponse.json({ ok: true, data: saved });
    }

    // ── Withdraw Team (any team member, before scrim goes live/completed) ──
    if (action === 'withdraw_team') {
      const scrimId = String(body.scrimId ?? '').trim();
      const teamId = String(body.teamId ?? '').trim();
      if (!scrimId || !teamId) {
        return NextResponse.json(
          { error: 'scrimId and teamId are required.' },
          { status: 400 },
        );
      }
      const [scrimRes, teamRes, membersRes, regRes] = await Promise.all([
        supabaseAdmin
          .from('tier_scrims')
          .select('status, scheduled_at, registration_closes_at')
          .eq('id', scrimId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_teams')
          .select('leader_id')
          .eq('id', teamId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_team_members')
          .select('user_id')
          .eq('team_id', teamId),
        supabaseAdmin
          .from('tier_scrim_registrations')
          .select('id, status')
          .eq('scrim_id', scrimId)
          .eq('team_id', teamId)
          .maybeSingle(),
      ]);
      const scrim = scrimRes.data;
      const team = teamRes.data;
      const members = (membersRes.data ?? []) as Array<Record<string, unknown>>;
      const reg = regRes.data;
      if (!scrim || !team) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
      }
      const isLeader = String(team.leader_id) === userId;
      const isMember =
        isLeader || members.some((m) => String(m.user_id) === userId);
      if (!isMember) {
        return NextResponse.json(
          { error: 'You must be a member of this team to withdraw it.' },
          { status: 403 },
        );
      }
      if (!reg || reg.status !== 'registered') {
        return NextResponse.json(
          { error: 'This team is not registered for this scrim.' },
          { status: 404 },
        );
      }
      if (scrim.status !== 'upcoming') {
        return NextResponse.json(
          { error: 'Cannot withdraw after scrim has started.' },
          { status: 400 },
        );
      }
      const withdrawStartMs = scrim.scheduled_at
        ? Date.parse(String(scrim.scheduled_at))
        : NaN;
      if (Number.isFinite(withdrawStartMs) && Date.now() >= withdrawStartMs) {
        return NextResponse.json(
          { error: 'Cannot withdraw after matches have started.' },
          { status: 400 },
        );
      }
      if (
        scrim.registration_closes_at &&
        Date.parse(String(scrim.registration_closes_at)) <= Date.now()
      ) {
        return NextResponse.json(
          { error: 'Withdrawal deadline has passed.' },
          { status: 400 },
        );
      }
      const { error: updErr } = await supabaseAdmin
        .from('tier_scrim_registrations')
        .update({ status: 'withdrawn', updated_at: new Date().toISOString() })
        .eq('id', String(reg.id));
      if (updErr) {
        return NextResponse.json(
          { error: 'Could not withdraw team', message: updErr.message },
          { status: 500 },
        );
      }
      return NextResponse.json({ ok: true });
    }

    // ── Send Message in Isolated Scrim Chat ──
    if (action === 'send_chat') {
      const scrimId = String(body.scrimId ?? '').trim();
      const rawText = String(body.text ?? '').trim();
      const text =
        rawText.length > 1500
          ? rawText.slice(
              0,
              rawText.charCodeAt(1499) >= 0xd800 &&
                rawText.charCodeAt(1499) <= 0xdbff
                ? 1499
                : 1500,
            )
          : rawText;
      const messageType = String(body.messageType ?? 'text').trim();
      if (!scrimId || !text) {
        return NextResponse.json(
          { error: 'scrimId and text are required.' },
          { status: 400 },
        );
      }

      const { data: scrim } = await supabaseAdmin
        .from('tier_scrims')
        .select('id, title, host_user_id, status, finalized_at')
        .eq('id', scrimId)
        .maybeSingle();
      if (!scrim) {
        return NextResponse.json({ error: 'Scrim not found' }, { status: 404 });
      }
      const regInfo = await isUserRegisteredForScrim(scrimId, userId);
      const isHost = scrim.host_user_id === userId;
      if (!regInfo.registered && !isHost) {
        return NextResponse.json(
          { error: 'Not authorized to send messages in this scrim chat.' },
          { status: 403 },
        );
      }
      const isFinished =
        scrim.finalized_at != null ||
        scrim.status === 'completed' ||
        scrim.status === 'cancelled';
      if (isFinished && !isHost) {
        return NextResponse.json(
          { error: 'Chat is closed after the scrim lobby finishes.' },
          { status: 403 },
        );
      }

      const hostOnlyTypes = new Set([
        'announcement',
        'room_credentials',
        'rulebook',
        'match_result',
        'final_standings',
      ]);
      const finalType =
        hostOnlyTypes.has(messageType) && isHost
          ? messageType
          : 'text';
      const senderRole = isHost ? 'host' : 'participant';

      const { data: inserted, error: msgErr } = await supabaseAdmin
        .from('tier_scrim_messages')
        .insert({
          scrim_id: scrimId,
          sender_id: userId,
          sender_role: senderRole,
          message_type: finalType,
          text,
          metadata:
            body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        })
        .select()
        .single();

      if (msgErr) {
        return NextResponse.json(
          { error: 'Failed to send message', message: msgErr.message },
          { status: 500 },
        );
      }

      // Send FCM push notifications to registered participants for host announcements / room shares
      if (
        isHost &&
        (finalType === 'announcement' ||
          finalType === 'room_credentials' ||
          finalType === 'match_result')
      ) {
        try {
          const { data: regs } = await supabaseAdmin
            .from('tier_scrim_registrations')
            .select('roster_snapshot')
            .eq('scrim_id', scrimId)
            .eq('status', 'registered');

          const recipientIds = new Set<string>();
          for (const r of (regs ?? []) as Array<Record<string, unknown>>) {
            const snap = Array.isArray(r.roster_snapshot)
              ? r.roster_snapshot
              : [];
            for (const m of snap) {
              if (m && typeof m === 'object') {
                const uid = String((m as Record<string, unknown>).user_id ?? '');
                if (uid && uid !== userId) recipientIds.add(uid);
              }
            }
          }

          if (recipientIds.size > 0) {
            const notifTitle =
              finalType === 'room_credentials'
                ? `Room Ready · ${String(scrim.title ?? 'Tier Scrim')}`
                : finalType === 'match_result'
                  ? `Match Result · ${String(scrim.title ?? 'Tier Scrim')}`
                  : `Announcement · ${String(scrim.title ?? 'Tier Scrim')}`;
            const notifType =
              finalType === 'room_credentials'
                ? 'tier_scrim_room'
                : finalType === 'match_result'
                  ? 'tier_scrim_finalized'
                  : 'tier_scrim_announcement';

            await sendFcmToUsers(supabaseAdmin, Array.from(recipientIds), {
              title: notifTitle,
              body: text.length > 140 ? `${text.slice(0, 137)}...` : text,
              data: {
                screen: 'tier_scrim_detail',
                notification_type: notifType,
                scrim_id: scrimId,
              },
              priority: 'high',
            });
          }
        } catch {
          // Non-fatal
        }
      }

      return NextResponse.json({ ok: true, data: inserted });
    }

    // ── Report Result Discrepancy (registered participants only) ──
    if (action === 'report_result') {
      const scrimId = String(body.scrimId ?? '').trim();
      const matchNumber = Math.trunc(Number(body.matchNumber ?? 1));
      const teamId = body.teamId ? String(body.teamId).trim() : null;
      const reason = String(body.reason ?? '').trim().slice(0, 120);
      const details = String(body.details ?? '').trim().slice(0, 800);

      if (!scrimId || !reason || matchNumber < 1 || matchNumber > 12) {
        return NextResponse.json(
          { error: 'scrimId, matchNumber, and reason are required.' },
          { status: 400 },
        );
      }

      const { data: scrim } = await supabaseAdmin
        .from('tier_scrims')
        .select('id, title, host_user_id, finalized_at, status')
        .eq('id', scrimId)
        .maybeSingle();
      if (!scrim) {
        return NextResponse.json({ error: 'Scrim not found' }, { status: 404 });
      }
      if (scrim.finalized_at != null || scrim.status === 'completed') {
        return NextResponse.json(
          { error: 'Cannot report results after the scrim is finalized.' },
          { status: 400 },
        );
      }
      const regInfo = await isUserRegisteredForScrim(scrimId, userId);
      if (!regInfo.registered) {
        return NextResponse.json(
          { error: 'Only registered participants can report match results.' },
          { status: 403 },
        );
      }

      const { data: report, error: repErr } = await supabaseAdmin
        .from('tier_scrim_result_reports')
        .insert({
          scrim_id: scrimId,
          match_number: matchNumber,
          team_id: teamId || regInfo.teamIds[0] || null,
          reported_by: userId,
          reason,
          details: details || null,
          status: 'open',
        })
        .select()
        .single();

      if (repErr) {
        return NextResponse.json(
          { error: 'Failed to submit report', message: repErr.message },
          { status: 500 },
        );
      }

      // Notify assigned host via FCM (non-blocking)
      if (scrim.host_user_id) {
        try {
          await sendFcmToUsers(supabaseAdmin, [String(scrim.host_user_id)], {
            title: `Result Report · Match ${matchNumber}`,
            body: `${reason} — ${String(scrim.title ?? 'Tier Scrim')}`,
            data: {
              screen: 'tier_scrim_detail',
              notification_type: 'tier_scrim_report',
              scrim_id: scrimId,
            },
            priority: 'high',
          });
        } catch {
          // Non-fatal
        }
      }

      return NextResponse.json({ ok: true, data: report });
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error('[api-v2/tier-scrims] POST error:', err);
    return NextResponse.json(
      {
        error: 'Request failed',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

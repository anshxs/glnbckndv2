import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';
import { fetchTeamTiersMap } from '@/lib/tier-scrims';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;
  const userId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const limit = Math.min(
    Math.max(parseInt(searchParams.get('limit') || '15', 10) || 15, 1),
    40,
  );
  const offset = Math.max(parseInt(searchParams.get('offset') || '0', 10) || 0, 0);
  const filter = (searchParams.get('filter') || 'all').trim().toLowerCase();
  const targetUserId = (searchParams.get('userId') || '').trim();
  const q = (searchParams.get('q') || '').trim();
  const isInitialPage = offset === 0;

  let myTeamIds: string[] | null = null;
  if (targetUserId || filter === 'mine') {
    const memberLookupUserId = targetUserId || userId;
    const [{ data: myMemberships }, { data: ledTeams }] = await Promise.all([
      supabaseAdmin
        .from('finder_team_members')
        .select('team_id')
        .eq('user_id', memberLookupUserId),
      supabaseAdmin
        .from('finder_teams')
        .select('id')
        .eq('leader_id', memberLookupUserId),
    ]);
    const idSet = new Set<string>();
    for (const m of myMemberships ?? []) {
      if (m.team_id) idSet.add(String(m.team_id));
    }
    for (const t of ledTeams ?? []) {
      if (t.id) idSet.add(String(t.id));
    }
    myTeamIds = Array.from(idSet);
    if (myTeamIds.length === 0) {
      return NextResponse.json({
        ok: true,
        data: {
          teams: [],
          ...(isInitialPage ? { requests: [] } : {}),
          hasMore: false,
          nextOffset: 0,
        },
      });
    }
  }

  let teamsQuery = supabaseAdmin
    .from('finder_teams')
    .select('*')
    .order('created_at', { ascending: false });

  if (myTeamIds !== null) {
    teamsQuery = teamsQuery.in('id', myTeamIds);
  }
  if (q) {
    const safeQ = q.replace(/[,%()]/g, ' ').trim();
    if (safeQ) {
      teamsQuery = teamsQuery.or(`name.ilike.%${safeQ}%,description.ilike.%${safeQ}%`);
    }
  }

  const needsFullScanForCapacity = filter === 'open' || filter === 'full';
  if (!needsFullScanForCapacity) {
    teamsQuery = teamsQuery.range(offset, offset + limit - 1);
  }

  const teamsRes = await teamsQuery;

  if (teamsRes.error) {
    return NextResponse.json(
      { error: 'Failed to load team finder', message: teamsRes.error.message },
      { status: 500 },
    );
  }

  let teams = teamsRes.data ?? [];
  const basePageLength = teams.length;
  let hasMore = !needsFullScanForCapacity && basePageLength === limit;

  // Always include the authenticated user's own teams (even if older than the
  // newest 15) on the initial unfiltered page so already-pushed clients calling
  // GET /api-v2/team-finder without filter=mine never lose older teams on the
  // tournament registration screen.
  if (isInitialPage && !targetUserId && filter === 'all' && !q) {
    const [{ data: ownMemberships }, { data: ownLedTeams }] = await Promise.all([
      supabaseAdmin
        .from('finder_team_members')
        .select('team_id')
        .eq('user_id', userId),
      supabaseAdmin
        .from('finder_teams')
        .select('id')
        .eq('leader_id', userId),
    ]);
    const existingPageIds = new Set(teams.map((t) => String(t.id)));
    const missingOwnIds = new Set<string>();
    for (const m of ownMemberships ?? []) {
      const tid = m.team_id ? String(m.team_id) : '';
      if (tid && !existingPageIds.has(tid)) missingOwnIds.add(tid);
    }
    for (const t of ownLedTeams ?? []) {
      const tid = t.id ? String(t.id) : '';
      if (tid && !existingPageIds.has(tid)) missingOwnIds.add(tid);
    }
    if (missingOwnIds.size > 0) {
      const { data: missingOwnTeams } = await supabaseAdmin
        .from('finder_teams')
        .select('*')
        .in('id', Array.from(missingOwnIds))
        .order('created_at', { ascending: false });
      if (missingOwnTeams && missingOwnTeams.length > 0) {
        teams = [...missingOwnTeams, ...teams];
      }
    }
  }

  if (needsFullScanForCapacity && teams.length > 0) {
    const scanIds = teams.map((t) => String(t.id));
    const { data: memberRows } = await supabaseAdmin
      .from('finder_team_members')
      .select('team_id')
      .in('team_id', scanIds);

    const countByTeam: Record<string, number> = {};
    for (const r of memberRows ?? []) {
      const tid = String(r.team_id);
      countByTeam[tid] = (countByTeam[tid] || 0) + 1;
    }

    const filtered = teams.filter((t) => {
      const cnt = countByTeam[String(t.id)] || 0;
      return filter === 'full' ? cnt >= 4 : cnt < 4;
    });

    hasMore = offset + limit < filtered.length;
    teams = filtered.slice(offset, offset + limit);
  }
  const teamIds = teams.map((t) => String(t.id));

  const [membersRes, reqsRes, leaderTeamsRes, tiersMap] = await Promise.all([
    teamIds.length > 0
      ? supabaseAdmin
          .from('finder_team_members')
          .select('*')
          .in('team_id', teamIds)
          .order('joined_at', { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    isInitialPage
      ? supabaseAdmin
          .from('finder_team_requests')
          .select('*')
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
      : Promise.resolve({ data: [], error: null }),
    isInitialPage
      ? supabaseAdmin
          .from('finder_teams')
          .select('id')
          .eq('leader_id', userId)
      : Promise.resolve({ data: [] }),
    fetchTeamTiersMap(teamIds),
  ]);

  if (membersRes.error || reqsRes.error) {
    const err = membersRes.error ?? reqsRes.error;
    return NextResponse.json(
      { error: 'Failed to load team finder', message: err?.message },
      { status: 500 },
    );
  }

  const members = membersRes.data ?? [];
  const allPending = reqsRes.data ?? [];

  const leaderTeamIds = new Set(
    (leaderTeamsRes.data ?? []).map((t) => String(t.id)),
  );

  // Relevant pending requests for this user (incoming invites, outgoing join requests, or leader's team requests)
  const relevantRequests = isInitialPage
    ? allPending.filter(
        (r) =>
          String(r.user_id) === userId || leaderTeamIds.has(String(r.team_id)),
      )
    : [];

  const userIdsToFetch = new Set<string>();
  for (const t of teams) userIdsToFetch.add(String(t.leader_id));
  for (const m of members) userIdsToFetch.add(String(m.user_id));
  for (const r of relevantRequests) userIdsToFetch.add(String(r.user_id));

  const usersById: Record<string, Record<string, unknown>> = {};
  if (userIdsToFetch.size > 0) {
    const { data: profiles } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, name, username, avatarurl, ffuid, ffname')
      .in('id', Array.from(userIdsToFetch));

    for (const p of profiles ?? []) {
      usersById[String(p.id)] = {
        id: String(p.id),
        name: p.name ?? p.username ?? 'Player',
        username: p.username ?? '',
        avatarurl: p.avatarurl ?? null,
        ffuid: p.ffuid ?? null,
        ffname: p.ffname ?? null,
      };
    }
  }

  const membersByTeam: Record<string, Array<Record<string, unknown>>> = {};
  for (const m of members) {
    const tid = String(m.team_id);
    const uid = String(m.user_id);
    (membersByTeam[tid] ??= []).push({
      id: String(m.id),
      team_id: tid,
      user_id: uid,
      role: m.role,
      joined_at: m.joined_at,
      user: usersById[uid] ?? { id: uid, name: 'Player', username: '' },
    });
  }

  const enrichedTeams = teams.map((t) => {
    const tid = String(t.id);
    const teamMembers = membersByTeam[tid] ?? [];
    const maxPlayers = Math.min(6, Math.max(2, Number(t.max_players ?? 6)));
    return {
      ...t,
      max_players: maxPlayers,
      member_count: teamMembers.length,
      is_full: teamMembers.length >= 4,
      is_leader: String(t.leader_id) === userId,
      is_member:
        String(t.leader_id) === userId ||
        teamMembers.some((m) => m.user_id === userId),
      leader: usersById[String(t.leader_id)] ?? null,
      members: teamMembers,
      tiers: tiersMap.get(tid) ?? [],
    };
  });

  const teamsById: Record<string, Record<string, unknown>> = {};
  for (const t of enrichedTeams) teamsById[String(t.id)] = t;

  const enrichedRequests = relevantRequests.map((r) => ({
    ...r,
    user: usersById[String(r.user_id)] ?? {
      id: String(r.user_id),
      name: 'Player',
      username: '',
    },
    team: teamsById[String(r.team_id)] ?? null,
  }));

  return NextResponse.json({
    ok: true,
    data: {
      teams: enrichedTeams,
      ...(isInitialPage ? { requests: enrichedRequests } : {}),
      hasMore,
      nextOffset: offset + basePageLength,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;
  const userId = auth.user.id;

  const body = await readJsonBody<Record<string, unknown>>(request);
  if (!body) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const action = String(body.action ?? '').trim();

  if (action === 'create_team') {
    const name = String(body.name ?? '').trim();
    const description = body.description
      ? String(body.description).trim()
      : null;
    const iconUrl = body.iconUrl ? String(body.iconUrl).trim() : null;
    if (!name) {
      return NextResponse.json(
        { error: 'Team name is required' },
        { status: 400 },
      );
    }

    const { data: team, error: teamErr } = await supabaseAdmin
      .from('finder_teams')
      .insert({
        leader_id: userId,
        name: name.slice(0, 50),
        description: description ? description.slice(0, 300) : null,
        icon_url: iconUrl,
        max_players: 6,
      })
      .select()
      .single();

    if (teamErr || !team) {
      return NextResponse.json(
        { error: 'Failed to create team', message: teamErr?.message },
        { status: 500 },
      );
    }

    const { error: memberErr } = await supabaseAdmin
      .from('finder_team_members')
      .upsert(
        {
          team_id: team.id,
          user_id: userId,
          role: 'leader',
        },
        { onConflict: 'team_id,user_id' },
      );

    if (memberErr) {
      await supabaseAdmin.from('finder_teams').delete().eq('id', team.id);
      return NextResponse.json(
        {
          error: 'Failed to initialize team leader membership',
          message: memberErr.message,
        },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: { team } });
  }

  if (action === 'request_join') {
    const teamId = String(body.teamId ?? '').trim();
    if (!teamId) {
      return NextResponse.json({ error: 'teamId required' }, { status: 400 });
    }

    const [{ data: team }, { count: memberCount }, { data: existingMember }] =
      await Promise.all([
        supabaseAdmin
          .from('finder_teams')
          .select('id, max_players')
          .eq('id', teamId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_team_members')
          .select('id', { count: 'exact', head: true })
          .eq('team_id', teamId),
        supabaseAdmin
          .from('finder_team_members')
          .select('id')
          .eq('team_id', teamId)
          .eq('user_id', userId)
          .maybeSingle(),
      ]);

    if (!team) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }
    if (existingMember) {
      return NextResponse.json(
        { error: 'You are already in this team' },
        { status: 400 },
      );
    }
    if ((memberCount ?? 0) >= (team.max_players ?? 6)) {
      return NextResponse.json({ error: 'Team is already full' }, { status: 400 });
    }

    const { data: pending } = await supabaseAdmin
      .from('finder_team_requests')
      .select('id')
      .eq('team_id', teamId)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .maybeSingle();

    if (pending) {
      return NextResponse.json(
        { error: 'A pending request already exists' },
        { status: 400 },
      );
    }

    const { data: reqRow, error: reqErr } = await supabaseAdmin
      .from('finder_team_requests')
      .insert({
        team_id: teamId,
        user_id: userId,
        direction: 'join_request',
        status: 'pending',
      })
      .select()
      .single();

    if (reqErr) {
      return NextResponse.json(
        { error: 'Failed to send join request', message: reqErr.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: { request: reqRow } });
  }

  if (action === 'invite_player') {
    const teamId = String(body.teamId ?? '').trim();
    const targetUsername = String(body.username ?? '')
      .trim()
      .replace(/^@/, '');
    let targetUserId = String(body.targetUserId ?? '').trim();

    if (!teamId || (!targetUserId && !targetUsername)) {
      return NextResponse.json(
        { error: 'teamId and username or targetUserId required' },
        { status: 400 },
      );
    }

    const { data: team } = await supabaseAdmin
      .from('finder_teams')
      .select('id, name, leader_id, max_players')
      .eq('id', teamId)
      .maybeSingle();

    if (!team) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }
    if (String(team.leader_id) !== userId) {
      return NextResponse.json(
        { error: 'Only the team leader can invite players' },
        { status: 403 },
      );
    }

    if (!targetUserId && targetUsername) {
      const { data: foundUser } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id')
        .ilike('username', targetUsername)
        .maybeSingle();
      if (!foundUser) {
        return NextResponse.json(
          { error: `User "@${targetUsername}" not found` },
          { status: 404 },
        );
      }
      targetUserId = String(foundUser.id);
    }

    const [{ count: memberCount }, { data: existingMember }] = await Promise.all([
      supabaseAdmin
        .from('finder_team_members')
        .select('id', { count: 'exact', head: true })
        .eq('team_id', teamId),
      supabaseAdmin
        .from('finder_team_members')
        .select('id')
        .eq('team_id', teamId)
        .eq('user_id', targetUserId)
        .maybeSingle(),
    ]);

    if (existingMember) {
      return NextResponse.json(
        { error: 'Player is already in this team' },
        { status: 400 },
      );
    }
    if ((memberCount ?? 0) >= (team.max_players ?? 6)) {
      return NextResponse.json({ error: 'Team is already full (6/6)' }, { status: 400 });
    }

    const { data: pending } = await supabaseAdmin
      .from('finder_team_requests')
      .select('id')
      .eq('team_id', teamId)
      .eq('user_id', targetUserId)
      .eq('status', 'pending')
      .maybeSingle();

    if (pending) {
      return NextResponse.json(
        { error: 'Pending invite/request already exists for this player' },
        { status: 400 },
      );
    }

    const { data: reqRow, error: reqErr } = await supabaseAdmin
      .from('finder_team_requests')
      .insert({
        team_id: teamId,
        user_id: targetUserId,
        direction: 'invite',
        status: 'pending',
      })
      .select()
      .single();

    if (reqErr) {
      return NextResponse.json(
        { error: 'Failed to send invite', message: reqErr.message },
        { status: 500 },
      );
    }

    // Send in-app + OneSignal push notification with Accept & Reject buttons
    try {
      const [{ data: leaderProfile }, { data: targetNotifRow }] =
        await Promise.all([
          supabaseAdmin
            .from('sensitive_userdata')
            .select('name, username')
            .eq('id', userId)
            .maybeSingle(),
          supabaseAdmin
            .from('notifications')
            .select('onesignal_player_id, is_notifications_enabled')
            .eq('user_id', targetUserId)
            .maybeSingle(),
        ]);

      const leaderName =
        leaderProfile?.username || leaderProfile?.name || 'Team Leader';
      const teamName = String((team as { name?: string }).name || 'a team');
      const nowIso = new Date().toISOString();

      const notifData = {
        request_id: reqRow.id,
        team_id: team.id,
        team_name: teamName,
        leader_id: userId,
        leader_name: leaderName,
        approval_status: 'pending',
        notification_type: 'finder_team_invite',
        screen: 'team_invite',
      };

      await supabaseAdmin.from('user_notifications').insert({
        user_id: targetUserId,
        type: 'finder_team_invite',
        title: 'Team Invitation',
        message: `${leaderName} invited you to join ${teamName}`,
        data: notifData,
        onclick: notifData,
        is_read: false,
        created_at: nowIso,
      });

      const osApiKey = process.env.ONESIGNAL_REST_API_KEY?.trim();
      const osAppId =
        process.env.ONESIGNAL_APP_ID?.trim() ||
        'c7ea5ec3-5002-4bb3-ae91-6f7a0786dadb';
      const playerId = targetNotifRow?.onesignal_player_id?.trim();

      if (
        osApiKey &&
        playerId &&
        targetNotifRow?.is_notifications_enabled !== false
      ) {
        await fetch('https://api.onesignal.com/notifications', {
          method: 'POST',
          headers: {
            Authorization: `Key ${osApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            app_id: osAppId,
            target_channel: 'push',
            include_subscription_ids: [playerId],
            headings: { en: 'Team Invitation' },
            contents: { en: `${leaderName} invited you to join ${teamName}` },
            data: notifData,
            buttons: [
              { id: 'accept_team_invite', text: 'Accept' },
              { id: 'reject_team_invite', text: 'Reject' },
            ],
          }),
        }).catch(() => {});
      }
    } catch {
      // Non-fatal: invite row is already created
    }

    return NextResponse.json({ ok: true, data: { request: reqRow } });
  }

  if (action === 'respond_request') {
    const requestId = String(body.requestId ?? '').trim();
    const decision = String(body.decision ?? '').trim(); // 'accept' | 'reject'
    if (!requestId || !['accept', 'reject'].includes(decision)) {
      return NextResponse.json(
        { error: 'requestId and valid decision required' },
        { status: 400 },
      );
    }

    const { data: reqRow } = await supabaseAdmin
      .from('finder_team_requests')
      .select('*, team:finder_teams(id, leader_id, max_players)')
      .eq('id', requestId)
      .eq('status', 'pending')
      .maybeSingle();

    if (!reqRow || !reqRow.team) {
      return NextResponse.json(
        { error: 'Pending request not found' },
        { status: 404 },
      );
    }

    const team = reqRow.team as {
      id: string;
      leader_id: string;
      max_players: number;
    };
    const isLeader = String(team.leader_id) === userId;
    const isTargetUser = String(reqRow.user_id) === userId;

    if (reqRow.direction === 'join_request' && !isLeader) {
      return NextResponse.json(
        { error: 'Only the team leader can approve or reject join requests' },
        { status: 403 },
      );
    }
    if (reqRow.direction === 'invite' && !isTargetUser) {
      return NextResponse.json(
        { error: 'Only the invited player can accept or reject this invite' },
        { status: 403 },
      );
    }

    if (decision === 'accept') {
      const { count: memberCount } = await supabaseAdmin
        .from('finder_team_members')
        .select('id', { count: 'exact', head: true })
        .eq('team_id', team.id);

      if ((memberCount ?? 0) >= (team.max_players ?? 6)) {
        return NextResponse.json(
          { error: 'Team is already full (6/6)' },
          { status: 400 },
        );
      }

      const { error: memErr } = await supabaseAdmin
        .from('finder_team_members')
        .upsert(
          {
            team_id: team.id,
            user_id: reqRow.user_id,
            role: 'member',
          },
          { onConflict: 'team_id,user_id' },
        );

      if (memErr) {
        return NextResponse.json(
          { error: 'Failed to add member', message: memErr.message },
          { status: 500 },
        );
      }
    }

    const nextStatus = decision === 'accept' ? 'accepted' : 'rejected';

    await supabaseAdmin
      .from('finder_team_requests')
      .update({
        status: nextStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', requestId);

    // Keep in-app notification state in sync so Accept/Reject buttons disappear
    try {
      const { data: inviteNotifs } = await supabaseAdmin
        .from('user_notifications')
        .select('id, data')
        .eq('user_id', reqRow.user_id)
        .eq('type', 'finder_team_invite')
        .filter('data->>request_id', 'eq', requestId);

      for (const n of inviteNotifs ?? []) {
        const existingData =
          n.data && typeof n.data === 'object'
            ? (n.data as Record<string, unknown>)
            : {};
        await supabaseAdmin
          .from('user_notifications')
          .update({
            is_read: true,
            data: {
              ...existingData,
              approval_status: nextStatus,
            },
          })
          .eq('id', n.id);
      }
    } catch (syncErr) {
      console.error('[team-finder] notification sync error:', syncErr);
    }

    return NextResponse.json({ ok: true });
  }

  if (action === 'leave_or_remove') {
    const teamId = String(body.teamId ?? '').trim();
    const targetUserId = String(body.targetUserId ?? userId).trim();
    if (!teamId) {
      return NextResponse.json({ error: 'teamId required' }, { status: 400 });
    }

    const { data: team } = await supabaseAdmin
      .from('finder_teams')
      .select('id, leader_id')
      .eq('id', teamId)
      .maybeSingle();

    if (!team) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }

    const isLeader = String(team.leader_id) === userId;
    if (targetUserId !== userId && !isLeader) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (targetUserId === String(team.leader_id)) {
      // Leader disbands the team
      await supabaseAdmin.from('finder_teams').delete().eq('id', teamId);
      return NextResponse.json({ ok: true, disbanded: true });
    }

    await supabaseAdmin
      .from('finder_team_members')
      .delete()
      .eq('team_id', teamId)
      .eq('user_id', targetUserId);

    return NextResponse.json({ ok: true });
  }

  if (action === 'update_team') {
    const teamId = String(body.teamId ?? '').trim();
    if (!teamId) {
      return NextResponse.json({ error: 'teamId required' }, { status: 400 });
    }

    const { data: team } = await supabaseAdmin
      .from('finder_teams')
      .select('id, leader_id')
      .eq('id', teamId)
      .maybeSingle();

    if (!team) {
      return NextResponse.json({ error: 'Team not found' }, { status: 404 });
    }
    if (String(team.leader_id) !== userId) {
      return NextResponse.json(
        { error: 'Only the team leader can update team details' },
        { status: 403 },
      );
    }

    const patch: Record<string, unknown> = {};
    if (typeof body.name === 'string' && body.name.trim()) {
      patch.name = body.name.trim().slice(0, 50);
    }
    if (body.description !== undefined) {
      const desc =
        typeof body.description === 'string' ? body.description.trim() : '';
      patch.description = desc ? desc.slice(0, 300) : null;
    }
    if (body.iconUrl !== undefined) {
      const url =
        typeof body.iconUrl === 'string' ? body.iconUrl.trim() : '';
      patch.icon_url = url || null;
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: 'No fields provided to update' },
        { status: 400 },
      );
    }

    const { data: updatedTeam, error: updErr } = await supabaseAdmin
      .from('finder_teams')
      .update(patch)
      .eq('id', teamId)
      .select()
      .single();

    if (updErr) {
      return NextResponse.json(
        { error: 'Failed to update team', message: updErr.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: { team: updatedTeam } });
  }

  return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
}

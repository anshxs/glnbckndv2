import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/tournaments/[id]/my-room
 * Secure room credentials delivery.
 * Only returns room ID and password if the authenticated user's entry
 * is assigned to the current active group and room availability time has been reached.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to access tournament room details.');
  }

  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    // 1. Verify tournament exists
    const { data: tournament, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, status, results_submitted, result_verified, payout_status')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    if (tournament.payout_status && tournament.payout_status.toLowerCase() === 'paid') {
      return jsonSuccess({
        available: false,
        message: 'This tournament has concluded and payouts have been completed.',
        entry_name: null,
        team_name: null,
        team_members: [],
        group_id: null,
        group_name: null,
        slot_number: null,
        room_id: null,
        room_password: null,
        result: null,
      });
    }

    // 2. Locate user's active entry in this tournament
    // Either captain or team member
    let entryId: string | null = null;
    let entryName: string | null = null;
    let captainId: string | null = null;

    const { data: captainEntry } = await supabaseAdmin
      .from('tournament_entries')
      .select('id, entry_name, status, captain_id')
      .eq('tournament_id', id)
      .eq('captain_id', authUser.id)
      .neq('status', 'eliminated')
      .neq('status', 'withdrawn')
      .maybeSingle();

    if (captainEntry) {
      entryId = captainEntry.id;
      entryName = captainEntry.entry_name;
      captainId = captainEntry.captain_id;
    } else {
      const { data: membership } = await supabaseAdmin
        .from('tournament_entry_members')
        .select(`
          entry_id,
          entry:tournament_entries!inner(id, tournament_id, entry_name, status, captain_id)
        `)
        .eq('user_id', authUser.id)
        .eq('entry.tournament_id', id)
        .neq('entry.status', 'eliminated')
        .neq('entry.status', 'withdrawn')
        .maybeSingle();

      if (membership && membership.entry) {
        entryId = (membership.entry as any).id;
        entryName = (membership.entry as any).entry_name;
        captainId = (membership.entry as any).captain_id;
      } else {
        // Fallback: Check if user is recorded in tournament_participants.team_members JSON
        const { data: jsonPart } = await supabaseAdmin
          .from('tournament_participants')
          .select('id, participant_id, team_name')
          .eq('tournament_id', id)
          .contains('team_members', JSON.stringify([{ user_id: authUser.id }]))
          .maybeSingle();

        if (jsonPart) {
          captainId = jsonPart.participant_id;
          const { data: capEntry } = await supabaseAdmin
            .from('tournament_entries')
            .select('id, entry_name, status, captain_id')
            .eq('tournament_id', id)
            .eq('captain_id', jsonPart.participant_id)
            .neq('status', 'eliminated')
            .neq('status', 'withdrawn')
            .maybeSingle();

          if (capEntry) {
            entryId = capEntry.id;
            entryName = capEntry.entry_name;
          }
        }
      }
    }

    if (!entryId) {
      return jsonSuccess({
        available: false,
        message: 'No active competitor entry found for this tournament.',
        entry_name: null,
        team_name: null,
        team_members: [],
        group_id: null,
        group_name: null,
        slot_number: null,
        room_id: null,
        room_password: null,
        result: null,
      });
    }

    // 3. Fetch team members with profiles
    const { data: rawMembers } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('id, user_id, role')
      .eq('entry_id', entryId);

    // Also check tournament_participants for team members
    let participantRecord: any = null;
    const { data: directPart } = await supabaseAdmin
      .from('tournament_participants')
      .select('team_members, participant_id')
      .eq('tournament_id', id)
      .eq('participant_id', authUser.id)
      .maybeSingle();

    if (directPart) {
      participantRecord = directPart;
    } else if (captainId) {
      const { data: capPart } = await supabaseAdmin
        .from('tournament_participants')
        .select('team_members, participant_id')
        .eq('tournament_id', id)
        .eq('participant_id', captainId)
        .maybeSingle();
      participantRecord = capPart;
    }

    const partTeamMembers = Array.isArray(participantRecord?.team_members)
      ? participantRecord.team_members
      : [];

    const memberIdSet = new Set<string>();
    const memberRoleMap = new Map<string, string>();
    const memberFFMap = new Map<string, { ffuid?: string; ffname?: string }>();

    for (const m of rawMembers || []) {
      if (m.user_id) {
        memberIdSet.add(m.user_id);
        memberRoleMap.set(m.user_id, m.role || 'player');
      }
    }

    for (const pm of partTeamMembers) {
      if (pm && pm.user_id) {
        memberIdSet.add(pm.user_id);
        if (!memberRoleMap.has(pm.user_id)) {
          memberRoleMap.set(pm.user_id, pm.role || 'player');
        }
        memberFFMap.set(pm.user_id, { ffuid: pm.ffuid, ffname: pm.ffname });
      }
    }

    // Always ensure authUser or captain is included
    if (memberIdSet.size === 0) {
      memberIdSet.add(authUser.id);
      memberRoleMap.set(authUser.id, 'captain');
    }

    const memberIds = Array.from(memberIdSet);
    const profilesMap = new Map<string, any>();

    if (memberIds.length > 0) {
      const { data: profiles, error: profError } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, ffuid, ffname')
        .in('id', memberIds);

      if (profError) {
        console.error('[My Room Profile Error]:', profError);
      }

      if (profiles) {
        for (const p of profiles) {
          profilesMap.set(p.id, p);
        }
      }
    }

    const teamMembers = memberIds.map((uid) => {
      const prof = profilesMap.get(uid);
      const ff = memberFFMap.get(uid);
      const role = memberRoleMap.get(uid) || 'player';
      const isCaptain = role === 'captain' || uid === authUser.id;

      return {
        id: uid,
        user_id: uid,
        role: isCaptain ? 'captain' : role,
        is_captain: isCaptain,
        name: prof?.name || prof?.username || 'Player',
        username: prof?.username || '',
        avatar_url: prof?.avatarurl || null,
        ffuid: prof?.ffuid || ff?.ffuid || '',
        ffname: prof?.ffname || ff?.ffname || '',
      };
    });

    // 4. Find the latest group assignment for this entry
    const { data: groupEntry } = await supabaseAdmin
      .from('tournament_group_entries')
      .select(`
        id,
        group_id,
        slot_number,
        status,
        group:tournament_groups(
          id,
          stage_id,
          group_name,
          group_number,
          status,
          scheduled_at,
          host_id,
          stage:tournament_stages(id, stage_name, stage_number)
        )
      `)
      .eq('entry_id', entryId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!groupEntry || !groupEntry.group) {
      return jsonSuccess({
        available: false,
        message: 'Your entry has not yet been assigned to a group lobby.',
        entry_name: entryName,
        team_name: entryName,
        team_members: teamMembers,
        group_id: null,
        group_name: null,
        stage_name: null,
        slot_number: null,
        room_id: null,
        room_password: null,
        result: null,
      });
    }

    const group = groupEntry.group as any;
    const groupId = group.id;

    // 5. Fetch group results (both user result and full group leaderboard)
    let groupResult: any = null;
    let allGroupResultsFormatted: any[] = [];

    const { data: allGroupResults } = await supabaseAdmin
      .from('tournament_group_results')
      .select(`
        id,
        entry_id,
        rank,
        kills,
        placement_points,
        bonus_points,
        penalty_points,
        total_points,
        verified,
        entry:tournament_entries(id, entry_name)
      `)
      .eq('group_id', groupId)
      .order('rank', { ascending: true });

    if (allGroupResults && allGroupResults.length > 0) {
      allGroupResultsFormatted = allGroupResults.map((r: any) => ({
        id: r.id,
        entry_id: r.entry_id,
        team_name: (r.entry as any)?.entry_name || 'Team',
        rank: r.rank,
        kills: r.kills,
        placement_points: Number(r.placement_points || 0),
        bonus_points: Number(r.bonus_points || 0),
        penalty_points: Number(r.penalty_points || 0),
        total_points: Number(r.total_points || 0),
        verified: r.verified,
        is_advanced: false,
        is_my_entry: r.entry_id === entryId,
      }));

      const myRes = allGroupResultsFormatted.find((r) => r.entry_id === entryId);
      if (myRes) {
        groupResult = myRes;
      }
    }

    // 6. Check if next stage groups have been assigned to this entry
    let isNextStageAnnounced = false;
    if (group.stage?.stage_number) {
      const nextStageNum = Number(group.stage.stage_number) + 1;
      const { data: nextStage } = await supabaseAdmin
        .from('tournament_stages')
        .select(`
          id,
          groups:tournament_groups(id)
        `)
        .eq('tournament_id', id)
        .eq('stage_number', nextStageNum)
        .maybeSingle();

      if (nextStage && Array.isArray((nextStage as any).groups) && (nextStage as any).groups.length > 0) {
        const nextGroupIds = (nextStage as any).groups.map((g: any) => g.id);
        const { data: nextEntry } = await supabaseAdmin
          .from('tournament_group_entries')
          .select('id')
          .in('group_id', nextGroupIds)
          .eq('entry_id', entryId)
          .maybeSingle();

        if (nextEntry) {
          isNextStageAnnounced = true;
        }
      }
    }

    // 6b. Fetch assigned match host if available
    let hostName: string | null = null;
    let hostPhone: string | null = null;
    if (group.host_id) {
      const { data: hostRecord } = await supabaseAdmin
        .from('tournament_hosts')
        .select('name, phone')
        .eq('id', group.host_id)
        .maybeSingle();

      if (hostRecord) {
        hostName = hostRecord.name;
        hostPhone = hostRecord.phone;
      }
    }

    // Base shared payload
    const baseInfo = {
      entry_id: entryId,
      entry_name: entryName,
      team_name: entryName,
      team_members: teamMembers,
      group_id: groupId,
      group_name: group.group_name,
      group_number: group.group_number,
      stage_id: group.stage_id || group.stage?.id,
      stage_name: group.stage?.stage_name || 'Stage 1',
      stage_number: group.stage?.stage_number || 1,
      slot_number: groupEntry.slot_number,
      scheduled_at: group.scheduled_at,
      results_submitted: tournament.results_submitted,
      result: groupResult,
      group_results: allGroupResultsFormatted,
      is_next_stage_announced: isNextStageAnnounced,
      host_name: hostName,
      host_phone: hostPhone,
    };

    // 7. Fetch room credentials for this specific group
    const { data: room, error: roomError } = await supabaseAdmin
      .from('tournament_group_rooms')
      .select('id, room_id, room_password, status, available_at, expires_at')
      .eq('group_id', groupId)
      .maybeSingle();

    // Check if group room credentials exist
    const effectiveRoomId = (room?.room_id || '').trim();
    const effectiveRoomPass = (room?.room_password || '').trim();
    const hasAnyCredentials = Boolean(effectiveRoomId || effectiveRoomPass);

    if (!hasAnyCredentials) {
      return jsonSuccess({
        ...baseInfo,
        available: false,
        message: 'Room credentials have not been created by the tournament host yet.',
        room_id: null,
        room_password: null,
        room_pass: null,
      });
    }

    // 8. Check room expiration
    const now = new Date();
    const isExpired = room?.expires_at && new Date(room.expires_at) < now;

    if (isExpired) {
      return jsonSuccess({
        ...baseInfo,
        available: false,
        message: 'Room credentials for this match have expired.',
        room_id: null,
        room_password: null,
        room_pass: null,
      });
    }

    // 9. Return room credentials safely (both room_password and room_pass for compatibility)
    return jsonSuccess({
      ...baseInfo,
      available: true,
      room_id: effectiveRoomId,
      room_password: effectiveRoomPass,
      room_pass: effectiveRoomPass,
      expires_at: room?.expires_at || null,
      available_at: room?.available_at || null,
    });
  } catch (err: any) {
    console.error('[My Room Exception]:', err);
    return jsonError('Internal server error loading room details', 500, err?.message);
  }
}

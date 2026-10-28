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
      .select('id, tournament_name, status, results_submitted')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // 2. Locate user's active entry in this tournament
    // Either captain or team member
    let entryId: string | null = null;
    let entryName: string | null = null;

    const { data: captainEntry } = await supabaseAdmin
      .from('tournament_entries')
      .select('id, entry_name, status')
      .eq('tournament_id', id)
      .eq('captain_id', authUser.id)
      .neq('status', 'eliminated')
      .neq('status', 'withdrawn')
      .maybeSingle();

    if (captainEntry) {
      entryId = captainEntry.id;
      entryName = captainEntry.entry_name;
    } else {
      const { data: membership } = await supabaseAdmin
        .from('tournament_entry_members')
        .select(`
          entry_id,
          entry:tournament_entries!inner(id, tournament_id, entry_name, status)
        `)
        .eq('user_id', authUser.id)
        .eq('entry.tournament_id', id)
        .neq('entry.status', 'eliminated')
        .neq('entry.status', 'withdrawn')
        .maybeSingle();

      if (membership && membership.entry) {
        entryId = (membership.entry as any).id;
        entryName = (membership.entry as any).entry_name;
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
      .select(`
        id,
        user_id,
        role,
        profile:sensitive_userdata(id, name, username, avatarurl, ffuid, ffname)
      `)
      .eq('entry_id', entryId);

    const teamMembers = (rawMembers || []).map((m: any) => ({
      id: m.id,
      user_id: m.user_id,
      role: m.role || 'player',
      is_captain: m.role === 'captain' || m.user_id === authUser.id,
      name: m.profile?.name || m.profile?.username || 'Player',
      username: m.profile?.username || '',
      avatar_url: m.profile?.avatarurl || null,
      ffuid: m.profile?.ffuid || '',
      ffname: m.profile?.ffname || '',
    }));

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

    // 5. Fetch group result if available
    let groupResult: any = null;
    const { data: res } = await supabaseAdmin
      .from('tournament_group_results')
      .select('*')
      .eq('group_id', groupId)
      .eq('entry_id', entryId)
      .maybeSingle();

    if (res) {
      groupResult = {
        rank: res.rank,
        kills: res.kills,
        placement_points: Number(res.placement_points || 0),
        bonus_points: Number(res.bonus_points || 0),
        penalty_points: Number(res.penalty_points || 0),
        total_points: Number(res.total_points || 0),
        verified: res.verified,
      };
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
      is_next_stage_announced: isNextStageAnnounced,
    };

    // 7. Fetch room credentials for this specific group
    const { data: room, error: roomError } = await supabaseAdmin
      .from('tournament_group_rooms')
      .select('id, room_id, room_password, status, available_at, expires_at')
      .eq('group_id', groupId)
      .maybeSingle();

    if (roomError || !room) {
      return jsonSuccess({
        ...baseInfo,
        available: false,
        message: 'Room credentials have not been created by the tournament host yet.',
        room_id: null,
        room_password: null,
      });
    }

    // 8. Check room schedule & expiration
    const now = new Date();
    const isRoomActive = room.status === 'active';
    const hasStarted = !room.available_at || new Date(room.available_at) <= now;
    const isExpired = room.expires_at && new Date(room.expires_at) < now;

    if (!isRoomActive || !hasStarted) {
      return jsonSuccess({
        ...baseInfo,
        available: false,
        message: 'Room credentials are not ready yet. They will appear here before match time.',
        available_at: room.available_at,
        room_id: null,
        room_password: null,
      });
    }

    if (isExpired) {
      return jsonSuccess({
        ...baseInfo,
        available: false,
        message: 'Room credentials for this match have expired.',
        room_id: null,
        room_password: null,
      });
    }

    // 9. Return room credentials safely
    return jsonSuccess({
      ...baseInfo,
      available: true,
      room_id: room.room_id,
      room_password: room.room_password,
      expires_at: room.expires_at,
    });
  } catch (err: any) {
    console.error('[My Room Exception]:', err);
    return jsonError('Internal server error loading room details', 500, err?.message);
  }
}

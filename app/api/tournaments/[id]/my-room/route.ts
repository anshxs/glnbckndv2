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
        room_id: null,
        room_password: null,
      });
    }

    // 3. Find the latest group assignment for this entry
    const { data: groupEntry } = await supabaseAdmin
      .from('tournament_group_entries')
      .select(`
        id,
        group_id,
        slot_number,
        status,
        group:tournament_groups(
          id,
          group_name,
          group_number,
          status,
          scheduled_at,
          stage:tournament_stages(stage_name, stage_number)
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
        room_id: null,
        room_password: null,
      });
    }

    const group = groupEntry.group as any;
    const groupId = group.id;

    // 4. Fetch room credentials for this specific group
    const { data: room, error: roomError } = await supabaseAdmin
      .from('tournament_group_rooms')
      .select('id, room_id, room_password, status, available_at, expires_at')
      .eq('group_id', groupId)
      .maybeSingle();

    if (roomError || !room) {
      return jsonSuccess({
        available: false,
        message: 'Room credentials have not been created by the tournament host yet.',
        entry_name: entryName,
        group_name: group.group_name,
        slot_number: groupEntry.slot_number,
        scheduled_at: group.scheduled_at,
        room_id: null,
        room_password: null,
      });
    }

    // 5. Check room schedule & expiration
    const now = new Date();
    const isRoomActive = room.status === 'active';
    const hasStarted = !room.available_at || new Date(room.available_at) <= now;
    const isExpired = room.expires_at && new Date(room.expires_at) < now;

    if (!isRoomActive || !hasStarted) {
      return jsonSuccess({
        available: false,
        message: 'Room credentials are not ready yet. They will appear here before match time.',
        available_at: room.available_at,
        entry_name: entryName,
        group_name: group.group_name,
        slot_number: groupEntry.slot_number,
        scheduled_at: group.scheduled_at,
        room_id: null,
        room_password: null,
      });
    }

    if (isExpired) {
      return jsonSuccess({
        available: false,
        message: 'Room credentials for this match have expired.',
        entry_name: entryName,
        group_name: group.group_name,
        room_id: null,
        room_password: null,
      });
    }

    // 6. Return room credentials safely
    return jsonSuccess({
      available: true,
      room_id: room.room_id,
      room_password: room.room_password,
      entry_name: entryName,
      group_name: group.group_name,
      group_number: group.group_number,
      stage_name: group.stage?.stage_name,
      slot_number: groupEntry.slot_number,
      scheduled_at: group.scheduled_at,
      expires_at: room.expires_at,
      results_submitted: tournament.results_submitted,
    });
  } catch (err: any) {
    console.error('[My Room Exception]:', err);
    return jsonError('Internal server error loading room details', 500, err?.message);
  }
}

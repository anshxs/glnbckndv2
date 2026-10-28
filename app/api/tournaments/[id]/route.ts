import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/tournaments/[id]
 * Fetch detailed tournament profile, game information, stage roadmap,
 * and user's registration/entry/group state.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    const user = await getAuthenticatedUser(req);

    // Fetch tournament with game details and current stage info
    const { data: tournament, error: tournamentError } = await supabaseAdmin
      .from('tournaments')
      .select(
        `
        *,
        game:games(id, name, icon_url, slug)
      `
      )
      .eq('id', id)
      .single();

    if (tournamentError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // Fetch tournament stages roadmap summary
    const { data: stages } = await supabaseAdmin
      .from('tournament_stages')
      .select('id, stage_number, stage_name, stage_type, status, group_size, groups_count, qualification_count, starts_at, ends_at')
      .eq('tournament_id', id)
      .order('stage_number', { ascending: true });

    let userStatus = {
      is_registered: false,
      participant: null as any,
      entry: null as any,
      entry_members: [] as any[],
      current_group: null as any,
      room_available: false,
    };

    if (user) {
      // 1. Fetch participant record
      const { data: participant } = await supabaseAdmin
        .from('tournament_participants')
        .select('*')
        .eq('tournament_id', id)
        .eq('participant_id', user.id)
        .maybeSingle();

      if (participant) {
        userStatus.is_registered = true;
        userStatus.participant = participant;

        // 2. Fetch entry record (where user is captain OR member)
        // Check if user is captain of an entry
        let { data: entry } = await supabaseAdmin
          .from('tournament_entries')
          .select('*')
          .eq('tournament_id', id)
          .eq('captain_id', user.id)
          .maybeSingle();

        // If not captain, check if user is a member of any entry in this tournament
        if (!entry) {
          const { data: membership } = await supabaseAdmin
            .from('tournament_entry_members')
            .select('entry_id, role, tournament_entries!inner(*)')
            .eq('user_id', user.id)
            .eq('tournament_entries.tournament_id', id)
            .maybeSingle();

          if (membership && membership.tournament_entries) {
            entry = membership.tournament_entries as any;
          }
        }

        if (entry) {
          userStatus.entry = entry;

          // Fetch team members
          const { data: members } = await supabaseAdmin
            .from('tournament_entry_members')
            .select('id, user_id, role, joined_at')
            .eq('entry_id', entry.id);

          userStatus.entry_members = members || [];

          // 3. Check current group assignment
          const { data: groupEntry } = await supabaseAdmin
            .from('tournament_group_entries')
            .select(`
              id,
              slot_number,
              seed,
              status,
              group:tournament_groups(
                id,
                stage_id,
                group_number,
                group_name,
                status,
                scheduled_at,
                stage:tournament_stages(id, stage_name, stage_number)
              )
            `)
            .eq('entry_id', entry.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (groupEntry && groupEntry.group) {
            userStatus.current_group = {
              group_id: (groupEntry.group as any).id,
              group_name: (groupEntry.group as any).group_name,
              group_status: (groupEntry.group as any).status,
              slot_number: groupEntry.slot_number,
              scheduled_at: (groupEntry.group as any).scheduled_at,
              stage_name: (groupEntry.group as any).stage?.stage_name,
              stage_number: (groupEntry.group as any).stage?.stage_number,
            };

            // Check if group room is available
            const now = new Date().toISOString();
            const { data: room } = await supabaseAdmin
              .from('tournament_group_rooms')
              .select('id, status, available_at, expires_at')
              .eq('group_id', (groupEntry.group as any).id)
              .maybeSingle();

            if (room && room.status === 'active') {
              const isAvailable = !room.available_at || new Date(room.available_at).toISOString() <= now;
              const isNotExpired = !room.expires_at || new Date(room.expires_at).toISOString() > now;
              userStatus.room_available = isAvailable && isNotExpired;
            }
          }
        }
      }
    }

    if (tournament && stages && stages.length > 0) {
      if (!tournament.settings || typeof tournament.settings !== 'object') {
        tournament.settings = {};
      }
      tournament.settings.stages_count = stages.length;
      tournament.stages_count = stages.length;
    }

    return jsonSuccess({
      tournament,
      stages: stages || [],
      user_status: userStatus,
    });
  } catch (err: any) {
    console.error('[Tournament Detail Exception]:', err);
    return jsonError('Internal server error loading tournament details', 500, err?.message);
  }
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonForbidden } from '@/lib/api-response';

/**
 * GET /api/host/matches
 * Fetches all tournament stage groups assigned to the currently authenticated host.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    // 1. Verify user is registered as an active tournament host
    const { data: host, error: hostError } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, name, phone, is_active, notes, created_at')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (hostError) {
      console.error('[Host Matches] Error querying tournament_hosts:', hostError);
      return jsonError('Failed to query host profile', 500);
    }

    if (!host) {
      return jsonForbidden('You are not registered as an active tournament host');
    }

    // 2. Fetch all active/pending groups assigned to this host (hide completed)
    const { data: groups, error: groupsError } = await supabaseAdmin
      .from('tournament_groups')
      .select('*')
      .eq('host_id', host.id)
      .neq('status', 'completed')
      .order('scheduled_at', { ascending: true });

    if (groupsError) {
      console.error('[Host Matches] Error querying tournament_groups:', groupsError);
      return jsonError('Failed to query assigned groups', 500);
    }

    if (!groups || groups.length === 0) {
      return jsonSuccess({
        host,
        matches: [],
      });
    }

    const groupIds = groups.map((g) => g.id);
    const stageIds = Array.from(new Set(groups.map((g) => g.stage_id).filter(Boolean)));

    // 3. Fetch rooms for groups
    const { data: rooms } = await supabaseAdmin
      .from('tournament_group_rooms')
      .select('*')
      .in('group_id', groupIds);

    const roomsMap: Record<string, any> = {};
    if (rooms) {
      for (const r of rooms) {
        roomsMap[r.group_id] = r;
      }
    }

    // 4. Fetch stages
    const { data: stages } = await supabaseAdmin
      .from('tournament_stages')
      .select('*')
      .in('id', stageIds);

    const stagesMap: Record<string, any> = {};
    const tournamentIds = new Set<string>();
    if (stages) {
      for (const s of stages) {
        stagesMap[s.id] = s;
        if (s.tournament_id) tournamentIds.add(s.tournament_id);
      }
    }

    // 5. Fetch tournaments
    const { data: tournaments } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, image_url, banner_url, categories')
      .in('id', Array.from(tournamentIds));

    const tournamentsMap: Record<string, any> = {};
    if (tournaments) {
      for (const t of tournaments) {
        tournamentsMap[t.id] = t;
      }
    }

    // 6. Fetch entry counts per group
    const { data: entryCounts } = await supabaseAdmin
      .from('tournament_group_entries')
      .select('group_id')
      .in('group_id', groupIds);

    const countsMap: Record<string, number> = {};
    if (entryCounts) {
      for (const ec of entryCounts) {
        countsMap[ec.group_id] = (countsMap[ec.group_id] || 0) + 1;
      }
    }

    // 7. Assemble matches
    const matches = groups.map((g) => {
      const stage = stagesMap[g.stage_id] || null;
      const tournament = stage ? tournamentsMap[stage.tournament_id] || null : null;
      const room = roomsMap[g.id] || null;

      return {
        group_id: g.id,
        group_name: g.group_name || 'Group',
        group_number: g.group_number || 1,
        group_status: g.status || 'pending',
        scheduled_at: g.scheduled_at || null,
        stage_id: stage?.id || '',
        stage_name: stage?.stage_name || 'Stage',
        stage_number: stage?.stage_number || 1,
        tournament_id: tournament?.id || '',
        tournament_name: tournament?.tournament_name || 'Tournament',
        tournament_banner_url: tournament?.banner_url || tournament?.image_url || null,
        game_name: tournament?.categories || null,
        room_id: room?.room_id || null,
        room_password: room?.room_password || null,
        room_status: room?.status || null,
        entries_count: countsMap[g.id] || 0,
      };
    });

    return jsonSuccess({
      host,
      matches,
    });
  } catch (err: any) {
    console.error('[Host Matches Exception]:', err);
    return jsonError(err?.message || 'Internal server error', 500);
  }
}

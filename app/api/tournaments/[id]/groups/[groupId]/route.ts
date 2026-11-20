import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string; groupId: string }>;
}

/**
 * GET /api/tournaments/[id]/groups/[groupId]
 * Returns the specific lobby information:
 * - Group schedule and status
 * - Assigned entries / roster
 * - Live or final leaderboard / results with points breakdown & qualification indicators
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id, groupId } = await context.params;

    if (!id || !groupId) {
      return jsonError('Tournament ID and Group ID are required', 400);
    }

    // 1. Fetch group with stage details
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select(`
        id,
        stage_id,
        group_number,
        group_name,
        max_entries,
        status,
        scheduled_at,
        settings,
        stage:tournament_stages(
          id,
          tournament_id,
          stage_number,
          stage_name,
          stage_type,
          qualification_count
        )
      `)
      .eq('id', groupId)
      .single();

    if (groupError || !group) {
      return jsonNotFound('Group lobby not found');
    }

    const stage = group.stage as any;
    if (stage?.tournament_id !== id) {
      return jsonError('Group does not belong to this tournament', 400);
    }

    // 2. Fetch assigned group entries
    const { data: groupEntries, error: geError } = await supabaseAdmin
      .from('tournament_group_entries')
      .select(`
        id,
        slot_number,
        seed,
        status,
        assignment_source,
        created_at,
        entry:tournament_entries(
          id,
          entry_name,
          entry_type,
          captain_id,
          status
        )
      `)
      .eq('group_id', groupId)
      .order('slot_number', { ascending: true, nullsFirst: false });

    if (geError) {
      console.error('[Group Entries Error]:', geError);
    }

    // 3. Fetch group results / leaderboard
    const { data: results, error: resultsError } = await supabaseAdmin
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
        result_data,
        verified,
        verified_at,
        host_remarks,
        entry:tournament_entries(
          id,
          entry_name,
          entry_type
        )
      `)
      .eq('group_id', groupId)
      .order('rank', { ascending: true });

    if (resultsError) {
      console.error('[Group Results Error]:', resultsError);
    }

    const qualCount = stage?.qualification_count || 0;
    const formattedResults = (results || []).map((r) => {
      const placementPoints = Number(r.placement_points) || 0;
      const kills = Number(r.kills) || 0;
      const bonusPoints = Number(r.bonus_points) || 0;
      const penaltyPoints = Number(r.penalty_points) || 0;
      const totalPoints = placementPoints + kills + bonusPoints - penaltyPoints;

      return {
        ...r,
        placement_points: placementPoints,
        kills: kills,
        bonus_points: bonusPoints,
        penalty_points: penaltyPoints,
        total_points: totalPoints,
        is_qualifying: qualCount > 0 ? r.rank <= qualCount : false,
      };
    });

    return jsonSuccess({
      group: {
        id: group.id,
        stage_id: group.stage_id,
        group_number: group.group_number,
        group_name: group.group_name,
        max_entries: group.max_entries,
        status: group.status,
        scheduled_at: group.scheduled_at,
        stage: {
          id: stage?.id,
          stage_number: stage?.stage_number,
          stage_name: stage?.stage_name,
          stage_type: stage?.stage_type,
          qualification_count: qualCount,
        },
      },
      entries: (groupEntries || []).map((ge) => ({
        id: ge.id,
        slot_number: ge.slot_number,
        seed: ge.seed,
        status: ge.status,
        assignment_source: ge.assignment_source,
        entry: ge.entry,
      })),
      standings: formattedResults,
      has_results: formattedResults.length > 0,
    });
  } catch (err: any) {
    console.error('[Group Detail Exception]:', err);
    return jsonError('Internal server error loading group lobby', 500, err?.message);
  }
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/tournaments/[id]/my-journey
 * Visual Tournament Journey Timeline for a player or team:
 * Traces Stage 1 -> Group -> Result -> Advancement -> Stage 2 -> Final.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to view your tournament journey.');
  }

  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    // 1. Fetch tournament
    const { data: tournament, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, status, results_submitted')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // 2. Locate user's entry (as captain or roster member)
    let entry: any = null;

    const { data: captainEntry } = await supabaseAdmin
      .from('tournament_entries')
      .select('*')
      .eq('tournament_id', id)
      .eq('captain_id', authUser.id)
      .maybeSingle();

    if (captainEntry) {
      entry = captainEntry;
    } else {
      const { data: memberEntry } = await supabaseAdmin
        .from('tournament_entry_members')
        .select('entry_id, role, tournament_entries!inner(*)')
        .eq('user_id', authUser.id)
        .eq('tournament_entries.tournament_id', id)
        .maybeSingle();

      if (memberEntry && memberEntry.tournament_entries) {
        entry = memberEntry.tournament_entries;
      } else {
        // Fallback to check tournament_participants team_members JSON
        const { data: jsonPart } = await supabaseAdmin
          .from('tournament_participants')
          .select('participant_id')
          .eq('tournament_id', id)
          .contains('team_members', JSON.stringify([{ user_id: authUser.id }]))
          .maybeSingle();

        if (jsonPart?.participant_id) {
          const { data: capEntry } = await supabaseAdmin
            .from('tournament_entries')
            .select('*')
            .eq('tournament_id', id)
            .eq('captain_id', jsonPart.participant_id)
            .maybeSingle();
          entry = capEntry;
        }
      }
    }

    if (!entry) {
      return jsonSuccess({
        has_entry: false,
        message: 'No active entry found for this tournament.',
        journey: [],
      });
    }

    // 3. Fetch all stages in this tournament
    const { data: stages } = await supabaseAdmin
      .from('tournament_stages')
      .select('id, stage_number, stage_name, stage_type, status, qualification_count')
      .eq('tournament_id', id)
      .order('stage_number', { ascending: true });

    // 4. Fetch all group assignments for this entry
    const { data: groupEntries } = await supabaseAdmin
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
          scheduled_at
        )
      `)
      .eq('entry_id', entry.id);

    // 5. Fetch all group results for this entry
    const { data: results } = await supabaseAdmin
      .from('tournament_group_results')
      .select('*')
      .eq('entry_id', entry.id);

    // 6. Fetch all advancements for this entry
    const { data: advancements } = await supabaseAdmin
      .from('tournament_advancements')
      .select('*')
      .eq('entry_id', entry.id)
      .eq('tournament_id', id);

    // Map group assignments by stage_id
    const groupMap: Record<string, any> = {};
    const assignedGroupIds: string[] = [];
    for (const ge of groupEntries || []) {
      const g = (ge.group as any);
      if (g && g.stage_id) {
        groupMap[g.stage_id] = {
          ...g,
          slot_number: ge.slot_number,
          entry_status: ge.status,
        };
        assignedGroupIds.push(g.id);
      }
    }

    // Fetch full group results for each assigned group (all competitor teams)
    const allGroupResultsMap: Record<string, any[]> = {};
    if (assignedGroupIds.length > 0) {
      const { data: allGroupResults } = await supabaseAdmin
        .from('tournament_group_results')
        .select(`
          id,
          group_id,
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
        .in('group_id', assignedGroupIds)
        .order('rank', { ascending: true });

      if (allGroupResults) {
        for (const gr of allGroupResults) {
          if (!allGroupResultsMap[gr.group_id]) {
            allGroupResultsMap[gr.group_id] = [];
          }
          const placementPts = Number(gr.placement_points || 0);
          const killsPts = Number(gr.kills || 0);
          const bonusPts = Number(gr.bonus_points || 0);
          const penaltyPts = Number(gr.penalty_points || 0);
          const totalPts = placementPts + killsPts + bonusPts - penaltyPts;

          allGroupResultsMap[gr.group_id].push({
            id: gr.id,
            entry_id: gr.entry_id,
            team_name: (gr.entry as any)?.entry_name || 'Team',
            rank: gr.rank,
            kills: gr.kills,
            placement_points: placementPts,
            bonus_points: bonusPts,
            penalty_points: penaltyPts,
            total_points: totalPts,
            verified: gr.verified,
            is_advanced: false,
            is_my_entry: gr.entry_id === entry.id,
          });
        }
      }
    }

    // Map results by group_id
    const resultMap: Record<string, any> = {};
    for (const r of results || []) {
      resultMap[r.group_id] = r;
    }

    // Map advancements by from_stage_id
    const advancementMap: Record<string, any> = {};
    for (const adv of advancements || []) {
      if (adv.from_stage_id) {
        advancementMap[adv.from_stage_id] = adv;
      }
    }

    // Build chronological journey timeline
    const journey = (stages || []).map((stage) => {
      const assignedGroup = groupMap[stage.id];
      const result = assignedGroup ? resultMap[assignedGroup.id] : null;
      const advancement = advancementMap[stage.id];

      const qualCount = stage.qualification_count || 0;
      const isQualified =
        advancement != null ||
        (result != null && qualCount > 0 && result.rank <= qualCount);

      const stageGroupResults = assignedGroup
        ? (allGroupResultsMap[assignedGroup.id] || []).map((r) => ({
            ...r,
            is_advanced: qualCount > 0 ? r.rank <= qualCount : false,
          }))
        : [];

      return {
        stage_id: stage.id,
        stage_number: stage.stage_number,
        stage_name: stage.stage_name,
        stage_type: stage.stage_type,
        stage_status: stage.status,
        has_participated: assignedGroup != null,
        group: assignedGroup
          ? {
              id: assignedGroup.id,
              group_number: assignedGroup.group_number,
              group_name: assignedGroup.group_name,
              slot_number: assignedGroup.slot_number,
              status: assignedGroup.status,
              scheduled_at: assignedGroup.scheduled_at,
            }
          : null,
        result: result
          ? {
              rank: result.rank,
              kills: result.kills,
              placement_points: Number(result.placement_points || 0),
              bonus_points: Number(result.bonus_points || 0),
              penalty_points: Number(result.penalty_points || 0),
              total_points:
                Number(result.placement_points || 0) +
                Number(result.kills || 0) +
                Number(result.bonus_points || 0) -
                Number(result.penalty_points || 0),
              verified: result.verified,
              is_qualifying: isQualified,
            }
          : null,
        group_results: stageGroupResults,
        advancement: advancement
          ? {
              id: advancement.id,
              advancement_type: advancement.advancement_type,
              status: advancement.status,
              to_stage_id: advancement.to_stage_id,
            }
          : null,
      };
    });

    return jsonSuccess({
      has_entry: true,
      entry: {
        id: entry.id,
        entry_name: entry.entry_name,
        entry_type: entry.entry_type,
        status: entry.status,
      },
      current_status: entry.status,
      total_stages: (stages || []).length,
      journey,
    });
  } catch (err: any) {
    console.error('[Tournament Journey Exception]:', err);
    return jsonError('Internal server error loading tournament journey', 500, err?.message);
  }
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/tournaments/[id]/stages
 * Returns the entire pipeline structure:
 * Stages (Qualifiers, Semis, Finals) and their respective Groups/Lobbies.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    // 1. Fetch tournament basics & current stage
    const { data: tournament, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, status, current_stage_id')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // 2. Fetch all stages
    const { data: stages, error: stagesError } = await supabaseAdmin
      .from('tournament_stages')
      .select(`
        id,
        stage_number,
        stage_name,
        stage_type,
        status,
        group_size,
        groups_count,
        qualification_count,
        starts_at,
        ends_at,
        groups:tournament_groups(
          id,
          group_number,
          group_name,
          max_entries,
          status,
          scheduled_at
        )
      `)
      .eq('tournament_id', id)
      .order('stage_number', { ascending: true });

    if (stagesError) {
      console.error('[Tournament Stages Error]:', stagesError);
      return jsonError('Failed to load tournament stages', 500, stagesError.message);
    }

    // For each group, get count of assigned entries
    const allGroups = (stages || []).flatMap((s) => s.groups || []);
    const groupIds = allGroups.map((g) => g.id);

    let entriesCountMap: Record<string, number> = {};
    if (groupIds.length > 0) {
      const { data: groupEntries } = await supabaseAdmin
        .from('tournament_group_entries')
        .select('group_id')
        .in('group_id', groupIds);

      if (groupEntries) {
        entriesCountMap = groupEntries.reduce((acc, ge) => {
          acc[ge.group_id] = (acc[ge.group_id] || 0) + 1;
          return acc;
        }, {} as Record<string, number>);
      }
    }

    const formattedStages = (stages || []).map((s) => ({
      ...s,
      is_current_stage: s.id === tournament.current_stage_id,
      groups: ((s.groups as any[]) || [])
        .sort((a, b) => a.group_number - b.group_number)
        .map((g) => ({
          ...g,
          assigned_entries_count: entriesCountMap[g.id] || 0,
          slots_left: Math.max(0, g.max_entries - (entriesCountMap[g.id] || 0)),
        })),
    }));

    return jsonSuccess({
      tournament_id: id,
      tournament_name: tournament.tournament_name,
      current_stage_id: tournament.current_stage_id,
      total_stages: formattedStages.length,
      stages: formattedStages,
    });
  } catch (err: any) {
    console.error('[Tournament Stages Exception]:', err);
    return jsonError('Internal server error loading tournament stages', 500, err?.message);
  }
}

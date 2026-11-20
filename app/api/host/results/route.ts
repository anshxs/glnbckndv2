import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonForbidden, jsonNotFound } from '@/lib/api-response';

/**
 * Standard Free Fire placement points
 */
const DEFAULT_PLACEMENT_POINTS: Record<number, number> = {
  1: 12,
  2: 9,
  3: 8,
  4: 7,
  5: 6,
  6: 5,
  7: 4,
  8: 3,
  9: 2,
  10: 1,
};

/**
 * GET /api/host/results?group_id=...
 * Fetches group entries and any existing match results.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const { searchParams } = new URL(req.url);
    const groupId = searchParams.get('group_id');

    if (!groupId) {
      return jsonError('group_id query parameter is required', 400);
    }

    // 1. Verify host identity
    const { data: host, error: hostError } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, is_active')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (hostError || !host) {
      return jsonForbidden('Active tournament host registration required');
    }

    // 2. Verify group assignment
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, group_name, group_number, host_id, status, scheduled_at')
      .eq('id', groupId)
      .maybeSingle();

    if (groupError || !group) {
      return jsonNotFound('Tournament group not found');
    }

    if (group.host_id !== host.id) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    // 3. Fetch entries assigned to this group
    const { data: groupEntries, error: geError } = await supabaseAdmin
      .from('tournament_group_entries')
      .select(`
        id,
        group_id,
        entry_id,
        slot_number,
        seed,
        status,
        entry:tournament_entries(id, entry_name, captain_id, seed)
      `)
      .eq('group_id', groupId)
      .order('slot_number', { ascending: true });

    if (geError) {
      console.error('[Host GET Results - Group Entries Error]:', geError);
      return jsonError('Failed to fetch group entries', 500, geError.message);
    }

    // 4. Fetch existing results
    const { data: results, error: resError } = await supabaseAdmin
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
        submitted_by,
        verified,
        host_remarks,
        created_at,
        updated_at
      `)
      .eq('group_id', groupId)
      .order('rank', { ascending: true });

    if (resError) {
      console.error('[Host GET Results - Results Error]:', resError);
    }

    // Map entries with easy name access
    const entriesList = (groupEntries || []).map((ge: any) => {
      const entryObj = ge.entry as any;
      return {
        id: ge.id,
        group_id: ge.group_id,
        entry_id: ge.entry_id,
        slot_number: ge.slot_number ?? 0,
        team_name: entryObj?.entry_name || `Slot ${ge.slot_number ?? 1}`,
        captain_id: entryObj?.captain_id || null,
        seed: ge.seed ?? entryObj?.seed ?? null,
      };
    });

    return jsonSuccess({
      group: {
        id: group.id,
        group_name: group.group_name,
        group_number: group.group_number,
        status: group.status,
        scheduled_at: group.scheduled_at,
      },
      entries: entriesList,
      results: results || [],
    });
  } catch (err: any) {
    console.error('[Host GET Results Exception]:', err);
    return jsonError('Internal server error loading results', 500, err?.message);
  }
}

/**
 * POST /api/host/results
 * Submits or updates match rankings and kills for an assigned group.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { group_id, results = [], mark_completed = false } = body;

    if (!group_id || !Array.isArray(results) || results.length === 0) {
      return jsonError('group_id and non-empty results array are required', 400);
    }

    // 1. Verify host identity
    const { data: host, error: hostError } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, is_active')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (hostError || !host) {
      return jsonForbidden('Active tournament host registration required');
    }

    // 2. Verify group assignment
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, host_id')
      .eq('id', group_id)
      .maybeSingle();

    if (groupError || !group) {
      return jsonNotFound('Tournament group not found');
    }

    if (group.host_id !== host.id) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    // 3. Upsert results
    const now = new Date().toISOString();
    for (const r of results) {
      const entryId = r.entry_id;
      if (!entryId) continue;

      const rankNum = Math.max(1, Number(r.rank) || 1);
      const killsNum = Math.max(0, Number(r.kills) || 0);
      const placementPts = r.placement_points !== undefined
        ? Number(r.placement_points)
        : (DEFAULT_PLACEMENT_POINTS[rankNum] ?? 0);
      const bonusPts = Number(r.bonus_points) || 0;
      const penaltyPts = Number(r.penalty_points) || 0;
      const remarks = r.host_remarks ? String(r.host_remarks).trim() : null;

      // Note: total_points is generated in postgres, omit from insert/update
      const payload: Record<string, any> = {
        group_id,
        entry_id: entryId,
        rank: rankNum,
        kills: killsNum,
        placement_points: placementPts,
        bonus_points: bonusPts,
        penalty_points: penaltyPts,
        submitted_by: authUser.id,
        host_remarks: remarks,
        updated_at: now,
      };

      const { data: existing } = await supabaseAdmin
        .from('tournament_group_results')
        .select('id')
        .eq('group_id', group_id)
        .eq('entry_id', entryId)
        .maybeSingle();

      if (existing) {
        const { error: updErr } = await supabaseAdmin
          .from('tournament_group_results')
          .update(payload)
          .eq('id', existing.id);

        if (updErr) {
          console.error('[Host Update Result Item Error]:', updErr);
        }
      } else {
        const { error: insErr } = await supabaseAdmin
          .from('tournament_group_results')
          .insert({
            ...payload,
            created_at: now,
          });

        if (insErr) {
          console.error('[Host Insert Result Item Error]:', insErr);
        }
      }
    }

    // 4. Optionally update group status to completed
    if (mark_completed) {
      await supabaseAdmin
        .from('tournament_groups')
        .update({ status: 'completed', updated_at: now })
        .eq('id', group_id);
    }

    return jsonSuccess({
      success: true,
      message: 'Match results submitted successfully.',
    });
  } catch (err: any) {
    console.error('[Host POST Results Exception]:', err);
    return jsonError('Internal server error submitting results', 500, err?.message);
  }
}

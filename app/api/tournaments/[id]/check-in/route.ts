import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/tournaments/[id]/check-in
 * Marks the participant and their entry as checked-in and ready for the match.
 */
export async function POST(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to check in.');
  }

  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    // 1. Verify participant record exists
    const { data: participant, error: partError } = await supabaseAdmin
      .from('tournament_participants')
      .select('id, check_in_status')
      .eq('tournament_id', id)
      .eq('participant_id', authUser.id)
      .maybeSingle();

    if (partError || !participant) {
      return jsonNotFound('You are not registered for this tournament.');
    }

    // 2. Update participant check-in status
    await supabaseAdmin
      .from('tournament_participants')
      .update({ check_in_status: 'checked_in' })
      .eq('id', participant.id);

    // 3. Update entry status if captain
    const { data: entry } = await supabaseAdmin
      .from('tournament_entries')
      .select('id, status')
      .eq('tournament_id', id)
      .eq('captain_id', authUser.id)
      .maybeSingle();

    if (entry && entry.status === 'registered') {
      await supabaseAdmin
        .from('tournament_entries')
        .update({ status: 'checked_in' })
        .eq('id', entry.id);

      // 4. Update group entry status to ready if assigned
      await supabaseAdmin
        .from('tournament_group_entries')
        .update({ status: 'ready' })
        .eq('entry_id', entry.id)
        .eq('status', 'assigned');
    }

    return jsonSuccess({
      success: true,
      message: 'Successfully checked in for match!',
      check_in_status: 'checked_in',
    });
  } catch (err: any) {
    console.error('[Check-In Exception]:', err);
    return jsonError('Internal server error during check-in', 500, err?.message);
  }
}

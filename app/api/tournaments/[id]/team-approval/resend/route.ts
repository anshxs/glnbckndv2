import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import {
  jsonError,
  jsonForbidden,
  jsonNotFound,
  jsonSuccess,
  jsonUnauthorized,
} from '@/lib/api-response';
import { sendTeamInviteNotifications } from '@/lib/tournament-registration';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/tournaments/[id]/team-approval/resend
 * Allows the team captain to resend a team registration request to a player
 * (e.g. after that player rejected the previous request).
 */
export async function POST(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required.');
  }

  try {
    const { id } = await context.params;
    const body = await req.json().catch(() => ({}));
    const entryId = typeof body?.entry_id === 'string' ? body.entry_id.trim() : '';
    const memberUserId =
      typeof body?.member_user_id === 'string' ? body.member_user_id.trim() : '';

    if (!id || !entryId || !memberUserId) {
      return jsonError(
        'Tournament ID, entry_id, and member_user_id are required.',
        400,
      );
    }

    const [{ data: entry }, { data: member }, { data: tournament }, { data: captainProfile }] =
      await Promise.all([
        supabaseAdmin
          .from('tournament_entries')
          .select('id, tournament_id, entry_name, captain_id, status')
          .eq('id', entryId)
          .eq('tournament_id', id)
          .maybeSingle(),
        supabaseAdmin
          .from('tournament_entry_members')
          .select('id, user_id, approval_status')
          .eq('entry_id', entryId)
          .eq('user_id', memberUserId)
          .maybeSingle(),
        supabaseAdmin
          .from('tournaments')
          .select('id, tournament_name')
          .eq('id', id)
          .maybeSingle(),
        supabaseAdmin
          .from('sensitive_userdata')
          .select('name, username')
          .eq('id', authUser.id)
          .maybeSingle(),
      ]);

    if (!entry || !member || !tournament) {
      return jsonNotFound('Team member entry not found.');
    }
    if (entry.captain_id !== authUser.id) {
      return jsonForbidden('Only the team captain can resend requests.');
    }

    const { error: resetErr } = await supabaseAdmin
      .from('tournament_entry_members')
      .update({
        approval_status: 'pending',
        responded_at: null,
      })
      .eq('id', member.id);

    if (resetErr) {
      return jsonError('Failed to resend request.', 500, resetErr.message);
    }

    const captainName =
      captainProfile?.username || captainProfile?.name || 'Captain';

    await sendTeamInviteNotifications({
      tournamentId: id,
      tournamentName: tournament.tournament_name || 'Tournament',
      entryId,
      teamName: entry.entry_name || 'Team',
      captainId: authUser.id,
      captainName,
      recipientUserIds: [memberUserId],
    });

    return jsonSuccess({
      message: 'Team registration request resent.',
      member_user_id: memberUserId,
      approval_status: 'pending',
    });
  } catch (err: any) {
    return jsonError('Failed to resend team request.', 500, err?.message);
  }
}

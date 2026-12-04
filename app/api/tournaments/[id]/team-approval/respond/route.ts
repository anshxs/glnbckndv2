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
import { finalizeTournamentEntryRegistration } from '@/lib/tournament-registration';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/tournaments/[id]/team-approval/respond
 * Allows an invited team member to approve or reject a team registration request.
 * When all members approve, the entry transitions from `pending_approval` to `registered`
 * and Stage 1 group/slot assignment is finalized.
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
    const action = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';

    if (!id || !entryId) {
      return jsonError('Tournament ID and entry_id are required.', 400);
    }
    if (action !== 'approve' && action !== 'reject') {
      return jsonError('action must be "approve" or "reject".', 400);
    }

    const [{ data: entry }, { data: membership }, { data: tournament }] =
      await Promise.all([
        supabaseAdmin
          .from('tournament_entries')
          .select('id, tournament_id, entry_name, captain_id, status')
          .eq('id', entryId)
          .eq('tournament_id', id)
          .maybeSingle(),
        supabaseAdmin
          .from('tournament_entry_members')
          .select('id, user_id, role, approval_status')
          .eq('entry_id', entryId)
          .eq('user_id', authUser.id)
          .maybeSingle(),
        supabaseAdmin
          .from('tournaments')
          .select('id, tournament_name, slotsleft')
          .eq('id', id)
          .maybeSingle(),
      ]);

    if (!entry || !tournament) {
      return jsonNotFound('Tournament team entry not found.');
    }
    if (!membership) {
      return jsonForbidden('You are not a member of this team entry.');
    }

    const nextApprovalStatus = action === 'approve' ? 'approved' : 'rejected';
    const nowIso = new Date().toISOString();

    const { error: updateErr } = await supabaseAdmin
      .from('tournament_entry_members')
      .update({
        approval_status: nextApprovalStatus,
        responded_at: nowIso,
      })
      .eq('id', membership.id);

    if (updateErr) {
      return jsonError('Failed to update approval status.', 500, updateErr.message);
    }

    // Update user's invite notifications so UI reflects the response
    try {
      const { data: userNotifs } = await supabaseAdmin
        .from('user_notifications')
        .select('id, data')
        .eq('user_id', authUser.id)
        .eq('type', 'tournament_team_invite')
        .order('created_at', { ascending: false })
        .limit(20);

      for (const n of userNotifs || []) {
        const d = (n.data && typeof n.data === 'object' ? n.data : {}) as Record<
          string,
          unknown
        >;
        if (d.entry_id === entryId) {
          await supabaseAdmin
            .from('user_notifications')
            .update({
              is_read: true,
              data: { ...d, approval_status: nextApprovalStatus },
              updated_at: nowIso,
            })
            .eq('id', n.id);
        }
      }
    } catch (_) {}

    const { data: responderProfile } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('username, name')
      .eq('id', authUser.id)
      .maybeSingle();
    const responderName =
      responderProfile?.username || responderProfile?.name || 'A player';

    if (action === 'reject') {
      if (entry.captain_id && entry.captain_id !== authUser.id) {
        await supabaseAdmin.from('user_notifications').insert({
          user_id: entry.captain_id,
          type: 'tournament_team_rejected',
          title: 'Team Request Rejected',
          message: `${responderName} rejected the team request for ${entry.entry_name} in ${tournament.tournament_name}. You can resend the request.`,
          data: {
            tournament_id: id,
            entry_id: entryId,
            rejected_user_id: authUser.id,
            team_name: entry.entry_name,
          },
          is_read: false,
          created_at: nowIso,
          updated_at: nowIso,
        });
      }

      return jsonSuccess({
        approval_status: 'rejected',
        entry_status: entry.status,
        all_approved: false,
        message: 'Team registration request rejected.',
      });
    }

    // Check if all team members have now approved
    const { data: allMembers } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('user_id, role, approval_status')
      .eq('entry_id', entryId);

    const membersList = allMembers || [];
    const allApproved =
      membersList.length > 0 &&
      membersList.every((m) => m.approval_status === 'approved');

    let finalEntryStatus = entry.status;
    let assignedGroup: any = null;
    let assignedSlot: number | null = null;

    if (allApproved && entry.status === 'pending_approval') {
      await supabaseAdmin
        .from('tournament_entries')
        .update({ status: 'registered' })
        .eq('id', entryId);
      finalEntryStatus = 'registered';

      const finalized = await finalizeTournamentEntryRegistration({
        tournamentId: id,
        entryId,
        teamMembers: membersList.map((m) => ({
          user_id: m.user_id,
          role: m.role,
        })),
        currentSlotsLeft: tournament.slotsleft,
      });
      assignedGroup = finalized.assignedGroup;
      assignedSlot = finalized.assignedSlot;

      // Notify captain & team that registration is now confirmed
      const notifyRows = Array.from(
        new Set(membersList.map((m) => m.user_id).filter(Boolean)),
      ).map((uid) => ({
        user_id: uid,
        type: 'tournament_registered',
        title: 'Team Registration Confirmed!',
        message: `${entry.entry_name} is now registered for ${tournament.tournament_name}.`,
        data: {
          tournament_id: id,
          entry_id: entryId,
          team_name: entry.entry_name,
        },
        is_read: false,
        created_at: nowIso,
        updated_at: nowIso,
      }));
      if (notifyRows.length > 0) {
        await supabaseAdmin.from('user_notifications').insert(notifyRows);
      }
    }

    return jsonSuccess({
      approval_status: 'approved',
      entry_status: finalEntryStatus,
      all_approved: allApproved,
      slot_number: assignedSlot,
      group: assignedGroup
        ? {
            id: assignedGroup.id,
            group_number: assignedGroup.group_number,
            group_name: assignedGroup.group_name,
            slot_number: assignedSlot,
          }
        : null,
      message: allApproved
        ? 'All teammates approved! Team registration is now confirmed.'
        : 'You approved the team registration request.',
    });
  } catch (err: any) {
    return jsonError('Failed to respond to team request.', 500, err?.message);
  }
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';
import { RegisterTournamentInput } from '@/lib/tournament-types';
import {
  finalizeTournamentEntryRegistration,
  sendTeamInviteNotifications,
} from '@/lib/tournament-registration';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/tournaments/[id]/register
 * Registers user/team for tournament.
 * Handles slot validation, entry fee wallet deduction, participants record,
 * entry entity creation, and team roster member insertion.
 */
export async function POST(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to register for tournament.');
  }

  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    const body: RegisterTournamentInput = await req.json().catch(() => ({}));

    // 1. Fetch tournament
    const { data: tournament, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, type, registration_mode, totalslots, slotsleft, tournament_datetime, entryfee, registration_allowed, status')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // 2. Validate tournament registration status
    if (!tournament.registration_allowed || tournament.status === 'registration_closed' || tournament.status === 'completed' || tournament.status === 'cancelled') {
      return jsonError('Registrations are currently closed for this tournament.', 400);
    }

    if (tournament.slotsleft <= 0) {
      return jsonError('This tournament is full. No slots remaining.', 400);
    }

    if (new Date(tournament.tournament_datetime).getTime() <= Date.now()) {
      return jsonError('Tournament registration deadline has passed.', 400);
    }

    // 3. Check duplicate registration
    const { data: existingParticipant } = await supabaseAdmin
      .from('tournament_participants')
      .select('id')
      .eq('tournament_id', id)
      .eq('participant_id', authUser.id)
      .maybeSingle();

    if (existingParticipant) {
      return jsonError('You are already registered for this tournament.', 400);
    }

    // 4. Handle Entry Fee from Wallet if > 0
    const entryFee = Number(tournament.entryfee) || 0;
    let transactionId: string | null = null;

    if (entryFee > 0) {
      const { data: wallet, error: walletError } = await supabaseAdmin
        .from('wallets')
        .select('balance')
        .eq('user_id', authUser.id)
        .single();

      if (walletError || !wallet) {
        return jsonError('Wallet account not found. Please contact support.', 400);
      }

      const currentBalance = Number(wallet.balance) || 0;
      if (currentBalance < entryFee) {
        return jsonError(`Insufficient balance. Entry fee is ${entryFee} gems, but your balance is ${currentBalance} gems.`, 400);
      }

      // Deduct from wallet
      const newBalance = currentBalance - entryFee;
      const { error: deductError } = await supabaseAdmin
        .from('wallets')
        .update({ balance: newBalance })
        .eq('user_id', authUser.id);

      if (deductError) {
        return jsonError('Failed to process entry fee deduction.', 500);
      }

      // Record transaction
      const { data: tx } = await supabaseAdmin
        .from('transactions')
        .insert({
          user_id: authUser.id,
          amount: -entryFee,
          transaction_type: 'tournament_entry',
          description: `Entry fee for tournament: ${tournament.tournament_name}`,
          status: 'completed',
        })
        .select('id')
        .maybeSingle();

      transactionId = tx?.id ?? null;
    }

    // 5. Determine Entry Name & Type, and Validate Team Roster
    const normalizedType = (tournament.type || 'solo').toLowerCase();
    const isSquad = normalizedType.includes('squad') || normalizedType.includes('clash');
    const isDuo = normalizedType.includes('duo') || normalizedType.includes('2v2');
    const isSolo = normalizedType.includes('solo') || (!isSquad && !isDuo);
    const requiredSlots = isSquad ? 4 : isDuo ? 2 : 1;

    const registrationMode =
      tournament.registration_mode === 'manual_roster'
        ? 'manual_roster'
        : 'app_team';

    let validatedTeamMembers: Array<{
      user_id?: string;
      ffuid?: string;
      ffname?: string;
      role?: string;
      is_manual?: boolean;
    }> = [];
    let resolvedTeamNameFromTeam: string | null = null;
    let resolvedTeamIdFromTeam: string | null = null;
    let joinedViaPersistentTeam = false;

    if (isSolo) {
      validatedTeamMembers = [
        {
          user_id: authUser.id,
          role: 'captain',
        },
      ];
    } else if (registrationMode === 'manual_roster') {
      if (!Array.isArray(body.team_members) || body.team_members.length !== requiredSlots) {
        return jsonError(
          `This ${tournament.type} tournament requires exactly ${requiredSlots} team members.`,
          400
        );
      }

      const firstMember = body.team_members[0];
      if (!firstMember || !firstMember.user_id || firstMember.user_id !== authUser.id) {
        return jsonError(
          'The 1st team member must be the registering user (you).',
          400
        );
      }

      const { data: captainUser, error: capErr } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, ffuid, ffname, username, name')
        .eq('id', authUser.id)
        .maybeSingle();

      if (capErr || !captainUser || !captainUser.ffuid?.trim() || !captainUser.ffname?.trim()) {
        return jsonError(
          'Please set your Free Fire IGN and UID in Slot 1 before registering.',
          400
        );
      }

      const seenUids = new Set<string>([captainUser.ffuid.trim()]);
      validatedTeamMembers = [
        {
          user_id: authUser.id,
          ffuid: captainUser.ffuid.trim(),
          ffname: captainUser.ffname.trim(),
          role: 'captain',
        },
      ];

      for (let i = 1; i < body.team_members.length; i++) {
        const m = body.team_members[i];
        const ign = typeof m?.ffname === 'string' ? m.ffname.trim() : '';
        const uid = typeof m?.ffuid === 'string' ? m.ffuid.trim() : '';
        if (!ign || !uid) {
          return jsonError(
            `Please enter both IGN and UID for Player ${i + 1}.`,
            400
          );
        }
        if (seenUids.has(uid)) {
          return jsonError(
            `Duplicate Free Fire UID detected for Player ${i + 1}.`,
            400
          );
        }
        seenUids.add(uid);
        validatedTeamMembers.push({
          ffuid: uid,
          ffname: ign,
          role: 'player',
          is_manual: true,
        });
      }
    } else {
      const teamId = typeof body.team_id === 'string' ? body.team_id.trim() : '';
      if (!teamId) {
        return jsonError(
          'Please select one of your teams (minimum 4 confirmed players) to join this tournament.',
          400
        );
      }

      const [{ data: finderTeam, error: finderTeamErr }, { data: finderMembers, error: finderMembersErr }] =
        await Promise.all([
          supabaseAdmin
            .from('finder_teams')
            .select('id, name, leader_id, max_players')
            .eq('id', teamId)
            .maybeSingle(),
          supabaseAdmin
            .from('finder_team_members')
            .select('user_id, role, joined_at')
            .eq('team_id', teamId)
            .order('joined_at', { ascending: true }),
        ]);

      if (finderTeamErr || !finderTeam) {
        return jsonError('Selected team was not found.', 404);
      }
      if (finderMembersErr || !finderMembers) {
        return jsonError('Failed to verify team roster.', 500);
      }

      const isMember =
        String(finderTeam.leader_id) === authUser.id ||
        finderMembers.some((m) => String(m.user_id) === authUser.id);
      if (!isMember) {
        return jsonError('You must be a member of this team to register it.', 403);
      }

      const minRequired = Math.max(4, requiredSlots);
      if (finderMembers.length < minRequired) {
        return jsonError(
          `Your team "${finderTeam.name}" has ${finderMembers.length} player(s). Minimum ${minRequired} confirmed players are required to join.`,
          400
        );
      }

      const allMemberIds = Array.from(
        new Set(finderMembers.map((m) => String(m.user_id)).filter(Boolean))
      );

      const { data: registeredUsers, error: userLookupError } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, ffuid, ffname, username, name')
        .in('id', allMemberIds);

      if (userLookupError || !registeredUsers || registeredUsers.length !== allMemberIds.length) {
        return jsonError(
          'One or more team members could not be verified as Glenn users.',
          400
        );
      }

      for (const u of registeredUsers) {
        const ffuid = u.ffuid?.trim();
        const ffname = u.ffname?.trim();
        if (!ffuid || !ffname) {
          const playerName = u.username || u.name || 'A teammate';
          return jsonError(
            `${playerName} has not linked their Free Fire details on their profile yet.`,
            400
          );
        }
      }

      // Check if any teammate is already registered in this tournament
      const { data: existingParticipants } = await supabaseAdmin
        .from('tournament_participants')
        .select('participant_id')
        .eq('tournament_id', id)
        .in('participant_id', allMemberIds)
        .limit(1);

      if (existingParticipants && existingParticipants.length > 0) {
        return jsonError(
          'One or more of your team members are already registered in this tournament.',
          400
        );
      }

      const userMap = new Map(registeredUsers.map((u) => [u.id, u]));
      // Ensure registering user is listed as captain, others as player
      const sortedMemberIds = [
        authUser.id,
        ...allMemberIds.filter((uid) => uid !== authUser.id),
      ];

      validatedTeamMembers = sortedMemberIds.map((uid, idx) => {
        const u = userMap.get(uid);
        return {
          user_id: uid,
          ffuid: u?.ffuid || '',
          ffname: u?.ffname || '',
          role: idx === 0 ? 'captain' : 'player',
        };
      });

      resolvedTeamNameFromTeam = finderTeam.name;
      resolvedTeamIdFromTeam = String(finderTeam.id);
      joinedViaPersistentTeam = true;
    }

    let entryName = body.team_name?.trim() || resolvedTeamNameFromTeam || undefined;

    if (!entryName) {
      if (isSolo) {
        // Fetch username from user profile
        const { data: profile } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('name, username')
          .eq('id', authUser.id)
          .maybeSingle();

        entryName = profile?.username || profile?.name || 'Player';
      } else {
        entryName = `Team ${authUser.id.slice(0, 5)}`;
      }
    }

    // 6. Create Tournament Participant row
    const { data: participant, error: partError } = await supabaseAdmin
      .from('tournament_participants')
      .insert({
        tournament_id: id,
        participant_id: authUser.id,
        team_members: validatedTeamMembers,
        fee_paid: entryFee,
        team_name: entryName,
        transaction_id: transactionId,
        check_in_status: 'not_checked_in',
        slot_number: tournament.totalslots - tournament.slotsleft + 1,
      })
      .select()
      .single();

    if (partError || !participant) {
      console.error('[Registration Participant Error]:', partError);
      return jsonError('Failed to record tournament registration.', 500, partError?.message);
    }

    const otherMemberIds = validatedTeamMembers
      .map((m) => m.user_id)
      .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0 && uid !== authUser.id);
    const requiresTeamApproval =
      !isSolo &&
      registrationMode === 'app_team' &&
      !joinedViaPersistentTeam &&
      otherMemberIds.length > 0;
    const nowIso = new Date().toISOString();

    // 7. Create Tournament Entry row
    const { data: entry, error: entryError } = await supabaseAdmin
      .from('tournament_entries')
      .insert({
        tournament_id: id,
        entry_name: entryName,
        entry_type: isSolo ? 'player' : 'team',
        captain_id: authUser.id,
        status: requiresTeamApproval ? 'pending_approval' : 'registered',
        entry_source: 'registration',
        metadata: {
          ...(body.metadata || {}),
          registration_mode: isSolo ? 'solo' : registrationMode,
          ...(resolvedTeamIdFromTeam ? { team_id: resolvedTeamIdFromTeam } : {}),
        },
      })
      .select()
      .single();

    if (entryError || !entry) {
      console.error('[Registration Entry Error]:', entryError);
      return jsonError('Failed to create tournament competitor entry.', 500, entryError?.message);
    }

    // 8. Create Entry Members (only in-app users with valid user_id)
    const membersToInsert = validatedTeamMembers
      .filter((m): m is typeof m & { user_id: string } => typeof m.user_id === 'string' && m.user_id.length > 0)
      .map((m) => ({
        entry_id: entry.id,
        user_id: m.user_id,
        role: m.role || 'player',
        approval_status:
          !requiresTeamApproval || m.user_id === authUser.id
            ? 'approved'
            : 'pending',
        responded_at:
          !requiresTeamApproval || m.user_id === authUser.id ? nowIso : null,
      }));

    if (membersToInsert.length > 0) {
      const { error: membersInsertError } = await supabaseAdmin
        .from('tournament_entry_members')
        .upsert(membersToInsert, { onConflict: 'entry_id,user_id' });
      if (membersInsertError) {
        console.error('[Registration Entry Members Error]:', membersInsertError);
        return jsonError(
          'Failed to save tournament team roster.',
          500,
          membersInsertError.message
        );
      }
    }

    if (requiresTeamApproval) {
      const { data: captainProfile } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('name, username')
        .eq('id', authUser.id)
        .maybeSingle();

      const captainName =
        captainProfile?.username || captainProfile?.name || 'Captain';

      await sendTeamInviteNotifications({
        tournamentId: id,
        tournamentName: tournament.tournament_name || 'Tournament',
        entryId: entry.id,
        teamName: entryName || 'Team',
        captainId: authUser.id,
        captainName,
        recipientUserIds: otherMemberIds,
      });

      return jsonSuccess(
        {
          message:
            'Team registration request sent! All teammates must accept to confirm registration.',
          pending_approval: true,
          participant,
          entry,
          slot_number: null,
          group: null,
        },
        201
      );
    }

    // 9 & 10. Finalize Stage 1 Group Assignment + decrement slotsleft
    const { assignedGroup, assignedSlot } =
      await finalizeTournamentEntryRegistration({
        tournamentId: id,
        entryId: entry.id,
        teamMembers: membersToInsert.map((m) => ({
          user_id: m.user_id,
          role: m.role,
        })),
        currentSlotsLeft: tournament.slotsleft,
      });

    // 11. Dispatch Notifications (Push & In-App user_notifications)
    try {
      const registeredUserIds = new Set<string>();
      registeredUserIds.add(authUser.id);
      for (const tm of validatedTeamMembers) {
        if (tm.user_id) {
          registeredUserIds.add(tm.user_id);
        }
      }

      const recipientList = Array.from(registeredUserIds);
      if (recipientList.length > 0) {
        const notifTitle = '🎉 Registration Confirmed!';
        // Note: Registration notifications are dispatched automatically
        // by database trigger `trg_notify_tournament_registration_entry` on `tournament_entries`.
      }
    } catch (notifErr) {
      console.error('[Registration Notifications Dispatch Error]:', notifErr);
    }

    return jsonSuccess(
      {
        message: 'Successfully registered for tournament!',
        participant,
        entry,
        slot_number: assignedSlot ?? participant.slot_number,
        group: assignedGroup
          ? {
              id: assignedGroup.id,
              group_number: assignedGroup.group_number,
              group_name: assignedGroup.group_name,
              slot_number: assignedSlot,
            }
          : null,
      },
      201
    );
  } catch (err: any) {
    console.error('[Tournament Registration Exception]:', err);
    return jsonError('Failed to register for tournament', 500, err?.message);
  }
}

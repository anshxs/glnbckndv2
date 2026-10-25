import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';
import { RegisterTournamentInput } from '@/lib/tournament-types';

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
      .select('id, tournament_name, type, totalslots, slotsleft, tournament_datetime, entryfee, registration_allowed, status')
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

    // 5. Determine Entry Name & Type
    const isSolo = tournament.type === 'solo';
    let entryName = body.team_name?.trim();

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
        team_members: body.team_members || null,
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

    // 7. Create Tournament Entry row
    const { data: entry, error: entryError } = await supabaseAdmin
      .from('tournament_entries')
      .insert({
        tournament_id: id,
        entry_name: entryName,
        entry_type: isSolo ? 'player' : 'team',
        captain_id: authUser.id,
        status: 'registered',
        entry_source: 'registration',
        metadata: body.metadata || {},
      })
      .select()
      .single();

    if (entryError || !entry) {
      console.error('[Registration Entry Error]:', entryError);
      return jsonError('Failed to create tournament competitor entry.', 500, entryError?.message);
    }

    // 8. Create Entry Members
    const membersToInsert = [
      {
        entry_id: entry.id,
        user_id: authUser.id,
        role: 'captain',
      },
    ];

    if (!isSolo && Array.isArray(body.team_members)) {
      for (const m of body.team_members) {
        if (m.user_id && m.user_id !== authUser.id) {
          membersToInsert.push({
            entry_id: entry.id,
            user_id: m.user_id,
            role: m.role || 'player',
          });
        }
      }
    }

    await supabaseAdmin
      .from('tournament_entry_members')
      .insert(membersToInsert);

    // 9. Decrement slots left
    await supabaseAdmin
      .from('tournaments')
      .update({ slotsleft: Math.max(0, tournament.slotsleft - 1) })
      .eq('id', id);

    return jsonSuccess(
      {
        message: 'Successfully registered for tournament!',
        participant,
        entry,
        slot_number: participant.slot_number,
      },
      201
    );
  } catch (err: any) {
    console.error('[Tournament Registration Exception]:', err);
    return jsonError('Failed to register for tournament', 500, err?.message);
  }
}

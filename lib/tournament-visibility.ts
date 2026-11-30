import { supabaseAdmin } from './supabase';

export interface UserTournamentParticipation {
  participatedTourneyIds: Set<string>;
  wonTourneyIds: Set<string>;
  userEntriesByTourney: Map<string, string[]>;
  userParticipantsByTourney: Map<string, any>;
}

/**
 * Parses numeric winning ranks from tournament prizedistribution.
 * e.g. {"1st": 1000} -> Set([1])
 *      {"1st": 500, "2nd": 300, "3rd": 200} -> Set([1, 2, 3])
 * Defaults to top 3 [1, 2, 3] if no prize distribution is defined.
 */
export function getWinningRanks(prizedistribution: any): Set<number> {
  const ranks = new Set<number>();
  if (prizedistribution && typeof prizedistribution === 'object') {
    for (const k of Object.keys(prizedistribution)) {
      const lower = k.toLowerCase().trim();
      if (lower === 'mvp' || lower === 'per_kill' || lower === 'perkill' || lower === 'per kill') {
        continue;
      }
      const match = lower.match(/\d+/);
      if (match) {
        const r = parseInt(match[0], 10);
        if (r > 0) ranks.add(r);
      }
    }
  }

  // Fallback to top 3 if empty
  if (ranks.size === 0) {
    ranks.add(1);
    ranks.add(2);
    ranks.add(3);
  }

  return ranks;
}

/**
 * Fetches all tournaments a user has participated in (as captain or as team roster member),
 * and checks which of those tournaments the user has won.
 */
export async function getUserTournamentParticipation(
  userId: string,
  targetTourneyIds?: string[]
): Promise<UserTournamentParticipation> {
  const participatedTourneyIds = new Set<string>();
  const wonTourneyIds = new Set<string>();
  const userEntriesByTourney = new Map<string, string[]>();
  const userParticipantsByTourney = new Map<string, any>();

  if (!userId) {
    return {
      participatedTourneyIds,
      wonTourneyIds,
      userEntriesByTourney,
      userParticipantsByTourney,
    };
  }

  try {
    // 1. Direct participant records (as captain)
    let partsQuery = supabaseAdmin
      .from('tournament_participants')
      .select('tournament_id, id, participant_id, team_name, fee_paid, check_in_status, slot_number, team_members, created_at')
      .eq('participant_id', userId);

    if (targetTourneyIds && targetTourneyIds.length > 0) {
      partsQuery = partsQuery.in('tournament_id', targetTourneyIds);
    }

    const { data: directParts } = await partsQuery;

    for (const p of directParts || []) {
      participatedTourneyIds.add(p.tournament_id);
      if (!userParticipantsByTourney.has(p.tournament_id)) {
        userParticipantsByTourney.set(p.tournament_id, p);
      }
    }

    // 2. Entries where user is captain
    let capQuery = supabaseAdmin
      .from('tournament_entries')
      .select('id, tournament_id, entry_name, status, captain_id')
      .eq('captain_id', userId);

    if (targetTourneyIds && targetTourneyIds.length > 0) {
      capQuery = capQuery.in('tournament_id', targetTourneyIds);
    }

    const { data: capEntries } = await capQuery;

    for (const ce of capEntries || []) {
      participatedTourneyIds.add(ce.tournament_id);
      const list = userEntriesByTourney.get(ce.tournament_id) || [];
      if (!list.includes(ce.id)) list.push(ce.id);
      userEntriesByTourney.set(ce.tournament_id, list);
    }

    // 3. Entry members where user is a team roster member
    const { data: memberEntries } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('entry_id, entry:tournament_entries!inner(id, tournament_id, entry_name, status, captain_id)')
      .eq('user_id', userId);

    for (const me of memberEntries || []) {
      const entryObj = me.entry as any;
      if (entryObj && entryObj.tournament_id) {
        if (!targetTourneyIds || targetTourneyIds.includes(entryObj.tournament_id)) {
          participatedTourneyIds.add(entryObj.tournament_id);
          const list = userEntriesByTourney.get(entryObj.tournament_id) || [];
          if (!list.includes(entryObj.id)) list.push(entryObj.id);
          userEntriesByTourney.set(entryObj.tournament_id, list);
        }
      }
    }

    // 4. Team members stored inside tournament_participants.team_members JSONB
    let jsonQuery = supabaseAdmin
      .from('tournament_participants')
      .select('tournament_id, id, participant_id, team_name, fee_paid, check_in_status, slot_number, team_members, created_at')
      .contains('team_members', JSON.stringify([{ user_id: userId }]));

    if (targetTourneyIds && targetTourneyIds.length > 0) {
      jsonQuery = jsonQuery.in('tournament_id', targetTourneyIds);
    }

    const { data: jsonParts } = await jsonQuery;

    for (const jp of jsonParts || []) {
      participatedTourneyIds.add(jp.tournament_id);
      if (!userParticipantsByTourney.has(jp.tournament_id)) {
        userParticipantsByTourney.set(jp.tournament_id, jp);
      }
    }

    // If we have participants by JSON but didn't find entry yet, find entry for that captain
    for (const jp of jsonParts || []) {
      if (!userEntriesByTourney.has(jp.tournament_id) && jp.participant_id) {
        const { data: entryForCap } = await supabaseAdmin
          .from('tournament_entries')
          .select('id, tournament_id')
          .eq('tournament_id', jp.tournament_id)
          .eq('captain_id', jp.participant_id)
          .maybeSingle();

        if (entryForCap) {
          const list = userEntriesByTourney.get(jp.tournament_id) || [];
          if (!list.includes(entryForCap.id)) list.push(entryForCap.id);
          userEntriesByTourney.set(jp.tournament_id, list);
        }
      }
    }

    // Now, determine which participated tournaments the user has won
    const allUserEntryIds: string[] = [];
    userEntriesByTourney.forEach((entryIds) => {
      allUserEntryIds.push(...entryIds);
    });

    if (allUserEntryIds.length > 0) {
      // Fetch results for these entries
      const { data: results } = await supabaseAdmin
        .from('tournament_group_results')
        .select(`
          entry_id,
          rank,
          group:tournament_groups(
            stage:tournament_stages(
              tournament_id,
              stage_number
            )
          )
        `)
        .in('entry_id', allUserEntryIds);

      // Also fetch tournament prizedistributions for participated tournaments
      const tourneyIdsArray = Array.from(participatedTourneyIds);
      if (tourneyIdsArray.length > 0) {
        const { data: tourneys } = await supabaseAdmin
          .from('tournaments')
          .select('id, prizedistribution')
          .in('id', tourneyIdsArray);

        const prizedistMap = new Map<string, any>();
        for (const t of tourneys || []) {
          prizedistMap.set(t.id, t.prizedistribution);
        }

        for (const r of results || []) {
          const tId = (r.group as any)?.stage?.tournament_id;
          if (tId && r.rank) {
            const dist = prizedistMap.get(tId);
            const winningRanks = getWinningRanks(dist);
            if (winningRanks.has(Number(r.rank))) {
              wonTourneyIds.add(tId);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[getUserTournamentParticipation Error]:', err);
  }

  return {
    participatedTourneyIds,
    wonTourneyIds,
    userEntriesByTourney,
    userParticipantsByTourney,
  };
}

/**
 * Checks whether a tournament should be visible to a specific user based on the business rules:
 * 1. "if payout status paid, hide from everyone"
 * 2. "if result verified, hide from users who didn't win"
 * 3. "if result submitted, hide from users who haven't participated"
 */
export function canUserViewTournament(
  tournament: {
    results_submitted?: boolean;
    result_verified?: boolean;
    payout_status?: string | null;
  },
  isParticipant: boolean,
  isWinner: boolean
): boolean {
  // 1. If payout status is paid, hide from everyone
  if (tournament.payout_status && tournament.payout_status.toLowerCase() === 'paid') {
    return false;
  }

  // 2. If result verified, hide from users who didn't win (only winners can see it)
  if (tournament.result_verified) {
    return isWinner;
  }

  // 3. If result submitted, hide from users who haven't participated (only participants can see it)
  if (tournament.results_submitted) {
    return isParticipant;
  }

  // 4. Otherwise (upcoming or ongoing before results submitted), visible to all
  return true;
}

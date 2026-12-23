import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';
import { getUserTournamentParticipation, canUserViewTournament } from '@/lib/tournament-visibility';

/**
 * GET /api/tournaments/my-tournaments
 * Feed for the "My Matches" / "Registered Tournaments" screen in Glenn App.
 *
 * Query Params:
 * - filter: 'upcoming' | 'ongoing' | 'completed' | 'all' (default: 'all')
 * - limit: max records (default: 20)
 * - page: pagination offset index
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to view your tournaments.');
  }

  try {
    const { searchParams } = new URL(req.url);
    const filter = searchParams.get('filter') || 'all';
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '20', 10), 1), 50);
    const page = Math.max(parseInt(searchParams.get('page') || '0', 10), 0);
    const targetUserId = searchParams.get('userId') || authUser.id;
    const offset = page * limit;

    const now = new Date().toISOString();

    // 1. Fetch user's full tournament participation (captain or teammate)
    const {
      participatedTourneyIds,
      wonTourneyIds,
      userEntriesByTourney,
      userParticipantsByTourney,
    } = await getUserTournamentParticipation(targetUserId);

    const tourneyIdList = Array.from(participatedTourneyIds);

    if (tourneyIdList.length === 0) {
      return jsonSuccess({
        tournaments: [],
        total_count: 0,
        page,
        limit,
        has_more: false,
      });
    }

    // 2. Fetch tournament records
    const { data: tournaments, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select(`
        id,
        tournament_name,
        categories,
        type,
        maptype,
        totalslots,
        slotsleft,
        tournament_datetime,
        entryfee,
        prizepool,
        is_rupee_prizepool,
        image_url,
        banner_url,
        tc_color,
        status,
        results_submitted,
        result_verified,
        payout_status,
        prizedistribution,
        tournament_format,
        current_stage_id,
        per_kill,
        organiser_id,
        game:games(id, name, icon_url, slug),
        organiser:organizations(id, name, slug, logo_url, is_verified)
      `)
      .in('id', tourneyIdList)
      .order('tournament_datetime', { ascending: false });

    if (tourError) {
      console.error('[My Tournaments Tournaments Error]:', tourError);
      return jsonError('Failed to fetch your tournaments', 500, tourError.message);
    }

    const items = tournaments || [];

    // 3. Apply Visibility Rules & Status Filters:
    // - "if payout status paid, hide from everyone"
    // - "if result verified, hide from users who didn't win"
    // - "if result submitted, hide from users who haven't participated" (user is participant)
    let filtered = items.filter((t) => {
      const isWinner = wonTourneyIds.has(t.id);
      return canUserViewTournament(t, true, isWinner);
    });

    if (filter === 'upcoming') {
      filtered = filtered.filter(
        (t: any) =>
          !t.results_submitted &&
          t.status !== 'completed' &&
          new Date(t.tournament_datetime).toISOString() >= now
      );
    } else if (filter === 'ongoing') {
      filtered = filtered.filter(
        (t: any) =>
          !t.results_submitted &&
          t.status !== 'completed' &&
          new Date(t.tournament_datetime).toISOString() < now
      );
    } else if (filter === 'completed' || filter === 'past') {
      filtered = filtered.filter(
        (t: any) =>
          t.results_submitted === true ||
          t.status === 'completed'
      );
    }

    const paginated = filtered.slice(offset, offset + limit);

    // 4. Fetch entry names / statuses for paginated tournaments
    const pageTourneyIds = paginated.map((t) => t.id);
    const entryIdsToFetch: string[] = [];
    pageTourneyIds.forEach((tId) => {
      const eList = userEntriesByTourney.get(tId) || [];
      entryIdsToFetch.push(...eList);
    });

    let entryMap: Record<string, any> = {};
    if (entryIdsToFetch.length > 0) {
      const { data: entries } = await supabaseAdmin
        .from('tournament_entries')
        .select('id, tournament_id, entry_name, status, entry_type')
        .in('id', entryIdsToFetch);

      if (entries) {
        entryMap = entries.reduce((acc, e) => {
          acc[e.tournament_id] = e;
          return acc;
        }, {} as Record<string, any>);
      }
    }

    const formatted = paginated.map((t: any) => {
      const part = userParticipantsByTourney.get(t.id);
      const entry = entryMap[t.id];
      const isWinner = wonTourneyIds.has(t.id);

      return {
        participant_id: part?.id ?? null,
        tournament_id: t.id,
        team_name: part?.team_name || entry?.entry_name || 'My Team',
        check_in_status: part?.check_in_status || 'not_checked_in',
        slot_number: part?.slot_number ?? null,
        registered_at: part?.created_at ?? null,
        entry_status: entry?.status || 'registered',
        entry_id: entry?.id || null,
        is_registered: true,
        is_winner: isWinner,
        tournament: {
          ...t,
          is_registered: true,
          is_winner: isWinner,
        },
      };
    });

    return jsonSuccess({
      tournaments: formatted,
      total_count: filtered.length,
      page,
      limit,
      has_more: offset + paginated.length < filtered.length,
    });
  } catch (err: any) {
    console.error('[My Tournaments Exception]:', err);
    return jsonError('Internal server error loading your tournaments', 500, err?.message);
  }
}

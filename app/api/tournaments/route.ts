import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser } from '@/lib/auth';
import { jsonSuccess, jsonError } from '@/lib/api-response';
import { getUserTournamentParticipation, canUserViewTournament } from '@/lib/tournament-visibility';

/**
 * GET /api/tournaments
 * High-performance tournament feed & listing for Glenn App.
 *
 * Query Params:
 * - filter: 'upcoming' | 'ongoing' | 'completed' | 'all' (default: 'all')
 * - category: filter by type ('solo' | 'duo' | 'squad') or game category
 * - game_id: filter by specific game UUID
 * - is_big: 'true' to get featured big tournaments
 * - limit: number of records (default: 20, max: 50)
 * - page: page index (0-indexed)
 * - search: text search query on tournament name
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const filter = searchParams.get('filter') || 'all';
    const category = searchParams.get('category');
    const gameId = searchParams.get('game_id');
    const isBig = searchParams.get('is_big');
    const search = searchParams.get('search');
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '20', 10), 1), 50);
    const page = Math.max(parseInt(searchParams.get('page') || '0', 10), 0);
    const offset = page * limit;

    const now = new Date().toISOString();

    // Authenticated user participation info (as captain OR as teammate)
    const user = await getAuthenticatedUser(req);
    const userParticipation = user
      ? await getUserTournamentParticipation(user.id)
      : {
          participatedTourneyIds: new Set<string>(),
          wonTourneyIds: new Set<string>(),
          userEntriesByTourney: new Map<string, string[]>(),
          userParticipantsByTourney: new Map<string, any>(),
        };

    const { participatedTourneyIds, wonTourneyIds, userParticipantsByTourney } = userParticipation;
    const userRegisteredTournamentIds = Array.from(participatedTourneyIds);

    const runListQuery = (withSortOrder: boolean) => {
      const selectCols = withSortOrder
        ? `
          id,
          tournament_name,
          description,
          categories,
          type,
          registration_mode,
          maptype,
          totalslots,
          slotsleft,
          tournament_datetime,
          entryfee,
          prizepool,
          is_rupee_prizepool,
          image_url,
          banner_url,
          prizedistribution,
          stream_url,
          is_big_tournament,
          results_submitted,
          result_verified,
          payout_status,
          revive_allowed,
          per_kill,
          registration_allowed,
          tc_color,
          is_external,
          external_link,
          game_id,
          organiser_id,
          status,
          tournament_format,
          current_stage_id,
          sort_order,
          created_at,
          game:games(id, name, icon_url, slug),
          organiser:organizations(id, name, slug, logo_url, banner_url, contact, is_verified)
        `
        : `
          id,
          tournament_name,
          description,
          categories,
          type,
          registration_mode,
          maptype,
          totalslots,
          slotsleft,
          tournament_datetime,
          entryfee,
          prizepool,
          is_rupee_prizepool,
          image_url,
          banner_url,
          prizedistribution,
          stream_url,
          is_big_tournament,
          results_submitted,
          result_verified,
          payout_status,
          revive_allowed,
          per_kill,
          registration_allowed,
          tc_color,
          is_external,
          external_link,
          game_id,
          organiser_id,
          status,
          tournament_format,
          current_stage_id,
          created_at,
          game:games(id, name, icon_url, slug),
          organiser:organizations(id, name, slug, logo_url, banner_url, contact, is_verified)
        `;
      let query = supabaseAdmin
        .from('tournaments')
        .select(selectCols, { count: 'exact' });

      if (withSortOrder) {
        query = query.order('sort_order', { ascending: true });
      }

      // Apply Filters
      if (filter === 'upcoming') {
        query = query
          .eq('results_submitted', false)
          .neq('status', 'completed')
          .gte('tournament_datetime', now)
          .order('tournament_datetime', { ascending: true });
      } else if (filter === 'ongoing') {
        query = query
          .eq('results_submitted', false)
          .neq('status', 'completed')
          .lte('tournament_datetime', now)
          .order('tournament_datetime', { ascending: false });
      } else if (filter === 'completed') {
        query = query
          .or('results_submitted.eq.true,status.eq.completed')
          .order('tournament_datetime', { ascending: false });
      } else {
        // 'all' (main tournaments feed):
        // Don't show tournaments that are completed and not registered.
        // Show registered tournaments until paid out.
        if (userRegisteredTournamentIds.length > 0) {
          query = query
            .or(
              `and(results_submitted.eq.false,status.neq.completed),and(id.in.(${userRegisteredTournamentIds.join(',')}),payout_status.neq.paid)`
            )
            .order('tournament_datetime', { ascending: false });
        } else {
          query = query
            .eq('results_submitted', false)
            .neq('status', 'completed')
            .order('tournament_datetime', { ascending: false });
        }
      }

      if (category) {
        if (['solo', 'duo', 'squad'].includes(category.toLowerCase())) {
          query = query.eq('type', category.toLowerCase());
        } else {
          query = query.ilike('categories', `%${category}%`);
        }
      }

      if (gameId) {
        query = query.eq('game_id', gameId);
      }

      if (isBig === 'true') {
        query = query.eq('is_big_tournament', true);
      }

      if (search && search.trim().length > 0) {
        query = query.ilike('tournament_name', `%${search.trim()}%`);
      }

      return query.range(offset, offset + limit - 1);
    };

    type TournamentRow = Record<string, any> & {
      id: string;
      results_submitted?: boolean;
      result_verified?: boolean;
      payout_status?: string | null;
    };

    let { data: tournaments, count, error } = (await runListQuery(true)) as {
      data: TournamentRow[] | null;
      count: number | null;
      error: { code?: string; message?: string } | null;
    };
    if (error && error.code === '42703') {
      // Graceful fallback if sort_order migration hasn't been executed yet
      const fallback = (await runListQuery(false)) as {
        data: TournamentRow[] | null;
        count: number | null;
        error: { code?: string; message?: string } | null;
      };
      tournaments = fallback.data;
      count = fallback.count;
      error = fallback.error;
    }

    if (error) {
      console.error('[Tournaments List Error]:', error);
      return jsonError('Failed to load tournaments', 500, error.message);
    }

    const items = tournaments || [];

    const enriched = items.map((t) => {
      const isRegistered = participatedTourneyIds.has(t.id);
      const isWinner = wonTourneyIds.has(t.id);
      const part = userParticipantsByTourney.get(t.id);

      return {
        ...t,
        is_registered: isRegistered,
        is_winner: isWinner,
        my_participant_id: part?.id ?? null,
        my_check_in_status: part?.check_in_status ?? null,
        my_slot_number: part?.slot_number ?? null,
      };
    });

    // Business Visibility Rules:
    // 1. "if payout status paid, hide from everyone"
    // 2. "if result verified, hide from users who didn't win"
    // 3. "if result submitted, hide from users who haven't participated"
    const visible = enriched.filter((t) => {
      return canUserViewTournament(t, t.is_registered, t.is_winner);
    });

    const cacheHeaders: Record<string, string> = user
      ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      : {
          'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=60',
          Vary: 'Authorization',
        };

    return jsonSuccess(
      {
        tournaments: visible,
        total_count: count ?? visible.length,
        page,
        limit,
        has_more: count ? offset + items.length < count : items.length === limit,
      },
      200,
      cacheHeaders
    );
  } catch (err: any) {
    console.error('[Tournaments List Exception]:', err);
    return jsonError('Internal server error loading tournaments', 500, err?.message);
  }
}

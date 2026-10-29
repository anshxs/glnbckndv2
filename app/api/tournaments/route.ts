import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser } from '@/lib/auth';
import { jsonSuccess, jsonError } from '@/lib/api-response';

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

    // Optional user authentication to determine registration badges & visibility
    const user = await getAuthenticatedUser(req);
    let userParticipants: Array<{
      tournament_id: string;
      id: string;
      check_in_status: string;
      slot_number: number | null;
    }> = [];

    if (user) {
      const { data: participants } = await supabaseAdmin
        .from('tournament_participants')
        .select('tournament_id, id, check_in_status, slot_number')
        .eq('participant_id', user.id);
      userParticipants = participants || [];
    }

    const userRegisteredTournamentIds = userParticipants.map((p) => p.tournament_id);

    let query = supabaseAdmin
      .from('tournaments')
      .select(
        `
        id,
        tournament_name,
        description,
        categories,
        type,
        maptype,
        totalslots,
        slotsleft,
        tournament_datetime,
        entryfee,
        prizepool,
        image_url,
        banner_url,
        prizedistribution,
        stream_url,
        is_big_tournament,
        results_submitted,
        payout_status,
        revive_allowed,
        per_kill,
        registration_allowed,
        tc_color,
        is_external,
        external_link,
        game_id,
        status,
        tournament_format,
        current_stage_id,
        created_at,
        game:games(id, name, icon_url, slug)
      `,
        { count: 'exact' }
      );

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

    query = query.range(offset, offset + limit - 1);

    const { data: tournaments, count, error } = await query;

    if (error) {
      console.error('[Tournaments List Error]:', error);
      return jsonError('Failed to load tournaments', 500, error.message);
    }

    const items = tournaments || [];

    const registeredMap = userParticipants.reduce((acc, p) => {
      acc[p.tournament_id] = {
        participant_id: p.id,
        check_in_status: p.check_in_status,
        slot_number: p.slot_number,
      };
      return acc;
    }, {} as Record<string, { participant_id: string; check_in_status: string; slot_number: number | null }>);

    const enriched = items.map((t) => {
      const reg = registeredMap[t.id];
      return {
        ...t,
        is_registered: !!reg,
        my_participant_id: reg?.participant_id ?? null,
        my_check_in_status: reg?.check_in_status ?? null,
        my_slot_number: reg?.slot_number ?? null,
      };
    });

    const visible = enriched.filter((t) => {
      const isCompleted = t.results_submitted === true || t.status === 'completed';
      const isPaidOut = t.payout_status === 'paid';
      if (t.is_registered) {
        // Show registered tournaments until paid out
        return !isPaidOut;
      }
      // Don't show non-registered tournaments if they are completed
      return !isCompleted;
    });

    return jsonSuccess({
      tournaments: visible,
      total_count: count ?? visible.length,
      page,
      limit,
      has_more: count ? offset + items.length < count : items.length === limit,
    });
  } catch (err: any) {
    console.error('[Tournaments List Exception]:', err);
    return jsonError('Internal server error loading tournaments', 500, err?.message);
  }
}

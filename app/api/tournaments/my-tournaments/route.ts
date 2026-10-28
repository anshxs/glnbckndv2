import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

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

    // 1. Fetch user's participant records
    const { data: participants, error: partError } = await supabaseAdmin
      .from('tournament_participants')
      .select(`
        id,
        tournament_id,
        participant_id,
        team_name,
        fee_paid,
        check_in_status,
        slot_number,
        created_at,
        tournament:tournaments(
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
          image_url,
          banner_url,
          tc_color,
          status,
          results_submitted,
          tournament_format,
          current_stage_id,
          per_kill,
          game:games(id, name, icon_url, slug)
        )
      `)
      .eq('participant_id', targetUserId)
      .order('created_at', { ascending: false });

    if (partError) {
      console.error('[My Tournaments Error]:', partError);
      return jsonError('Failed to fetch your tournaments', 500, partError.message);
    }

    const items = participants || [];

    // Filter by tournament date/status
    let filtered = items.filter((p) => p.tournament != null);

    if (filter === 'upcoming') {
      filtered = filtered.filter(
        (p: any) =>
          !p.tournament.results_submitted &&
          p.tournament.status !== 'completed' &&
          new Date(p.tournament.tournament_datetime).toISOString() >= now
      );
    } else if (filter === 'ongoing') {
      filtered = filtered.filter(
        (p: any) =>
          !p.tournament.results_submitted &&
          p.tournament.status !== 'completed' &&
          new Date(p.tournament.tournament_datetime).toISOString() < now
      );
    } else if (filter === 'completed') {
      filtered = filtered.filter(
        (p: any) =>
          p.tournament.results_submitted === true ||
          p.tournament.status === 'completed'
      );
    }

    const paginated = filtered.slice(offset, offset + limit);

    // 2. Get entry statuses for these tournaments
    const tournamentIds = paginated.map((p) => p.tournament_id);
    let entryMap: Record<string, any> = {};

    if (tournamentIds.length > 0) {
      const { data: entries } = await supabaseAdmin
        .from('tournament_entries')
        .select('id, tournament_id, entry_name, status, entry_type')
        .eq('captain_id', targetUserId)
        .in('tournament_id', tournamentIds);

      if (entries) {
        entryMap = entries.reduce((acc, e) => {
          acc[e.tournament_id] = e;
          return acc;
        }, {} as Record<string, any>);
      }
    }

    const formatted = paginated.map((p: any) => ({
      participant_id: p.id,
      tournament_id: p.tournament_id,
      team_name: p.team_name,
      check_in_status: p.check_in_status,
      slot_number: p.slot_number,
      registered_at: p.created_at,
      entry_status: entryMap[p.tournament_id]?.status || 'registered',
      entry_id: entryMap[p.tournament_id]?.id || null,
      tournament: p.tournament,
    }));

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

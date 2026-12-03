import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';
import { getUserTournamentParticipation, canUserViewTournament } from '@/lib/tournament-visibility';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/organizations/[id]
 * Fetch public organization profile and its linked tournaments.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    if (!id) {
      return jsonError('Organization ID is required', 400);
    }

    const { data: organization, error: orgError } = await supabaseAdmin
      .from('organizations')
      .select(
        'id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, owner_id, created_at'
      )
      .eq('id', id)
      .maybeSingle();

    if (orgError || !organization) {
      return jsonNotFound('Organization not found');
    }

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

    const { data: tournaments, error: tourError } = await supabaseAdmin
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
        game:games(id, name, icon_url, slug)
      `
      )
      .eq('organiser_id', id)
      .order('tournament_datetime', { ascending: false })
      .limit(50);

    if (tourError) {
      return jsonError('Failed to fetch organization tournaments', 500, tourError.message);
    }

    const visibleTournaments = (tournaments || [])
      .filter((t) => {
        const isReg = participatedTourneyIds.has(t.id);
        const isWin = wonTourneyIds.has(t.id);
        return canUserViewTournament(t, isReg, isWin);
      })
      .map((t) => {
        const isReg = participatedTourneyIds.has(t.id);
        const participant = userParticipantsByTourney.get(t.id);
        return {
          ...t,
          organiser: organization,
          is_registered: isReg,
          is_winner: wonTourneyIds.has(t.id),
          my_participant_id: participant?.id || null,
          my_check_in_status: participant?.status || null,
          my_slot_number: participant?.slot_number || null,
        };
      });

    return jsonSuccess({
      organization,
      tournaments: visibleTournaments,
    });
  } catch (err: any) {
    console.error('[Organization Detail Exception]:', err);
    return jsonError('Internal server error loading organization', 500, err?.message);
  }
}

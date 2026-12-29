import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser, requireAuth } from '@/lib/auth';
import {
  jsonSuccess,
  jsonError,
  jsonNotFound,
  jsonUnauthorized,
  jsonForbidden,
} from '@/lib/api-response';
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

function cleanOptionalText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * PATCH /api/organizations/[id]
 * Updates an organization owned by the authenticated user.
 */
export async function PATCH(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to update organization.');
  }

  const { id } = await context.params;
  if (!id) {
    return jsonError('Organization ID is required.', 400);
  }

  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('organizations')
    .select('id, owner_id')
    .eq('id', id)
    .maybeSingle();

  if (fetchErr || !existing) {
    return jsonNotFound('Organization not found.');
  }
  if (existing.owner_id !== authUser.id) {
    return jsonForbidden('You do not own this organization.');
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError('Invalid JSON body.', 400);
  }

  const name = cleanOptionalText(body.name, 80);
  const supportContact = cleanOptionalText(body.support_contact, 120);
  if (!name || name.length < 2) {
    return jsonError('Organization name must be at least 2 characters.', 400);
  }
  if (!supportContact) {
    return jsonError('Support contact is required.', 400);
  }

  const updates: Record<string, unknown> = {
    name,
    support_contact: supportContact,
    contact: cleanOptionalText(body.contact, 60),
    description: cleanOptionalText(body.description, 1000),
    instagram_url: cleanOptionalText(body.instagram_url, 250),
    discord_url: cleanOptionalText(body.discord_url, 250),
    youtube_url: cleanOptionalText(body.youtube_url, 250),
    website_url: cleanOptionalText(body.website_url, 250),
  };

  if (body.logo_url !== undefined) {
    updates.logo_url = cleanOptionalText(body.logo_url, 500);
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('organizations')
    .update(updates)
    .eq('id', id)
    .select(
      'id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, owner_id, created_at',
    )
    .single();

  if (updateErr || !updated) {
    return jsonError(updateErr?.message || 'Failed to update organization.', 400);
  }

  return jsonSuccess({ organization: updated });
}

/**
 * DELETE /api/organizations/[id]
 * Deletes an organization owned by the authenticated user.
 */
export async function DELETE(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to delete organization.');
  }

  const { id } = await context.params;
  if (!id) {
    return jsonError('Organization ID is required.', 400);
  }

  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('organizations')
    .select('id, owner_id')
    .eq('id', id)
    .maybeSingle();

  if (fetchErr || !existing) {
    return jsonNotFound('Organization not found.');
  }
  if (existing.owner_id !== authUser.id) {
    return jsonForbidden('You do not own this organization.');
  }

  // Unlink or remove dependent records so foreign keys never block deletion
  await Promise.all([
    supabaseAdmin
      .from('tournaments')
      .update({ organiser_id: null })
      .eq('organiser_id', id),
    supabaseAdmin
      .from('sparks_videos')
      .update({ organization_id: null })
      .eq('organization_id', id),
    supabaseAdmin
      .from('organization_members')
      .delete()
      .eq('organization_id', id),
    supabaseAdmin
      .from('organization_posts')
      .delete()
      .eq('organization_id', id),
    supabaseAdmin
      .from('user_subscription_verified_entities')
      .delete()
      .eq('entity_type', 'org')
      .eq('entity_id', id),
  ]);

  const { error: deleteErr } = await supabaseAdmin
    .from('organizations')
    .delete()
    .eq('id', id);

  if (deleteErr) {
    return jsonError(deleteErr.message || 'Failed to delete organization.', 400);
  }

  return jsonSuccess({ deleted: true, id });
}

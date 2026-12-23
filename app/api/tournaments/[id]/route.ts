import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { getAuthenticatedUser } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';
import { getUserTournamentParticipation, canUserViewTournament } from '@/lib/tournament-visibility';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/tournaments/[id]
 * Fetch detailed tournament profile, game information, stage roadmap,
 * and user's registration/entry/group state.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    const user = await getAuthenticatedUser(req);

    // Fetch tournament, stages, user participation, and invited/simulated entries in parallel
    const [tournamentRes, stagesRes, userPartInfo, entriesRes] = await Promise.all([
      supabaseAdmin
        .from('tournaments')
        .select(
          `
        *,
        game:games(id, name, icon_url, slug),
        organiser:organizations(id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, created_at)
      `
        )
        .eq('id', id)
        .single(),
      supabaseAdmin
        .from('tournament_stages')
        .select('id, stage_number, stage_name, stage_type, status, group_size, groups_count, qualification_count, starts_at, ends_at')
        .eq('tournament_id', id)
        .order('stage_number', { ascending: true }),
      user ? getUserTournamentParticipation(user.id, [id]) : Promise.resolve(null),
      supabaseAdmin
        .from('tournament_entries')
        .select('id, entry_name, entry_type, entry_source, captain_id, status, metadata')
        .eq('tournament_id', id)
        .not('status', 'in', '("rejected","cancelled","withdrawn")')
        .order('created_at', { ascending: true }),
    ]);

    const { data: tournament, error: tournamentError } = tournamentRes;
    const stages = stagesRes.data;

    if (tournamentError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    const isRegistered = userPartInfo ? userPartInfo.participatedTourneyIds.has(id) : false;
    const isWinner = userPartInfo ? userPartInfo.wonTourneyIds.has(id) : false;

    // Business Visibility Rules:
    // 1. "if payout status paid, hide from everyone"
    // 2. "if result verified, hide from users who didn't win"
    // 3. "if result submitted, hide from users who haven't participated"
    if (!canUserViewTournament(tournament, isRegistered, isWinner)) {
      return jsonNotFound('This tournament is no longer available.');
    }

    let userStatus = {
      is_registered: isRegistered,
      is_winner: isWinner,
      participant: null as any,
      entry: null as any,
      entry_members: [] as any[],
      current_group: null as any,
      room_available: false,
    };

    if (user && isRegistered) {
      // 1 & 2. Locate participant, captain entry, and roster membership in parallel
      const existingPart = userPartInfo?.userParticipantsByTourney?.get(id) || null;
      const [directPartRes, captainEntryRes, membershipRes] = await Promise.all([
        existingPart
          ? Promise.resolve({ data: existingPart })
          : supabaseAdmin
              .from('tournament_participants')
              .select('*')
              .eq('tournament_id', id)
              .eq('participant_id', user.id)
              .maybeSingle(),
        supabaseAdmin
          .from('tournament_entries')
          .select('*')
          .eq('tournament_id', id)
          .eq('captain_id', user.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabaseAdmin
          .from('tournament_entry_members')
          .select('entry_id, role, tournament_entries!inner(*)')
          .eq('user_id', user.id)
          .eq('tournament_entries.tournament_id', id)
          .limit(1)
          .maybeSingle(),
      ]);

      let participant = directPartRes.data;
      let entry: any = captainEntryRes.data || membershipRes.data?.tournament_entries || null;

      if (!entry) {
        const entryIds = userPartInfo?.userEntriesByTourney?.get(id) || [];
        if (entryIds.length > 0) {
          const { data: fallbackEntry } = await supabaseAdmin
            .from('tournament_entries')
            .select('*')
            .eq('id', entryIds[0])
            .maybeSingle();
          entry = fallbackEntry;
        }
      }

      // If participant still not found, check entry's captain_id
      if (!participant && entry?.captain_id) {
        const { data: capPart } = await supabaseAdmin
          .from('tournament_participants')
          .select('*')
          .eq('tournament_id', id)
          .eq('participant_id', entry.captain_id)
          .maybeSingle();
        participant = capPart;
      }

      userStatus.participant = participant;

      if (entry) {
        userStatus.entry = entry;

        // Fetch team members & current group assignment in parallel
        const [membersRes, groupEntryRes] = await Promise.all([
          supabaseAdmin
            .from('tournament_entry_members')
            .select('id, user_id, role, approval_status, responded_at, joined_at')
            .eq('entry_id', entry.id),
          supabaseAdmin
            .from('tournament_group_entries')
            .select(`
              id,
              slot_number,
              seed,
              status,
              group:tournament_groups(
                id,
                stage_id,
                group_number,
                group_name,
                status,
                scheduled_at,
                stage:tournament_stages(id, stage_name, stage_number)
              )
            `)
            .eq('entry_id', entry.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);

        const rawMembers = membersRes.data || [];
        const memberUserIds = rawMembers
          .map((m: any) => m.user_id)
          .filter((uid: any) => typeof uid === 'string' && uid.length > 0);
        let memberProfileMap = new Map<string, any>();
        if (memberUserIds.length > 0) {
          const { data: profiles } = await supabaseAdmin
            .from('sensitive_userdata')
            .select('id, username, name, avatarurl')
            .in('id', memberUserIds);
          memberProfileMap = new Map(
            (profiles || []).map((p: any) => [p.id, p]),
          );
        }

        userStatus.entry_members = rawMembers.map((m: any) => {
          const prof = memberProfileMap.get(m.user_id);
          return {
            ...m,
            username: prof?.username ?? null,
            name: prof?.name ?? null,
            avatarurl: prof?.avatarurl ?? null,
          };
        });
        const groupEntry = groupEntryRes.data;

        if (groupEntry && groupEntry.group) {
          userStatus.current_group = {
            group_id: (groupEntry.group as any).id,
            group_name: (groupEntry.group as any).group_name,
            group_status: (groupEntry.group as any).status,
            slot_number: groupEntry.slot_number,
            scheduled_at: (groupEntry.group as any).scheduled_at,
            stage_name: (groupEntry.group as any).stage?.stage_name,
            stage_number: (groupEntry.group as any).stage?.stage_number,
          };

          // Check if group room is available
          const now = new Date().toISOString();
          const { data: room } = await supabaseAdmin
            .from('tournament_group_rooms')
            .select('id, status, available_at, expires_at')
            .eq('group_id', (groupEntry.group as any).id)
            .maybeSingle();

          if (room && room.status === 'active') {
            const isAvailable = !room.available_at || new Date(room.available_at).toISOString() <= now;
            const isNotExpired = !room.expires_at || new Date(room.expires_at).toISOString() > now;
            userStatus.room_available = isAvailable && isNotExpired;
          }
        }
      }
    }

    tournament.is_registered = isRegistered;
    tournament.is_winner = isWinner;

    if (tournament && stages && stages.length > 0) {
      if (!tournament.settings || typeof tournament.settings !== 'object') {
        tournament.settings = {};
      }
      tournament.settings.stages_count = stages.length;
      tournament.stages_count = stages.length;
    }

    // Collect simulated / invited teams (e.g. T1 teams added without app accounts)
    const rawInvitedEntries = (entriesRes.data ?? []).filter((e: any) => {
      const meta = e.metadata && typeof e.metadata === 'object' ? e.metadata : {};
      return (
        !e.captain_id ||
        e.entry_source === 'invitation' ||
        e.entry_source === 'wildcard' ||
        e.entry_type === 'simulated' ||
        e.entry_type === 'invited' ||
        meta.is_invited === true ||
        meta.is_simulated === true
      );
    });

    let invitedTeams: any[] = [];
    if (rawInvitedEntries.length > 0) {
      const invitedIds = rawInvitedEntries.map((e: any) => e.id);
      const { data: groupAssignments } = await supabaseAdmin
        .from('tournament_group_entries')
        .select(`
          entry_id,
          slot_number,
          group:tournament_groups(
            id,
            group_name,
            stage_id,
            stage:tournament_stages(id, stage_name, stage_number)
          )
        `)
        .in('entry_id', invitedIds)
        .order('created_at', { ascending: false });

      const assignmentByEntry = new Map<string, any>();
      for (const ga of groupAssignments ?? []) {
        if (!assignmentByEntry.has(ga.entry_id)) {
          assignmentByEntry.set(ga.entry_id, ga);
        }
      }

      invitedTeams = rawInvitedEntries.map((e: any) => {
        const ga = assignmentByEntry.get(e.id);
        const grp = ga?.group as any;
        const stg = grp?.stage as any;
        return {
          id: e.id,
          entry_name: e.entry_name || 'Invited Team',
          entry_type: e.entry_type || 'invited',
          status: e.status || 'confirmed',
          stage_id: stg?.id ?? grp?.stage_id ?? null,
          stage_name: stg?.stage_name ?? null,
          group_name: grp?.group_name ?? null,
          slot_number: ga?.slot_number ?? null,
        };
      });
    }

    const cacheHeaders: Record<string, string> = user
      ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      : {
          'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=60',
          Vary: 'Authorization',
        };

    return jsonSuccess(
      {
        tournament,
        stages: stages || [],
        user_status: userStatus,
        invited_teams: invitedTeams,
      },
      200,
      cacheHeaders
    );
  } catch (err: any) {
    console.error('[Tournament Detail Exception]:', err);
    return jsonError('Internal server error loading tournament details', 500, err?.message);
  }
}

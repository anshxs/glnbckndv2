import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { jsonSuccess, jsonError, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string; entryId: string }>;
}

/**
 * GET /api/tournaments/[id]/entries/[entryId]/roster
 * Fetches the confirmed roster and player profiles for any competing entry/team.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { id, entryId } = await context.params;

    if (!id || !entryId) {
      return jsonError('Tournament ID and Entry ID are required', 400);
    }

    // 1. Fetch entry
    const { data: entry, error: entryError } = await supabaseAdmin
      .from('tournament_entries')
      .select('id, tournament_id, entry_name, entry_type, captain_id, status')
      .eq('id', entryId)
      .eq('tournament_id', id)
      .single();

    if (entryError || !entry) {
      return jsonNotFound('Team entry not found');
    }

    // 2. Fetch roster members from tournament_entry_members
    const { data: rawMembers } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('id, user_id, role')
      .eq('entry_id', entryId);

    // 3. Also check tournament_participants for captain's submitted team_members
    let partTeamMembers: any[] = [];
    if (entry.captain_id) {
      const { data: participantRecord } = await supabaseAdmin
        .from('tournament_participants')
        .select('team_members')
        .eq('tournament_id', id)
        .eq('participant_id', entry.captain_id)
        .maybeSingle();

      if (Array.isArray(participantRecord?.team_members)) {
        partTeamMembers = participantRecord.team_members;
      }
    }

    const memberIdSet = new Set<string>();
    const memberRoleMap = new Map<string, string>();
    const memberFFMap = new Map<string, { ffuid?: string; ffname?: string }>();

    if (entry.captain_id) {
      memberIdSet.add(entry.captain_id);
      memberRoleMap.set(entry.captain_id, 'captain');
    }

    for (const m of rawMembers || []) {
      if (m.user_id) {
        memberIdSet.add(m.user_id);
        if (!memberRoleMap.has(m.user_id)) {
          memberRoleMap.set(m.user_id, m.role || 'player');
        }
      }
    }

    for (const pm of partTeamMembers) {
      if (pm && pm.user_id) {
        memberIdSet.add(pm.user_id);
        if (!memberRoleMap.has(pm.user_id)) {
          memberRoleMap.set(pm.user_id, pm.role || 'player');
        }
        memberFFMap.set(pm.user_id, { ffuid: pm.ffuid, ffname: pm.ffname });
      }
    }

    const memberIds = Array.from(memberIdSet);
    const profilesMap = new Map<string, any>();

    if (memberIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, ffuid, ffname')
        .in('id', memberIds);

      if (profiles) {
        for (const p of profiles) {
          profilesMap.set(p.id, p);
        }
      }
    }

    const teamMembers = memberIds.map((uid) => {
      const prof = profilesMap.get(uid);
      const ff = memberFFMap.get(uid);
      const role = memberRoleMap.get(uid) || 'player';
      const isCaptain = role === 'captain' || uid === entry.captain_id;

      return {
        id: uid,
        user_id: uid,
        role: isCaptain ? 'captain' : role,
        is_captain: isCaptain,
        name: prof?.name || prof?.username || 'Player',
        username: prof?.username || '',
        avatar_url: prof?.avatarurl || null,
        ffuid: prof?.ffuid || ff?.ffuid || '',
        ffname: prof?.ffname || ff?.ffname || '',
      };
    });

    return jsonSuccess({
      entry: {
        id: entry.id,
        entry_name: entry.entry_name,
        entry_type: entry.entry_type,
        captain_id: entry.captain_id,
      },
      team_members: teamMembers,
    });
  } catch (err: any) {
    console.error('[Fetch Entry Roster Error]:', err);
    return jsonError('Failed to fetch team roster', 500, err?.message);
  }
}


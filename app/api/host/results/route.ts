import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonForbidden, jsonNotFound } from '@/lib/api-response';

/**
 * Standard Free Fire placement points
 */
const DEFAULT_PLACEMENT_POINTS: Record<number, number> = {
  1: 12,
  2: 9,
  3: 8,
  4: 7,
  5: 6,
  6: 5,
  7: 4,
  8: 3,
  9: 2,
  10: 1,
};

/**
 * GET /api/host/results?group_id=...
 * Fetches group entries and any existing match results.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const { searchParams } = new URL(req.url);
    const groupId = searchParams.get('group_id');

    if (!groupId) {
      return jsonError('group_id query parameter is required', 400);
    }

    // 1. Verify host identity
    const { data: host, error: hostError } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, is_active')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (hostError || !host) {
      return jsonForbidden('Active tournament host registration required');
    }

    // 2. Verify group assignment
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, stage_id, group_name, group_number, host_id, status, scheduled_at, stage:tournament_stages(tournament_id)')
      .eq('id', groupId)
      .maybeSingle();

    if (groupError || !group) {
      return jsonNotFound('Tournament group not found');
    }

    if (group.host_id !== host.id && group.host_id !== host.user_id && group.host_id !== authUser.id) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    const tournamentId = (group.stage as any)?.tournament_id;

    // 3. Fetch entries assigned to this group
    const { data: groupEntries, error: geError } = await supabaseAdmin
      .from('tournament_group_entries')
      .select(`
        id,
        group_id,
        entry_id,
        slot_number,
        seed,
        status,
        entry:tournament_entries(id, entry_name, captain_id, seed)
      `)
      .eq('group_id', groupId)
      .order('slot_number', { ascending: true });

    if (geError) {
      console.error('[Host GET Results - Group Entries Error]:', geError);
      return jsonError('Failed to fetch group entries', 500, geError.message);
    }

    // 4. Fetch existing results
    const { data: results, error: resError } = await supabaseAdmin
      .from('tournament_group_results')
      .select(`
        id,
        group_id,
        entry_id,
        rank,
        kills,
        placement_points,
        bonus_points,
        penalty_points,
        total_points,
        result_data,
        submitted_by,
        verified,
        host_remarks,
        created_at,
        updated_at
      `)
      .eq('group_id', groupId)
      .order('rank', { ascending: true });

    if (resError) {
      console.error('[Host GET Results - Results Error]:', resError);
    }

    // 5. Fetch team members / rosters for each entry
    const entryIds = (groupEntries || []).map((ge: any) => ge.entry_id).filter(Boolean);
    const captainIds = (groupEntries || [])
      .map((ge: any) => (ge.entry as any)?.captain_id)
      .filter(Boolean);

    let entryMembers: any[] = [];
    if (entryIds.length > 0) {
      const { data: members } = await supabaseAdmin
        .from('tournament_entry_members')
        .select('id, entry_id, user_id, role')
        .in('entry_id', entryIds);
      entryMembers = members || [];
    }

    let participantTeamMembers: any[] = [];
    if (tournamentId && captainIds.length > 0) {
      const { data: participants } = await supabaseAdmin
        .from('tournament_participants')
        .select('participant_id, team_members')
        .eq('tournament_id', tournamentId)
        .in('participant_id', captainIds);
      participantTeamMembers = participants || [];
    }

    // Collect all unique user IDs to fetch profiles
    const allUserIds = new Set<string>();
    captainIds.forEach((id: string) => allUserIds.add(id));
    entryMembers.forEach((m: any) => {
      if (m.user_id) allUserIds.add(m.user_id);
    });
    participantTeamMembers.forEach((p: any) => {
      if (Array.isArray(p.team_members)) {
        p.team_members.forEach((tm: any) => {
          if (tm?.user_id) allUserIds.add(tm.user_id);
        });
      }
    });

    const profilesMap = new Map<string, any>();
    if (allUserIds.size > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, ffname, ffuid')
        .in('id', Array.from(allUserIds));

      (profiles || []).forEach((p: any) => profilesMap.set(p.id, p));
    }

    // Map entries with easy name access and full player rosters
    const entriesList = (groupEntries || []).map((ge: any) => {
      const entryObj = ge.entry as any;
      const entryId = ge.entry_id;
      const captainId = entryObj?.captain_id;

      const membersList: any[] = [];
      const seenUserIds = new Set<string>();

      // Add captain first
      if (captainId) {
        seenUserIds.add(captainId);
        const p = profilesMap.get(captainId);
        membersList.push({
          user_id: captainId,
          name: p?.name || p?.username || p?.ffname || 'Captain',
          username: p?.username || '',
          ffname: p?.ffname || '',
          role: 'captain',
          is_captain: true,
        });
      }

      // Add roster members
      for (const m of entryMembers) {
        if (m.entry_id === entryId && m.user_id && !seenUserIds.has(m.user_id)) {
          seenUserIds.add(m.user_id);
          const p = profilesMap.get(m.user_id);
          membersList.push({
            user_id: m.user_id,
            name: p?.name || p?.username || p?.ffname || 'Player',
            username: p?.username || '',
            ffname: p?.ffname || '',
            role: m.role || 'player',
            is_captain: false,
          });
        }
      }

      // Add participant submitted team members if any
      const part = participantTeamMembers.find((pt: any) => pt.participant_id === captainId);
      if (part && Array.isArray(part.team_members)) {
        for (const tm of part.team_members) {
          if (tm?.user_id && !seenUserIds.has(tm.user_id)) {
            seenUserIds.add(tm.user_id);
            const p = profilesMap.get(tm.user_id);
            membersList.push({
              user_id: tm.user_id,
              name: p?.name || p?.username || tm.ffname || tm.name || 'Player',
              username: p?.username || '',
              ffname: p?.ffname || tm.ffname || '',
              role: tm.role || 'player',
              is_captain: false,
            });
          }
        }
      }

      return {
        id: ge.id,
        group_id: ge.group_id,
        entry_id: ge.entry_id,
        slot_number: ge.slot_number ?? 0,
        team_name: entryObj?.entry_name || `Slot ${ge.slot_number ?? 1}`,
        captain_id: captainId || null,
        seed: ge.seed ?? entryObj?.seed ?? null,
        members: membersList,
      };
    });

    return jsonSuccess({
      group: {
        id: group.id,
        group_name: group.group_name,
        group_number: group.group_number,
        status: group.status,
        scheduled_at: group.scheduled_at,
      },
      entries: entriesList,
      results: results || [],
    });
  } catch (err: any) {
    console.error('[Host GET Results Exception]:', err);
    return jsonError('Internal server error loading results', 500, err?.message);
  }
}

/**
 * POST /api/host/results
 * Submits or updates match rankings and kills for an assigned group.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { group_id, results = [], mark_completed = false } = body;

    if (!group_id || !Array.isArray(results) || results.length === 0) {
      return jsonError('group_id and non-empty results array are required', 400);
    }

    // 1. Verify host identity
    const { data: host, error: hostError } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, is_active')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (hostError || !host) {
      return jsonForbidden('Active tournament host registration required');
    }

    // 2. Verify group assignment
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, group_name, group_number, host_id, stage_id, status, scheduled_at, host_reward_gems, host_reward_credited')
      .eq('id', group_id)
      .maybeSingle();

    if (groupError || !group) {
      console.error('[Host POST Results - Group Lookup Error]:', groupError);
      return jsonNotFound('Tournament group not found');
    }

    if (group.host_id !== host.id && group.host_id !== host.user_id && group.host_id !== authUser.id) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    // Load stage and tournament info for group without fragile nested embedding
    let stageRecord: any = null;
    let tournamentRecord: any = null;
    if (group.stage_id) {
      const { data: stg } = await supabaseAdmin
        .from('tournament_stages')
        .select('id, tournament_id, stage_number, stage_name, qualification_count, group_size, groups_count, host_reward_gems')
        .eq('id', group.stage_id)
        .maybeSingle();
      stageRecord = stg;
      if (stageRecord?.tournament_id) {
        const { data: tourney } = await supabaseAdmin
          .from('tournaments')
          .select('id, tournament_name, host_reward_gems')
          .eq('id', stageRecord.tournament_id)
          .maybeSingle();
        tournamentRecord = tourney;
      }
    }
    const fullStage = stageRecord ? { ...stageRecord, tournament: tournamentRecord } : null;
    (group as any).stage = fullStage;

    // 3. Upsert results
    const now = new Date().toISOString();
    for (const r of results) {
      const entryId = r.entry_id;
      if (!entryId) continue;

      const rankNum = Math.max(1, Number(r.rank) || 1);
      const killsNum = Math.max(0, Number(r.kills) || 0);
      const placementPts = r.placement_points !== undefined
        ? Number(r.placement_points)
        : (DEFAULT_PLACEMENT_POINTS[rankNum] ?? 0);
      const bonusPts = Number(r.bonus_points) || 0;
      const penaltyPts = Number(r.penalty_points) || 0;
      const remarks = r.host_remarks ? String(r.host_remarks).trim() : null;

      const playerStats = Array.isArray(r.player_stats)
        ? r.player_stats
        : (r.result_data?.player_stats || null);

      const resultData = r.result_data || (playerStats ? { player_stats: playerStats } : {});

      // Note: total_points is generated in postgres, omit from insert/update
      const payload: Record<string, any> = {
        group_id,
        entry_id: entryId,
        rank: rankNum,
        kills: killsNum,
        placement_points: placementPts,
        bonus_points: bonusPts,
        penalty_points: penaltyPts,
        result_data: resultData,
        submitted_by: authUser.id,
        host_remarks: remarks,
        updated_at: now,
      };

      const { data: existing } = await supabaseAdmin
        .from('tournament_group_results')
        .select('id')
        .eq('group_id', group_id)
        .eq('entry_id', entryId)
        .maybeSingle();

      if (existing) {
        const { error: updErr } = await supabaseAdmin
          .from('tournament_group_results')
          .update(payload)
          .eq('id', existing.id);

        if (updErr) {
          console.error('[Host Update Result Item Error]:', updErr);
        }
      } else {
        const { error: insErr } = await supabaseAdmin
          .from('tournament_group_results')
          .insert({
            ...payload,
            created_at: now,
          });

        if (insErr) {
          console.error('[Host Insert Result Item Error]:', insErr);
        }
      }
    }

    // 4. Update group status and credit host reward gems if marked completed
    let gemsEarned = 0;
    if (mark_completed) {
      const stageObj = fullStage as any;
      const tourneyObj = stageObj?.tournament as any;

      const rewardAmount =
        typeof stageObj?.host_reward_gems === 'number' && stageObj.host_reward_gems > 0
          ? stageObj.host_reward_gems
          : typeof tourneyObj?.host_reward_gems === 'number' && tourneyObj.host_reward_gems > 0
          ? tourneyObj.host_reward_gems
          : 50;

      // Check if host reward was already credited
      const { data: grpRec } = await supabaseAdmin
        .from('tournament_groups')
        .select('host_reward_credited')
        .eq('id', group_id)
        .maybeSingle();

      if (!grpRec?.host_reward_credited) {
        // Credit to host's wallet
        const { data: currentWallet } = await supabaseAdmin
          .from('wallets')
          .select('balance')
          .eq('user_id', authUser.id)
          .maybeSingle();

        const currentBal = Number(currentWallet?.balance) || 0;
        const newBal = currentBal + rewardAmount;

        if (currentWallet) {
          await supabaseAdmin
            .from('wallets')
            .update({ balance: newBal, last_updated: now })
            .eq('user_id', authUser.id);
        } else {
          await supabaseAdmin
            .from('wallets')
            .insert({
              user_id: authUser.id,
              balance: newBal,
              created_at: now,
              last_updated: now,
            });
        }

        // Record transaction
        await supabaseAdmin
          .from('transactions')
          .insert({
            user_id: authUser.id,
            amount: rewardAmount,
            transaction_type: 'host_reward',
            description: `Hosting reward for ${tourneyObj?.tournament_name || 'Tournament'} (${group.group_name})`,
            status: 'completed',
            created_at: now,
          });

        gemsEarned = rewardAmount;
      }

      await supabaseAdmin
        .from('tournament_groups')
        .update({
          status: 'completed',
          host_reward_gems: rewardAmount,
          host_reward_credited: true,
          updated_at: now,
        })
        .eq('id', group_id);
    }

    // Always trigger match results push notification, and handle auto-advancement if mark_completed
    await handleCompletionAndAdvancement({
      groupId: group_id,
      groupName: group.group_name,
      currentStage: fullStage,
      markCompleted: Boolean(mark_completed),
    });

    return jsonSuccess({
      success: true,
      gems_earned: gemsEarned,
      message: gemsEarned > 0
        ? `Match results submitted! You earned ${gemsEarned} gems for hosting.`
        : 'Match results submitted successfully.',
    });
  } catch (err: any) {
    console.error('[Host POST Results Exception]:', err);
    return jsonError('Internal server error submitting results', 500, err?.message);
  }
}

/**
 * Sends a high-priority OneSignal heads-up push notification
 */
async function sendOneSignalPush({
  targetUserIds,
  title,
  message,
  data,
}: {
  targetUserIds: string[];
  title: string;
  message: string;
  data: Record<string, any>;
}) {
  const onesignalAppId = process.env.ONESIGNAL_APP_ID || 'c7ea5ec3-5002-4bb3-ae91-6f7a0786dadb';
  const onesignalApiKey =
    process.env.ONESIGNAL_REST_KEY ||
    process.env.ONESIGNAL_REST_API_KEY ||
    'os_v2_app_y7vf5q2qajf3hlurn55apbw23nfdfdhwb3eeikvyzhuxadqspwu6mavx4hm3x5wvht4zbz4odqennn327pfr7j3ngdhqe7ynuege3ay';

  const cleanUserIds = Array.from(new Set((targetUserIds || []).filter(Boolean)));
  if (!onesignalAppId || !onesignalApiKey || cleanUserIds.length === 0) return;

  try {
    const res = await fetch('https://onesignal.com/api/v1/notifications', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${onesignalApiKey}`,
      },
      body: JSON.stringify({
        app_id: onesignalAppId,
        include_aliases: {
          external_id: cleanUserIds,
        },
        include_external_user_ids: cleanUserIds,
        target_channel: 'push',
        headings: { en: title },
        contents: { en: message },
        priority: 10,
        android_accent_color: 'FF84EA00',
        android_sound: 'default',
        data,
      }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || result?.errors) {
      console.warn('[OneSignal Results Push Warning]:', res.status, result);
    } else {
      console.log('✅ [OneSignal Results Push Success]:', result?.id, `recipients: ${result?.recipients}`);
    }
  } catch (err) {
    console.error('[OneSignal Results Push Error]:', err);
  }
}

/**
 * Handles stage completion notifications and auto-advancement for qualifying teams
 */
async function handleCompletionAndAdvancement({
  groupId,
  groupName,
  currentStage,
  markCompleted = false,
}: {
  groupId: string;
  groupName: string;
  currentStage: any;
  markCompleted?: boolean;
}) {
  try {
    const tournament = currentStage?.tournament;
    const tournamentId = currentStage?.tournament_id;
    const tournamentName = tournament?.tournament_name || 'Tournament';
    const stageName = currentStage?.stage_name || 'Stage';
    const qualCount = currentStage?.qualification_count;

    // 1. Fetch all entries & participants in this group
    const { data: groupEntries } = await supabaseAdmin
      .from('tournament_group_entries')
      .select('entry_id')
      .eq('group_id', groupId);

    const entryIds = (groupEntries || []).map((ge: any) => ge.entry_id).filter(Boolean);
    if (entryIds.length === 0) return;

    const { data: entries } = await supabaseAdmin
      .from('tournament_entries')
      .select('id, entry_name, captain_id')
      .in('id', entryIds);

    const { data: members } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('user_id, entry_id')
      .in('entry_id', entryIds);

    const allGroupUserIds = new Set<string>();
    (entries || []).forEach((e: any) => {
      if (e.captain_id) allGroupUserIds.add(e.captain_id);
    });
    (members || []).forEach((m: any) => {
      if (m.user_id) allGroupUserIds.add(m.user_id);
    });

    // Send Notification 1: Results for this stage have been updated!
    if (allGroupUserIds.size > 0) {
      const resultsTitle = '🏆 Match Results Published!';
      const resultsMsg = `Results for ${tournamentName} (${stageName} - ${groupName}) have been updated! Check your standings now.`;

      await sendOneSignalPush({
        targetUserIds: Array.from(allGroupUserIds),
        title: resultsTitle,
        message: resultsMsg,
        data: {
          screen: 'tournament_detail',
          type: 'tournament_results_updated',
          tournament_id: tournamentId,
          stage_id: currentStage?.id,
          group_id: groupId,
        },
      });

      // Insert in-app notifications
      const inAppRows = Array.from(allGroupUserIds).map((uid) => ({
        user_id: uid,
        type: 'tournament_results_updated',
        title: resultsTitle,
        message: resultsMsg,
        data: {
          screen: 'tournament_detail',
          type: 'tournament_results_updated',
          tournament_id: tournamentId,
          stage_id: currentStage?.id,
          group_id: groupId,
          tournament_name: tournamentName,
          group_name: groupName,
          stage_name: stageName,
        },
        onclick: {
          screen: 'tournament_detail',
          tournament_id: tournamentId,
        },
        is_read: false,
        sent: true,
        created_at: new Date().toISOString(),
      }));

      try {
        await supabaseAdmin.from('user_notifications').insert(inAppRows);
      } catch (e) {
        console.error('[Insert Results user_notifications Error]:', e);
      }
    }

    // 2. Automatic Advancement if marked completed and qualification_count is not null and > 0
    if (markCompleted && typeof qualCount === 'number' && qualCount > 0) {
      // Query final group results for accurate ranking & points
      const { data: savedGroupResults } = await supabaseAdmin
        .from('tournament_group_results')
        .select('id, entry_id, rank, kills, placement_points, bonus_points, penalty_points, total_points')
        .eq('group_id', groupId)
        .order('rank', { ascending: true });

      // Sort by rank ascending
      const sorted = (savedGroupResults || []).sort((a: any, b: any) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        const aTot = Number(a.placement_points || 0) + Number(a.kills || 0);
        const bTot = Number(b.placement_points || 0) + Number(b.kills || 0);
        return bTot - aTot;
      });

      const qualifying = sorted.slice(0, qualCount);

      // Find next stage
      const { data: nextStage } = await supabaseAdmin
        .from('tournament_stages')
        .select('id, stage_number, stage_name, group_size, groups_count')
        .eq('tournament_id', tournamentId)
        .eq('stage_number', (currentStage.stage_number || 1) + 1)
        .maybeSingle();

      if (nextStage && qualifying.length > 0) {
        // Fetch or initialize groups for next stage
        let { data: nextGroups } = await supabaseAdmin
          .from('tournament_groups')
          .select('id, group_name, group_number')
          .eq('stage_id', nextStage.id)
          .order('group_number', { ascending: true });

        if (!nextGroups || nextGroups.length === 0) {
          const { data: createdGroup } = await supabaseAdmin
            .from('tournament_groups')
            .insert({
              stage_id: nextStage.id,
              group_number: 1,
              group_name: 'Group 1',
              status: 'open',
            })
            .select('id, group_name, group_number')
            .single();

          if (createdGroup) nextGroups = [createdGroup];
        }

        if (nextGroups && nextGroups.length > 0) {
          for (const q of qualifying) {
            const entryId = q.entry_id;

            // Check if already advanced
            const { data: existingAdv } = await supabaseAdmin
              .from('tournament_advancements')
              .select('id')
              .eq('tournament_id', tournamentId)
              .eq('entry_id', entryId)
              .eq('to_stage_id', nextStage.id)
              .maybeSingle();

            if (existingAdv) continue;

            // Pick target group (one with fewest entries)
            const { data: currentTargetEntries } = await supabaseAdmin
              .from('tournament_group_entries')
              .select('group_id, slot_number')
              .in('group_id', nextGroups.map((g: any) => g.id));

            const groupCounts = new Map<string, number>();
            nextGroups.forEach((g: any) => groupCounts.set(g.id, 0));
            (currentTargetEntries || []).forEach((te: any) => {
              groupCounts.set(te.group_id, (groupCounts.get(te.group_id) || 0) + 1);
            });

            let targetGroup = nextGroups[0];
            let minCount = Infinity;
            for (const g of nextGroups) {
              const count = groupCounts.get(g.id) || 0;
              if (count < minCount) {
                minCount = count;
                targetGroup = g;
              }
            }

            // Find lowest available slot
            const targetGroupSlots = new Set(
              (currentTargetEntries || [])
                .filter((te: any) => te.group_id === targetGroup.id)
                .map((te: any) => te.slot_number)
            );
            let nextSlot = 1;
            while (targetGroupSlots.has(nextSlot)) nextSlot++;

            // 1. Insert into tournament_group_entries
            await supabaseAdmin.from('tournament_group_entries').insert({
              group_id: targetGroup.id,
              entry_id: entryId,
              slot_number: nextSlot,
              status: 'assigned',
              assignment_source: 'qualification',
            });

            // 2. Insert into tournament_advancements
            const totalPts = Number(q.placement_points || 0) + Number(q.kills || 0);
            await supabaseAdmin.from('tournament_advancements').insert({
              tournament_id: tournamentId,
              from_stage_id: currentStage.id,
              from_group_id: groupId,
              entry_id: entryId,
              to_stage_id: nextStage.id,
              to_group_id: targetGroup.id,
              advancement_type: 'qualification',
              source_rank: q.rank,
              source_points: totalPts,
              status: 'assigned',
            });

            // 3. Ensure next stage group chat enrollment
            let { data: nextChat } = await supabaseAdmin
              .from('tournament_group_chats')
              .select('id')
              .eq('group_id', targetGroup.id)
              .maybeSingle();

            if (!nextChat) {
              const { data: newChat } = await supabaseAdmin
                .from('tournament_group_chats')
                .insert({
                  group_id: targetGroup.id,
                  chat_name: `${nextStage.stage_name} - ${targetGroup.group_name}`,
                  status: 'active',
                })
                .select('id')
                .maybeSingle();
              nextChat = newChat;
            }

            // Get entry details & members for notification and chat
            const entryObj = (entries || []).find((e: any) => e.id === entryId);
            const teamMembers = (members || []).filter((m: any) => m.entry_id === entryId);

            const teamUserIds = new Set<string>();
            if (entryObj?.captain_id) teamUserIds.add(entryObj.captain_id);
            teamMembers.forEach((m: any) => {
              if (m.user_id) teamUserIds.add(m.user_id);
            });

            if (nextChat && teamUserIds.size > 0) {
              const chatMembers = Array.from(teamUserIds).map((uid) => ({
                chat_id: nextChat!.id,
                user_id: uid,
                role: uid === entryObj?.captain_id ? 'captain' : 'participant',
              }));
              await supabaseAdmin
                .from('tournament_group_chat_members')
                .upsert(chatMembers, { onConflict: 'chat_id,user_id' });
            }

            // Send Notification 2: Team has been advanced to next stage!
            const teamName = entryObj?.entry_name || 'Your Team';
            if (teamUserIds.size > 0) {
              await sendOneSignalPush({
                targetUserIds: Array.from(teamUserIds),
                title: '🎉 Team Qualified & Advanced!',
                message: `Congratulations! Your team "${teamName}" has been advanced to ${nextStage.stage_name}!`,
                data: {
                  screen: 'tournament_detail',
                  type: 'team_advanced',
                  tournament_id: tournamentId,
                  stage_id: nextStage.id,
                  group_id: targetGroup.id,
                },
              });
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[handleCompletionAndAdvancement Error]:', err);
  }
}

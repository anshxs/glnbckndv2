import { supabaseAdmin } from '@/lib/supabase';

export type TeamMemberRef = {
  user_id: string;
  role?: string;
};

/**
 * Sends in-app `user_notifications` (type: `tournament_team_invite`) to invited teammates.
 */
export async function sendTeamInviteNotifications(params: {
  tournamentId: string;
  tournamentName: string;
  entryId: string;
  teamName: string;
  captainId: string;
  captainName: string;
  recipientUserIds: string[];
}) {
  const {
    tournamentId,
    tournamentName,
    entryId,
    teamName,
    captainId,
    captainName,
    recipientUserIds,
  } = params;

  const uniqueRecipients = Array.from(
    new Set(recipientUserIds.filter((uid) => uid && uid !== captainId)),
  );
  if (uniqueRecipients.length === 0) return;

  const nowIso = new Date().toISOString();
  const rows = uniqueRecipients.map((uid) => ({
    user_id: uid,
    type: 'tournament_team_invite',
    title: 'Team Registration Request',
    message: `${captainName} invited you to join ${teamName} for ${tournamentName}`,
    data: {
      tournament_id: tournamentId,
      tournament_name: tournamentName,
      entry_id: entryId,
      team_name: teamName,
      captain_id: captainId,
      captain_name: captainName,
      approval_status: 'pending',
    },
    is_read: false,
    created_at: nowIso,
    updated_at: nowIso,
  }));

  await supabaseAdmin.from('user_notifications').insert(rows);
}

/**
 * Finalizes Stage 1 group assignment, group chat enrollment, and slotsleft decrement
 * once all team members have approved (or immediately for solo entries).
 */
export async function finalizeTournamentEntryRegistration(params: {
  tournamentId: string;
  entryId: string;
  teamMembers: TeamMemberRef[];
  currentSlotsLeft?: number;
}) {
  const { tournamentId, entryId, teamMembers } = params;

  let assignedGroup: any = null;
  let assignedSlot: number | null = null;

  try {
    const { data: stage1 } = await supabaseAdmin
      .from('tournament_stages')
      .select('id, stage_number, stage_name, group_size, groups_count')
      .eq('tournament_id', tournamentId)
      .order('stage_number', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (stage1) {
      const { data: groups } = await supabaseAdmin
        .from('tournament_groups')
        .select('id, group_number, group_name, max_entries, status')
        .eq('stage_id', stage1.id)
        .order('group_number', { ascending: true });

      if (groups && groups.length > 0) {
        const groupIds = groups.map((g) => g.id);
        const [groupRoomsRes, existingGroupResultsRes, existingGroupEntriesRes] =
          await Promise.all([
            supabaseAdmin
              .from('tournament_group_rooms')
              .select('group_id, room_id, room_password, status, available_at')
              .in('group_id', groupIds),
            supabaseAdmin
              .from('tournament_group_results')
              .select('group_id')
              .in('group_id', groupIds),
            supabaseAdmin
              .from('tournament_group_entries')
              .select('group_id, slot_number')
              .in('group_id', groupIds),
          ]);

        const lockedGroupIds = new Set<string>();
        for (const gr of groupRoomsRes.data || []) {
          const hasRoomId = Boolean(gr.room_id && gr.room_id.trim() !== '');
          const hasRoomPass = Boolean(
            gr.room_password && gr.room_password.trim() !== '',
          );
          const isRoomActiveOrStarted =
            gr.status === 'active' ||
            gr.status === 'in_progress' ||
            gr.status === 'completed';
          if (hasRoomId || hasRoomPass || isRoomActiveOrStarted) {
            lockedGroupIds.add(gr.group_id);
          }
        }
        for (const res of existingGroupResultsRes.data || []) {
          if (res.group_id) lockedGroupIds.add(res.group_id);
        }
        for (const g of groups) {
          if (
            g.status === 'in_progress' ||
            g.status === 'ongoing' ||
            g.status === 'completed'
          ) {
            lockedGroupIds.add(g.id);
          }
        }

        const groupEntryCounts = new Map<string, number>();
        const groupUsedSlots = new Map<string, Set<number>>();
        for (const ge of existingGroupEntriesRes.data || []) {
          groupEntryCounts.set(
            ge.group_id,
            (groupEntryCounts.get(ge.group_id) || 0) + 1,
          );
          if (!groupUsedSlots.has(ge.group_id)) {
            groupUsedSlots.set(ge.group_id, new Set<number>());
          }
          if (ge.slot_number != null) {
            groupUsedSlots.get(ge.group_id)!.add(ge.slot_number);
          }
        }

        const eligibleGroups = groups.filter((g) => !lockedGroupIds.has(g.id));
        let targetGroup = eligibleGroups.find((g) => {
          const count = groupEntryCounts.get(g.id) || 0;
          const max = g.max_entries || stage1.group_size || 12;
          return count < max;
        });

        if (!targetGroup) {
          const nextGroupNumber =
            (groups.length > 0
              ? Math.max(...groups.map((g) => g.group_number || 0))
              : 0) + 1;
          const nextLetter = String.fromCharCode(
            65 + ((nextGroupNumber - 1) % 26),
          );
          const nextGroupName = `Group ${nextLetter}${
            nextGroupNumber > 26 ? `-${Math.ceil(nextGroupNumber / 26)}` : ''
          }`;

          const { data: newGroup, error: newGroupErr } = await supabaseAdmin
            .from('tournament_groups')
            .insert({
              stage_id: stage1.id,
              group_number: nextGroupNumber,
              group_name: nextGroupName,
              max_entries: stage1.group_size || 12,
              status: 'pending',
            })
            .select()
            .single();

          if (!newGroupErr && newGroup) {
            await Promise.all([
              supabaseAdmin.from('tournament_group_rooms').insert({
                group_id: newGroup.id,
                room_id: '',
                room_password: '',
                status: 'pending',
              }),
              supabaseAdmin.from('tournament_group_chats').insert({
                group_id: newGroup.id,
                chat_name: `${stage1.stage_name} - ${nextGroupName}`,
                status: 'active',
              }),
            ]);
            targetGroup = newGroup;
          } else if (eligibleGroups.length > 0) {
            targetGroup = [...eligibleGroups].sort((a, b) => {
              const countA = groupEntryCounts.get(a.id) || 0;
              const countB = groupEntryCounts.get(b.id) || 0;
              return countA - countB;
            })[0];
          }
        }

        if (targetGroup) {
          const used = groupUsedSlots.get(targetGroup.id) || new Set<number>();
          let nextSlot = 1;
          while (used.has(nextSlot)) {
            nextSlot++;
          }

          const { data: createdGroupEntry } = await supabaseAdmin
            .from('tournament_group_entries')
            .insert({
              group_id: targetGroup.id,
              entry_id: entryId,
              slot_number: nextSlot,
              status: 'assigned',
              assignment_source: 'random',
            })
            .select()
            .single();

          if (createdGroupEntry) {
            assignedGroup = targetGroup;
            assignedSlot = nextSlot;

            let { data: chat } = await supabaseAdmin
              .from('tournament_group_chats')
              .select('id')
              .eq('group_id', targetGroup.id)
              .maybeSingle();

            if (!chat) {
              const { data: newChat } = await supabaseAdmin
                .from('tournament_group_chats')
                .insert({
                  group_id: targetGroup.id,
                  chat_name: `${targetGroup.group_name} Lobby Chat`,
                  status: 'active',
                })
                .select('id')
                .maybeSingle();
              chat = newChat;
            }

            if (chat) {
              const chatMembersToInsert = teamMembers.map((m) => ({
                chat_id: chat!.id,
                user_id: m.user_id,
                role: m.role === 'captain' ? 'host' : 'participant',
              }));

              await supabaseAdmin
                .from('tournament_group_chat_members')
                .upsert(chatMembersToInsert, { onConflict: 'chat_id,user_id' });
            }
          }
        }
      }
    }
  } catch (assignErr) {
    console.error('[Stage 1 Group Auto-Assignment Error]:', assignErr);
  }

  // Decrement slotsleft
  let slotsLeft = params.currentSlotsLeft;
  if (slotsLeft == null) {
    const { data: t } = await supabaseAdmin
      .from('tournaments')
      .select('slotsleft')
      .eq('id', tournamentId)
      .maybeSingle();
    slotsLeft = Number(t?.slotsleft ?? 0);
  }

  await supabaseAdmin
    .from('tournaments')
    .update({ slotsleft: Math.max(0, slotsLeft - 1) })
    .eq('id', tournamentId);

  return { assignedGroup, assignedSlot };
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';
import { RegisterTournamentInput } from '@/lib/tournament-types';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/tournaments/[id]/register
 * Registers user/team for tournament.
 * Handles slot validation, entry fee wallet deduction, participants record,
 * entry entity creation, and team roster member insertion.
 */
export async function POST(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to register for tournament.');
  }

  try {
    const { id } = await context.params;

    if (!id) {
      return jsonError('Tournament ID is required', 400);
    }

    const body: RegisterTournamentInput = await req.json().catch(() => ({}));

    // 1. Fetch tournament
    const { data: tournament, error: tourError } = await supabaseAdmin
      .from('tournaments')
      .select('id, tournament_name, type, totalslots, slotsleft, tournament_datetime, entryfee, registration_allowed, status')
      .eq('id', id)
      .single();

    if (tourError || !tournament) {
      return jsonNotFound('Tournament not found');
    }

    // 2. Validate tournament registration status
    if (!tournament.registration_allowed || tournament.status === 'registration_closed' || tournament.status === 'completed' || tournament.status === 'cancelled') {
      return jsonError('Registrations are currently closed for this tournament.', 400);
    }

    if (tournament.slotsleft <= 0) {
      return jsonError('This tournament is full. No slots remaining.', 400);
    }

    if (new Date(tournament.tournament_datetime).getTime() <= Date.now()) {
      return jsonError('Tournament registration deadline has passed.', 400);
    }

    // 3. Check duplicate registration
    const { data: existingParticipant } = await supabaseAdmin
      .from('tournament_participants')
      .select('id')
      .eq('tournament_id', id)
      .eq('participant_id', authUser.id)
      .maybeSingle();

    if (existingParticipant) {
      return jsonError('You are already registered for this tournament.', 400);
    }

    // 4. Handle Entry Fee from Wallet if > 0
    const entryFee = Number(tournament.entryfee) || 0;
    let transactionId: string | null = null;

    if (entryFee > 0) {
      const { data: wallet, error: walletError } = await supabaseAdmin
        .from('wallets')
        .select('balance')
        .eq('user_id', authUser.id)
        .single();

      if (walletError || !wallet) {
        return jsonError('Wallet account not found. Please contact support.', 400);
      }

      const currentBalance = Number(wallet.balance) || 0;
      if (currentBalance < entryFee) {
        return jsonError(`Insufficient balance. Entry fee is ${entryFee} gems, but your balance is ${currentBalance} gems.`, 400);
      }

      // Deduct from wallet
      const newBalance = currentBalance - entryFee;
      const { error: deductError } = await supabaseAdmin
        .from('wallets')
        .update({ balance: newBalance })
        .eq('user_id', authUser.id);

      if (deductError) {
        return jsonError('Failed to process entry fee deduction.', 500);
      }

      // Record transaction
      const { data: tx } = await supabaseAdmin
        .from('transactions')
        .insert({
          user_id: authUser.id,
          amount: -entryFee,
          transaction_type: 'tournament_entry',
          description: `Entry fee for tournament: ${tournament.tournament_name}`,
          status: 'completed',
        })
        .select('id')
        .maybeSingle();

      transactionId = tx?.id ?? null;
    }

    // 5. Determine Entry Name & Type, and Validate Team Roster
    const normalizedType = (tournament.type || 'solo').toLowerCase();
    const isSquad = normalizedType.includes('squad') || normalizedType.includes('clash');
    const isDuo = normalizedType.includes('duo') || normalizedType.includes('2v2');
    const isSolo = normalizedType.includes('solo') || (!isSquad && !isDuo);
    const requiredSlots = isSquad ? 4 : isDuo ? 2 : 1;

    let validatedTeamMembers: Array<{ user_id: string; ffuid?: string; ffname?: string; role?: string }> = [];

    if (isSolo) {
      validatedTeamMembers = [
        {
          user_id: authUser.id,
          role: 'captain',
        },
      ];
    } else {
      if (!Array.isArray(body.team_members) || body.team_members.length !== requiredSlots) {
        return jsonError(
          `This ${tournament.type} tournament requires exactly ${requiredSlots} team members.`,
          400
        );
      }

      // Member 1 MUST be the current authenticated user (captain)
      const firstMember = body.team_members[0];
      if (!firstMember || !firstMember.user_id || firstMember.user_id !== authUser.id) {
        return jsonError(
          'The 1st team member must be the registering user (you).',
          400
        );
      }

      // Validate all members: must have valid non-empty user_id, must be unique, no outsiders allowed
      const seenUserIds = new Set<string>();
      for (let i = 0; i < body.team_members.length; i++) {
        const m = body.team_members[i];
        if (!m || !m.user_id || typeof m.user_id !== 'string' || !m.user_id.trim()) {
          return jsonError(
            `Member ${i + 1} does not have a registered Glenn user account. Outsiders or manual entries are not allowed.`,
            400
          );
        }

        const trimmedId = m.user_id.trim();
        if (seenUserIds.has(trimmedId)) {
          return jsonError(
            `Duplicate team member detected (member ${i + 1}). All team members must be unique registered users.`,
            400
          );
        }
        seenUserIds.add(trimmedId);
      }

      const allMemberIds = Array.from(seenUserIds);

      // Verify that all members are registered inside the Glenn app (sensitive_userdata)
      // and verify that every member already has valid game details (ffuid, ffname) in their profile
      const { data: registeredUsers, error: userLookupError } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, ffuid, ffname, username, name')
        .in('id', allMemberIds);

      if (userLookupError || !registeredUsers || registeredUsers.length !== allMemberIds.length) {
        return jsonError(
          'One or more selected teammates are not registered Glenn users. Only registered in-app users are allowed.',
          400
        );
      }

      // Disallow any teammate whose profile does not already have game details set
      for (const u of registeredUsers) {
        const ffuid = u.ffuid?.trim();
        const ffname = u.ffname?.trim();
        if (!ffuid || !ffname) {
          const playerName = u.username || u.name || 'A teammate';
          return jsonError(
            `${playerName} has not linked their Free Fire details on their profile. Each player must set their own game details in their Glenn profile.`,
            400
          );
        }
      }

      // Check if any teammate is already registered in this tournament
      const { data: existingParticipants } = await supabaseAdmin
        .from('tournament_participants')
        .select('participant_id')
        .eq('tournament_id', id)
        .in('participant_id', allMemberIds)
        .limit(1);

      if (existingParticipants && existingParticipants.length > 0) {
        return jsonError(
          'One or more of your team members are already registered in this tournament.',
          400
        );
      }

      const userMap = new Map(registeredUsers.map((u) => [u.id, u]));

      validatedTeamMembers = body.team_members.map((m, idx) => {
        const u = userMap.get(m.user_id.trim());
        return {
          user_id: m.user_id.trim(),
          ffuid: u?.ffuid || m.ffuid || '',
          ffname: u?.ffname || m.ffname || '',
          role: idx === 0 ? 'captain' : 'player',
        };
      });
    }

    let entryName = body.team_name?.trim();

    if (!entryName) {
      if (isSolo) {
        // Fetch username from user profile
        const { data: profile } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('name, username')
          .eq('id', authUser.id)
          .maybeSingle();

        entryName = profile?.username || profile?.name || 'Player';
      } else {
        entryName = `Team ${authUser.id.slice(0, 5)}`;
      }
    }

    // 6. Create Tournament Participant row
    const { data: participant, error: partError } = await supabaseAdmin
      .from('tournament_participants')
      .insert({
        tournament_id: id,
        participant_id: authUser.id,
        team_members: validatedTeamMembers,
        fee_paid: entryFee,
        team_name: entryName,
        transaction_id: transactionId,
        check_in_status: 'not_checked_in',
        slot_number: tournament.totalslots - tournament.slotsleft + 1,
      })
      .select()
      .single();

    if (partError || !participant) {
      console.error('[Registration Participant Error]:', partError);
      return jsonError('Failed to record tournament registration.', 500, partError?.message);
    }

    // 7. Create Tournament Entry row
    const { data: entry, error: entryError } = await supabaseAdmin
      .from('tournament_entries')
      .insert({
        tournament_id: id,
        entry_name: entryName,
        entry_type: isSolo ? 'player' : 'team',
        captain_id: authUser.id,
        status: 'registered',
        entry_source: 'registration',
        metadata: body.metadata || {},
      })
      .select()
      .single();

    if (entryError || !entry) {
      console.error('[Registration Entry Error]:', entryError);
      return jsonError('Failed to create tournament competitor entry.', 500, entryError?.message);
    }

    // 8. Create Entry Members
    const membersToInsert = validatedTeamMembers.map((m) => ({
      entry_id: entry.id,
      user_id: m.user_id,
      role: m.role || 'player',
    }));

    await supabaseAdmin
      .from('tournament_entry_members')
      .insert(membersToInsert);

    // 9. Auto-assign Entry to Stage 1 Group (fill sequentially, admin manages later advancements)
    let assignedGroup: any = null;
    let assignedSlot: number | null = null;

    try {
      // Find Stage 1 for this tournament
      const { data: stage1 } = await supabaseAdmin
        .from('tournament_stages')
        .select('id, stage_number, stage_name, group_size, groups_count')
        .eq('tournament_id', id)
        .order('stage_number', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (stage1) {
        // Find all groups in stage 1 ordered by group_number
        const { data: groups } = await supabaseAdmin
          .from('tournament_groups')
          .select('id, group_number, group_name, max_entries, status')
          .eq('stage_id', stage1.id)
          .order('group_number', { ascending: true });

        if (groups && groups.length > 0) {
          const groupIds = groups.map((g) => g.id);

          // 1. Fetch room credentials to identify groups that have already started or had creds issued
          const { data: groupRooms } = await supabaseAdmin
            .from('tournament_group_rooms')
            .select('group_id, room_id, room_password, status, available_at')
            .in('group_id', groupIds);

          // 2. Fetch results to identify groups that have already played / have scores recorded
          const { data: existingGroupResults } = await supabaseAdmin
            .from('tournament_group_results')
            .select('group_id')
            .in('group_id', groupIds);

          // Identify locked groups (started playing or room creds already given)
          const lockedGroupIds = new Set<string>();

          for (const gr of groupRooms || []) {
            const hasRoomId = Boolean(gr.room_id && gr.room_id.trim() !== '');
            const hasRoomPass = Boolean(gr.room_password && gr.room_password.trim() !== '');
            const isRoomActiveOrStarted =
              gr.status === 'active' ||
              gr.status === 'in_progress' ||
              gr.status === 'completed';

            if (hasRoomId || hasRoomPass || isRoomActiveOrStarted) {
              lockedGroupIds.add(gr.group_id);
            }
          }

          for (const res of existingGroupResults || []) {
            if (res.group_id) {
              lockedGroupIds.add(res.group_id);
            }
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

          // Count current entries for each group
          const { data: existingGroupEntries } = await supabaseAdmin
            .from('tournament_group_entries')
            .select('group_id, slot_number')
            .in('group_id', groupIds);

          const groupEntryCounts = new Map<string, number>();
          const groupUsedSlots = new Map<string, Set<number>>();

          for (const ge of existingGroupEntries || []) {
            groupEntryCounts.set(ge.group_id, (groupEntryCounts.get(ge.group_id) || 0) + 1);
            if (!groupUsedSlots.has(ge.group_id)) {
              groupUsedSlots.set(ge.group_id, new Set<number>());
            }
            if (ge.slot_number != null) {
              groupUsedSlots.get(ge.group_id)!.add(ge.slot_number);
            }
          }

          // Filter out groups that have already started playing or room creds are given
          const eligibleGroups = groups.filter((g) => !lockedGroupIds.has(g.id));

          // Pick the first unlocked group with available capacity (fill up sequentially)
          let targetGroup = eligibleGroups.find((g) => {
            const count = groupEntryCounts.get(g.id) || 0;
            const max = g.max_entries || stage1.group_size || 12;
            return count < max;
          });

          // If all unlocked groups are full (or all existing groups are locked), create the next group in Stage 1!
          if (!targetGroup) {
            const nextGroupNumber =
              (groups.length > 0 ? Math.max(...groups.map((g) => g.group_number || 0)) : 0) + 1;
            const nextLetter = String.fromCharCode(65 + ((nextGroupNumber - 1) % 26));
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
              // Create pending room for new group
              await supabaseAdmin.from('tournament_group_rooms').insert({
                group_id: newGroup.id,
                room_id: '',
                room_password: '',
                status: 'pending',
              });

              // Create chat for new group
              await supabaseAdmin.from('tournament_group_chats').insert({
                group_id: newGroup.id,
                chat_name: `${stage1.stage_name} - ${nextGroupName}`,
                status: 'active',
              });

              targetGroup = newGroup;
            } else if (eligibleGroups.length > 0) {
              // Fallback to unlocked group with least entries
              targetGroup = [...eligibleGroups].sort((a, b) => {
                const countA = groupEntryCounts.get(a.id) || 0;
                const countB = groupEntryCounts.get(b.id) || 0;
                return countA - countB;
              })[0];
            }
          }

          if (targetGroup) {
            // Determine next available slot number
            const used = groupUsedSlots.get(targetGroup.id) || new Set<number>();
            let nextSlot = 1;
            while (used.has(nextSlot)) {
              nextSlot++;
            }

            const { data: createdGroupEntry } = await supabaseAdmin
              .from('tournament_group_entries')
              .insert({
                group_id: targetGroup.id,
                entry_id: entry.id,
                slot_number: nextSlot,
                status: 'assigned',
                assignment_source: 'random',
              })
              .select()
              .single();

            if (createdGroupEntry) {
              assignedGroup = targetGroup;
              assignedSlot = nextSlot;

              // Ensure group chat exists and enroll registering members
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
                const chatMembersToInsert = validatedTeamMembers.map((m) => ({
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

    // 10. Decrement slots left
    await supabaseAdmin
      .from('tournaments')
      .update({ slotsleft: Math.max(0, tournament.slotsleft - 1) })
      .eq('id', id);

    // 11. Dispatch Notifications (Push & In-App user_notifications)
    try {
      const registeredUserIds = new Set<string>();
      registeredUserIds.add(authUser.id);
      for (const tm of validatedTeamMembers) {
        if (tm.user_id) {
          registeredUserIds.add(tm.user_id);
        }
      }

      const recipientList = Array.from(registeredUserIds);
      if (recipientList.length > 0) {
        const notifTitle = '🎉 Registration Confirmed!';
        const groupInfo = assignedGroup
          ? ` (${assignedGroup.group_name}${assignedSlot ? `, Slot ${assignedSlot}` : ''})`
          : '';

        // A. OneSignal Server-Side Push Notification
        const onesignalAppId = process.env.ONESIGNAL_APP_ID || 'c7ea5ec3-5002-4bb3-ae91-6f7a0786dadb';
        const onesignalApiKey =
          process.env.ONESIGNAL_REST_API_KEY ||
          'os_v2_app_y7vf5q2qajf3hlurn55apbw23nfdfdhwb3eeikvyzhuxadqspwu6mavx4hm3x5wvht4zbz4odqennn327pfr7j3ngdhqe7ynuege3ay';

        if (onesignalAppId && onesignalApiKey) {
          fetch('https://onesignal.com/api/v1/notifications', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Basic ${onesignalApiKey}`,
            },
            body: JSON.stringify({
              app_id: onesignalAppId,
              include_aliases: { external_id: recipientList },
              include_external_user_ids: recipientList,
              target_channel: 'push',
              headings: { en: notifTitle },
              contents: {
                en: `You are officially registered for ${tournament.tournament_name}${groupInfo}! Tap to view match details.`,
              },
              priority: 10,
              existing_android_channel_id: 'chat_messages_v3',
              android_channel_id: 'chat_messages_v3',
              android_accent_color: 'FF84EA00',
              android_sound: 'default',
              data: {
                screen: 'tournament_detail',
                tab: 'room',
                type: 'tournament_registration',
                tournament_id: id,
                group_id: assignedGroup?.id || null,
                slot_number: assignedSlot,
              },
            }),
          }).catch((err) => console.error('[Tournament Registration OneSignal Push Error]:', err));
        }

        // B. In-App Notifications (user_notifications table)
        const notifRows = recipientList.map((uid) => ({
          user_id: uid,
          type: 'tournament_registration',
          title: notifTitle,
          message:
            uid === authUser.id
              ? `You are registered for ${tournament.tournament_name}${groupInfo}! Tap to view details and schedule.`
              : `Your team "${entryName}" registered you for ${tournament.tournament_name}${groupInfo}! Tap to view details and schedule.`,
          data: {
            screen: 'tournament_detail',
            tab: 'room',
            type: 'tournament_registration',
            tournament_id: id,
            group_id: assignedGroup?.id || null,
            slot_number: assignedSlot,
            tournament_name: tournament.tournament_name,
          },
          onclick: {
            screen: 'tournament_detail',
            tournament_id: id,
          },
          payload: {
            priority: 10,
            existing_android_channel_id: 'chat_messages_v3',
            android_channel_id: 'chat_messages_v3',
            android_accent_color: 'FF84EA00',
            screen: 'tournament_detail',
            tournament_id: id,
          },
          is_read: false,
          sent: true,
          created_at: new Date().toISOString(),
        }));

        await supabaseAdmin.from('user_notifications').insert(notifRows);
      }
    } catch (notifErr) {
      console.error('[Registration Notifications Dispatch Error]:', notifErr);
    }

    return jsonSuccess(
      {
        message: 'Successfully registered for tournament!',
        participant,
        entry,
        slot_number: assignedSlot ?? participant.slot_number,
        group: assignedGroup
          ? {
              id: assignedGroup.id,
              group_number: assignedGroup.group_number,
              group_name: assignedGroup.group_name,
              slot_number: assignedSlot,
            }
          : null,
      },
      201
    );
  } catch (err: any) {
    console.error('[Tournament Registration Exception]:', err);
    return jsonError('Failed to register for tournament', 500, err?.message);
  }
}

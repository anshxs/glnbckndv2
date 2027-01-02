import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonForbidden } from '@/lib/api-response';
import { sendDirectMessagesFromGlenn } from '@/lib/glenn-dm';

async function sendTournamentRoomDmFromGlenn(
  groupId: string,
  roomId: string,
  roomPassword: string,
): Promise<number> {
  const [{ data: groupMeta }, { data: groupEntries }] = await Promise.all([
    supabaseAdmin
      .from('tournament_groups')
      .select('group_name, stage:tournament_stages(stage_name, tournament:tournaments(tournament_name))')
      .eq('id', groupId)
      .maybeSingle(),
    supabaseAdmin
      .from('tournament_group_entries')
      .select('entry_id')
      .eq('group_id', groupId),
  ]);

  const entryIds = (groupEntries || [])
    .map((ge) => (ge.entry_id ? String(ge.entry_id) : ''))
    .filter(Boolean);
  if (entryIds.length === 0) return 0;

  const [{ data: entries }, { data: members }] = await Promise.all([
    supabaseAdmin
      .from('tournament_entries')
      .select('captain_id')
      .in('id', entryIds),
    supabaseAdmin
      .from('tournament_entry_members')
      .select('user_id')
      .in('entry_id', entryIds),
  ]);

  const userIds = new Set<string>();
  for (const e of entries || []) {
    if (e.captain_id) userIds.add(String(e.captain_id));
  }
  for (const m of members || []) {
    if (m.user_id) userIds.add(String(m.user_id));
  }
  if (userIds.size === 0) return 0;

  const stageObj = groupMeta?.stage as
    | { stage_name?: string | null; tournament?: { tournament_name?: string | null } | null }
    | null
    | undefined;
  const tournamentName = stageObj?.tournament?.tournament_name || 'Tournament';
  const stageName = stageObj?.stage_name || '';
  const groupName = groupMeta?.group_name || 'Group';
  const label = stageName ? `${stageName} · ${groupName}` : groupName;

  const text = [
    `Room Ready · ${tournamentName} (${label})`,
    `Room ID: ${roomId || '-'}`,
    `Password: ${roomPassword || '-'}`,
    '',
    'Open the tournament screen and join the lobby before the match starts!',
  ].join('\n');

  return sendDirectMessagesFromGlenn(Array.from(userIds), text);
}

/**
 * POST /api/host/room
 * Sets or updates room credentials for a group assigned to the authenticated host.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const body = await req.json();
    const { group_id, room_id, room_password, status = 'active' } = body;

    if (!group_id) {
      return jsonError('group_id is required', 400);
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

    // 2. Verify that this group is assigned to this host
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, host_id')
      .eq('id', group_id)
      .maybeSingle();

    if (groupError || !group) {
      return jsonError('Tournament group not found', 404);
    }

    if (group.host_id !== host.id && group.host_id !== host.user_id && group.host_id !== authUser.id) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    // 3. Upsert room credentials
    const { data: existingRoom } = await supabaseAdmin
      .from('tournament_group_rooms')
      .select('id')
      .eq('group_id', group_id)
      .maybeSingle();

    const now = new Date().toISOString();

    const cleanRoomId = String(room_id || '').trim();
    const cleanRoomPassword = String(room_password || '').trim();
    const finalStatus = status || 'active';

    if (existingRoom) {
      const { error: updateError } = await supabaseAdmin
        .from('tournament_group_rooms')
        .update({
          room_id: cleanRoomId,
          room_password: cleanRoomPassword,
          status: finalStatus,
          available_at: now,
          updated_at: now,
        })
        .eq('id', existingRoom.id);

      if (updateError) {
        console.error('[Host Update Room Error]:', updateError);
        return jsonError('Failed to update room credentials', 500);
      }
    } else {
      const { error: insertError } = await supabaseAdmin
        .from('tournament_group_rooms')
        .insert({
          group_id,
          room_id: cleanRoomId,
          room_password: cleanRoomPassword,
          status: finalStatus,
          available_at: now,
        });

      if (insertError) {
        console.error('[Host Insert Room Error]:', insertError);
        return jsonError('Failed to insert room credentials', 500);
      }
    }

    // Room credentials push notification is handled automatically
    // by database trigger `trg_dispatch_room_credentials_notification` on `tournament_group_rooms`.
    // Also send in-app DM from the official @glenn account (non-fatal).
    let dmSent = 0;
    if (finalStatus !== 'expired' && (cleanRoomId || cleanRoomPassword)) {
      try {
        dmSent = await sendTournamentRoomDmFromGlenn(
          group_id,
          cleanRoomId,
          cleanRoomPassword,
        );
      } catch (dmErr) {
        console.error('[Host Room Glenn DM Error]:', dmErr);
      }
    }

    return jsonSuccess({
      success: true,
      message: 'Room credentials updated successfully',
      dm_sent: dmSent,
    });
  } catch (err: any) {
    console.error('[Host Room Exception]:', err);
    return jsonError(err?.message || 'Internal server error', 500);
  }
}

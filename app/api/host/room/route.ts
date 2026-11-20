import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonForbidden } from '@/lib/api-response';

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

    if (existingRoom) {
      const { error: updateError } = await supabaseAdmin
        .from('tournament_group_rooms')
        .update({
          room_id: String(room_id || '').trim(),
          room_password: String(room_password || '').trim(),
          status: status || 'active',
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
          room_id: String(room_id || '').trim(),
          room_password: String(room_password || '').trim(),
          status: status || 'active',
          available_at: now,
        });

      if (insertError) {
        console.error('[Host Insert Room Error]:', insertError);
        return jsonError('Failed to insert room credentials', 500);
      }
    }

    const cleanRoomId = String(room_id || '').trim();
    const cleanPass = String(room_password || '').trim();
    if (cleanRoomId) {
      dispatchRoomPushNotifications(group_id, cleanRoomId, cleanPass).catch(() => {});
    }

    return jsonSuccess({ success: true, message: 'Room credentials updated successfully' });
  } catch (err: any) {
    console.error('[Host Room Exception]:', err);
    return jsonError(err?.message || 'Internal server error', 500);
  }
}

async function dispatchRoomPushNotifications(groupId: string, roomId: string, roomPassword?: string) {
  try {
    const onesignalAppId = process.env.ONESIGNAL_APP_ID || 'c7ea5ec3-5002-4bb3-ae91-6f7a0786dadb';
    const onesignalApiKey = process.env.ONESIGNAL_REST_API_KEY || 'os_v2_app_y7vf5q2qajf3hlurn55apbw23nfdfdhwb3eeikvyzhuxadqspwu6mavx4hm3x5wvht4zbz4odqennn327pfr7j3ngdhqe7ynuege3ay';

    if (!onesignalAppId || !onesignalApiKey || !roomId) return;

    // Fetch tournament details
    const { data: group } = await supabaseAdmin
      .from('tournament_groups')
      .select('group_name, stage:tournament_stages(tournament:tournaments(id, tournament_name))')
      .eq('id', groupId)
      .maybeSingle();

    const groupName = group?.group_name || 'Group';
    const stage = group?.stage as any;
    const tournament = stage?.tournament as any;
    const tournamentName = tournament?.tournament_name || 'Tournament';
    const tournamentId = tournament?.id || '';

    // Fetch all entries in group
    const { data: groupEntries } = await supabaseAdmin
      .from('tournament_group_entries')
      .select('entry_id')
      .eq('group_id', groupId);

    const entryIds = (groupEntries || []).map((e: any) => e.entry_id).filter(Boolean);
    if (entryIds.length === 0) return;

    // Fetch captains
    const { data: entries } = await supabaseAdmin
      .from('tournament_entries')
      .select('captain_id')
      .in('id', entryIds);

    // Fetch roster members
    const { data: members } = await supabaseAdmin
      .from('tournament_entry_members')
      .select('user_id')
      .in('entry_id', entryIds);

    const userIds = new Set<string>();
    for (const e of entries || []) {
      if (e.captain_id) userIds.add(e.captain_id);
    }
    for (const m of members || []) {
      if (m.user_id) userIds.add(m.user_id);
    }

    const targetUserIds = Array.from(userIds);
    if (targetUserIds.length === 0) return;

    const title = '🎮 Tournament Room Ready!';
    const message = `${tournamentName} (${groupName}) - Room ID: ${roomId} | Pass: ${roomPassword || ''}`;

    // OneSignal REST API call
    await fetch('https://onesignal.com/api/v1/notifications', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${onesignalApiKey}`,
      },
      body: JSON.stringify({
        app_id: onesignalAppId,
        include_aliases: {
          external_id: targetUserIds,
        },
        include_external_user_ids: targetUserIds,
        target_channel: 'push',
        headings: { en: title },
        contents: { en: message },
        priority: 10,
        existing_android_channel_id: 'chat_messages_v3',
        android_channel_id: 'chat_messages_v3',
        android_accent_color: 'FF84EA00',
        android_sound: 'default',
        data: {
          screen: 'tournament_detail',
          type: 'tournament_room_ready',
          tournament_id: tournamentId,
          group_id: groupId,
          room_id: roomId,
          room_password: roomPassword,
        },
      }),
    }).catch(err => console.error('[OneSignal REST error]:', err));
  } catch (e) {
    console.error('[dispatchRoomPushNotifications exception]:', e);
  }
}

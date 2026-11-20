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

    // Room credentials notification is handled automatically
    // by database trigger `trg_dispatch_room_credentials_notification` on `tournament_group_rooms`.

    return jsonSuccess({ success: true, message: 'Room credentials updated successfully' });
  } catch (err: any) {
    console.error('[Host Room Exception]:', err);
    return jsonError(err?.message || 'Internal server error', 500);
  }
}

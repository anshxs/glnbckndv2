import crypto from 'crypto';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { after, NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request, readJsonBody } from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function generateInviteCode(): string {
  return crypto
    .randomBytes(5)
    .toString('base64url')
    .replace(/[-_]/g, 'x')
    .slice(0, 8);
}

function extractInviteCode(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  const match = s.match(/(?:rooms?|live-room)\/([A-Za-z0-9_-]+)/i);
  if (match && match[1]) return match[1].trim();
  return s.replace(/[^A-Za-z0-9_-]/g, '');
}

type Role = 'owner' | 'admin' | 'member';

interface MemberRow {
  room_id: string;
  user_id: string;
  role: Role;
  joined_at: string;
}

interface UserProfileRow {
  id: string;
  name?: string | null;
  username?: string | null;
  avatarurl?: string | null;
  is_bluetick?: boolean | null;
  is_redtick?: boolean | null;
}

function formatUserSummary(u: UserProfileRow | undefined, fallbackId: string) {
  return {
    user_id: fallbackId,
    name:
      (u?.name && String(u.name).trim()) ||
      (u?.username && String(u.username).trim()) ||
      'Glenn User',
    username: String(u?.username ?? '').trim(),
    avatar_url: u?.avatarurl ? String(u.avatarurl) : null,
    is_bluetick: u?.is_bluetick === true,
    is_redtick: u?.is_redtick === true,
  };
}

function formatRoom(
  r: Record<string, unknown>,
  myRole: Role | null,
  memberCount: number,
  membersPreview: Array<Record<string, unknown>> = [],
  activeParticipants: Array<Record<string, unknown>> = [],
) {
  const inviteCode = String(r.invite_code ?? '');
  return {
    id: String(r.id),
    name: String(r.name ?? 'Live Room'),
    avatar_url: r.avatar_url ? String(r.avatar_url) : null,
    invite_code: inviteCode,
    invite_link: `https://www.glennesports.app/room/${inviteCode}`,
    owner_id: String(r.owner_id ?? ''),
    my_role: myRole,
    member_count: memberCount,
    members_preview: membersPreview,
    active_participants: activeParticipants,
    active_count: activeParticipants.length,
    created_at: String(r.created_at ?? ''),
    updated_at: String(r.updated_at ?? r.created_at ?? ''),
  };
}

function getRoomServiceClient(): RoomServiceClient | null {
  const livekitUrl = process.env.LIVEKIT_URL || '';
  const livekitApiKey = process.env.LIVEKIT_API_KEY || '';
  const livekitApiSecret = process.env.LIVEKIT_API_SECRET || '';
  if (!livekitUrl || !livekitApiKey || !livekitApiSecret) return null;
  const httpUrl = livekitUrl
    .replace(/^wss:\/\//, 'https://')
    .replace(/^ws:\/\//, 'http://');
  return new RoomServiceClient(httpUrl, livekitApiKey, livekitApiSecret);
}

async function fetchActiveByRoom(
  roomIds: string[],
  profiles: Map<string, UserProfileRow>,
): Promise<Map<string, Array<Record<string, unknown>>>> {
  const activeMap = new Map<string, Array<Record<string, unknown>>>();
  const roomService = getRoomServiceClient();
  if (!roomService || roomIds.length === 0) return activeMap;

  const missingIds = new Set<string>();
  const rawByRoom = new Map<
    string,
    Array<{ identity: string; name: string; avatarUrl: string | null }>
  >();

  await Promise.all(
    roomIds.map(async (rid) => {
      try {
        const entries = await serverCache.getOrSetStale(
          `live_room_active:${rid}`,
          12_000,
          45_000,
          async () => {
            const list = await Promise.race([
              roomService.listParticipants(`live_room_${rid}`),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('timeout')), 1200),
              ),
            ]);
            return (list ?? []).map((p) => {
              const identity = String(p.identity ?? '');
              let avatarUrl: string | null = null;
              if (p.metadata) {
                try {
                  const meta = JSON.parse(p.metadata) as Record<string, unknown>;
                  if (meta.avatarUrl) avatarUrl = String(meta.avatarUrl);
                } catch {}
              }
              return {
                identity,
                name: String(p.name ?? '').trim(),
                avatarUrl,
              };
            });
          },
        );
        for (const e of entries) {
          if (e.identity && !profiles.has(e.identity) && UUID_REGEX.test(e.identity)) {
            missingIds.add(e.identity);
          }
        }
        rawByRoom.set(rid, entries);
      } catch {
        // Room not currently active in LiveKit (normal) or transient error
      }
    }),
  );

  if (missingIds.size > 0) {
    const extra = await fetchProfilesMap(Array.from(missingIds));
    extra.forEach((v, k) => profiles.set(k, v));
  }

  for (const [rid, entries] of rawByRoom.entries()) {
    activeMap.set(
      rid,
      entries.map((e) => {
        const prof = profiles.get(e.identity);
        return {
          ...formatUserSummary(prof, e.identity),
          name:
            (prof?.name && String(prof.name).trim()) ||
            e.name ||
            (prof?.username && String(prof.username).trim()) ||
            'Glenn User',
          avatar_url: prof?.avatarurl ? String(prof.avatarurl) : e.avatarUrl,
        };
      }),
    );
  }
  return activeMap;
}

async function getMemberRow(roomId: string, userId: string): Promise<MemberRow | null> {
  const { data } = await supabaseAdmin
    .from('live_room_members')
    .select('room_id, user_id, role, joined_at')
    .eq('room_id', roomId)
    .eq('user_id', userId)
    .maybeSingle();
  return (data as MemberRow | null) ?? null;
}

async function fetchProfilesMap(userIds: string[]): Promise<Map<string, UserProfileRow>> {
  const unique = Array.from(new Set(userIds.filter((id) => UUID_REGEX.test(id))));
  const map = new Map<string, UserProfileRow>();
  if (unique.length === 0) return map;
  const { data } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('id, name, username, avatarurl, is_bluetick, is_redtick')
    .in('id', unique);
  for (const row of (data ?? []) as UserProfileRow[]) {
    map.set(String(row.id), row);
  }
  return map;
}

export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;
  const userId = guard.user.id;
  const sp = request.nextUrl.searchParams;
  const mode = (sp.get('mode') ?? 'list').trim();

  try {
    // ── LiveKit voice-only token ──────────────────────────────────────────────
    if (mode === 'token') {
      const roomId = (sp.get('roomId') ?? '').trim();
      if (!UUID_REGEX.test(roomId)) {
        return NextResponse.json({ error: 'Invalid roomId.' }, { status: 400 });
      }
      const member = await getMemberRow(roomId, userId);
      if (!member) {
        return NextResponse.json(
          { error: 'Join this room first to enter the call.' },
          { status: 403 },
        );
      }

      const livekitUrl = process.env.LIVEKIT_URL || '';
      const livekitApiKey = process.env.LIVEKIT_API_KEY || '';
      const livekitApiSecret = process.env.LIVEKIT_API_SECRET || '';
      if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
        return NextResponse.json(
          { error: 'LiveKit is not configured on the server.' },
          { status: 503 },
        );
      }

      const { data: profile } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('name, username, avatarurl')
        .eq('id', userId)
        .maybeSingle();

      const displayName =
        (profile?.name && String(profile.name).trim()) ||
        (profile?.username && String(profile.username).trim()) ||
        'Glenn User';

      const ttl = Math.min(
        7200,
        Math.max(300, Number(process.env.CALL_TOKEN_TTL_SECONDS || 3600)),
      );
      const roomName = `live_room_${roomId}`;

      const at = new AccessToken(livekitApiKey, livekitApiSecret, {
        identity: userId,
        name: displayName,
        ttl,
        metadata: JSON.stringify({
          username: profile?.username || '',
          avatarUrl: profile?.avatarurl || '',
          role: member.role,
          callType: 'audio',
          scope: 'live_room',
          roomId,
        }),
      });
      at.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      });

      const token = await at.toJwt();

      // Notify all other room members that this user joined (non-blocking, 60s reconnect throttle)
      const notifyKey = `live_room_join_push:${roomId}:${userId}`;
      if (!serverCache.get<boolean>(notifyKey)) {
        serverCache.set(notifyKey, true, 60_000);
        after(async () => {
          try {
            const [{ data: roomRow }, { data: memberRows }] = await Promise.all([
              supabaseAdmin
                .from('live_rooms')
                .select('name, avatar_url')
                .eq('id', roomId)
                .maybeSingle(),
              supabaseAdmin
                .from('live_room_members')
                .select('user_id')
                .eq('room_id', roomId)
                .neq('user_id', userId),
            ]);

            const recipientIds = (memberRows ?? [])
              .map((m) => String((m as { user_id?: string }).user_id ?? ''))
              .filter(Boolean);
            if (recipientIds.length === 0) return;

            const roomTitle = String(roomRow?.name ?? 'Live Room');
            const roomAvatarUrl = roomRow?.avatar_url
              ? String(roomRow.avatar_url).trim()
              : '';
            const joinerAvatarUrl = profile?.avatarurl
              ? String(profile.avatarurl).trim()
              : '';

            // Do NOT set imageUrl (avoids giant BigPictureStyle full-image banner).
            // Pass compact avatar URLs in data so Android shows small circular icons.
            await sendFcmToUsers(supabaseAdmin, recipientIds, {
              title: roomTitle,
              body: `${displayName} joined the voice call`,
              androidChannelId: 'chat_messages_v3',
              priority: 'high',
              data: {
                notification_type: 'live_room_joined',
                type: 'live_room_joined',
                room_id: roomId,
                room_name: roomTitle,
                room_avatar: roomAvatarUrl,
                joiner_id: userId,
                joiner_name: displayName,
                joiner_avatar: joinerAvatarUrl,
                sender_id: userId,
                sender_avatarurl: joinerAvatarUrl,
              },
            });
          } catch (pushErr) {
            console.error('[api-v2/live-rooms] join push error:', pushErr);
          }
        });
      }

      return NextResponse.json({
        ok: true,
        data: {
          url: livekitUrl,
          token,
          roomName,
          participantIdentity: userId,
        },
      });
    }

    // ── Resolve invite link preview ───────────────────────────────────────────
    if (mode === 'resolve_link') {
      const code = extractInviteCode(sp.get('code') ?? '');
      if (!code) {
        return NextResponse.json({ error: 'Invite code required.' }, { status: 400 });
      }
      const { data: room } = await supabaseAdmin
        .from('live_rooms')
        .select('*')
        .ilike('invite_code', code)
        .maybeSingle();
      if (!room) {
        return NextResponse.json({ error: 'Live room not found.' }, { status: 404 });
      }
      const roomId = String(room.id);
      const [{ count }, member] = await Promise.all([
        supabaseAdmin
          .from('live_room_members')
          .select('user_id', { count: 'exact', head: true })
          .eq('room_id', roomId),
        getMemberRow(roomId, userId),
      ]);
      return NextResponse.json({
        ok: true,
        data: formatRoom(
          room as Record<string, unknown>,
          member?.role ?? null,
          count ?? 0,
        ),
      });
    }

    // ── Room detail (members + pending invites for owner/admin) ───────────────
    if (mode === 'detail') {
      const roomId = (sp.get('roomId') ?? '').trim();
      if (!UUID_REGEX.test(roomId)) {
        return NextResponse.json({ error: 'Invalid roomId.' }, { status: 400 });
      }
      const [me, { data: room }] = await Promise.all([
        getMemberRow(roomId, userId),
        supabaseAdmin.from('live_rooms').select('*').eq('id', roomId).maybeSingle(),
      ]);
      if (!room) {
        return NextResponse.json({ error: 'Live room not found.' }, { status: 404 });
      }
      if (!me) {
        return NextResponse.json({ error: 'Not a member of this room.' }, { status: 403 });
      }

      const canManage = me.role === 'owner' || me.role === 'admin';
      const [{ data: memberRows }, { data: inviteRows }] = await Promise.all([
        supabaseAdmin
          .from('live_room_members')
          .select('room_id, user_id, role, joined_at')
          .eq('room_id', roomId)
          .order('joined_at', { ascending: true }),
        canManage
          ? supabaseAdmin
              .from('live_room_invites')
              .select('id, room_id, inviter_id, invitee_id, status, created_at')
              .eq('room_id', roomId)
              .eq('status', 'pending')
              .order('created_at', { ascending: false })
          : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
      ]);

      const mList = (memberRows ?? []) as MemberRow[];
      const invList = (inviteRows ?? []) as Array<Record<string, unknown>>;
      const profiles = await fetchProfilesMap([
        ...mList.map((m) => String(m.user_id)),
        ...invList.map((i) => String(i.invitee_id)),
        ...invList.map((i) => String(i.inviter_id)),
      ]);

      const roleRank: Record<Role, number> = { owner: 0, admin: 1, member: 2 };
      const members = mList
        .map((m) => ({
          ...formatUserSummary(profiles.get(String(m.user_id)), String(m.user_id)),
          role: m.role,
          joined_at: String(m.joined_at ?? ''),
        }))
        .sort((a, b) => (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9));

      const pendingInvites = invList.map((inv) => ({
        id: String(inv.id),
        room_id: roomId,
        status: String(inv.status ?? 'pending'),
        created_at: String(inv.created_at ?? ''),
        invitee: formatUserSummary(
          profiles.get(String(inv.invitee_id)),
          String(inv.invitee_id),
        ),
        inviter: formatUserSummary(
          profiles.get(String(inv.inviter_id)),
          String(inv.inviter_id),
        ),
      }));

      return NextResponse.json({
        ok: true,
        data: {
          room: formatRoom(
            room as Record<string, unknown>,
            me.role,
            members.length,
            members.slice(0, 4),
          ),
          members,
          pending_invites: pendingInvites,
        },
      });
    }

    // ── Search users to invite (owner/admin only) ─────────────────────────────
    if (mode === 'search_users') {
      const roomId = (sp.get('roomId') ?? '').trim();
      const q = (sp.get('q') ?? '').trim();
      if (!UUID_REGEX.test(roomId) || q.length < 2) {
        return NextResponse.json({ ok: true, data: [] });
      }
      const me = await getMemberRow(roomId, userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      const safeQ = q.replace(/[%_,()]/g, '');
      const [{ data: users }, { data: existingMembers }, { data: pendingInvites }] =
        await Promise.all([
          supabaseAdmin
            .from('sensitive_userdata')
            .select('id, name, username, avatarurl, is_bluetick, is_redtick')
            .or(`username.ilike.%${safeQ}%,name.ilike.%${safeQ}%`)
            .limit(20),
          supabaseAdmin
            .from('live_room_members')
            .select('user_id')
            .eq('room_id', roomId),
          supabaseAdmin
            .from('live_room_invites')
            .select('invitee_id')
            .eq('room_id', roomId)
            .eq('status', 'pending'),
        ]);

      const memberSet = new Set(
        ((existingMembers ?? []) as Array<{ user_id: string }>).map((r) =>
          String(r.user_id),
        ),
      );
      const pendingSet = new Set(
        ((pendingInvites ?? []) as Array<{ invitee_id: string }>).map((r) =>
          String(r.invitee_id),
        ),
      );

      const results = ((users ?? []) as UserProfileRow[])
        .filter((u) => !memberSet.has(String(u.id)))
        .map((u) => ({
          ...formatUserSummary(u, String(u.id)),
          is_pending_invite: pendingSet.has(String(u.id)),
        }));

      return NextResponse.json({ ok: true, data: results });
    }

    // ── List my rooms + pending incoming invites ──────────────────────────────
    const [{ data: myMemberships }, { data: incomingInvites }] = await Promise.all([
      supabaseAdmin
        .from('live_room_members')
        .select('room_id, user_id, role, joined_at')
        .eq('user_id', userId),
      supabaseAdmin
        .from('live_room_invites')
        .select('id, room_id, inviter_id, invitee_id, status, created_at')
        .eq('invitee_id', userId)
        .eq('status', 'pending')
        .order('created_at', { ascending: false }),
    ]);

    const memberships = (myMemberships ?? []) as MemberRow[];
    const incoming = (incomingInvites ?? []) as Array<Record<string, unknown>>;
    const roomIds = Array.from(
      new Set([
        ...memberships.map((m) => String(m.room_id)),
        ...incoming.map((i) => String(i.room_id)),
      ]),
    );

    const roomsMap = new Map<string, Record<string, unknown>>();
    const countMap = new Map<string, number>();
    const previewMap = new Map<string, Array<Record<string, unknown>>>();

    if (roomIds.length > 0) {
      const [{ data: roomRows }, { data: allRoomMembers }] = await Promise.all([
        supabaseAdmin
          .from('live_rooms')
          .select('*')
          .in('id', roomIds)
          .order('updated_at', { ascending: false }),
        supabaseAdmin
          .from('live_room_members')
          .select('room_id, user_id, role, joined_at')
          .in('room_id', roomIds),
      ]);

      for (const r of (roomRows ?? []) as Array<Record<string, unknown>>) {
        roomsMap.set(String(r.id), r);
      }

      const memberList = (allRoomMembers ?? []) as MemberRow[];
      const previewUserIds: string[] = [];
      const rawMembersByRoom = new Map<string, MemberRow[]>();
      for (const m of memberList) {
        const rid = String(m.room_id);
        countMap.set(rid, (countMap.get(rid) ?? 0) + 1);
        const list = rawMembersByRoom.get(rid) ?? [];
        if (list.length < 4) {
          list.push(m);
          previewUserIds.push(String(m.user_id));
        }
        rawMembersByRoom.set(rid, list);
      }

      const profiles = await fetchProfilesMap([
        ...previewUserIds,
        ...incoming.map((i) => String(i.inviter_id)),
      ]);

      for (const [rid, list] of rawMembersByRoom.entries()) {
        previewMap.set(
          rid,
          list.map((m) => ({
            ...formatUserSummary(profiles.get(String(m.user_id)), String(m.user_id)),
            role: m.role,
          })),
        );
      }

      const roleByRoom = new Map<string, Role>();
      for (const m of memberships) {
        roleByRoom.set(String(m.room_id), m.role);
      }

      const activeByRoom = await fetchActiveByRoom(
        Array.from(new Set(roomIds)),
        profiles,
      );

      const rooms = memberships
        .map((m) => {
          const r = roomsMap.get(String(m.room_id));
          if (!r) return null;
          const rid = String(r.id);
          return formatRoom(
            r,
            roleByRoom.get(rid) ?? 'member',
            countMap.get(rid) ?? 1,
            previewMap.get(rid) ?? [],
            activeByRoom.get(rid) ?? [],
          );
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => {
          if (b.active_count !== a.active_count) {
            return b.active_count - a.active_count;
          }
          return (b.updated_at || '').localeCompare(a.updated_at || '');
        });

      const invites = incoming
        .map((inv) => {
          const rid = String(inv.room_id);
          const r = roomsMap.get(rid);
          if (!r) return null;
          return {
            id: String(inv.id),
            room_id: rid,
            status: 'pending',
            created_at: String(inv.created_at ?? ''),
            room: formatRoom(
              r,
              null,
              countMap.get(rid) ?? 0,
              previewMap.get(rid) ?? [],
              activeByRoom.get(rid) ?? [],
            ),
            inviter: formatUserSummary(
              profiles.get(String(inv.inviter_id)),
              String(inv.inviter_id),
            ),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      return NextResponse.json({
        ok: true,
        data: {
          rooms,
          invites,
          pending_invite_count: invites.length,
        },
      });
    }

    return NextResponse.json({
      ok: true,
      data: {
        rooms: [],
        invites: [],
        pending_invite_count: 0,
      },
    });
  } catch (err) {
    console.error('[api-v2/live-rooms] GET error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to load live rooms' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const [guard, body] = await Promise.all([
    guardApiV2Request(request),
    readJsonBody<Record<string, unknown>>(request),
  ]);
  if (guard.response) return guard.response;
  const userId = guard.user.id;
  const action = String(body.action ?? '').trim();

  try {
    // ── Create Room ───────────────────────────────────────────────────────────
    if (action === 'create_room') {
      const name = String(body.name ?? '').trim().slice(0, 60);
      const avatarUrl = body.avatarUrl ? String(body.avatarUrl).trim() : null;
      if (name.length < 2) {
        return NextResponse.json(
          { error: 'Room name must be at least 2 characters.' },
          { status: 400 },
        );
      }

      const inviteCode = generateInviteCode();
      const { data: created, error } = await supabaseAdmin
        .from('live_rooms')
        .insert({
          name,
          avatar_url: avatarUrl,
          invite_code: inviteCode,
          owner_id: userId,
        })
        .select('*')
        .single();

      if (error || !created) {
        return NextResponse.json(
          { error: error?.message || 'Could not create live room.' },
          { status: 500 },
        );
      }

      await supabaseAdmin.from('live_room_members').insert({
        room_id: String(created.id),
        user_id: userId,
        role: 'owner',
      });

      return NextResponse.json({
        ok: true,
        data: formatRoom(created as Record<string, unknown>, 'owner', 1),
      });
    }

    // ── Update Room (owner or admin) ──────────────────────────────────────────
    if (action === 'update_room') {
      const roomId = String(body.roomId ?? '').trim();
      if (!UUID_REGEX.test(roomId)) {
        return NextResponse.json({ error: 'Invalid roomId.' }, { status: 400 });
      }
      const me = await getMemberRow(roomId, userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      const updates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        updates.name = body.name.trim().slice(0, 60);
      }
      if (body.avatarUrl !== undefined) {
        updates.avatar_url = body.avatarUrl ? String(body.avatarUrl).trim() : null;
      }
      const [{ data: updated, error }, { count }] = await Promise.all([
        supabaseAdmin
          .from('live_rooms')
          .update(updates)
          .eq('id', roomId)
          .select('*')
          .single(),
        supabaseAdmin
          .from('live_room_members')
          .select('user_id', { count: 'exact', head: true })
          .eq('room_id', roomId),
      ]);
      if (error || !updated) {
        return NextResponse.json(
          { error: error?.message || 'Could not update room.' },
          { status: 500 },
        );
      }
      return NextResponse.json({
        ok: true,
        data: formatRoom(updated as Record<string, unknown>, me.role, count ?? 1),
      });
    }

    // ── Delete Room (owner only) ──────────────────────────────────────────────
    if (action === 'delete_room') {
      const roomId = String(body.roomId ?? '').trim();
      if (!UUID_REGEX.test(roomId)) {
        return NextResponse.json({ error: 'Invalid roomId.' }, { status: 400 });
      }
      const me = await getMemberRow(roomId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the room owner can delete this room.' },
          { status: 403 },
        );
      }
      await supabaseAdmin.from('live_rooms').delete().eq('id', roomId);
      return NextResponse.json({ ok: true });
    }

    // ── Join by Invite Link / Code ────────────────────────────────────────────
    if (action === 'join_by_code') {
      const code = extractInviteCode(String(body.code ?? ''));
      if (!code) {
        return NextResponse.json({ error: 'Invite code required.' }, { status: 400 });
      }
      const { data: room } = await supabaseAdmin
        .from('live_rooms')
        .select('*')
        .ilike('invite_code', code)
        .maybeSingle();
      if (!room) {
        return NextResponse.json(
          { error: 'Invalid or expired room link.' },
          { status: 404 },
        );
      }
      const roomId = String(room.id);
      const existing = await getMemberRow(roomId, userId);
      if (!existing) {
        await supabaseAdmin.from('live_room_members').insert({
          room_id: roomId,
          user_id: userId,
          role: 'member',
        });
      }
      await supabaseAdmin
        .from('live_room_invites')
        .update({ status: 'accepted', responded_at: new Date().toISOString() })
        .eq('room_id', roomId)
        .eq('invitee_id', userId)
        .eq('status', 'pending');

      const { count } = await supabaseAdmin
        .from('live_room_members')
        .select('user_id', { count: 'exact', head: true })
        .eq('room_id', roomId);

      return NextResponse.json({
        ok: true,
        data: formatRoom(
          room as Record<string, unknown>,
          existing?.role ?? 'member',
          count ?? 1,
        ),
      });
    }

    // ── Invite User (owner or admin) ──────────────────────────────────────────
    if (action === 'invite_user') {
      const roomId = String(body.roomId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      if (!UUID_REGEX.test(roomId) || !UUID_REGEX.test(targetUserId)) {
        return NextResponse.json({ error: 'Invalid parameters.' }, { status: 400 });
      }
      const [me, existingTarget, { data: room }] = await Promise.all([
        getMemberRow(roomId, userId),
        getMemberRow(roomId, targetUserId),
        supabaseAdmin
          .from('live_rooms')
          .select('id, name, avatar_url')
          .eq('id', roomId)
          .maybeSingle(),
      ]);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      if (!room) {
        return NextResponse.json({ error: 'Room not found.' }, { status: 404 });
      }
      if (existingTarget) {
        return NextResponse.json(
          { error: 'User is already in this room.' },
          { status: 409 },
        );
      }

      const { data: invite, error } = await supabaseAdmin
        .from('live_room_invites')
        .upsert(
          {
            room_id: roomId,
            inviter_id: userId,
            invitee_id: targetUserId,
            status: 'pending',
            responded_at: null,
            created_at: new Date().toISOString(),
          },
          { onConflict: 'room_id,invitee_id' },
        )
        .select('id, room_id, inviter_id, invitee_id, status, created_at')
        .single();

      if (error || !invite) {
        return NextResponse.json(
          { error: error?.message || 'Could not send invite.' },
          { status: 500 },
        );
      }

      after(async () => {
        try {
          const { data: inviter } = await supabaseAdmin
            .from('sensitive_userdata')
            .select('name, username')
            .eq('id', userId)
            .maybeSingle();
          const inviterName =
            (inviter?.name && String(inviter.name).trim()) ||
            (inviter?.username && `@${String(inviter.username).trim()}`) ||
            'Someone';
          await sendFcmToUsers(supabaseAdmin, [targetUserId], {
            title: String(room.name ?? 'Live Room Invite'),
            body: `${inviterName} invited you to join a Live Room`,
            androidChannelId: 'chat_messages_v3',
            imageUrl: room.avatar_url ? String(room.avatar_url) : undefined,
            data: {
              type: 'live_room_invite',
              room_id: roomId,
              invite_id: String(invite.id),
            },
          });
        } catch (pushErr) {
          console.error('[api-v2/live-rooms] invite push error:', pushErr);
        }
      });

      return NextResponse.json({ ok: true, data: invite });
    }

    // ── Cancel Outgoing Invite (owner or admin) ───────────────────────────────
    if (action === 'cancel_invite') {
      const inviteId = String(body.inviteId ?? '').trim();
      if (!UUID_REGEX.test(inviteId)) {
        return NextResponse.json({ error: 'Invalid inviteId.' }, { status: 400 });
      }
      const { data: inv } = await supabaseAdmin
        .from('live_room_invites')
        .select('id, room_id')
        .eq('id', inviteId)
        .maybeSingle();
      if (!inv) {
        return NextResponse.json({ error: 'Invite not found.' }, { status: 404 });
      }
      const me = await getMemberRow(String(inv.room_id), userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      await supabaseAdmin.from('live_room_invites').delete().eq('id', inviteId);
      return NextResponse.json({ ok: true });
    }

    // ── Respond to Invite (accept / decline) ──────────────────────────────────
    if (action === 'respond_invite') {
      const inviteId = String(body.inviteId ?? '').trim();
      const accept = body.accept === true;
      if (!UUID_REGEX.test(inviteId)) {
        return NextResponse.json({ error: 'Invalid inviteId.' }, { status: 400 });
      }
      const { data: inv } = await supabaseAdmin
        .from('live_room_invites')
        .select('id, room_id, invitee_id, status')
        .eq('id', inviteId)
        .maybeSingle();
      if (!inv || String(inv.invitee_id) !== userId) {
        return NextResponse.json({ error: 'Invite not found.' }, { status: 404 });
      }

      const nextStatus = accept ? 'accepted' : 'declined';
      await supabaseAdmin
        .from('live_room_invites')
        .update({ status: nextStatus, responded_at: new Date().toISOString() })
        .eq('id', inviteId);

      if (accept) {
        const existing = await getMemberRow(String(inv.room_id), userId);
        if (!existing) {
          await supabaseAdmin.from('live_room_members').insert({
            room_id: String(inv.room_id),
            user_id: userId,
            role: 'member',
          });
        }
        const [{ data: room }, { count }] = await Promise.all([
          supabaseAdmin
            .from('live_rooms')
            .select('*')
            .eq('id', String(inv.room_id))
            .single(),
          supabaseAdmin
            .from('live_room_members')
            .select('user_id', { count: 'exact', head: true })
            .eq('room_id', String(inv.room_id)),
        ]);
        return NextResponse.json({
          ok: true,
          accepted: true,
          data: room
            ? formatRoom(
                room as Record<string, unknown>,
                existing?.role ?? 'member',
                count ?? 1,
              )
            : null,
        });
      }

      return NextResponse.json({ ok: true, accepted: false });
    }

    // ── Set Member Role (owner only) ──────────────────────────────────────────
    if (action === 'set_role') {
      const roomId = String(body.roomId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      const role = body.role === 'admin' ? 'admin' : 'member';
      if (!UUID_REGEX.test(roomId) || !UUID_REGEX.test(targetUserId)) {
        return NextResponse.json({ error: 'Invalid parameters.' }, { status: 400 });
      }
      const [me, target] = await Promise.all([
        getMemberRow(roomId, userId),
        getMemberRow(roomId, targetUserId),
      ]);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the room owner can manage admins.' },
          { status: 403 },
        );
      }
      if (!target || target.role === 'owner') {
        return NextResponse.json(
          { error: 'Cannot change this member role.' },
          { status: 400 },
        );
      }
      await supabaseAdmin
        .from('live_room_members')
        .update({ role })
        .eq('room_id', roomId)
        .eq('user_id', targetUserId);
      return NextResponse.json({ ok: true, role });
    }

    // ── Remove Member (owner removes admin/member; admin removes member) ─────
    if (action === 'remove_member') {
      const roomId = String(body.roomId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      if (!UUID_REGEX.test(roomId) || !UUID_REGEX.test(targetUserId)) {
        return NextResponse.json({ error: 'Invalid parameters.' }, { status: 400 });
      }
      const [me, target] = await Promise.all([
        getMemberRow(roomId, userId),
        getMemberRow(roomId, targetUserId),
      ]);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      if (!target || target.role === 'owner') {
        return NextResponse.json(
          { error: 'Cannot remove the room owner.' },
          { status: 400 },
        );
      }
      if (me.role === 'admin' && target.role === 'admin') {
        return NextResponse.json(
          { error: 'Only the owner can remove admins.' },
          { status: 403 },
        );
      }
      await supabaseAdmin
        .from('live_room_members')
        .delete()
        .eq('room_id', roomId)
        .eq('user_id', targetUserId);
      return NextResponse.json({ ok: true });
    }

    // ── Leave Room (non-owners) ───────────────────────────────────────────────
    if (action === 'leave_room') {
      const roomId = String(body.roomId ?? '').trim();
      if (!UUID_REGEX.test(roomId)) {
        return NextResponse.json({ error: 'Invalid roomId.' }, { status: 400 });
      }
      const me = await getMemberRow(roomId, userId);
      if (!me) return NextResponse.json({ ok: true });
      if (me.role === 'owner') {
        return NextResponse.json(
          { error: 'Room owner must delete the room instead of leaving.' },
          { status: 400 },
        );
      }
      await supabaseAdmin
        .from('live_room_members')
        .delete()
        .eq('room_id', roomId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error('[api-v2/live-rooms] POST error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Request failed' },
      { status: 500 },
    );
  }
}

import crypto from 'crypto';
import { after, NextRequest, NextResponse } from 'next/server';

import {
  guardApiV2Request,
  readJsonBody,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_EMOJIS = new Set(['🔥', '❤️', '👍', '😂', '😮', '👏', '🏆', '💯']);

function generateInviteCode(): string {
  return crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, 'x').slice(0, 8);
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function extractInviteCode(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  // Match /channel/<code>, /channels/<code>, glenn://channel/<code>, glenn://channels/<code>
  const pathMatch = s.match(/channels?\/([A-Za-z0-9_-]+)/i);
  if (pathMatch && pathMatch[1]) return pathMatch[1].trim();
  // Match ?code=<code> or ?id=<code>
  const queryMatch = s.match(/[?&](?:code|id)=([A-Za-z0-9_-]+)/i);
  if (queryMatch && queryMatch[1]) return queryMatch[1].trim();
  return s.replace(/[^A-Za-z0-9_-]/g, '');
}

async function getMemberRow(channelId: string, userId: string) {
  const { data } = await supabaseAdmin
    .from('channel_members')
    .select('channel_id, user_id, role, is_muted, last_read_at, joined_at')
    .eq('channel_id', channelId)
    .eq('user_id', userId)
    .maybeSingle();
  return data as {
    channel_id: string;
    user_id: string;
    role: 'owner' | 'admin' | 'follower';
    is_muted: boolean;
    last_read_at: string;
    joined_at: string;
  } | null;
}

function formatChannel(
  c: Record<string, unknown>,
  member: { role: string; is_muted: boolean; last_read_at: string } | null,
  unreadCount = 0,
) {
  return {
    id: String(c.id),
    name: String(c.name ?? 'Channel'),
    description: c.description ? String(c.description) : null,
    avatar_url: c.avatar_url ? String(c.avatar_url) : null,
    invite_code: String(c.invite_code ?? ''),
    invite_link: `https://www.glennesports.app/channel/${String(c.invite_code ?? '')}`,
    is_verified: c.is_verified === true,
    is_public: c.is_public !== false,
    follower_count: Number(c.follower_count ?? 0),
    last_message_at: c.last_message_at ? String(c.last_message_at) : null,
    last_message_preview: c.last_message_preview
      ? String(c.last_message_preview)
      : null,
    created_at: String(c.created_at ?? ''),
    is_following: Boolean(member),
    my_role: member?.role ?? null,
    is_muted: member ? member.is_muted !== false : true,
    unread_count: unreadCount,
  };
}

async function hydrateMessages(
  rows: Array<Record<string, unknown>>,
  userId: string,
) {
  const msgIds = rows.map((r) => String(r.id));
  const reactionsByMsg = new Map<
    string,
    { counts: Record<string, number>; mine: Set<string> }
  >();

  if (msgIds.length > 0) {
    const { data: rxRows } = await supabaseAdmin
      .from('channel_message_reactions')
      .select('message_id, user_id, emoji')
      .in('message_id', msgIds);

    for (const r of (rxRows ?? []) as Array<{
      message_id: string;
      user_id: string;
      emoji: string;
    }>) {
      const mid = String(r.message_id);
      let entry = reactionsByMsg.get(mid);
      if (!entry) {
        entry = { counts: {}, mine: new Set<string>() };
        reactionsByMsg.set(mid, entry);
      }
      entry.counts[r.emoji] = (entry.counts[r.emoji] ?? 0) + 1;
      if (String(r.user_id) === userId) entry.mine.add(r.emoji);
    }
  }

  // Strictly NO sender_id / author metadata ever returned
  return rows.map((m) => {
    const mid = String(m.id);
    const rx = reactionsByMsg.get(mid);
    return {
      id: mid,
      channel_id: String(m.channel_id),
      text: m.text ? String(m.text) : null,
      image_url: m.image_url ? String(m.image_url) : null,
      audio_url: m.audio_url ? String(m.audio_url) : null,
      audio_duration_sec:
        m.audio_duration_sec != null ? Number(m.audio_duration_sec) : null,
      created_at: String(m.created_at ?? ''),
      reactions: rx?.counts ?? {},
      my_reactions: rx ? Array.from(rx.mine) : [],
    };
  });
}

export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;
  const userId = guard.user.id;

  const { searchParams } = new URL(request.url);
  const mode = (searchParams.get('mode') || 'list').trim().toLowerCase();

  try {
    // ── Resolve invite link / code ──
    if (mode === 'resolve_link') {
      const code = extractInviteCode(searchParams.get('code') || '');
      if (!code) {
        return NextResponse.json({ error: 'Invite code required.' }, { status: 400 });
      }
      let { data: ch, error: chErr } = await supabaseAdmin
        .from('channels')
        .select('*')
        .ilike('invite_code', escapeLikePattern(code))
        .maybeSingle();
      if (chErr) {
        console.error('[channels] resolve_link invite_code error:', chErr.message);
      }
      if (!ch && UUID_REGEX.test(code)) {
        const byId = await supabaseAdmin
          .from('channels')
          .select('*')
          .eq('id', code)
          .maybeSingle();
        if (byId.error) {
          console.error('[channels] resolve_link id error:', byId.error.message);
        }
        ch = byId.data;
      }
      if (!ch) {
        return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
      }
      const member = await getMemberRow(String(ch.id), userId);
      return NextResponse.json({
        ok: true,
        data: formatChannel(ch as Record<string, unknown>, member, 0),
      });
    }

    // ── Resolve channel owner DM target when a user taps @DMme in a channel ──
    if (mode === 'resolve_dm') {
      const channelId = (searchParams.get('channelId') || '').trim();
      if (!channelId) {
        return NextResponse.json({ error: 'channelId required.' }, { status: 400 });
      }
      const { data: ownerRow } = await supabaseAdmin
        .from('channel_members')
        .select('user_id')
        .eq('channel_id', channelId)
        .eq('role', 'owner')
        .maybeSingle();
      if (!ownerRow?.user_id) {
        return NextResponse.json({ error: 'Owner not found.' }, { status: 404 });
      }
      const { data: profile } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl')
        .eq('id', ownerRow.user_id)
        .maybeSingle();
      if (!profile) {
        return NextResponse.json({ error: 'Profile not found.' }, { status: 404 });
      }
      return NextResponse.json({ ok: true, data: profile });
    }

    // ── Single channel metadata (NO member list!) ──
    if (mode === 'detail') {
      const channelId = (searchParams.get('channelId') || '').trim();
      if (!channelId) {
        return NextResponse.json({ error: 'channelId required.' }, { status: 400 });
      }
      const [{ data: ch }, member] = await Promise.all([
        supabaseAdmin
          .from('channels')
          .select('*')
          .eq('id', channelId)
          .maybeSingle(),
        getMemberRow(channelId, userId),
      ]);
      if (!ch) {
        return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
      }
      if (ch.is_public === false && !member) {
        return NextResponse.json({ error: 'Channel is private.' }, { status: 403 });
      }
      return NextResponse.json({
        ok: true,
        data: formatChannel(ch as Record<string, unknown>, member, 0),
      });
    }

    // ── Anonymous channel messages (cursor-paginated oldest load) ──
    if (mode === 'messages') {
      const channelId = (searchParams.get('channelId') || '').trim();
      const limit = Math.min(Math.max(Number(searchParams.get('limit') || 40), 1), 80);
      const before = (searchParams.get('before') || '').trim();
      if (!channelId) {
        return NextResponse.json({ error: 'channelId required.' }, { status: 400 });
      }
      const [{ data: ch }, member] = await Promise.all([
        supabaseAdmin
          .from('channels')
          .select('id, is_public')
          .eq('id', channelId)
          .maybeSingle(),
        getMemberRow(channelId, userId),
      ]);
      if (!ch) {
        return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
      }
      if (ch.is_public === false && !member) {
        return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
      }

      let msgQuery = supabaseAdmin
        .from('channel_messages')
        .select('id, channel_id, text, image_url, audio_url, audio_duration_sec, created_at')
        .eq('channel_id', channelId);
      if (before) {
        msgQuery = msgQuery.lt('created_at', before);
      }

      const { data: msgRows, error } = await msgQuery
        .order('created_at', { ascending: false })
        .limit(limit + 1);
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      const rawList = (msgRows ?? []) as Array<Record<string, unknown>>;
      const hasMore = rawList.length > limit;
      const pageRows = hasMore ? rawList.slice(0, limit) : rawList;
      const chronological = pageRows.reverse();
      const hydrated = await hydrateMessages(chronological, userId);

      return NextResponse.json({ ok: true, data: hydrated, has_more: hasMore });
    }

    // ── Owner-only: list current admins (NEVER shows regular followers!) ──
    if (mode === 'admins') {
      const channelId = (searchParams.get('channelId') || '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the channel owner can manage admins.' },
          { status: 403 },
        );
      }
      const { data: adminRows } = await supabaseAdmin
        .from('channel_members')
        .select('user_id, role, joined_at')
        .eq('channel_id', channelId)
        .in('role', ['owner', 'admin']);

      const ids = (adminRows ?? []).map((r) => String(r.user_id));
      const profilesMap = new Map<string, Record<string, unknown>>();
      if (ids.length > 0) {
        const { data: profiles } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl, is_bluetick, is_redtick')
          .in('id', ids);
        for (const p of profiles ?? []) {
          profilesMap.set(String(p.id), p as Record<string, unknown>);
        }
      }

      const result = (adminRows ?? []).map((a) => {
        const p = profilesMap.get(String(a.user_id));
        return {
          user_id: String(a.user_id),
          role: String(a.role),
          name: String(p?.name ?? p?.username ?? 'User'),
          username: String(p?.username ?? ''),
          avatarurl: p?.avatarurl ? String(p.avatarurl) : null,
          is_bluetick: p?.is_bluetick === true,
          is_redtick: p?.is_redtick === true,
        };
      });
      return NextResponse.json({ ok: true, data: result });
    }

    // ── Owner-only: search users by username to assign admin or transfer ownership ──
    if (mode === 'search_users') {
      const channelId = (searchParams.get('channelId') || '').trim();
      const q = (searchParams.get('q') || '').replace(/[,%()]/g, ' ').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the channel owner can search users.' },
          { status: 403 },
        );
      }
      if (q.length < 2) return NextResponse.json({ ok: true, data: [] });

      const { data: users } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, is_bluetick, is_redtick')
        .or(`username.ilike.%${q}%,name.ilike.%${q}%`)
        .neq('id', userId)
        .limit(15);

      return NextResponse.json({ ok: true, data: users ?? [] });
    }

    // ── Default: mode=list (following w/ unread counts + paginated discover) ──
    const q = (searchParams.get('q') || '').replace(/[,%()]/g, ' ').trim();
    const discoverOffset = Math.max(
      Math.trunc(Number(searchParams.get('discoverOffset') || '0') || 0),
      0,
    );
    const discoverLimit = Math.min(
      Math.max(Math.trunc(Number(searchParams.get('discoverLimit') || '20') || 20), 1),
      40,
    );
    const includeFollowing = discoverOffset === 0;

    const { data: myMemberships } = await supabaseAdmin
      .from('channel_members')
      .select('channel_id, role, is_muted, last_read_at')
      .eq('user_id', userId);

    const membershipMap = new Map<
      string,
      { role: string; is_muted: boolean; last_read_at: string }
    >();
    for (const m of (myMemberships ?? []) as Array<{
      channel_id: string;
      role: string;
      is_muted: boolean;
      last_read_at: string;
    }>) {
      membershipMap.set(String(m.channel_id), {
        role: m.role,
        is_muted: m.is_muted !== false,
        last_read_at: m.last_read_at,
      });
    }

    const followedIds = Array.from(membershipMap.keys());

    let discoverQuery = supabaseAdmin
      .from('channels')
      .select('*')
      .eq('is_public', true)
      .order('is_verified', { ascending: false })
      .order('follower_count', { ascending: false })
      .order('avatar_url', { ascending: false, nullsFirst: false })
      .range(discoverOffset, discoverOffset + discoverLimit);
    if (q) {
      discoverQuery = discoverQuery.or(`name.ilike.%${q}%,description.ilike.%${q}%`);
    }

    const [followedRes, discoverRes] = await Promise.all([
      includeFollowing && followedIds.length > 0
        ? supabaseAdmin
            .from('channels')
            .select('*')
            .in('id', followedIds)
            .order('last_message_at', { ascending: false, nullsFirst: false })
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
      !q && discoverOffset === 0 && discoverLimit === 20
        ? serverCache.getOrSet('channels:discover_public_v3', 30_000, async () => {
            const { data } = await discoverQuery;
            return { data: (data ?? []) as Array<Record<string, unknown>> };
          })
        : discoverQuery,
    ]);

    // Compute unread counts per followed channel only on page 0
    const unreadMap = new Map<string, number>();
    if (includeFollowing && followedIds.length > 0) {
      await Promise.all(
        followedIds.map(async (cid) => {
          const mem = membershipMap.get(cid);
          if (!mem) return;
          const { count } = await supabaseAdmin
            .from('channel_messages')
            .select('id', { count: 'exact', head: true })
            .eq('channel_id', cid)
            .gt('created_at', mem.last_read_at);
          unreadMap.set(cid, count ?? 0);
        }),
      );
    }

    const following = includeFollowing
      ? ((followedRes.data ?? []) as Array<Record<string, unknown>>)
          .filter((c) => {
            if (!q) return true;
            const lq = q.toLowerCase();
            return (
              String(c.name ?? '').toLowerCase().includes(lq) ||
              String(c.description ?? '').toLowerCase().includes(lq)
            );
          })
          .map((c) => {
            const cid = String(c.id);
            return formatChannel(c, membershipMap.get(cid) ?? null, unreadMap.get(cid) ?? 0);
          })
      : [];

    const rawDiscover = (discoverRes.data ?? []) as Array<Record<string, unknown>>;
    const hasMoreDiscover = rawDiscover.length > discoverLimit;
    const discoverSlice = hasMoreDiscover ? rawDiscover.slice(0, discoverLimit) : rawDiscover;

    const followedSet = new Set(followedIds);
    const hasAvatar = (c: Record<string, unknown>) =>
      typeof c.avatar_url === 'string' && c.avatar_url.trim().length > 0;
    const discover = discoverSlice
      .filter((c) => !followedSet.has(String(c.id)))
      .sort((a, b) => {
        const av = a.is_verified === true ? 1 : 0;
        const bv = b.is_verified === true ? 1 : 0;
        if (bv !== av) return bv - av;
        const af = Number(a.follower_count ?? 0);
        const bf = Number(b.follower_count ?? 0);
        if (bf !== af) return bf - af;
        const aa = hasAvatar(a) ? 1 : 0;
        const ba = hasAvatar(b) ? 1 : 0;
        if (ba !== aa) return ba - aa;
        const at = a.last_message_at ? Date.parse(String(a.last_message_at)) : 0;
        const bt = b.last_message_at ? Date.parse(String(b.last_message_at)) : 0;
        return bt - at;
      })
      .map((c) => formatChannel(c, null, 0));

    const totalUnread = following.reduce((acc, c) => acc + c.unread_count, 0);

    return NextResponse.json({
      ok: true,
      data: {
        following,
        discover,
        total_unread: totalUnread,
        has_more_discover: hasMoreDiscover,
        next_discover_offset: discoverOffset + discoverSlice.length,
      },
    });
  } catch (err) {
    console.error('[api-v2/channels] GET error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to load channels' },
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
    // ── Create Channel (anyone can create) ──
    if (action === 'create_channel') {
      const name = String(body.name ?? '').trim().slice(0, 60);
      const description = body.description
        ? String(body.description).trim().slice(0, 300)
        : null;
      const avatarUrl = body.avatarUrl ? String(body.avatarUrl).trim() : null;
      if (name.length < 2) {
        return NextResponse.json(
          { error: 'Channel name must be at least 2 characters.' },
          { status: 400 },
        );
      }

      const inviteCode = generateInviteCode();
      const { data: created, error } = await supabaseAdmin
        .from('channels')
        .insert({
          name,
          description,
          avatar_url: avatarUrl,
          invite_code: inviteCode,
          owner_id: userId,
          is_public: body.isPublic !== false,
          follower_count: 1,
        })
        .select('*')
        .single();

      if (error || !created) {
        return NextResponse.json(
          { error: error?.message || 'Could not create channel.' },
          { status: 500 },
        );
      }

      // Add creator as owner (muted by default too? Owner keeps muted=true until toggled)
      await supabaseAdmin.from('channel_members').insert({
        channel_id: String(created.id),
        user_id: userId,
        role: 'owner',
        is_muted: true,
        last_read_at: new Date().toISOString(),
      });

      serverCache.invalidate('channels:discover_public_v2');

      return NextResponse.json({
        ok: true,
        data: formatChannel(
          created as Record<string, unknown>,
          { role: 'owner', is_muted: true, last_read_at: new Date().toISOString() },
          0,
        ),
      });
    }

    // ── Update Channel (owner or admin) ──
    if (action === 'update_channel') {
      const channelId = String(body.channelId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      const updates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        updates.name = body.name.trim().slice(0, 60);
      }
      if (body.description !== undefined) {
        updates.description = body.description
          ? String(body.description).trim().slice(0, 300)
          : null;
      }
      if (body.avatarUrl !== undefined) {
        updates.avatar_url = body.avatarUrl ? String(body.avatarUrl).trim() : null;
      }
      const { data: updated, error } = await supabaseAdmin
        .from('channels')
        .update(updates)
        .eq('id', channelId)
        .select('*')
        .single();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      serverCache.invalidate('channels:discover_public_v2');
      return NextResponse.json({
        ok: true,
        data: formatChannel(updated as Record<string, unknown>, me, 0),
      });
    }

    // ── Follow / Join by ID or Invite Code (ALWAYS MUTED BY DEFAULT!) ──
    if (action === 'follow' || action === 'join_by_code') {
      let channelId = String(body.channelId ?? '').trim();
      if (action === 'join_by_code') {
        const code = extractInviteCode(String(body.code ?? ''));
        if (!code) {
          return NextResponse.json({ error: 'Invite code required.' }, { status: 400 });
        }
        let { data: ch } = await supabaseAdmin
          .from('channels')
          .select('id')
          .ilike('invite_code', escapeLikePattern(code))
          .maybeSingle();
        if (!ch && UUID_REGEX.test(code)) {
          const byId = await supabaseAdmin
            .from('channels')
            .select('id')
            .eq('id', code)
            .maybeSingle();
          ch = byId.data;
        }
        if (!ch) {
          return NextResponse.json(
            { error: 'Invalid or expired channel link.' },
            { status: 404 },
          );
        }
        channelId = String(ch.id);
      }

      if (!channelId) {
        return NextResponse.json({ error: 'channelId required.' }, { status: 400 });
      }

      const existing = await getMemberRow(channelId, userId);
      if (!existing) {
        await supabaseAdmin.from('channel_members').insert({
          channel_id: channelId,
          user_id: userId,
          role: 'follower',
          is_muted: true, // MUTED by default — zero notifications unless turned on!
          last_read_at: new Date().toISOString(),
        });
      }

      const [{ data: ch }, mem] = await Promise.all([
        supabaseAdmin.from('channels').select('*').eq('id', channelId).single(),
        getMemberRow(channelId, userId),
      ]);
      return NextResponse.json({
        ok: true,
        data: formatChannel(ch as Record<string, unknown>, mem, 0),
      });
    }

    // ── Unfollow ──
    if (action === 'unfollow') {
      const channelId = String(body.channelId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me) return NextResponse.json({ ok: true });
      if (me.role === 'owner') {
        return NextResponse.json(
          { error: 'Transfer ownership before leaving your channel.' },
          { status: 400 },
        );
      }
      await supabaseAdmin
        .from('channel_members')
        .delete()
        .eq('channel_id', channelId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true });
    }

    // ── Toggle notifications (mute/unmute) ──
    if (action === 'toggle_mute') {
      const channelId = String(body.channelId ?? '').trim();
      const isMuted = body.isMuted === true;
      const { error } = await supabaseAdmin
        .from('channel_members')
        .update({ is_muted: isMuted })
        .eq('channel_id', channelId)
        .eq('user_id', userId);
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, is_muted: isMuted });
    }

    // ── Mark channel as read (clears unread count) ──
    if (action === 'mark_read') {
      const channelId = String(body.channelId ?? '').trim();
      await supabaseAdmin
        .from('channel_members')
        .update({ last_read_at: new Date().toISOString() })
        .eq('channel_id', channelId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true });
    }

    // ── Send Anonymous Broadcast Message (owner/admin ONLY; max 1 image + optional audio) ──
    if (action === 'send_message') {
      const channelId = String(body.channelId ?? '').trim();
      const text = body.text ? String(body.text).trim().slice(0, 2000) : null;
      const imageUrl = body.imageUrl ? String(body.imageUrl).trim() : null;
      const audioUrl = body.audioUrl ? String(body.audioUrl).trim() : null;
      const audioDurationSec =
        body.audioDurationSec != null
          ? Math.max(0, Math.trunc(Number(body.audioDurationSec)))
          : null;

      if (!channelId || (!text && !imageUrl && !audioUrl)) {
        return NextResponse.json(
          { error: 'Message text, image, or audio is required.' },
          { status: 400 },
        );
      }

      const me = await getMemberRow(channelId, userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json(
          { error: 'Only channel admins and owner can send messages.' },
          { status: 403 },
        );
      }

      const nowIso = new Date().toISOString();
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from('channel_messages')
        .insert({
          channel_id: channelId,
          text: text || null,
          image_url: imageUrl || null,
          audio_url: audioUrl || null,
          audio_duration_sec: audioDurationSec,
          created_at: nowIso,
        })
        .select('id, channel_id, text, image_url, audio_url, audio_duration_sec, created_at')
        .single();

      if (insErr || !inserted) {
        return NextResponse.json(
          { error: insErr?.message || 'Failed to post message.' },
          { status: 500 },
        );
      }

      // Store author privately (never exposed!)
      await supabaseAdmin.from('channel_message_authors').insert({
        message_id: String(inserted.id),
        sender_id: userId,
      });

      const preview = text
        ? text.slice(0, 80)
        : imageUrl
          ? 'Photo'
          : 'Voice message';

      const [{ data: ch }] = await Promise.all([
        supabaseAdmin
          .from('channels')
          .update({
            last_message_at: nowIso,
            last_message_preview: preview,
            updated_at: nowIso,
          })
          .eq('id', channelId)
          .select('id, name')
          .single(),
        // Mark sender's own view as read immediately
        supabaseAdmin
          .from('channel_members')
          .update({ last_read_at: nowIso })
          .eq('channel_id', channelId)
          .eq('user_id', userId),
      ]);

      // Notify ONLY followers who explicitly turned notifications ON (is_muted = false)
      // Dispatched in after() so HTTP response returns immediately.
      after(async () => {
        try {
          const { data: notifyRows } = await supabaseAdmin
            .from('channel_members')
            .select('user_id')
            .eq('channel_id', channelId)
            .eq('is_muted', false)
            .neq('user_id', userId);

          const recipientIds = (notifyRows ?? [])
            .map((r) => String(r.user_id))
            .filter(Boolean);

          if (recipientIds.length > 0) {
            await sendFcmToUsers(supabaseAdmin, recipientIds, {
              title: String(ch?.name ?? 'Channel Update'),
              body: preview,
              imageUrl: imageUrl || undefined,
              data: {
                screen: 'channel_detail',
                notification_type: 'channel_message',
                channel_id: channelId,
                ...(imageUrl ? { image_url: imageUrl, big_picture: imageUrl } : {}),
              },
              priority: 'high',
            });
          }
        } catch {
          // Non-fatal
        }
      });

      return NextResponse.json({
        ok: true,
        data: {
          ...inserted,
          reactions: {},
          my_reactions: [],
        },
      });
    }

    // ── Delete Message (owner/admin only) ──
    if (action === 'delete_message') {
      const channelId = String(body.channelId ?? '').trim();
      const messageId = String(body.messageId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
        return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
      }
      await supabaseAdmin
        .from('channel_messages')
        .delete()
        .eq('id', messageId)
        .eq('channel_id', channelId);
      return NextResponse.json({ ok: true });
    }

    // ── Toggle Reaction (followers can react freely!) ──
    if (action === 'toggle_reaction') {
      const messageId = String(body.messageId ?? '').trim();
      const emoji = String(body.emoji ?? '').trim();
      if (!messageId || !ALLOWED_EMOJIS.has(emoji)) {
        return NextResponse.json({ error: 'Invalid reaction.' }, { status: 400 });
      }

      const { data: existing } = await supabaseAdmin
        .from('channel_message_reactions')
        .select('emoji')
        .eq('message_id', messageId)
        .eq('user_id', userId)
        .eq('emoji', emoji)
        .maybeSingle();

      if (existing) {
        await supabaseAdmin
          .from('channel_message_reactions')
          .delete()
          .eq('message_id', messageId)
          .eq('user_id', userId)
          .eq('emoji', emoji);
      } else {
        await supabaseAdmin.from('channel_message_reactions').insert({
          message_id: messageId,
          user_id: userId,
          emoji,
        });
      }

      const { data: rxRows } = await supabaseAdmin
        .from('channel_message_reactions')
        .select('user_id, emoji')
        .eq('message_id', messageId);

      const counts: Record<string, number> = {};
      const mine: string[] = [];
      for (const r of (rxRows ?? []) as Array<{ user_id: string; emoji: string }>) {
        counts[r.emoji] = (counts[r.emoji] ?? 0) + 1;
        if (String(r.user_id) === userId) mine.push(r.emoji);
      }
      return NextResponse.json({ ok: true, data: { reactions: counts, my_reactions: mine } });
    }

    // ── Assign Admin (owner only) ──
    if (action === 'add_admin') {
      const channelId = String(body.channelId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the channel owner can assign admins.' },
          { status: 403 },
        );
      }
      if (!targetUserId || targetUserId === userId) {
        return NextResponse.json({ error: 'Invalid target user.' }, { status: 400 });
      }
      await supabaseAdmin.from('channel_members').upsert(
        {
          channel_id: channelId,
          user_id: targetUserId,
          role: 'admin',
          is_muted: true,
        },
        { onConflict: 'channel_id,user_id' },
      );
      return NextResponse.json({ ok: true });
    }

    // ── Remove Admin (owner only) ──
    if (action === 'remove_admin') {
      const channelId = String(body.channelId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json({ error: 'Owner only.' }, { status: 403 });
      }
      await supabaseAdmin
        .from('channel_members')
        .update({ role: 'follower' })
        .eq('channel_id', channelId)
        .eq('user_id', targetUserId)
        .eq('role', 'admin');
      return NextResponse.json({ ok: true });
    }

    // ── Transfer Ownership (owner only) ──
    if (action === 'transfer_ownership') {
      const channelId = String(body.channelId ?? '').trim();
      const targetUserId = String(body.targetUserId ?? '').trim();
      const me = await getMemberRow(channelId, userId);
      if (!me || me.role !== 'owner') {
        return NextResponse.json(
          { error: 'Only the current owner can transfer ownership.' },
          { status: 403 },
        );
      }
      if (!targetUserId || targetUserId === userId) {
        return NextResponse.json({ error: 'Select a different user.' }, { status: 400 });
      }

      // Revoke subscription-granted verification badge on ownership transfer
      const { data: subEntity } = await supabaseAdmin
        .from('user_subscription_verified_entities')
        .select('user_id, granted_by_sub')
        .eq('entity_type', 'channel')
        .eq('entity_id', channelId)
        .maybeSingle();

      await supabaseAdmin
        .from('channels')
        .update({
          owner_id: targetUserId,
          ...(subEntity?.granted_by_sub === true ? { is_verified: false } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', channelId);

      if (subEntity) {
        await supabaseAdmin
          .from('user_subscription_verified_entities')
          .delete()
          .eq('entity_type', 'channel')
          .eq('entity_id', channelId);
        serverCache.invalidate('channels:discover_public_v2');
      }

      await supabaseAdmin.from('channel_members').upsert(
        {
          channel_id: channelId,
          user_id: targetUserId,
          role: 'owner',
          is_muted: true,
        },
        { onConflict: 'channel_id,user_id' },
      );
      await supabaseAdmin
        .from('channel_members')
        .update({ role: 'admin' })
        .eq('channel_id', channelId)
        .eq('user_id', userId);

      return NextResponse.json({ ok: true });
    }

    // ── Delete Channel (owner only) ──
    if (action === 'delete_channel') {
      const channelId = String(body.channelId ?? '').trim();
      if (!channelId) {
        return NextResponse.json({ error: 'Missing channelId.' }, { status: 400 });
      }

      const [me, channelRow] = await Promise.all([
        getMemberRow(channelId, userId),
        supabaseAdmin
          .from('channels')
          .select('id, owner_id')
          .eq('id', channelId)
          .maybeSingle(),
      ]);

      const channelData = channelRow.data as { id?: string; owner_id?: string } | null;
      if (!channelData?.id) {
        return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
      }

      const isOwner = me?.role === 'owner' || channelData.owner_id === userId;
      if (!isOwner) {
        return NextResponse.json(
          { error: 'Only the channel owner can delete this channel.' },
          { status: 403 },
        );
      }

      // Clean up child rows & audio files safely regardless of FK cascade setup
      const { data: msgRows } = await supabaseAdmin
        .from('channel_messages')
        .select('id, audio_url')
        .eq('channel_id', channelId);

      const msgs = (msgRows ?? []) as Array<{ id: string; audio_url?: string | null }>;
      const msgIds = msgs.map((m) => String(m.id)).filter(Boolean);

      if (msgIds.length > 0) {
        // Delete in batches to avoid oversized IN filters on large channels
        for (let i = 0; i < msgIds.length; i += 200) {
          const chunk = msgIds.slice(i, i + 200);
          await Promise.all([
            supabaseAdmin.from('channel_message_reactions').delete().in('message_id', chunk),
            supabaseAdmin.from('channel_message_authors').delete().in('message_id', chunk),
          ]);
        }
      }

      const bucket = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'media';
      const audioPaths: string[] = [];
      for (const m of msgs) {
        const url = m.audio_url ? String(m.audio_url) : '';
        const marker = '/channel_audio/';
        const idx = url.indexOf(marker);
        if (idx >= 0) {
          const filePart = url.slice(idx + 1).split('?')[0];
          if (filePart) audioPaths.push(filePart);
        }
      }
      if (audioPaths.length > 0) {
        try {
          await supabaseAdmin.storage.from(bucket).remove(audioPaths);
        } catch {
          // Best-effort storage cleanup
        }
      }

      await Promise.all([
        supabaseAdmin.from('channel_messages').delete().eq('channel_id', channelId),
        supabaseAdmin.from('channel_members').delete().eq('channel_id', channelId),
        supabaseAdmin
          .from('user_subscription_verified_entities')
          .delete()
          .eq('entity_type', 'channel')
          .eq('entity_id', channelId),
      ]);

      const { error: deleteErr } = await supabaseAdmin
        .from('channels')
        .delete()
        .eq('id', channelId);

      if (deleteErr) {
        return NextResponse.json(
          { error: deleteErr.message || 'Could not delete channel.' },
          { status: 500 },
        );
      }

      serverCache.invalidate('channels:discover_public_v2');
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error('[api-v2/channels] POST error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Request failed' },
      { status: 500 },
    );
  }
}

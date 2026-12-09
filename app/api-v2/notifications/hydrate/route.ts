import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const postId = searchParams.get('postId')?.trim();
  const userId = searchParams.get('userId')?.trim();

  if (postId) {
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('*')
      .eq('id', postId)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load post', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, post: data ?? null });
  }

  if (userId) {
    const { data, error } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, username, name, ffname, avatarurl')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load user', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, user: data ?? null });
  }

  return NextResponse.json(
    { error: 'postId or userId is required' },
    { status: 400 },
  );
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    postIds?: string[];
    userIds?: string[];
    followerIds?: string[];
  }>(request);

  const postIds = Array.isArray(body.postIds)
    ? body.postIds.map((id) => String(id).trim()).filter(Boolean)
    : [];
  const userIds = Array.isArray(body.userIds)
    ? body.userIds.map((id) => String(id).trim()).filter(Boolean)
    : [];
  const followerIds = Array.isArray(body.followerIds)
    ? body.followerIds.map((id) => String(id).trim()).filter(Boolean)
    : [];

  const [postsRes, usersRes, followingRes] = await Promise.all([
    postIds.length > 0
      ? supabaseAdmin
          .from('community_messages')
          .select('id, image_url, image_urls')
          .in('id', postIds)
      : Promise.resolve({ data: [], error: null }),
    userIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select('id, username, name, ffname, avatarurl')
          .in('id', userIds)
      : Promise.resolve({ data: [], error: null }),
    followerIds.length > 0
      ? supabaseAdmin
          .from('followers')
          .select('following_id')
          .eq('follower_id', auth.user.id)
          .in('following_id', followerIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const postImages: Record<string, string> = {};
  for (const row of postsRes.data ?? []) {
    const id = row.id?.toString();
    if (!id) continue;
    const img = row.image_url?.toString();
    const imgs = Array.isArray(row.image_urls) ? row.image_urls : null;
    if (img) {
      postImages[id] = img;
    } else if (imgs && imgs.length > 0) {
      postImages[id] = String(imgs[0]);
    }
  }

  const users: Record<string, unknown> = {};
  for (const u of usersRes.data ?? []) {
    if (u.id) users[u.id.toString()] = u;
  }

  const followingIds = (followingRes.data ?? [])
    .map((r) => r.following_id?.toString())
    .filter((id): id is string => Boolean(id));

  return NextResponse.json({
    ok: true,
    data: { postImages, users, followingIds },
  });
}

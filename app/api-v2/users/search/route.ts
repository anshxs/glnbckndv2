import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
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
  const exactUsername = searchParams.get('username')?.trim();
  if (exactUsername) {
    const { data, error } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id')
      .eq('username', exactUsername)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to resolve username', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  const q = (searchParams.get('q') ?? '').trim().replace(/^@+/, '');
  const filter = (searchParams.get('filter') ?? 'all').trim();
  const mode = (searchParams.get('mode') ?? '').trim();
  const includeEmail = searchParams.get('include_email') === '1';
  const rawLimit = Number(searchParams.get('limit') ?? '20');
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
    : 20;
  const rawOffset = Number(searchParams.get('offset') ?? '0');
  const offset = Number.isFinite(rawOffset)
    ? Math.max(Math.trunc(rawOffset), 0)
    : 0;

  let scopedIds: string[] | null = null;

  if (filter === 'followers') {
    const { data: rows, error } = await supabaseAdmin
      .from('followers')
      .select('follower_id')
      .eq('following_id', auth.user.id);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load followers', message: error.message },
        { status: 500 },
      );
    }
    scopedIds = (rows ?? [])
      .map((r) => r.follower_id?.toString())
      .filter((id): id is string => Boolean(id));
  } else if (filter === 'following') {
    const { data: rows, error } = await supabaseAdmin
      .from('followers')
      .select('following_id')
      .eq('follower_id', auth.user.id);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load following', message: error.message },
        { status: 500 },
      );
    }
    scopedIds = (rows ?? [])
      .map((r) => r.following_id?.toString())
      .filter((id): id is string => Boolean(id));
  } else if (filter === 'squad') {
    const { data: row, error } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('squad')
      .eq('id', auth.user.id)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load squad', message: error.message },
        { status: 500 },
      );
    }
    const squad = row?.squad;
    scopedIds = Array.isArray(squad)
      ? squad.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
  }

  if (scopedIds !== null && scopedIds.length === 0) {
    return NextResponse.json({ ok: true, data: [] });
  }

  if (mode === 'suggested') {
    const primary = await supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick, verification_priority',
      )
      .order('verification_priority', { ascending: false })
      .order('is_bluetick', { ascending: false })
      .limit(limit);
    let rows = (primary.data ?? null) as unknown as Array<Record<string, unknown>> | null;
    let error = primary.error;
    if (error && error.code === '42703') {
      const fallback = await supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick',
        )
        .order('is_bluetick', { ascending: false })
        .limit(limit);
      rows = (fallback.data ?? null) as unknown as Array<Record<string, unknown>> | null;
      error = fallback.error;
    }
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load suggested users', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: rows ?? [] });
  }

  if (!q && filter === 'all') {
    return NextResponse.json({ ok: true, data: [] });
  }

  const runSearch = async (withPriority: boolean) => {
    const cols = withPriority
      ? 'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick, verification_priority'
      : 'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick';
    let query = supabaseAdmin
      .from('sensitive_userdata')
      .select(cols)
      .neq('id', auth.user.id);

    if (scopedIds !== null) {
      query = query.in('id', scopedIds);
    }

    if (q) {
      const safeQ = q.replace(/[,%()]/g, ' ').trim();
      if (safeQ) {
        query = query.or(
          `ffuid.ilike.%${safeQ}%,ffname.ilike.%${safeQ}%,name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`,
        );
      }
    }

    if (withPriority) {
      query = query.order('verification_priority', { ascending: false });
    }
    const res = await query
      .order('is_bluetick', { ascending: false })
      .range(offset, offset + limit - 1);
    return {
      data: (res.data ?? null) as unknown as Array<Record<string, unknown>> | null,
      error: res.error,
    };
  };

  let { data, error } = await runSearch(true);
  if (error && error.code === '42703') {
    ({ data, error } = await runSearch(false));
  }
  if (error) {
    console.error('[api-v2/users/search] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to search users', message: error.message },
      { status: 500 },
    );
  }

  let results: Array<Record<string, unknown>> = (data ?? []).map((u) => ({ ...u }));

  if (includeEmail && results.length > 0) {
    results = await Promise.all(
      results.map(async (u) => {
        try {
          const { data: authData } = await supabaseAdmin.auth.admin.getUserById(
            String(u.id),
          );
          return {
            ...u,
            email: authData?.user?.email ?? null,
          };
        } catch {
          return { ...u, email: null };
        }
      }),
    );
  }

  return NextResponse.json({
    ok: true,
    data: results,
    hasMore: results.length >= limit,
  });
}

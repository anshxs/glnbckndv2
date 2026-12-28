import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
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
    const cacheKey = `users:suggested_v1:${limit}`;
    const rows = await serverCache.getOrSet(cacheKey, 60_000, async () => {
      const primary = await supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick, verification_priority',
        )
        .order('verification_priority', { ascending: false })
        .order('is_bluetick', { ascending: false })
        .limit(limit);
      let data = (primary.data ?? null) as unknown as Array<Record<string, unknown>> | null;
      let error = primary.error;
      if (error && error.code === '42703') {
        const fallback = await supabaseAdmin
          .from('sensitive_userdata')
          .select(
            'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick',
          )
          .order('is_bluetick', { ascending: false })
          .limit(limit);
        data = (fallback.data ?? null) as unknown as Array<Record<string, unknown>> | null;
        error = fallback.error;
      }
      if (error) {
        throw error;
      }
      return data ?? [];
    });
    const filtered = rows.filter((u) => String(u.id ?? '') !== auth.user.id);
    return NextResponse.json({ ok: true, data: filtered });
  }

  if (!q && filter === 'all') {
    return NextResponse.json({ ok: true, data: [] });
  }

  // Avoid expensive 4-column ILIKE scans across all users for single-character input
  const safeQ = q.replace(/[,%()]/g, ' ').trim();
  if (filter === 'all' && safeQ.length < 2) {
    return NextResponse.json({ ok: true, data: [], hasMore: false });
  }

  const canCacheGlobal =
    filter === 'all' && !includeEmail && offset === 0 && safeQ.length >= 2;

  const fetchSearchRows = async (
    excludeSelfInDb: boolean,
    fetchLimit: number,
  ) => {
    const runSearch = async (withPriority: boolean) => {
      const cols = withPriority
        ? 'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick, verification_priority'
        : 'id, ffuid, ffname, name, username, avatarurl, bio, rank, is_bluetick, is_redtick';
      let query = supabaseAdmin.from('sensitive_userdata').select(cols);
      if (excludeSelfInDb) {
        query = query.neq('id', auth.user.id);
      }

      if (scopedIds !== null) {
        query = query.in('id', scopedIds);
      }

      if (safeQ) {
        query = query.or(
          `ffuid.ilike.%${safeQ}%,ffname.ilike.%${safeQ}%,name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`,
        );
      }

      if (withPriority) {
        query = query.order('verification_priority', { ascending: false });
      }
      const res = await query
        .order('is_bluetick', { ascending: false })
        .range(offset, offset + fetchLimit - 1);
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
      throw error;
    }
    return data ?? [];
  };

  let rawRows: Array<Record<string, unknown>>;
  try {
    if (canCacheGlobal) {
      const cacheKey = `users:search_v1:${safeQ.toLowerCase()}:${limit}`;
      const cached = await serverCache.getOrSet(cacheKey, 30_000, async () =>
        fetchSearchRows(false, limit + 1),
      );
      rawRows = cached
        .filter((u) => String(u.id ?? '') !== auth.user.id)
        .slice(0, limit);
    } else {
      rawRows = await fetchSearchRows(true, limit);
    }
  } catch (error) {
    console.error('[api-v2/users/search] GET failed:', error);
    return NextResponse.json(
      {
        error: 'Failed to search users',
        message: error instanceof Error ? error.message : 'Database error',
      },
      { status: 500 },
    );
  }

  let results: Array<Record<string, unknown>> = rawRows.map((u) => ({ ...u }));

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

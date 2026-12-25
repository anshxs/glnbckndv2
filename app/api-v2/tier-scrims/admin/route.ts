import { NextRequest, NextResponse } from 'next/server';

import { readJsonBody } from '@/lib/api-v2-guards';
import { getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';
import {
  DEFAULT_SCORING_CONFIG,
  isTierScrimAdmin,
  tierLabel,
} from '@/lib/tier-scrims';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Accepts EITHER:
 *   1. x-admin-secret / Authorization: Bearer <ADMIN_CLEANUP_SECRET | SUPABASE_SERVICE_ROLE_KEY>
 *   2. An authenticated Glenn user listed in public.tier_scrim_admins
 */
async function requireAdminAccess(
  request: NextRequest,
): Promise<{ actorId: string | null; response?: NextResponse }> {
  const secret =
    process.env.ADMIN_CLEANUP_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    '';
  const headerSecret = request.headers.get('x-admin-secret')?.trim() || '';
  const authHeader = request.headers.get('authorization')?.trim() || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  if (secret && (headerSecret === secret || bearer === secret)) {
    return { actorId: null };
  }

  const user = await getAuthenticatedUser(request);
  if (user && (await isTierScrimAdmin(user.id))) {
    return { actorId: user.id };
  }

  return {
    actorId: null,
    response: NextResponse.json(
      { error: 'Admin authorization required.' },
      { status: 403 },
    ),
  };
}

export async function GET(request: NextRequest) {
  const auth = await requireAdminAccess(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const mode = (searchParams.get('mode') || 'overview').trim();

  if (mode === 'search_users') {
    const q = (searchParams.get('q') || '').replace(/[,%()]/g, ' ').trim();
    if (!q) return NextResponse.json({ ok: true, data: [] });
    const { data } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, name, username, avatarurl')
      .or(`name.ilike.%${q}%,username.ilike.%${q}%`)
      .limit(20);
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  const [scrimsRes, gamesRes, auditRes] = await Promise.all([
    supabaseAdmin
      .from('tier_scrims')
      .select('*, game:games(id, name, slug, icon_url)')
      .order('scheduled_at', { ascending: false })
      .limit(100),
    supabaseAdmin
      .from('games')
      .select('id, name, slug, icon_url')
      .order('priority', { ascending: true }),
    supabaseAdmin
      .from('tier_scrim_change_audit')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(60),
  ]);

  const scrimRows = (scrimsRes.data ?? []) as Array<Record<string, unknown>>;
  const scrimIds = scrimRows.map((s) => String(s.id));
  const hostIds = Array.from(
    new Set(
      scrimRows
        .map((s) => (s.host_user_id ? String(s.host_user_id) : ''))
        .filter(Boolean),
    ),
  );

  const [regsRes, hostsRes, reportsRes] = await Promise.all([
    scrimIds.length > 0
      ? supabaseAdmin
          .from('tier_scrim_registrations')
          .select('scrim_id')
          .in('scrim_id', scrimIds)
          .eq('status', 'registered')
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    hostIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl')
          .in('id', hostIds)
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    scrimIds.length > 0
      ? supabaseAdmin
          .from('tier_scrim_result_reports')
          .select('scrim_id')
          .in('scrim_id', scrimIds)
          .eq('status', 'open')
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
  ]);

  const regCounts = new Map<string, number>();
  for (const r of regsRes.data ?? []) {
    const sid = String(r.scrim_id);
    regCounts.set(sid, (regCounts.get(sid) ?? 0) + 1);
  }
  const repCounts = new Map<string, number>();
  for (const r of reportsRes.data ?? []) {
    const sid = String(r.scrim_id);
    repCounts.set(sid, (repCounts.get(sid) ?? 0) + 1);
  }
  const hostMap = new Map<string, Record<string, unknown>>();
  for (const h of (hostsRes.data ?? []) as Array<Record<string, unknown>>) {
    hostMap.set(String(h.id), h);
  }

  return NextResponse.json({
    ok: true,
    data: {
      scrims: scrimRows.map((s) => ({
        ...s,
        target_tier_name: tierLabel(Number(s.target_tier ?? 10)),
        registered_count: regCounts.get(String(s.id)) ?? 0,
        open_reports_count: repCounts.get(String(s.id)) ?? 0,
        host: s.host_user_id
          ? (hostMap.get(String(s.host_user_id)) ?? null)
          : null,
      })),
      games: gamesRes.data ?? [],
      audit: auditRes.data ?? [],
    },
  });
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminAccess(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<Record<string, unknown>>(request);
  const gameId = String(body.gameId ?? body.game_id ?? '').trim();
  const title = String(body.title ?? '').trim();
  const scheduledAt = String(body.scheduledAt ?? body.scheduled_at ?? '').trim();
  const targetTier = Math.max(
    1,
    Math.min(10, Math.trunc(Number(body.targetTier ?? body.target_tier ?? 10))),
  );
  const maxTeams = Math.max(
    2,
    Math.min(32, Math.trunc(Number(body.maxTeams ?? body.max_teams ?? 12))),
  );
  const matchCount = Math.max(
    1,
    Math.min(12, Math.trunc(Number(body.matchCount ?? body.match_count ?? 6))),
  );

  if (!gameId || !title || !scheduledAt) {
    return NextResponse.json(
      { error: 'gameId, title, and scheduledAt are required.' },
      { status: 400 },
    );
  }

  const parsedDate = new Date(scheduledAt);
  if (Number.isNaN(parsedDate.getTime())) {
    return NextResponse.json({ error: 'Invalid scheduledAt date.' }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from('tier_scrims')
    .insert({
      game_id: gameId,
      title: title.slice(0, 120),
      description: body.description ? String(body.description).trim() : null,
      target_tier: targetTier,
      allow_adjacent_tiers:
        body.allowAdjacentTiers === true || body.allow_adjacent_tiers === true,
      matchmaking_timeout_minutes: Math.max(
        0,
        Math.trunc(
          Number(
            body.matchmakingTimeoutMinutes ??
              body.matchmaking_timeout_minutes ??
              15,
          ),
        ),
      ),
      scheduled_at: parsedDate.toISOString(),
      registration_open:
        body.registrationOpen !== false && body.registration_open !== false,
      registration_closes_at: body.registrationClosesAt
        ? new Date(String(body.registrationClosesAt)).toISOString()
        : null,
      max_teams: maxTeams,
      match_count: matchCount,
      host_user_id: body.hostUserId
        ? String(body.hostUserId).trim() || null
        : body.host_user_id
          ? String(body.host_user_id).trim() || null
          : null,
      rulebook_text: body.rulebookText
        ? String(body.rulebookText).trim()
        : null,
      rulebook_url: body.rulebookUrl ? String(body.rulebookUrl).trim() : null,
      scoring_config:
        body.scoringConfig && typeof body.scoringConfig === 'object'
          ? body.scoringConfig
          : DEFAULT_SCORING_CONFIG,
      created_by: auth.actorId,
      status: 'upcoming',
    })
    .select('*, game:games(id, name, slug, icon_url)')
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to create tier scrim', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAdminAccess(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<Record<string, unknown>>(request);
  const scrimId = String(body.scrimId ?? body.id ?? '').trim();
  if (!scrimId) {
    return NextResponse.json({ error: 'scrimId is required.' }, { status: 400 });
  }

  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (typeof body.title === 'string' && body.title.trim()) {
    updates.title = body.title.trim().slice(0, 120);
  }
  if (body.description !== undefined) {
    updates.description = body.description ? String(body.description).trim() : null;
  }
  if (body.gameId !== undefined) updates.game_id = String(body.gameId).trim();
  if (body.targetTier !== undefined) {
    updates.target_tier = Math.max(
      1,
      Math.min(10, Math.trunc(Number(body.targetTier))),
    );
  }
  if (body.allowAdjacentTiers !== undefined) {
    updates.allow_adjacent_tiers = body.allowAdjacentTiers === true;
  }
  if (body.scheduledAt !== undefined) {
    updates.scheduled_at = new Date(String(body.scheduledAt)).toISOString();
  }
  if (body.registrationOpen !== undefined) {
    updates.registration_open = body.registrationOpen === true;
  }
  if (body.maxTeams !== undefined) {
    updates.max_teams = Math.max(
      2,
      Math.min(32, Math.trunc(Number(body.maxTeams))),
    );
  }
  if (body.matchCount !== undefined) {
    updates.match_count = Math.max(
      1,
      Math.min(12, Math.trunc(Number(body.matchCount))),
    );
  }
  if (body.hostUserId !== undefined) {
    updates.host_user_id = body.hostUserId
      ? String(body.hostUserId).trim() || null
      : null;
  }
  if (body.status !== undefined) {
    const s = String(body.status);
    if (['upcoming', 'live', 'cancelled'].includes(s)) updates.status = s;
  }
  if (body.rulebookText !== undefined) {
    updates.rulebook_text = body.rulebookText
      ? String(body.rulebookText).trim()
      : null;
  }
  if (body.rulebookUrl !== undefined) {
    updates.rulebook_url = body.rulebookUrl
      ? String(body.rulebookUrl).trim()
      : null;
  }

  const { data, error } = await supabaseAdmin
    .from('tier_scrims')
    .update(updates)
    .eq('id', scrimId)
    .select('*, game:games(id, name, slug, icon_url)')
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true, data });
}

export async function DELETE(request: NextRequest) {
  const auth = await requireAdminAccess(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const scrimId = (searchParams.get('scrimId') || '').trim();
  if (!scrimId) {
    return NextResponse.json({ error: 'scrimId is required.' }, { status: 400 });
  }

  const { data: scrim } = await supabaseAdmin
    .from('tier_scrims')
    .select('finalized_at')
    .eq('id', scrimId)
    .maybeSingle();

  if (scrim?.finalized_at) {
    return NextResponse.json(
      { error: 'Finalized scrims cannot be deleted (audit history preserved).' },
      { status: 409 },
    );
  }

  const { error } = await supabaseAdmin
    .from('tier_scrims')
    .delete()
    .eq('id', scrimId);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

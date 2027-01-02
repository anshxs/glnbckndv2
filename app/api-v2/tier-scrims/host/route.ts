import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { supabaseAdmin } from '@/lib/supabase';
import {
  TIER_SCRIM_TOP1_GEMS,
  computeMatchPoints,
  ensureTop1GemsAwardedForScrim,
  tierLabel,
} from '@/lib/tier-scrims';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function requireAssignedHost(scrimId: string, userId: string) {
  const { data: scrim } = await supabaseAdmin
    .from('tier_scrims')
    .select('*')
    .eq('id', scrimId)
    .maybeSingle();
  if (!scrim) {
    return {
      scrim: null,
      error: NextResponse.json({ error: 'Scrim not found.' }, { status: 404 }),
    };
  }
  const isHost = String(scrim.host_user_id ?? '') === userId;
  if (!isHost) {
    return {
      scrim: null,
      error: NextResponse.json(
        { error: 'Only the assigned host can manage this scrim session.' },
        { status: 403 },
      ),
    };
  }
  return { scrim: scrim as Record<string, unknown>, error: null };
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DM_INSERT_BATCH_SIZE = 100;

async function resolveGlennSenderId(): Promise<string | null> {
  const envIds = (process.env.OFFICIAL_GLENN_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => UUID_REGEX.test(s));

  if (envIds.length > 0) {
    const { data } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id')
      .eq('id', envIds[0])
      .maybeSingle();
    if (data?.id) return String(data.id);
  }

  const { data } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('id, username')
    .ilike('username', 'glenn')
    .limit(5);

  const exact = (data ?? []).find(
    (r) => String(r.username ?? '').trim().toLowerCase() === 'glenn',
  );
  return exact?.id ? String(exact.id) : null;
}

async function sendRoomCredentialsDmFromGlenn(params: {
  recipientIds: string[];
  scrimTitle: string;
  roomId: string;
  roomPassword: string;
  roomInstructions: string;
}): Promise<number> {
  const { recipientIds, scrimTitle, roomId, roomPassword, roomInstructions } = params;
  if (recipientIds.length === 0) return 0;

  const senderId = await resolveGlennSenderId();
  if (!senderId) {
    console.warn('[api-v2/tier-scrims/host] @glenn sender account not found; skipping room DM.');
    return 0;
  }

  // Skip users who blocked or were blocked by @glenn, plus self.
  const blockedIds = new Set<string>();
  try {
    const { data: blocks } = await supabaseAdmin
      .from('blocked_users')
      .select('blocker_id, blocked_id')
      .or(`blocker_id.eq.${senderId},blocked_id.eq.${senderId}`);
    for (const row of blocks ?? []) {
      if (row.blocker_id === senderId && row.blocked_id) {
        blockedIds.add(String(row.blocked_id));
      } else if (row.blocked_id === senderId && row.blocker_id) {
        blockedIds.add(String(row.blocker_id));
      }
    }
  } catch {
    // Non-fatal fallback
  }

  const targets = Array.from(new Set(recipientIds)).filter(
    (uid) => uid && uid !== senderId && !blockedIds.has(uid),
  );
  if (targets.length === 0) return 0;

  const lines = [
    `Room Ready · ${scrimTitle}`,
    `Room ID: ${roomId || '-'}`,
    `Password: ${roomPassword || '-'}`,
  ];
  if (roomInstructions) {
    lines.push('', roomInstructions);
  }
  lines.push('', 'Join the lobby before the match starts!');
  const text = lines.join('\n').slice(0, 2000);

  let sent = 0;
  for (let i = 0; i < targets.length; i += DM_INSERT_BATCH_SIZE) {
    const batch = targets.slice(i, i + DM_INSERT_BATCH_SIZE);
    const rows = batch.map((receiverId) => ({
      sender_id: senderId,
      receiver_id: receiverId,
      text,
      media_urls: null,
      giphy_urls: null,
      meme_sound: null,
      deleted_for_sender: false,
      deleted_for_receiver: false,
    }));
    const { error } = await supabaseAdmin.from('directmsgs').insert(rows);
    if (error) {
      console.error('[api-v2/tier-scrims/host] Failed to insert room DMs from @glenn:', error);
    } else {
      sent += batch.length;
    }
  }
  return sent;
}

async function getRegisteredMemberUserIds(scrimId: string): Promise<string[]> {
  const { data: regs } = await supabaseAdmin
    .from('tier_scrim_registrations')
    .select('team_id, roster_snapshot')
    .eq('scrim_id', scrimId)
    .eq('status', 'registered');

  const ids = new Set<string>();
  for (const r of (regs ?? []) as Array<Record<string, unknown>>) {
    const snap = Array.isArray(r.roster_snapshot) ? r.roster_snapshot : [];
    for (const m of snap) {
      if (m && typeof m === 'object') {
        const uid = String((m as Record<string, unknown>).user_id ?? '');
        if (uid) ids.add(uid);
      }
    }
  }
  return Array.from(ids);
}

/**
 * GET /api-v2/tier-scrims/host
 * Returns ONLY the scrim sessions assigned to the authenticated host.
 */
export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { data: scrims, error } = await supabaseAdmin
    .from('tier_scrims')
    .select('*, game:games(id, name, slug, icon_url)')
    .eq('host_user_id', auth.user.id)
    .order('scheduled_at', { ascending: false })
    .limit(60);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load assigned scrims', message: error.message },
      { status: 500 },
    );
  }

  const rows = (scrims ?? []) as Array<Record<string, unknown>>;
  const scrimIds = rows.map((r) => String(r.id));

  const [regsRes, repsRes] = await Promise.all([
    scrimIds.length > 0
      ? supabaseAdmin
          .from('tier_scrim_registrations')
          .select('scrim_id')
          .in('scrim_id', scrimIds)
          .eq('status', 'registered')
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
  const openReportCounts = new Map<string, number>();
  for (const rep of repsRes.data ?? []) {
    const sid = String(rep.scrim_id);
    openReportCounts.set(sid, (openReportCounts.get(sid) ?? 0) + 1);
  }

  const hydrated = rows.map((s) => {
    const sid = String(s.id);
    return {
      ...s,
      target_tier_name: tierLabel(Number(s.target_tier ?? 10)),
      registered_count: regCounts.get(sid) ?? 0,
      open_reports_count: openReportCounts.get(sid) ?? 0,
      is_host: true,
    };
  });

  return NextResponse.json({ ok: true, data: hydrated });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;
  const userId = auth.user.id;

  const body = await readJsonBody<Record<string, unknown>>(request);
  const action = String(body.action ?? '').trim();
  const scrimId = String(body.scrimId ?? '').trim();

  if (!scrimId) {
    return NextResponse.json({ error: 'scrimId is required.' }, { status: 400 });
  }

  const check = await requireAssignedHost(scrimId, userId);
  if (check.error || !check.scrim) return check.error!;
  const scrim = check.scrim;

  try {
    // ── Share / update Room ID, Password & instructions ──
    if (action === 'update_room') {
      const roomId = String(body.roomId ?? '').trim();
      const roomPassword = String(body.roomPassword ?? '').trim();
      const roomInstructions = String(body.instructions ?? '').trim();
      const shareToChat = body.shareToChat !== false;

      const { data: updated, error } = await supabaseAdmin
        .from('tier_scrims')
        .update({
          room_id: roomId || null,
          room_password: roomPassword || null,
          room_instructions: roomInstructions || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', scrimId)
        .select()
        .single();

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      let dmSentCount = 0;
      if (shareToChat && (roomId || roomPassword || roomInstructions)) {
        const text = `Room Credentials Shared\nID: ${roomId || '-'}\nPass: ${roomPassword || '-'}${roomInstructions ? `\n${roomInstructions}` : ''}`;
        await supabaseAdmin.from('tier_scrim_messages').insert({
          scrim_id: scrimId,
          sender_id: userId,
          sender_role: 'host',
          message_type: 'room_credentials',
          text,
          metadata: {
            room_id: roomId,
            room_password: roomPassword,
            instructions: roomInstructions,
          },
        });

        // Send @glenn DM + push notify registered participants (non-fatal)
        try {
          const memberIds = await getRegisteredMemberUserIds(scrimId);
          if (memberIds.length > 0) {
            const [dmResult] = await Promise.all([
              sendRoomCredentialsDmFromGlenn({
                recipientIds: memberIds,
                scrimTitle: String(scrim.title ?? 'Tier Scrim'),
                roomId,
                roomPassword,
                roomInstructions,
              }).catch((dmErr) => {
                console.error('[api-v2/tier-scrims/host] Room DM error:', dmErr);
                return 0;
              }),
              sendFcmToUsers(supabaseAdmin, memberIds, {
                title: `Room Ready · ${String(scrim.title ?? 'Tier Scrim')}`,
                body: `Room ID ${roomId} is live. Join before the match starts!`,
                data: {
                  screen: 'tier_scrim_detail',
                  notification_type: 'tier_scrim_room',
                  scrim_id: scrimId,
                },
                priority: 'high',
              }).catch(() => undefined),
            ]);
            dmSentCount = dmResult;
          }
        } catch {
          // Non-fatal
        }
      }

      return NextResponse.json({ ok: true, data: updated, dm_sent: dmSentCount });
    }

    // ── Share / update Rulebook ──
    if (action === 'update_rulebook') {
      const rulebookText = String(body.rulebookText ?? '').trim();
      const rulebookUrl = String(body.rulebookUrl ?? '').trim();
      const shareToChat = body.shareToChat === true;

      const { data: updated, error } = await supabaseAdmin
        .from('tier_scrims')
        .update({
          rulebook_text: rulebookText || null,
          rulebook_url: rulebookUrl || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', scrimId)
        .select()
        .single();

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      if (shareToChat && (rulebookText || rulebookUrl)) {
        await supabaseAdmin.from('tier_scrim_messages').insert({
          scrim_id: scrimId,
          sender_id: userId,
          sender_role: 'host',
          message_type: 'rulebook',
          text: rulebookText
            ? `Rulebook updated:\n${rulebookText.slice(0, 400)}`
            : `Rulebook link shared: ${rulebookUrl}`,
          metadata: { rulebook_url: rulebookUrl || null },
        });
      }

      return NextResponse.json({ ok: true, data: updated });
    }

    // ── Update status (upcoming <-> live) ──
    if (action === 'update_status') {
      if (scrim.finalized_at != null || scrim.status === 'completed') {
        return NextResponse.json(
          { error: 'Finalized scrims cannot be reopened.' },
          { status: 400 },
        );
      }
      const nextStatus = String(body.status ?? '').trim();
      if (nextStatus !== 'upcoming' && nextStatus !== 'live') {
        return NextResponse.json(
          { error: 'Hosts can only toggle between upcoming and live.' },
          { status: 400 },
        );
      }
      const { data: updated, error } = await supabaseAdmin
        .from('tier_scrims')
        .update({ status: nextStatus, updated_at: new Date().toISOString() })
        .eq('id', scrimId)
        .select()
        .single();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, data: updated });
    }

    // ── Submit / update individual match results (server-computed points) ──
    if (action === 'submit_match_results') {
      if (scrim.finalized_at != null || scrim.status === 'completed') {
        return NextResponse.json(
          { error: 'Cannot edit match results after final submission.' },
          { status: 409 },
        );
      }
      const matchNumber = Math.trunc(Number(body.matchNumber ?? 0));
      const maxMatches = Number(scrim.match_count ?? 6);
      if (matchNumber < 1 || matchNumber > maxMatches) {
        return NextResponse.json(
          { error: `matchNumber must be between 1 and ${maxMatches}.` },
          { status: 400 },
        );
      }

      const rawRows = Array.isArray(body.results) ? body.results : [];
      const isDismissed = body.dismissed === true || body.allowEmpty === true;
      const existingCfg =
        scrim.scoring_config && typeof scrim.scoring_config === 'object'
          ? { ...(scrim.scoring_config as Record<string, unknown>) }
          : {};
      const existingDismissed = new Set<number>(
        Array.isArray(existingCfg.dismissed_matches)
          ? existingCfg.dismissed_matches
              .map((n) => Number(n))
              .filter((n) => Number.isFinite(n) && n > 0)
          : [],
      );

      // Allow saving an empty/dismissed match without polluting standings rows.
      if (rawRows.length === 0) {
        if (!isDismissed) {
          return NextResponse.json(
            { error: 'At least one team result is required (or mark match dismissed).' },
            { status: 400 },
          );
        }
        await supabaseAdmin
          .from('tier_scrim_match_results')
          .delete()
          .eq('scrim_id', scrimId)
          .eq('match_number', matchNumber);

        existingDismissed.add(matchNumber);
        existingCfg.dismissed_matches = Array.from(existingDismissed).sort((a, b) => a - b);
        const { error: cfgErr } = await supabaseAdmin
          .from('tier_scrims')
          .update({
            scoring_config: existingCfg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', scrimId);
        if (cfgErr) {
          return NextResponse.json(
            { error: 'Failed to save dismissed match', message: cfgErr.message },
            { status: 500 },
          );
        }
        if (body.shareToChat === true) {
          await supabaseAdmin.from('tier_scrim_messages').insert({
            scrim_id: scrimId,
            sender_id: userId,
            sender_role: 'host',
            message_type: 'announcement',
            text: `Match ${matchNumber} was dismissed (no points recorded).`,
            metadata: { match_number: matchNumber, dismissed: true },
          });
        }
        return NextResponse.json({
          ok: true,
          dismissed: true,
          data: [],
        });
      }

      // Only accept teams actually registered for this scrim
      const { data: validRegs } = await supabaseAdmin
        .from('tier_scrim_registrations')
        .select('team_id, team_name_snapshot')
        .eq('scrim_id', scrimId)
        .eq('status', 'registered');
      const validTeamIds = new Set(
        (validRegs ?? []).map((r) => String(r.team_id)),
      );
      const teamNames = new Map<string, string>();
      for (const r of validRegs ?? []) {
        teamNames.set(String(r.team_id), String(r.team_name_snapshot));
      }

      const upserts = [];
      for (const raw of rawRows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const teamId = String(row.teamId ?? row.team_id ?? '').trim();
        if (!validTeamIds.has(teamId)) continue;
        const placement = Math.max(
          1,
          Math.min(32, Math.trunc(Number(row.placement ?? 1))),
        );
        const kills = Math.max(0, Math.trunc(Number(row.kills ?? 0)));
        const { placementPoints, totalPoints } = computeMatchPoints(
          placement,
          kills,
          scrim.scoring_config,
        );
        upserts.push({
          scrim_id: scrimId,
          match_number: matchNumber,
          team_id: teamId,
          placement,
          kills,
          placement_points: placementPoints,
          total_points: totalPoints,
          updated_by: userId,
          updated_at: new Date().toISOString(),
        });
      }

      if (upserts.length === 0) {
        return NextResponse.json(
          { error: 'No valid registered teams found in submitted results.' },
          { status: 400 },
        );
      }

      const { data: saved, error: upsErr } = await supabaseAdmin
        .from('tier_scrim_match_results')
        .upsert(upserts, { onConflict: 'scrim_id,match_number,team_id' })
        .select();

      if (upsErr) {
        return NextResponse.json(
          { error: 'Failed to save match results', message: upsErr.message },
          { status: 500 },
        );
      }

      // If this match was previously marked dismissed, clear it now that real results exist.
      if (existingDismissed.has(matchNumber)) {
        existingDismissed.delete(matchNumber);
        existingCfg.dismissed_matches = Array.from(existingDismissed).sort((a, b) => a - b);
        await supabaseAdmin
          .from('tier_scrims')
          .update({
            scoring_config: existingCfg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', scrimId);
      }

      if (body.shareToChat === true) {
        const sorted = [...upserts].sort(
          (a, b) => a.placement - b.placement || b.total_points - a.total_points,
        );
        const topSummary = sorted
          .slice(0, 5)
          .map(
            (r) =>
              `#${r.placement} ${teamNames.get(r.team_id) ?? 'Team'} — ${r.total_points} pts (${r.kills}K)`,
          )
          .join('\n');
        await supabaseAdmin.from('tier_scrim_messages').insert({
          scrim_id: scrimId,
          sender_id: userId,
          sender_role: 'host',
          message_type: 'match_result',
          text: `Match ${matchNumber} Results Posted\n${topSummary}`,
          metadata: { match_number: matchNumber },
        });
      }

      return NextResponse.json({ ok: true, data: saved ?? [] });
    }

    // ── Resolve / update a participant result report ──
    if (action === 'resolve_report') {
      const reportId = String(body.reportId ?? '').trim();
      const status = String(body.status ?? 'resolved').trim();
      const hostNote = String(body.hostNote ?? '').trim().slice(0, 600);
      if (
        !reportId ||
        !['reviewing', 'resolved', 'dismissed'].includes(status)
      ) {
        return NextResponse.json(
          { error: 'Valid reportId and status are required.' },
          { status: 400 },
        );
      }

      const { data: updated, error } = await supabaseAdmin
        .from('tier_scrim_result_reports')
        .update({
          status,
          host_note: hostNote || null,
          resolved_by: userId,
          resolved_at:
            status === 'resolved' || status === 'dismissed'
              ? new Date().toISOString()
              : null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', reportId)
        .eq('scrim_id', scrimId)
        .select()
        .single();

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, data: updated });
    }

    // ── Finalize session atomically & trigger automatic tier promotions ──
    if (action === 'finalize_scrim') {
      // Ensure every scheduled match in the session has results published before finalizing
      const requiredMatches = Math.max(1, Number(scrim.match_count ?? 1));
      const { data: postedRows } = await supabaseAdmin
        .from('tier_scrim_match_results')
        .select('match_number')
        .eq('scrim_id', scrimId);
      const publishedMatches = new Set(
        (postedRows ?? []).map((r) => Number(r.match_number)),
      );
      const finalizeCfg =
        scrim.scoring_config && typeof scrim.scoring_config === 'object'
          ? (scrim.scoring_config as Record<string, unknown>)
          : {};
      if (Array.isArray(finalizeCfg.dismissed_matches)) {
        for (const dm of finalizeCfg.dismissed_matches) {
          const n = Number(dm);
          if (Number.isFinite(n) && n >= 1 && n <= requiredMatches) {
            publishedMatches.add(n);
          }
        }
      }
      if (publishedMatches.size < requiredMatches) {
        return NextResponse.json(
          {
            error: `Publish results for all ${requiredMatches} matches before finalizing (${publishedMatches.size}/${requiredMatches} done).`,
          },
          { status: 400 },
        );
      }

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
        'finalize_tier_scrim',
        {
          p_scrim_id: scrimId,
          p_actor_id: userId,
        },
      );

      if (rpcErr) {
        const msg = rpcErr.message || 'Finalization failed';
        const statusCode =
          msg.includes('ALREADY_FINALIZED') || msg.includes('CANCELLED')
            ? 409
            : msg.includes('NO_MATCH_RESULTS') || msg.includes('NO_REGISTERED_TEAMS')
              ? 400
              : 500;
        return NextResponse.json({ error: msg }, { status: statusCode });
      }

      const resultObj = (rpcResult ?? {}) as {
        standings?: Array<Record<string, unknown>>;
        promoted_teams?: Array<Record<string, unknown>>;
      };
      const standings = resultObj.standings ?? [];
      const promotedTeams = resultObj.promoted_teams ?? [];

      // Award 50 gems to every player on the #1 team (idempotent & safe)
      const top1GemsAward = await ensureTop1GemsAwardedForScrim(scrimId);

      // Post official final standings message to isolated scrim chat
      const topLines = standings
        .slice(0, 5)
        .map((s) => {
          const rankNum = Number(s.overall_rank);
          const rewardBadge =
            rankNum === 1 ? ` · +${TIER_SCRIM_TOP1_GEMS} gems` : '';
          const badge = s.promoted
            ? ` (PROMOTED → Tier ${s.tier_after}!)`
            : rankNum <= 2
              ? ` (Streak ${s.streak_after}/2)`
              : '';
          return `#${s.overall_rank} ${s.team_name} — ${s.total_points} pts${rewardBadge}${badge}`;
        })
        .join('\n');

      await supabaseAdmin.from('tier_scrim_messages').insert({
        scrim_id: scrimId,
        sender_id: userId,
        sender_role: 'host',
        message_type: 'final_standings',
        text: `Final Standings Published\n${topLines}\n\n#1 Team wins +${TIER_SCRIM_TOP1_GEMS} gems per player!`,
        metadata: {
          promoted_count: promotedTeams.length,
          top1_reward_gems: TIER_SCRIM_TOP1_GEMS,
          top1_gems_awarded: top1GemsAward.complete,
        },
      });

      // Notify promoted teams' roster members immediately via FCM
      const promotedMemberIds = new Set<string>();
      for (const pt of promotedTeams) {
        try {
          const snap = Array.isArray(pt.roster_snapshot) ? pt.roster_snapshot : [];
          const memberIds = snap
            .map((m) => String((m as Record<string, unknown>).user_id ?? ''))
            .filter(Boolean);
          for (const mid of memberIds) promotedMemberIds.add(mid);
          if (memberIds.length > 0) {
            const tAfter = Number(pt.tier_after ?? 10);
            const tBefore = Number(pt.tier_before ?? 10);
            await sendFcmToUsers(supabaseAdmin, memberIds, {
              title: `Promoted to Tier ${tAfter} · ${tierLabel(tAfter)}!`,
              body: `${String(pt.team_name ?? 'Your team')} climbed from Tier ${tBefore} to Tier ${tAfter} after 2 consecutive Top 2 scrim finishes!`,
              data: {
                screen: 'tier_scrim_detail',
                notification_type: 'tier_scrim_promotion',
                scrim_id: scrimId,
                team_id: String(pt.team_id ?? ''),
                tier_before: String(tBefore),
                tier_after: String(tAfter),
              },
              priority: 'high',
            });
          }
        } catch {
          // Non-fatal
        }
      }

      // Notify all other registered participants that final results are live
      try {
        const allMemberIds = await getRegisteredMemberUserIds(scrimId);
        const remainingIds = allMemberIds.filter((id) => !promotedMemberIds.has(id));
        if (remainingIds.length > 0) {
          await sendFcmToUsers(supabaseAdmin, remainingIds, {
            title: `Final Results · ${String(scrim.title ?? 'Tier Scrim')}`,
            body: 'Final standings are published! Tap to check your team rank and streak.',
            data: {
              screen: 'tier_scrim_detail',
              notification_type: 'tier_scrim_finalized',
              scrim_id: scrimId,
            },
            priority: 'high',
          });
        }
      } catch {
        // Non-fatal
      }

      return NextResponse.json({
        ok: true,
        data: {
          ...resultObj,
          top1_gems_award: top1GemsAward,
        },
      });
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error('[api-v2/tier-scrims/host] POST error:', err);
    return NextResponse.json(
      {
        error: 'Host action failed',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}

import { supabaseAdmin } from '@/lib/supabase';

export const TIER_NAMES: Record<number, string> = {
  10: 'Beginner',
  9: 'Beginner+',
  8: 'Intermediate',
  7: 'Intermediate+',
  6: 'Advanced',
  5: 'Advanced+',
  4: 'Expert',
  3: 'Expert+',
  2: 'Elite',
  1: 'Glenn Champion',
};

export interface ScoringConfig {
  kill_point: number;
  placement: Record<string, number>;
}

export const DEFAULT_SCORING_CONFIG: ScoringConfig = {
  kill_point: 1,
  placement: {
    '1': 12,
    '2': 9,
    '3': 8,
    '4': 7,
    '5': 6,
    '6': 5,
    '7': 4,
    '8': 3,
    '9': 2,
    '10': 1,
  },
};

export function normalizeScoringConfig(raw: unknown): ScoringConfig {
  if (!raw || typeof raw !== 'object') return DEFAULT_SCORING_CONFIG;
  const obj = raw as Record<string, unknown>;
  const killPoint = Number.isFinite(Number(obj.kill_point))
    ? Math.max(0, Number(obj.kill_point))
    : 1;
  const placementObj =
    obj.placement && typeof obj.placement === 'object'
      ? (obj.placement as Record<string, unknown>)
      : DEFAULT_SCORING_CONFIG.placement;
  const placement: Record<string, number> = {};
  for (const [k, v] of Object.entries(placementObj)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) placement[String(k)] = Math.trunc(n);
  }
  return { kill_point: killPoint, placement };
}

export function computeMatchPoints(
  placement: number,
  kills: number,
  configRaw: unknown,
): { placementPoints: number; totalPoints: number } {
  const cfg = normalizeScoringConfig(configRaw);
  const placementPoints = cfg.placement[String(placement)] ?? 0;
  const killPoints = Math.max(0, Math.trunc(kills)) * cfg.kill_point;
  return {
    placementPoints,
    totalPoints: Math.round(placementPoints + killPoints),
  };
}

export function isTierEligible(
  teamTier: number,
  targetTier: number,
  allowAdjacent: boolean,
): boolean {
  const diff = Math.abs(teamTier - targetTier);
  return allowAdjacent ? diff <= 1 : diff === 0;
}

export function tierLabel(tier: number): string {
  return TIER_NAMES[tier] ?? `Tier ${tier}`;
}

export async function isTierScrimAdmin(userId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin
      .from('tier_scrim_admins')
      .select('user_id')
      .eq('user_id', userId)
      .maybeSingle();
    return !error && Boolean(data?.user_id);
  } catch {
    return false;
  }
}

export async function getUserPlayedGameIds(userId: string): Promise<string[]> {
  const ids = new Set<string>();
  const [profilesRes, userRes] = await Promise.all([
    supabaseAdmin
      .from('user_game_profiles')
      .select('game_id')
      .eq('user_id', userId),
    supabaseAdmin
      .from('sensitive_userdata')
      .select('primary_game_id')
      .eq('id', userId)
      .maybeSingle(),
  ]);

  if (!profilesRes.error) {
    for (const row of profilesRes.data ?? []) {
      const gid = row.game_id ? String(row.game_id) : '';
      if (gid) ids.add(gid);
    }
  }
  const primaryId = userRes.data?.primary_game_id
    ? String(userRes.data.primary_game_id)
    : '';
  if (primaryId) ids.add(primaryId);

  return Array.from(ids);
}

export interface HydratedTeamTier {
  team_id: string;
  game_id: string;
  game_name?: string;
  game_slug?: string;
  game_icon_url?: string | null;
  tier: number;
  tier_name: string;
  consecutive_top2_streak: number;
  scrims_played: number;
  top2_finishes: number;
  booyah_finishes: number;
  top3_finishes: number;
  total_points: number;
  total_kills: number;
  last_scrim_at?: string | null;
}

/**
 * Safely fetches per-game tier rows for a list of teams.
 * Returns an empty map cleanly if the tier_scrims SQL migration has not been run yet.
 */
export async function fetchTeamTiersMap(
  teamIds: string[],
): Promise<Map<string, HydratedTeamTier[]>> {
  const map = new Map<string, HydratedTeamTier[]>();
  const cleanIds = Array.from(new Set(teamIds.map((id) => id.trim()).filter(Boolean)));
  if (cleanIds.length === 0) return map;

  try {
    const { data, error } = await supabaseAdmin
      .from('team_game_tiers')
      .select(
        'team_id, game_id, tier, consecutive_top2_streak, scrims_played, top2_finishes, booyah_finishes, top3_finishes, total_points, total_kills, last_scrim_at, game:games(id, name, slug, icon_url)',
      )
      .in('team_id', cleanIds)
      .order('tier', { ascending: true });

    if (error || !data) return map;

    for (const raw of data as Array<Record<string, unknown>>) {
      const tid = String(raw.team_id ?? '');
      if (!tid) continue;
      const g = raw.game as Record<string, unknown> | null;
      const tier = Number(raw.tier ?? 10);
      const entry: HydratedTeamTier = {
        team_id: tid,
        game_id: String(raw.game_id ?? ''),
        game_name: g?.name ? String(g.name) : undefined,
        game_slug: g?.slug ? String(g.slug) : undefined,
        game_icon_url: g?.icon_url ? String(g.icon_url) : null,
        tier,
        tier_name: tierLabel(tier),
        consecutive_top2_streak: Number(raw.consecutive_top2_streak ?? 0),
        scrims_played: Number(raw.scrims_played ?? 0),
        top2_finishes: Number(raw.top2_finishes ?? 0),
        booyah_finishes: Number(raw.booyah_finishes ?? 0),
        top3_finishes: Number(raw.top3_finishes ?? 0),
        total_points: Number(raw.total_points ?? 0),
        total_kills: Number(raw.total_kills ?? 0),
        last_scrim_at: raw.last_scrim_at ? String(raw.last_scrim_at) : null,
      };
      const list = map.get(tid) ?? [];
      list.push(entry);
      map.set(tid, list);
    }
  } catch {
    // Gracefully degrade before migration runs.
  }

  return map;
}

export async function getUserTeamIds(userId: string): Promise<string[]> {
  const [{ data: memberRows }, { data: ledRows }] = await Promise.all([
    supabaseAdmin
      .from('finder_team_members')
      .select('team_id')
      .eq('user_id', userId),
    supabaseAdmin.from('finder_teams').select('id').eq('leader_id', userId),
  ]);
  const ids = new Set<string>();
  for (const m of memberRows ?? []) {
    if (m.team_id) ids.add(String(m.team_id));
  }
  for (const t of ledRows ?? []) {
    if (t.id) ids.add(String(t.id));
  }
  return Array.from(ids);
}

export const TIER_SCRIM_TOP1_GEMS = 50;

const inFlightTop1Awards = new Set<string>();

export interface Top1GemsAwardResult {
  rewardGems: number;
  teamId: string | null;
  teamName: string | null;
  eligibleUserIds: string[];
  awardedNowUserIds: string[];
  alreadyAwardedUserIds: string[];
  failedUserIds: string[];
  complete: boolean;
  awardedAt: string | null;
}

/**
 * Checks whether the #1 team of a finalized Tier Scrim has received the
 * 50-gem Top 1 win reward per roster member. Awards any missing payouts once,
 * guarded against double-crediting across triggers, RPCs, retries, and races.
 */
export async function ensureTop1GemsAwardedForScrim(
  scrimId: string,
): Promise<Top1GemsAwardResult> {
  const empty: Top1GemsAwardResult = {
    rewardGems: TIER_SCRIM_TOP1_GEMS,
    teamId: null,
    teamName: null,
    eligibleUserIds: [],
    awardedNowUserIds: [],
    alreadyAwardedUserIds: [],
    failedUserIds: [],
    complete: false,
    awardedAt: null,
  };

  if (!scrimId || inFlightTop1Awards.has(scrimId)) {
    return empty;
  }

  inFlightTop1Awards.add(scrimId);
  try {
    const { data: scrim } = await supabaseAdmin
      .from('tier_scrims')
      .select('id, title, status, finalized_at, scoring_config')
      .eq('id', scrimId)
      .maybeSingle();

    if (!scrim) return empty;
    const isFinalized =
      scrim.finalized_at != null ||
      String(scrim.status ?? '').toLowerCase() === 'completed';
    if (!isFinalized) return empty;

    const scoringCfg: Record<string, unknown> =
      scrim.scoring_config && typeof scrim.scoring_config === 'object'
        ? { ...(scrim.scoring_config as Record<string, unknown>) }
        : {};

    const prevAwardedIds = new Set<string>(
      Array.isArray(scoringCfg.top1_gems_awarded_user_ids)
        ? scoringCfg.top1_gems_awarded_user_ids
            .map((x) => String(x ?? '').trim())
            .filter(Boolean)
        : [],
    );

    if (scoringCfg.top1_gems_awarded_complete === true) {
      const list = Array.from(prevAwardedIds);
      return {
        rewardGems: TIER_SCRIM_TOP1_GEMS,
        teamId: scoringCfg.top1_gems_awarded_team_id
          ? String(scoringCfg.top1_gems_awarded_team_id)
          : null,
        teamName: scoringCfg.top1_gems_awarded_team_name
          ? String(scoringCfg.top1_gems_awarded_team_name)
          : null,
        eligibleUserIds: list,
        awardedNowUserIds: [],
        alreadyAwardedUserIds: list,
        failedUserIds: [],
        complete: true,
        awardedAt: scoringCfg.top1_gems_awarded_at
          ? String(scoringCfg.top1_gems_awarded_at)
          : null,
      };
    }

    // Find authoritative #1 ranked team from final standings
    const { data: topRows } = await supabaseAdmin
      .from('tier_scrim_final_standings')
      .select('team_id, overall_rank')
      .eq('scrim_id', scrimId)
      .order('overall_rank', { ascending: true })
      .limit(1);

    const topRow = topRows?.[0];
    if (!topRow?.team_id) return empty;
    const topTeamId = String(topRow.team_id);

    const { data: topReg } = await supabaseAdmin
      .from('tier_scrim_registrations')
      .select('team_id, team_name_snapshot, roster_snapshot')
      .eq('scrim_id', scrimId)
      .eq('team_id', topTeamId)
      .maybeSingle();

    const teamName = topReg?.team_name_snapshot
      ? String(topReg.team_name_snapshot)
      : 'Winner';

    const memberIds = new Set<string>();
    const snap = Array.isArray(topReg?.roster_snapshot)
      ? topReg!.roster_snapshot
      : [];
    for (const raw of snap) {
      if (raw && typeof raw === 'object') {
        const uid = String((raw as Record<string, unknown>).user_id ?? '').trim();
        if (uid) memberIds.add(uid);
      }
    }

    // Fallback to live roster if snapshot was unexpectedly empty
    if (memberIds.size === 0) {
      const [{ data: teamInfo }, { data: members }] = await Promise.all([
        supabaseAdmin
          .from('finder_teams')
          .select('leader_id')
          .eq('id', topTeamId)
          .maybeSingle(),
        supabaseAdmin
          .from('finder_team_members')
          .select('user_id')
          .eq('team_id', topTeamId),
      ]);
      if (teamInfo?.leader_id) memberIds.add(String(teamInfo.leader_id));
      for (const m of members ?? []) {
        if (m.user_id) memberIds.add(String(m.user_id));
      }
    }

    const eligibleUserIds = Array.from(memberIds);
    if (eligibleUserIds.length === 0) return empty;

    const rewardKey = `tier_scrim_top1_${scrimId}`;
    const awardedNowUserIds: string[] = [];
    const alreadyAwardedUserIds: string[] = [];
    const failedUserIds: string[] = [];

    for (const uid of eligibleUserIds) {
      if (prevAwardedIds.has(uid)) {
        alreadyAwardedUserIds.push(uid);
        continue;
      }

      try {
        // Check existing wallet & prior claim/transaction records
        const [walletRes, existingClaimRes] = await Promise.all([
          supabaseAdmin
            .from('wallets')
            .select('id, balance')
            .eq('user_id', uid)
            .maybeSingle(),
          supabaseAdmin
            .from('user_task_reward_claims')
            .select('id')
            .eq('user_id', uid)
            .eq('task_key', rewardKey)
            .maybeSingle(),
        ]);

        if (existingClaimRes.data?.id) {
          prevAwardedIds.add(uid);
          alreadyAwardedUserIds.push(uid);
          continue;
        }

        const beforeBalance = Number(walletRes.data?.balance ?? 0);
        let walletId = walletRes.data?.id ? String(walletRes.data.id) : null;

        // Check transactions table as secondary idempotency guard
        const { data: existingTx } = await supabaseAdmin
          .from('transactions')
          .select('id')
          .eq('user_id', uid)
          .contains('metadata', { reward_key: rewardKey })
          .limit(1);

        if (existingTx && existingTx.length > 0) {
          prevAwardedIds.add(uid);
          alreadyAwardedUserIds.push(uid);
          continue;
        }

        // Attempt atomic unique claim insert first (matches earn-tasks/claim pattern)
        let claimInserted = false;
        const { error: claimErr } = await supabaseAdmin
          .from('user_task_reward_claims')
          .insert({
            user_id: uid,
            task_key: rewardKey,
            reward_amount: TIER_SCRIM_TOP1_GEMS,
            source_table: 'tier_scrims',
          });

        if (claimErr?.code === '23505') {
          prevAwardedIds.add(uid);
          alreadyAwardedUserIds.push(uid);
          continue;
        }
        if (!claimErr) {
          claimInserted = true;
        }

        // Guard against double-crediting when a DB trigger on user_task_reward_claims credits balance
        let credited = false;
        if (claimInserted) {
          const { data: afterWallet } = await supabaseAdmin
            .from('wallets')
            .select('id, balance')
            .eq('user_id', uid)
            .maybeSingle();
          if (afterWallet?.id) walletId = String(afterWallet.id);
          if (
            afterWallet !== null &&
            Number(afterWallet.balance ?? 0) > beforeBalance
          ) {
            credited = true;
          }
        }

        if (!credited) {
          const { error: rpcErr } = await supabaseAdmin.rpc(
            'credit_task_reward',
            {
              p_user_id: uid,
              p_reward: TIER_SCRIM_TOP1_GEMS,
            },
          );
          if (!rpcErr) {
            credited = true;
          } else {
            const newBalance = beforeBalance + TIER_SCRIM_TOP1_GEMS;
            if (walletRes.data) {
              const { error: updErr } = await supabaseAdmin
                .from('wallets')
                .update({ balance: newBalance })
                .eq('user_id', uid);
              credited = !updErr;
            } else {
              const { data: insWallet, error: insErr } = await supabaseAdmin
                .from('wallets')
                .insert({ user_id: uid, balance: newBalance })
                .select('id')
                .maybeSingle();
              if (insWallet?.id) walletId = String(insWallet.id);
              credited = !insErr;
            }
          }
        }

        if (!credited) {
          failedUserIds.push(uid);
          continue;
        }

        // Best-effort transaction log for wallet history visibility
        if (walletId) {
          try {
            await supabaseAdmin.from('transactions').insert({
              user_id: uid,
              wallet_id: walletId,
              amount: TIER_SCRIM_TOP1_GEMS,
              transaction_type: 'TOURNAMENT_WIN',
              old_balance: beforeBalance,
              new_balance: beforeBalance + TIER_SCRIM_TOP1_GEMS,
              description: `Tier Scrim #1 Win Reward — ${String(scrim.title ?? 'Tier Scrim')}`,
              metadata: {
                reward_key: rewardKey,
                scrim_id: scrimId,
                team_id: topTeamId,
                team_name: teamName,
                rank: 1,
                source: 'tier_scrim_top1_gems',
              },
            });
          } catch {
            // Non-fatal if DB trigger already logged or schema differs
          }
        }

        prevAwardedIds.add(uid);
        awardedNowUserIds.push(uid);
      } catch (memberErr) {
        console.error('[tier-scrims] Top1 gem payout failed for user:', uid, memberErr);
        failedUserIds.push(uid);
      }
    }

    const complete = failedUserIds.length === 0;
    const awardedAt =
      (scoringCfg.top1_gems_awarded_at
        ? String(scoringCfg.top1_gems_awarded_at)
        : null) ?? new Date().toISOString();

    scoringCfg.top1_gems_awarded_user_ids = Array.from(prevAwardedIds);
    scoringCfg.top1_gems_awarded_team_id = topTeamId;
    scoringCfg.top1_gems_awarded_team_name = teamName;
    scoringCfg.top1_gems_awarded_at = awardedAt;
    scoringCfg.top1_gems_awarded_complete = complete;

    await supabaseAdmin
      .from('tier_scrims')
      .update({
        scoring_config: scoringCfg,
        updated_at: new Date().toISOString(),
      })
      .eq('id', scrimId);

    return {
      rewardGems: TIER_SCRIM_TOP1_GEMS,
      teamId: topTeamId,
      teamName,
      eligibleUserIds,
      awardedNowUserIds,
      alreadyAwardedUserIds,
      failedUserIds,
      complete,
      awardedAt,
    };
  } catch (err) {
    console.error('[tier-scrims] ensureTop1GemsAwardedForScrim failed:', err);
    return empty;
  } finally {
    inFlightTop1Awards.delete(scrimId);
  }
}

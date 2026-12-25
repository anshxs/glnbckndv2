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

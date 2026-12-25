'use client';

import React, { useCallback, useEffect, useState } from 'react';

interface GameRow {
  id: string;
  name: string;
  slug: string;
  icon_url?: string | null;
}

interface HostUser {
  id: string;
  name: string;
  username: string;
}

interface ScrimRow {
  id: string;
  title: string;
  game_id: string;
  target_tier: number;
  target_tier_name: string;
  allow_adjacent_tiers: boolean;
  scheduled_at: string;
  registration_open: boolean;
  max_teams: number;
  match_count: number;
  registered_count: number;
  open_reports_count: number;
  status: string;
  host_user_id?: string | null;
  host?: HostUser | null;
  game?: GameRow | null;
}

interface AuditRow {
  id: string;
  team_id: string;
  overall_rank: number;
  tier_before: number;
  tier_after: number;
  streak_before: number;
  streak_after: number;
  promoted: boolean;
  created_at: string;
}

const TIER_LABELS: Record<number, string> = {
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

export default function TierScrimsAdminPage() {
  const [secret, setSecret] = useState('');
  const [authed, setAuthed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [scrims, setScrims] = useState<ScrimRow[]>([]);
  const [games, setGames] = useState<GameRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);

  // Create form
  const [gameId, setGameId] = useState('');
  const [title, setTitle] = useState('');
  const [targetTier, setTargetTier] = useState(10);
  const [allowAdjacent, setAllowAdjacent] = useState(false);
  const [scheduledAt, setScheduledAt] = useState('');
  const [maxTeams, setMaxTeams] = useState(12);
  const [matchCount, setMatchCount] = useState(6);
  const [rulebookText, setRulebookText] = useState('');
  const [rulebookUrl, setRulebookUrl] = useState('');
  const [hostQuery, setHostQuery] = useState('');
  const [hostResults, setHostResults] = useState<HostUser[]>([]);
  const [selectedHost, setSelectedHost] = useState<HostUser | null>(null);

  const loadOverview = useCallback(async (adminSecret: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api-v2/tier-scrims/admin', {
        headers: { 'x-admin-secret': adminSecret },
        cache: 'no-store',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Unauthorized');
      setScrims(json.data.scrims ?? []);
      setGames(json.data.games ?? []);
      setAudit(json.data.audit ?? []);
      if (!gameId && json.data.games?.length > 0) {
        setGameId(json.data.games[0].id);
      }
      setAuthed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to authenticate');
      setAuthed(false);
    } finally {
      setLoading(false);
    }
  }, [gameId]);

  useEffect(() => {
    const saved = window.sessionStorage.getItem('glenn_tier_admin_secret');
    if (saved) {
      setSecret(saved);
      void loadOverview(saved);
    }
  }, [loadOverview]);

  const handleLogin = (e: React.FormEvent) => {
    e.preventDefault();
    window.sessionStorage.setItem('glenn_tier_admin_secret', secret);
    void loadOverview(secret);
  };

  const searchHosts = async (q: string) => {
    setHostQuery(q);
    if (q.trim().length < 2) {
      setHostResults([]);
      return;
    }
    const res = await fetch(
      `/api-v2/tier-scrims/admin?mode=search_users&q=${encodeURIComponent(q)}`,
      { headers: { 'x-admin-secret': secret } },
    );
    const json = await res.json();
    if (res.ok) setHostResults(json.data ?? []);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice('');
    setError('');
    try {
      const res = await fetch('/api-v2/tier-scrims/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-secret': secret,
        },
        body: JSON.stringify({
          gameId,
          title,
          targetTier,
          allowAdjacentTiers: allowAdjacent,
          scheduledAt: new Date(scheduledAt).toISOString(),
          maxTeams,
          matchCount,
          hostUserId: selectedHost?.id ?? null,
          rulebookText: rulebookText || null,
          rulebookUrl: rulebookUrl || null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not create scrim');
      setTitle('');
      setRulebookText('');
      setRulebookUrl('');
      setSelectedHost(null);
      setHostQuery('');
      setHostResults([]);
      setNotice('Scheduled Glenn Tier Scrim created!');
      await loadOverview(secret);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create failed');
    }
  };

  const toggleRegistration = async (scrim: ScrimRow) => {
    await fetch('/api-v2/tier-scrims/admin', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': secret,
      },
      body: JSON.stringify({
        scrimId: scrim.id,
        registrationOpen: !scrim.registration_open,
      }),
    });
    await loadOverview(secret);
  };

  const cancelScrim = async (scrim: ScrimRow) => {
    await fetch('/api-v2/tier-scrims/admin', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': secret,
      },
      body: JSON.stringify({ scrimId: scrim.id, status: 'cancelled' }),
    });
    await loadOverview(secret);
  };

  if (!authed) {
    return (
      <main className="min-h-screen bg-black text-white flex items-center justify-center p-6">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm bg-[#111113] border border-zinc-800 rounded-2xl p-6 space-y-4"
        >
          <div>
            <p className="text-[11px] uppercase tracking-widest text-zinc-500 font-bold">
              Glenn Esports Admin
            </p>
            <h1 className="text-xl font-extrabold mt-1">Tier Scrims Console</h1>
          </div>
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="Admin Secret Key"
            className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-3 text-sm outline-none focus:border-white"
            required
          />
          {error && <p className="text-xs text-red-400">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full bg-white text-black font-bold rounded-full py-3 text-sm disabled:opacity-60"
          >
            {loading ? 'Checking...' : 'Enter Dashboard'}
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-black text-white px-6 py-8 max-w-6xl mx-auto space-y-8">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-900 pb-5">
        <div>
          <p className="text-[11px] uppercase tracking-widest text-zinc-500 font-bold">
            Free Practice · Skill-Based Matchmaking
          </p>
          <h1 className="text-2xl font-black tracking-tight mt-1">
            Glenn Tier Scrims Admin
          </h1>
        </div>
        <button
          onClick={() => loadOverview(secret)}
          className="bg-zinc-900 border border-zinc-800 hover:border-zinc-600 rounded-full px-4 py-2 text-xs font-bold"
        >
          Refresh
        </button>
      </header>

      {error && (
        <div className="bg-red-950/50 border border-red-900 text-red-200 text-sm px-4 py-3 rounded-xl">
          {error}
        </div>
      )}
      {notice && (
        <div className="bg-emerald-950/50 border border-emerald-900 text-emerald-200 text-sm px-4 py-3 rounded-xl">
          {notice}
        </div>
      )}

      {/* Create Scrim Form */}
      <section className="bg-[#111113] border border-zinc-800 rounded-2xl p-6">
        <h2 className="text-base font-extrabold mb-4">Schedule New Tier Scrim</h2>
        <form onSubmit={handleCreate} className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <select
            value={gameId}
            onChange={(e) => setGameId(e.target.value)}
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
            required
          >
            {games.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>

          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Scrim Title (e.g. FF Tier 10 Evening Practice)"
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm md:col-span-2"
            required
          />

          <select
            value={targetTier}
            onChange={(e) => setTargetTier(Number(e.target.value))}
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
          >
            {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((t) => (
              <option key={t} value={t}>
                Tier {t} — {TIER_LABELS[t]}
              </option>
            ))}
          </select>

          <input
            type="datetime-local"
            value={scheduledAt}
            onChange={(e) => setScheduledAt(e.target.value)}
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
            required
          />

          <div className="grid grid-cols-2 gap-3">
            <input
              type="number"
              min={2}
              max={32}
              value={maxTeams}
              onChange={(e) => setMaxTeams(Number(e.target.value))}
              placeholder="Max Teams"
              className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
            />
            <input
              type="number"
              min={1}
              max={12}
              value={matchCount}
              onChange={(e) => setMatchCount(Number(e.target.value))}
              placeholder="Matches"
              className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
            />
          </div>

          <div className="md:col-span-2 space-y-2">
            <input
              value={hostQuery}
              onChange={(e) => void searchHosts(e.target.value)}
              placeholder={
                selectedHost
                  ? `Host: ${selectedHost.name} (@${selectedHost.username})`
                  : 'Search & assign Host (by name or username)'
              }
              className="w-full bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
            />
            {hostResults.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {hostResults.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => {
                      setSelectedHost(u);
                      setHostResults([]);
                      setHostQuery(`${u.name} (@${u.username})`);
                    }}
                    className="text-xs bg-zinc-800 hover:bg-white hover:text-black px-3 py-1.5 rounded-full font-semibold"
                  >
                    {u.name} (@{u.username})
                  </button>
                ))}
              </div>
            )}
          </div>

          <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={allowAdjacent}
              onChange={(e) => setAllowAdjacent(e.target.checked)}
            />
            Allow ±1 adjacent tier fallback
          </label>

          <textarea
            value={rulebookText}
            onChange={(e) => setRulebookText(e.target.value)}
            placeholder="Game-specific rulebook text (optional)"
            rows={2}
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm md:col-span-2"
          />

          <input
            value={rulebookUrl}
            onChange={(e) => setRulebookUrl(e.target.value)}
            placeholder="Rulebook PDF/URL (optional)"
            className="bg-zinc-900 border border-zinc-800 rounded-xl px-3 py-2.5 text-sm"
          />

          <div className="md:col-span-3">
            <button
              type="submit"
              className="bg-white text-black font-extrabold text-sm rounded-full px-6 py-2.5"
            >
              Schedule Scrim
            </button>
          </div>
        </form>
      </section>

      {/* Scheduled Scrims List */}
      <section className="space-y-3">
        <h2 className="text-base font-extrabold">
          Scheduled Sessions ({scrims.length})
        </h2>
        <div className="grid gap-3">
          {scrims.map((s) => (
            <div
              key={s.id}
              className="bg-[#111113] border border-zinc-800 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] font-extrabold bg-zinc-800 px-2.5 py-0.5 rounded-full">
                    T{s.target_tier} · {s.target_tier_name}
                  </span>
                  <span className="text-[11px] text-zinc-400 font-semibold">
                    {s.game?.name ?? 'Game'}
                  </span>
                  <span className="text-[11px] uppercase tracking-wider text-zinc-500 font-bold">
                    {s.status}
                  </span>
                  {s.open_reports_count > 0 && (
                    <span className="text-[11px] bg-red-600/20 text-red-400 px-2 py-0.5 rounded-full font-bold">
                      {s.open_reports_count} open report(s)
                    </span>
                  )}
                </div>
                <p className="font-bold text-sm">{s.title}</p>
                <p className="text-xs text-zinc-400">
                  {new Date(s.scheduled_at).toLocaleString()} ·{' '}
                  {s.registered_count}/{s.max_teams} teams · {s.match_count}{' '}
                  matches · Host:{' '}
                  {s.host ? `${s.host.name} (@${s.host.username})` : 'Unassigned'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {s.status !== 'completed' && s.status !== 'cancelled' && (
                  <>
                    <button
                      onClick={() => void toggleRegistration(s)}
                      className="text-xs font-bold bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 rounded-full"
                    >
                      {s.registration_open ? 'Close Reg' : 'Open Reg'}
                    </button>
                    <button
                      onClick={() => void cancelScrim(s)}
                      className="text-xs font-bold bg-red-950/60 text-red-400 hover:bg-red-900/60 px-3 py-1.5 rounded-full"
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Audit Trail */}
      <section className="space-y-3">
        <h2 className="text-base font-extrabold">
          Recent Tier Change Audit ({audit.length})
        </h2>
        <div className="bg-[#111113] border border-zinc-800 rounded-2xl overflow-hidden">
          {audit.length === 0 ? (
            <p className="text-xs text-zinc-500 p-4">No finalized scrims yet.</p>
          ) : (
            <div className="divide-y divide-zinc-900">
              {audit.slice(0, 20).map((a) => (
                <div
                  key={a.id}
                  className="px-4 py-2.5 flex items-center justify-between text-xs"
                >
                  <span className="text-zinc-300 font-mono">
                    Rank #{a.overall_rank} · Team {a.team_id.slice(0, 8)}
                  </span>
                  <span className={a.promoted ? 'text-emerald-400 font-bold' : 'text-zinc-400'}>
                    T{a.tier_before} → T{a.tier_after} (streak {a.streak_before}→
                    {a.streak_after}) {a.promoted ? 'PROMOTED' : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import {
  jsonSuccess,
  jsonError,
  jsonUnauthorized,
  jsonForbidden,
  jsonNotFound,
} from '@/lib/api-response';

const DEFAULT_PLACEMENT_POINTS: Record<number, number> = {
  1: 12,
  2: 9,
  3: 8,
  4: 7,
  5: 6,
  6: 5,
  7: 4,
  8: 3,
  9: 2,
  10: 1,
};

interface OcrImageInput {
  base64: string;
  mimeType?: string;
}

interface RosterMemberInput {
  name?: string;
  ffname?: string;
  username?: string;
}

interface RosterTeamInput {
  entry_id: string;
  slot_number?: number;
  team_name: string;
  members?: RosterMemberInput[];
}

/**
 * POST /api/host/ocr-match
 * Uses Gemini Vision to extract per-match ranks and player kills from one or more
 * match scoreboard screenshots, matching against the group's known teams & rosters.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required');
  }

  try {
    const body = await req.json();
    const groupId = String(body?.group_id || '').trim();
    const images: OcrImageInput[] = Array.isArray(body?.images) ? body.images : [];
    const teams: RosterTeamInput[] = Array.isArray(body?.teams) ? body.teams : [];

    if (!groupId || images.length === 0 || teams.length === 0) {
      return jsonError(
        'group_id, images, and teams are required',
        400,
      );
    }

    const { data: host } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, is_active')
      .eq('user_id', authUser.id)
      .eq('is_active', true)
      .maybeSingle();

    if (!host) {
      return jsonForbidden('Active tournament host registration required');
    }

    const { data: group } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, host_id')
      .eq('id', groupId)
      .maybeSingle();

    if (!group) {
      return jsonNotFound('Tournament group not found');
    }

    if (
      group.host_id !== host.id &&
      group.host_id !== host.user_id &&
      group.host_id !== authUser.id
    ) {
      return jsonForbidden('You are not assigned as the host of this match group');
    }

    const apiKey =
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();

    if (!apiKey) {
      return jsonError(
        'AI OCR is not configured on the server (missing GEMINI_API_KEY)',
        503,
      );
    }

    const rosterSummary = teams.map((t) => ({
      entry_id: t.entry_id,
      slot_number: t.slot_number ?? null,
      team_name: t.team_name,
      players: (t.members ?? [])
        .map((m) => m.ffname || m.name || m.username || '')
        .filter(Boolean),
    }));

    const prompt = `You are an esports tournament scoreboard OCR parser (Free Fire / BGMI / mobile battle royale).
We ALREADY know the exact teams, slots, and player names in this lobby:
${JSON.stringify(rosterSummary, null, 2)}

The user uploaded ${images.length} match scoreboard screenshot(s) (each image may be a separate match, or multiple pages of match scoreboards).
For each match shown in the screenshots:
1. Read each team/player row's Rank (#1, #2, etc.) and Kills.
2. Match each row to the closest team in the known roster using team_name, slot_number, or player IGNs/names.
3. Extract player-level kills whenever visible and map them to the team's players. If only team kills are visible, set players to [].
4. Return ONLY valid JSON matching this exact schema:
{
  "matches": [
    {
      "match_index": 1,
      "teams": [
        {
          "entry_id": "<exact entry_id from roster>",
          "rank": 1,
          "kills": 8,
          "players": [
            { "name": "<player name>", "kills": 3 }
          ]
        }
      ]
    }
  ]
}`;

    const parts: any[] = [{ text: prompt }];
    for (const img of images.slice(0, 8)) {
      if (!img?.base64) continue;
      parts.push({
        inline_data: {
          mime_type: img.mimeType || 'image/jpeg',
          data: img.base64,
        },
      });
    }

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        }),
      },
    );

    if (!geminiRes.ok) {
      const errText = await geminiRes.text();
      console.error('[Host OCR Gemini Error]:', errText);
      return jsonError('AI OCR request failed', 502);
    }

    const geminiJson = await geminiRes.json();
    const rawText =
      geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';

    let parsed: { matches?: any[] } = {};
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const cleaned = rawText
        .replace(/^```json\s*/i, '')
        .replace(/```$/i, '')
        .trim();
      parsed = JSON.parse(cleaned || '{}');
    }

    const matches = Array.isArray(parsed.matches) ? parsed.matches : [];
    const validEntryIds = new Set(teams.map((t) => t.entry_id));

    // Aggregate kills, placement points, and player kills across all scanned matches
    const aggMap = new Map<
      string,
      {
        entry_id: string;
        kills: number;
        placement_points: number;
        matches_played: number;
        best_rank: number;
        players: Map<string, number>;
      }
    >();

    for (const m of matches) {
      const mTeams = Array.isArray(m?.teams) ? m.teams : [];
      for (const t of mTeams) {
        const entryId = String(t?.entry_id || '');
        if (!validEntryIds.has(entryId)) continue;
        const rank = Math.max(1, Number(t?.rank) || 12);
        const kills = Math.max(0, Number(t?.kills) || 0);
        const placePts = DEFAULT_PLACEMENT_POINTS[rank] ?? 0;

        let cur = aggMap.get(entryId);
        if (!cur) {
          cur = {
            entry_id: entryId,
            kills: 0,
            placement_points: 0,
            matches_played: 0,
            best_rank: rank,
            players: new Map<string, number>(),
          };
          aggMap.set(entryId, cur);
        }

        cur.kills += kills;
        cur.placement_points += placePts;
        cur.matches_played += 1;
        if (rank < cur.best_rank) cur.best_rank = rank;

        const mPlayers = Array.isArray(t?.players) ? t.players : [];
        for (const p of mPlayers) {
          const pName = String(p?.name || '').trim();
          if (!pName) continue;
          const pKills = Math.max(0, Number(p?.kills) || 0);
          cur.players.set(pName, (cur.players.get(pName) || 0) + pKills);
        }
      }
    }

    const aggregated = Array.from(aggMap.values())
      .map((item) => ({
        entry_id: item.entry_id,
        kills: item.kills,
        placement_points: item.placement_points,
        total_points: item.placement_points + item.kills,
        matches_played: item.matches_played,
        best_rank: item.best_rank,
        players: Array.from(item.players.entries()).map(([name, kills]) => ({
          name,
          kills,
        })),
      }))
      .sort((a, b) => {
        if (b.total_points !== a.total_points) {
          return b.total_points - a.total_points;
        }
        return b.kills - a.kills;
      })
      .map((item, idx) => ({
        ...item,
        rank: idx + 1,
      }));

    return jsonSuccess({
      matches_count: matches.length,
      matches,
      aggregated,
    });
  } catch (err: any) {
    console.error('[Host OCR Exception]:', err);
    return jsonError('Failed to process match screenshots', 500, err?.message);
  }
}

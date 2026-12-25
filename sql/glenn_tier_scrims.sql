-- =============================================================================
-- Glenn Tier Scrims — Free Practice-Only Multi-Match Team-Based Tier System
-- Run in Supabase SQL Editor. Idempotent & backwards-compatible.
-- Does NOT modify existing tournaments, regular scrims, or finder_teams rows.
-- =============================================================================

-- 1. Admin authorization table (separate from host assignments)
create table if not exists public.tier_scrim_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default timezone('utc'::text, now())
);

-- 2. Independent Team x Game Tier Progression
-- Core principle: One team, one game, one independent tier progression.
create table if not exists public.team_game_tiers (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.finder_teams (id) on delete cascade,
  game_id uuid not null references public.games (id) on delete cascade,
  tier smallint not null default 10 check (tier between 1 and 10),
  consecutive_top2_streak smallint not null default 0 check (consecutive_top2_streak between 0 and 2),
  scrims_played integer not null default 0 check (scrims_played >= 0),
  top2_finishes integer not null default 0 check (top2_finishes >= 0),
  booyah_finishes integer not null default 0 check (booyah_finishes >= 0),
  top3_finishes integer not null default 0 check (top3_finishes >= 0),
  total_points integer not null default 0,
  total_kills integer not null default 0 check (total_kills >= 0),
  last_scrim_at timestamptz null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now()),
  constraint team_game_tiers_unique unique (team_id, game_id)
);

create index if not exists idx_team_game_tiers_team on public.team_game_tiers (team_id);
create index if not exists idx_team_game_tiers_game_tier on public.team_game_tiers (game_id, tier);

-- 3. Scheduled Multi-Match Glenn Tier Scrim Sessions (Admin-created, Host-managed)
create table if not exists public.tier_scrims (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games (id) on delete restrict,
  title text not null,
  description text null,
  target_tier smallint not null default 10 check (target_tier between 1 and 10),
  allow_adjacent_tiers boolean not null default false,
  matchmaking_timeout_minutes integer not null default 15 check (matchmaking_timeout_minutes >= 0),
  scheduled_at timestamptz not null,
  registration_open boolean not null default true,
  registration_closes_at timestamptz null,
  max_teams integer not null default 12 check (max_teams between 2 and 32),
  match_count integer not null default 6 check (match_count between 1 and 12),
  host_user_id uuid null references auth.users (id) on delete set null,
  status text not null default 'upcoming' check (status in ('upcoming', 'live', 'completed', 'cancelled')),
  room_id text null,
  room_password text null,
  room_instructions text null,
  rulebook_text text null,
  rulebook_url text null,
  scoring_config jsonb not null default '{"kill_point":1,"placement":{"1":12,"2":9,"3":8,"4":7,"5":6,"6":5,"7":4,"8":3,"9":2,"10":1}}'::jsonb,
  finalized_at timestamptz null,
  finalized_by uuid null references auth.users (id) on delete set null,
  created_by uuid null references auth.users (id) on delete set null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_tier_scrims_game_status_sched on public.tier_scrims (game_id, status, scheduled_at asc);
create index if not exists idx_tier_scrims_host on public.tier_scrims (host_user_id, scheduled_at desc);
create index if not exists idx_tier_scrims_tier on public.tier_scrims (game_id, target_tier, status);

-- 4. Team Registrations (locks team identity & roster snapshot at join time)
create table if not exists public.tier_scrim_registrations (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  team_id uuid not null references public.finder_teams (id) on delete cascade,
  registered_by uuid not null references auth.users (id) on delete cascade,
  team_name_snapshot text not null,
  team_icon_snapshot text null,
  tier_at_registration smallint not null check (tier_at_registration between 1 and 10),
  roster_snapshot jsonb not null default '[]'::jsonb,
  status text not null default 'registered' check (status in ('registered', 'withdrawn')),
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now()),
  constraint tier_scrim_registrations_unique unique (scrim_id, team_id)
);

create index if not exists idx_tier_scrim_regs_scrim on public.tier_scrim_registrations (scrim_id, status);
create index if not exists idx_tier_scrim_regs_team on public.tier_scrim_registrations (team_id);

-- 5. Individual Match Results within a Scrim Session
create table if not exists public.tier_scrim_match_results (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  match_number smallint not null check (match_number between 1 and 12),
  team_id uuid not null references public.finder_teams (id) on delete cascade,
  placement smallint not null check (placement between 1 and 32),
  kills integer not null default 0 check (kills >= 0),
  placement_points integer not null default 0,
  total_points integer not null default 0,
  updated_by uuid null references auth.users (id) on delete set null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now()),
  constraint tier_scrim_match_results_unique unique (scrim_id, match_number, team_id)
);

create index if not exists idx_tier_scrim_match_results_scrim on public.tier_scrim_match_results (scrim_id, match_number);

-- 6. Immutable Final Combined Standings (written atomically once per session)
create table if not exists public.tier_scrim_final_standings (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  team_id uuid not null references public.finder_teams (id) on delete cascade,
  overall_rank integer not null check (overall_rank >= 1),
  matches_played integer not null default 0,
  total_kills integer not null default 0,
  total_placement_points integer not null default 0,
  total_points integer not null default 0,
  tier_before smallint not null check (tier_before between 1 and 10),
  tier_after smallint not null check (tier_after between 1 and 10),
  streak_before smallint not null check (streak_before between 0 and 2),
  streak_after smallint not null check (streak_after between 0 and 2),
  promoted boolean not null default false,
  created_at timestamptz not null default timezone('utc'::text, now()),
  constraint tier_scrim_final_standings_unique unique (scrim_id, team_id)
);

create index if not exists idx_tier_scrim_final_scrim on public.tier_scrim_final_standings (scrim_id, overall_rank asc);
create index if not exists idx_tier_scrim_final_team on public.tier_scrim_final_standings (team_id, created_at desc);

-- 7. Auditable Tier Change Log (prevents double-counting one scrim toward promotion)
create table if not exists public.tier_scrim_change_audit (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  team_id uuid not null references public.finder_teams (id) on delete cascade,
  game_id uuid not null references public.games (id) on delete cascade,
  overall_rank integer not null,
  tier_before smallint not null check (tier_before between 1 and 10),
  tier_after smallint not null check (tier_after between 1 and 10),
  streak_before smallint not null check (streak_before between 0 and 2),
  streak_after smallint not null check (streak_after between 0 and 2),
  promoted boolean not null default false,
  processed_by uuid null references auth.users (id) on delete set null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  constraint tier_scrim_change_audit_unique unique (scrim_id, team_id)
);

create index if not exists idx_tier_scrim_audit_team on public.tier_scrim_change_audit (team_id, game_id, created_at desc);

-- 8. Participant Result Discrepancy Reports
create table if not exists public.tier_scrim_result_reports (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  match_number smallint not null check (match_number between 1 and 12),
  team_id uuid null references public.finder_teams (id) on delete set null,
  reported_by uuid not null references auth.users (id) on delete cascade,
  reason text not null,
  details text null,
  status text not null default 'open' check (status in ('open', 'reviewing', 'resolved', 'dismissed')),
  host_note text null,
  resolved_by uuid null references auth.users (id) on delete set null,
  resolved_at timestamptz null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_tier_scrim_reports_scrim on public.tier_scrim_result_reports (scrim_id, status, created_at desc);

-- 9. Isolated Scrim-Specific Public Chat
create table if not exists public.tier_scrim_messages (
  id uuid primary key default gen_random_uuid(),
  scrim_id uuid not null references public.tier_scrims (id) on delete cascade,
  sender_id uuid not null references auth.users (id) on delete cascade,
  sender_role text not null default 'participant' check (sender_role in ('host', 'participant', 'admin', 'system')),
  message_type text not null default 'text' check (
    message_type in (
      'text',
      'announcement',
      'room_credentials',
      'rulebook',
      'match_result',
      'final_standings'
    )
  ),
  text text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_tier_scrim_messages_scrim on public.tier_scrim_messages (scrim_id, created_at asc);

-- 10. Atomic, Concurrency-Safe Finalization & Tier Promotion RPC
-- Guarantees:
--   - A scrim can ONLY be finalized once (FOR UPDATE row lock + finalized_at guard + unique audit constraints).
--   - Standings are strictly summed across all matches in the session.
--   - Promotion rule: Overall Top 2 in 2 CONSECUTIVE eligible sessions -> Tier moves up by 1 (max Tier 1).
--   - Any finish outside Top 2 resets consecutive_top2_streak to 0.
--   - Team x Game progress is completely isolated from every other team & game.
create or replace function public.finalize_tier_scrim(
  p_scrim_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_scrim public.tier_scrims%rowtype;
  v_match_rows integer;
  v_reg_count integer;
  v_row record;
  v_tier_row public.team_game_tiers%rowtype;
  v_rank integer := 0;
  v_tier_before smallint;
  v_tier_after smallint;
  v_streak_before smallint;
  v_streak_after smallint;
  v_promoted boolean;
  v_standings jsonb := '[]'::jsonb;
  v_promoted_teams jsonb := '[]'::jsonb;
begin
  -- Lock the scrim session row to serialize concurrent finalize requests
  select * into v_scrim
  from public.tier_scrims
  where id = p_scrim_id
  for update;

  if not found then
    raise exception 'SCRIM_NOT_FOUND';
  end if;

  if v_scrim.finalized_at is not null or v_scrim.status = 'completed' then
    raise exception 'SCRIM_ALREADY_FINALIZED';
  end if;

  if v_scrim.status = 'cancelled' then
    raise exception 'SCRIM_CANCELLED';
  end if;

  select count(*) into v_reg_count
  from public.tier_scrim_registrations
  where scrim_id = p_scrim_id and status = 'registered';

  if v_reg_count < 1 then
    raise exception 'NO_REGISTERED_TEAMS';
  end if;

  select count(*) into v_match_rows
  from public.tier_scrim_match_results
  where scrim_id = p_scrim_id;

  if v_match_rows < 1 then
    raise exception 'NO_MATCH_RESULTS';
  end if;

  -- Compute combined standings across all matches for all registered teams
  for v_row in
    select
      r.team_id,
      r.team_name_snapshot,
      r.team_icon_snapshot,
      r.roster_snapshot,
      coalesce(count(mr.id), 0)::integer as matches_played,
      coalesce(sum(mr.kills), 0)::integer as total_kills,
      coalesce(sum(mr.placement_points), 0)::integer as total_placement_points,
      coalesce(sum(mr.total_points), 0)::integer as total_points,
      coalesce(min(mr.placement), 99)::integer as best_placement
    from public.tier_scrim_registrations r
    left join public.tier_scrim_match_results mr
      on mr.scrim_id = r.scrim_id and mr.team_id = r.team_id
    where r.scrim_id = p_scrim_id and r.status = 'registered'
    group by r.team_id, r.team_name_snapshot, r.team_icon_snapshot, r.roster_snapshot
    order by total_points desc, total_kills desc, best_placement asc, r.team_id asc
  loop
    v_rank := v_rank + 1;

    -- Ensure team x game tier row exists, then lock it
    insert into public.team_game_tiers (team_id, game_id, tier, consecutive_top2_streak)
    values (v_row.team_id, v_scrim.game_id, 10, 0)
    on conflict (team_id, game_id) do nothing;

    select * into v_tier_row
    from public.team_game_tiers
    where team_id = v_row.team_id and game_id = v_scrim.game_id
    for update;

    v_tier_before := v_tier_row.tier;
    v_streak_before := v_tier_row.consecutive_top2_streak;
    v_tier_after := v_tier_before;
    v_streak_after := 0;
    v_promoted := false;

    if v_rank <= 2 then
      if v_tier_before <= 1 then
        -- Already at maximum tier (Tier 1 – Glenn Champion)
        v_tier_after := 1;
        v_streak_after := 0;
        v_promoted := false;
      elsif v_streak_before + 1 >= 2 then
        -- Two consecutive overall Top 2 finishes -> promote by exactly 1 tier
        v_tier_after := greatest(1, v_tier_before - 1);
        v_streak_after := 0;
        v_promoted := true;
      else
        v_tier_after := v_tier_before;
        v_streak_after := v_streak_before + 1;
        v_promoted := false;
      end if;
    else
      -- Outside overall Top 2 -> reset consecutive streak to 0
      v_tier_after := v_tier_before;
      v_streak_after := 0;
      v_promoted := false;
    end if;

    -- Update independent team x game progression & stats
    update public.team_game_tiers
    set
      tier = v_tier_after,
      consecutive_top2_streak = v_streak_after,
      scrims_played = scrims_played + 1,
      top2_finishes = top2_finishes + case when v_rank <= 2 then 1 else 0 end,
      booyah_finishes = booyah_finishes + case when v_rank = 1 then 1 else 0 end,
      top3_finishes = top3_finishes + case when v_rank <= 3 then 1 else 0 end,
      total_points = total_points + v_row.total_points,
      total_kills = total_kills + v_row.total_kills,
      last_scrim_at = now(),
      updated_at = now()
    where id = v_tier_row.id;

    -- Record immutable final standing
    insert into public.tier_scrim_final_standings (
      scrim_id, team_id, overall_rank, matches_played, total_kills,
      total_placement_points, total_points,
      tier_before, tier_after, streak_before, streak_after, promoted
    ) values (
      p_scrim_id, v_row.team_id, v_rank, v_row.matches_played, v_row.total_kills,
      v_row.total_placement_points, v_row.total_points,
      v_tier_before, v_tier_after, v_streak_before, v_streak_after, v_promoted
    );

    -- Record auditable tier change entry (unique per scrim_id + team_id)
    insert into public.tier_scrim_change_audit (
      scrim_id, team_id, game_id, overall_rank,
      tier_before, tier_after, streak_before, streak_after, promoted, processed_by
    ) values (
      p_scrim_id, v_row.team_id, v_scrim.game_id, v_rank,
      v_tier_before, v_tier_after, v_streak_before, v_streak_after, v_promoted, p_actor_id
    );

    v_standings := v_standings || jsonb_build_array(
      jsonb_build_object(
        'team_id', v_row.team_id,
        'team_name', v_row.team_name_snapshot,
        'team_icon', v_row.team_icon_snapshot,
        'overall_rank', v_rank,
        'matches_played', v_row.matches_played,
        'total_kills', v_row.total_kills,
        'total_placement_points', v_row.total_placement_points,
        'total_points', v_row.total_points,
        'tier_before', v_tier_before,
        'tier_after', v_tier_after,
        'streak_before', v_streak_before,
        'streak_after', v_streak_after,
        'promoted', v_promoted
      )
    );

    if v_promoted then
      v_promoted_teams := v_promoted_teams || jsonb_build_array(
        jsonb_build_object(
          'team_id', v_row.team_id,
          'team_name', v_row.team_name_snapshot,
          'tier_before', v_tier_before,
          'tier_after', v_tier_after,
          'roster_snapshot', v_row.roster_snapshot
        )
      );
    end if;
  end loop;

  -- Mark scrim completed and locked against duplicate finalization
  update public.tier_scrims
  set
    status = 'completed',
    registration_open = false,
    finalized_at = now(),
    finalized_by = p_actor_id,
    updated_at = now()
  where id = p_scrim_id;

  return jsonb_build_object(
    'scrim_id', p_scrim_id,
    'game_id', v_scrim.game_id,
    'title', v_scrim.title,
    'standings', v_standings,
    'promoted_teams', v_promoted_teams
  );
end;
$$;

-- Lock down execute privilege to service_role only (server-side authoritative)
revoke all on function public.finalize_tier_scrim(uuid, uuid) from public;
grant execute on function public.finalize_tier_scrim(uuid, uuid) to service_role;

-- 11. Enable Row-Level Security (all mutations go through backend service_role)
alter table public.tier_scrim_admins enable row level security;
alter table public.team_game_tiers enable row level security;
alter table public.tier_scrims enable row level security;
alter table public.tier_scrim_registrations enable row level security;
alter table public.tier_scrim_match_results enable row level security;
alter table public.tier_scrim_final_standings enable row level security;
alter table public.tier_scrim_change_audit enable row level security;
alter table public.tier_scrim_result_reports enable row level security;
alter table public.tier_scrim_messages enable row level security;

-- Public read of team tiers (displayed on profiles and Team Builder cards)
drop policy if exists "team_game_tiers_public_read" on public.team_game_tiers;
create policy "team_game_tiers_public_read"
  on public.team_game_tiers for select
  using (true);

-- Isolated scrim chat: only registered team members, assigned host, or admin can read
drop policy if exists "tier_scrim_messages_participants_read" on public.tier_scrim_messages;
create policy "tier_scrim_messages_participants_read"
  on public.tier_scrim_messages for select
  using (
    exists (
      select 1 from public.tier_scrims s
      where s.id = scrim_id and s.host_user_id = auth.uid()
    )
    or exists (
      select 1 from public.tier_scrim_admins a
      where a.user_id = auth.uid()
    )
    or exists (
      select 1
      from public.tier_scrim_registrations r
      join public.finder_team_members m on m.team_id = r.team_id
      where r.scrim_id = tier_scrim_messages.scrim_id
        and r.status = 'registered'
        and m.user_id = auth.uid()
    )
  );

-- Enable Supabase Realtime on isolated scrim chat messages
do $$
begin
  alter publication supabase_realtime add table public.tier_scrim_messages;
exception
  when duplicate_object then null;
end $$;

-- =============================================================================
-- Tournament Manual Sort Order (lower number shows first / on top)
-- Run in Supabase SQL Editor. Idempotent.
-- =============================================================================

alter table public.tournaments
  add column if not exists sort_order integer not null default 100;

create index if not exists idx_tournaments_sort_order
  on public.tournaments (sort_order asc, tournament_datetime asc);

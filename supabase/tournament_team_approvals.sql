alter table public.tournament_entry_members
  add column if not exists approval_status text not null default 'approved'
    check (approval_status in ('pending', 'approved', 'rejected')),
  add column if not exists responded_at timestamptz;

create index if not exists idx_tournament_entry_members_entry_status
  on public.tournament_entry_members (entry_id, approval_status);

alter table public.tournaments
  add column if not exists registration_mode text not null default 'app_team'
    check (registration_mode in ('app_team', 'manual_roster'));

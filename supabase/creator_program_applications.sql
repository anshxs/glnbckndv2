create table if not exists public.creator_program_applications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  followers_count integer not null default 0,
  verified_views_30d integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

create index if not exists idx_creator_program_applications_user_created
  on public.creator_program_applications (user_id, created_at desc);

alter table public.creator_program_applications enable row level security;

create policy "Users can view their own creator applications"
  on public.creator_program_applications
  for select
  using (auth.uid() = user_id);

alter table public.sensitive_userdata
  add column if not exists is_creator boolean not null default false,
  add column if not exists creator_joined_at timestamptz;

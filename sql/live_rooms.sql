-- =============================================================================
-- Glenn Live Rooms — Persistent Voice-Only Call Rooms
-- Run in Supabase SQL Editor. Idempotent.
-- =============================================================================

create table if not exists public.live_rooms (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) >= 2 and char_length(name) <= 60),
  avatar_url text null,
  invite_code text not null unique,
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_live_rooms_owner on public.live_rooms (owner_id);
create index if not exists idx_live_rooms_updated on public.live_rooms (updated_at desc);

create table if not exists public.live_room_members (
  room_id uuid not null references public.live_rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default timezone('utc'::text, now()),
  primary key (room_id, user_id)
);

create index if not exists idx_live_room_members_user on public.live_room_members (user_id);
create index if not exists idx_live_room_members_room_role on public.live_room_members (room_id, role);

create table if not exists public.live_room_invites (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.live_rooms(id) on delete cascade,
  inviter_id uuid not null references auth.users(id) on delete cascade,
  invitee_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  created_at timestamptz not null default timezone('utc'::text, now()),
  responded_at timestamptz null,
  unique (room_id, invitee_id)
);

create index if not exists idx_live_room_invites_invitee_pending
  on public.live_room_invites (invitee_id, status, created_at desc);
create index if not exists idx_live_room_invites_room_pending
  on public.live_room_invites (room_id, status, created_at desc);

-- Lock down direct client table access; backend API routes use service_role safely.
-- Allow read-only metadata preview on live_rooms (no member lists or invites exposed)
-- so glennesports.app/room/<code> OG previews render cleanly.
alter table public.live_rooms enable row level security;
alter table public.live_room_members enable row level security;
alter table public.live_room_invites enable row level security;

drop policy if exists live_rooms_public_preview on public.live_rooms;
create policy live_rooms_public_preview on public.live_rooms
  for select to anon, authenticated using (true);

-- =============================================================================
-- Glenn Channels — Anonymous Broadcast Channels (Owner/Admin Post, Followers React)
-- Run in Supabase SQL Editor. Idempotent.
-- Strict privacy:
--   1. NO member list exposed to clients (only follower_count).
--   2. NO sender_id on channel_messages (stored in private channel_message_authors).
--   3. Followers are MUTED by default (is_muted = true).
-- =============================================================================

create table if not exists public.channels (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text null,
  avatar_url text null,
  invite_code text not null unique,
  owner_id uuid not null references auth.users(id) on delete cascade,
  is_verified boolean not null default false,
  is_public boolean not null default true,
  follower_count integer not null default 1 check (follower_count >= 0),
  last_message_at timestamptz null,
  last_message_preview text null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_channels_public_activity
  on public.channels (is_public, last_message_at desc nulls last, follower_count desc);
create index if not exists idx_channels_owner on public.channels (owner_id);

-- Private membership table (NEVER readable directly by clients)
create table if not exists public.channel_members (
  channel_id uuid not null references public.channels(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'follower' check (role in ('owner', 'admin', 'follower')),
  is_muted boolean not null default true,
  last_read_at timestamptz not null default timezone('utc'::text, now()),
  joined_at timestamptz not null default timezone('utc'::text, now()),
  primary key (channel_id, user_id)
);

create index if not exists idx_channel_members_user on public.channel_members (user_id);
create index if not exists idx_channel_members_unmuted
  on public.channel_members (channel_id, is_muted) where is_muted = false;

-- Broadcast messages (NO sender_id column — anonymous even in Realtime payloads!)
create table if not exists public.channel_messages (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references public.channels(id) on delete cascade,
  text text null,
  image_url text null,
  audio_url text null,
  audio_duration_sec integer null check (audio_duration_sec is null or audio_duration_sec >= 0),
  created_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_channel_messages_channel_created
  on public.channel_messages (channel_id, created_at desc);

-- Private author audit table (service_role only; NEVER returned to clients)
create table if not exists public.channel_message_authors (
  message_id uuid primary key references public.channel_messages(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete set null
);

-- Reactions (one row per user x emoji x message)
create table if not exists public.channel_message_reactions (
  message_id uuid not null references public.channel_messages(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default timezone('utc'::text, now()),
  primary key (message_id, user_id, emoji)
);

create index if not exists idx_channel_reactions_msg on public.channel_message_reactions (message_id);

-- Keep channels.follower_count automatically synchronized
create or replace function public.sync_channel_follower_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_channel_id uuid;
begin
  v_channel_id := coalesce(new.channel_id, old.channel_id);
  update public.channels
     set follower_count = (
       select count(*)::integer
         from public.channel_members
        where channel_id = v_channel_id
     ),
     updated_at = timezone('utc'::text, now())
   where id = v_channel_id;
  return null;
end;
$$;

drop trigger if exists trg_sync_channel_follower_count on public.channel_members;
create trigger trg_sync_channel_follower_count
after insert or delete on public.channel_members
for each row execute function public.sync_channel_follower_count();

-- RLS: Lock down direct table access; backend API routes use service_role safely
alter table public.channels enable row level security;
alter table public.channel_members enable row level security;
alter table public.channel_messages enable row level security;
alter table public.channel_message_authors enable row level security;
alter table public.channel_message_reactions enable row level security;

-- Allow authenticated Realtime read ONLY on anonymous channel_messages (no sender_id!)
drop policy if exists channels_public_read on public.channels;
create policy channels_public_read on public.channels
  for select to authenticated using (is_public = true);

drop policy if exists channel_messages_read on public.channel_messages;
create policy channel_messages_read on public.channel_messages
  for select to authenticated using (
    exists (
      select 1 from public.channels c
       where c.id = channel_messages.channel_id
         and (c.is_public = true or exists (
           select 1 from public.channel_members cm
            where cm.channel_id = c.id and cm.user_id = auth.uid()
         ))
    )
  );

-- Note: NO select policy on channel_members or channel_message_authors
-- so NO user can ever inspect member lists or message authors directly!

-- Enable Supabase Realtime on anonymous channel_messages
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime'
       and schemaname = 'public'
       and tablename = 'channel_messages'
  ) then
    alter publication supabase_realtime add table public.channel_messages;
  end if;
end $$;

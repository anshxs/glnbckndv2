-- Run in Supabase SQL Editor to enable Community Post Polls.

alter table public.community_messages
  add column if not exists poll_data jsonb null;

create table if not exists public.community_poll_votes (
  id uuid not null default gen_random_uuid(),
  message_id uuid not null references public.community_messages (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  option_ids text[] not null default '{}',
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_poll_votes_pkey primary key (id),
  constraint community_poll_votes_unique_user unique (message_id, user_id)
);

create index if not exists idx_community_poll_votes_message_id
  on public.community_poll_votes using btree (message_id);

alter table public.community_poll_votes enable row level security;

drop policy if exists "Users can read own poll votes" on public.community_poll_votes;
create policy "Users can read own poll votes"
  on public.community_poll_votes
  for select
  using (auth.uid() = user_id);

-- Run in Supabase SQL Editor to enable chat-like admin replies & user follow-ups
-- on feedback tickets (no realtime required).

alter table public.user_feedback
  add column if not exists status text not null default 'open',
  add column if not exists updated_at timestamp with time zone not null default now();

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'user_feedback_status_check'
  ) then
    alter table public.user_feedback
      add constraint user_feedback_status_check
      check (status in ('open', 'answered', 'closed'));
  end if;
end $$;

create table if not exists public.user_feedback_replies (
  id uuid not null default gen_random_uuid(),
  feedback_id uuid not null references public.user_feedback (id) on delete cascade,
  sender_id uuid null references auth.users (id) on delete set null,
  sender_role text not null check (sender_role in ('user', 'admin')),
  message text not null check (char_length(trim(message)) > 0),
  created_at timestamp with time zone not null default now(),
  constraint user_feedback_replies_pkey primary key (id)
);

create index if not exists idx_user_feedback_replies_feedback_id
  on public.user_feedback_replies using btree (feedback_id, created_at asc);

alter table public.user_feedback_replies enable row level security;

drop policy if exists "Users can view replies on own feedback" on public.user_feedback_replies;
create policy "Users can view replies on own feedback"
  on public.user_feedback_replies
  for select
  using (
    exists (
      select 1 from public.user_feedback f
      where f.id = feedback_id and f.user_id = auth.uid()
    )
  );

drop policy if exists "Users can post follow-up replies on own feedback" on public.user_feedback_replies;
create policy "Users can post follow-up replies on own feedback"
  on public.user_feedback_replies
  for insert
  with check (
    sender_role = 'user'
    and sender_id = auth.uid()
    and exists (
      select 1 from public.user_feedback f
      where f.id = feedback_id and f.user_id = auth.uid()
    )
  );

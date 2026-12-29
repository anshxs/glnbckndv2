-- =============================================================================
-- Glenn Verification Subscriptions v2 (Full Auto-Lifecycle, RTDN, Hold/Pause)
-- Run in Supabase SQL Editor. Safe to run multiple times (idempotent).
-- =============================================================================

alter table public.sensitive_userdata
  add column if not exists verification_priority integer not null default 0;

create index if not exists idx_sensitive_userdata_verification_priority
  on public.sensitive_userdata (verification_priority desc, is_bluetick desc);

create table if not exists public.user_verification_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tier text not null check (tier in ('essential', 'plus', 'max')),
  billing_cycle text not null check (billing_cycle in ('monthly', 'yearly')),
  status text not null default 'active'
    check (status in ('active', 'grace', 'on_hold', 'paused', 'canceled', 'expired')),
  play_product_id text not null,
  play_purchase_token text not null unique,
  play_order_id text,
  linked_purchase_token text,
  base_plan_id text,
  acknowledgement_state text,
  play_subscription_state text,
  expires_at timestamptz not null,
  auto_renewing boolean not null default true,
  granted_profile_tick boolean not null default false,
  canceled_at timestamptz,
  last_play_sync_at timestamptz,
  last_rtdn_at timestamptz,
  is_test_purchase boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Upgrade existing tables created with the v1 schema
alter table public.user_verification_subscriptions
  add column if not exists linked_purchase_token text,
  add column if not exists base_plan_id text,
  add column if not exists acknowledgement_state text,
  add column if not exists play_subscription_state text,
  add column if not exists canceled_at timestamptz,
  add column if not exists last_play_sync_at timestamptz,
  add column if not exists last_rtdn_at timestamptz,
  add column if not exists is_test_purchase boolean not null default false;

-- Replace status CHECK constraint to allow on_hold & paused
do $$
declare
  v_constraint text;
begin
  for v_constraint in
    select conname
      from pg_constraint
     where conrelid = 'public.user_verification_subscriptions'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.user_verification_subscriptions drop constraint %I', v_constraint);
  end loop;
  alter table public.user_verification_subscriptions
    add constraint user_verification_subscriptions_status_check
    check (status in ('active', 'grace', 'on_hold', 'paused', 'canceled', 'expired'));
end $$;

create index if not exists idx_user_verification_subs_status_exp
  on public.user_verification_subscriptions (status, expires_at);

create index if not exists idx_user_verification_subs_linked_token
  on public.user_verification_subscriptions (linked_purchase_token)
  where linked_purchase_token is not null;

create table if not exists public.user_subscription_verified_entities (
  user_id uuid not null references auth.users(id) on delete cascade,
  entity_type text not null check (entity_type in ('org', 'group', 'channel')),
  entity_id uuid not null,
  granted_by_sub boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (user_id, entity_type, entity_id)
);

create index if not exists idx_user_sub_verified_entities_user
  on public.user_subscription_verified_entities (user_id, entity_type);

-- Ensure one entity can only be tracked under one subscription at a time.
do $$
begin
  create unique index if not exists idx_user_sub_verified_entities_unique_entity
    on public.user_subscription_verified_entities (entity_type, entity_id);
exception
  when unique_violation then
    raise notice 'Skipped idx_user_sub_verified_entities_unique_entity due to existing duplicates; clean duplicates and re-run.';
end $$;

-- Idempotent RTDN event log (deduplicates Google Pub/Sub retries)
create table if not exists public.subscription_events (
  id uuid primary key default gen_random_uuid(),
  message_id text not null unique,
  user_id uuid references auth.users(id) on delete set null,
  purchase_token text,
  notification_type integer,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_subscription_events_token
  on public.subscription_events (purchase_token, created_at desc);

alter table public.user_verification_subscriptions enable row level security;
alter table public.user_subscription_verified_entities enable row level security;
alter table public.subscription_events enable row level security;

drop policy if exists "Users read own verification subscription" on public.user_verification_subscriptions;
create policy "Users read own verification subscription"
  on public.user_verification_subscriptions
  for select
  using (auth.uid() = user_id);

drop policy if exists "Users read own verified entities" on public.user_subscription_verified_entities;
create policy "Users read own verified entities"
  on public.user_subscription_verified_entities
  for select
  using (auth.uid() = user_id);

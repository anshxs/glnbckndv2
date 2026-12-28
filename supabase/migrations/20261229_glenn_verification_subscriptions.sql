-- Glenn Verification Subscriptions (Google Play Autopay)
-- Safe to run multiple times.

alter table public.sensitive_userdata
  add column if not exists verification_priority integer not null default 0;

create index if not exists idx_sensitive_userdata_verification_priority
  on public.sensitive_userdata (verification_priority desc, is_bluetick desc);

create table if not exists public.user_verification_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tier text not null check (tier in ('essential', 'plus', 'max')),
  billing_cycle text not null check (billing_cycle in ('monthly', 'yearly')),
  status text not null default 'active' check (status in ('active', 'grace', 'canceled', 'expired')),
  play_product_id text not null,
  play_purchase_token text not null unique,
  play_order_id text,
  expires_at timestamptz not null,
  auto_renewing boolean not null default true,
  granted_profile_tick boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_user_verification_subs_status_exp
  on public.user_verification_subscriptions (status, expires_at);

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

alter table public.user_verification_subscriptions enable row level security;
alter table public.user_subscription_verified_entities enable row level security;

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

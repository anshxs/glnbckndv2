-- Remote Feature Flags stored inside app_config (zero extra tables or queries!)
-- Safe to run multiple times.

alter table public.app_config
  add column if not exists feature_flags jsonb not null default '{}'::jsonb;

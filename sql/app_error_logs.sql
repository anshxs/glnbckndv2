-- Glenn App Error Logs table
-- Matches backend/app/api-v2/logs/error/route.ts insert payload.
-- Run this in Supabase SQL Editor only if you want remote error logging enabled.

create table if not exists public.app_error_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid null references auth.users (id) on delete set null,
  source text not null default 'app',
  message text not null,
  stack text null,
  context jsonb null,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists app_error_logs_created_at_idx
  on public.app_error_logs (created_at desc);

create index if not exists app_error_logs_user_id_idx
  on public.app_error_logs (user_id)
  where user_id is not null;

alter table public.app_error_logs enable row level security;

-- Lock reads/writes to backend service role only (never expose logs to clients).
-- No client SELECT/INSERT/UPDATE/DELETE policies are added on purpose.

-- Optional retention cleanup (delete logs older than 30 days):
-- delete from public.app_error_logs where created_at < now() - interval '30 days';

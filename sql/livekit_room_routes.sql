-- =============================================================================
-- Optional: Cross-instance LiveKit Room Pinning for Multi-Key Rotation
-- Run in Supabase SQL Editor. Idempotent.
-- Ensures all participants joining the same room/call land on the exact same
-- LiveKit project even across multiple serverless instances.
-- =============================================================================

create table if not exists public.livekit_room_routes (
  room_name text primary key,
  credential_id text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_livekit_room_routes_expires
  on public.livekit_room_routes (expires_at);

alter table public.livekit_room_routes enable row level security;

-- Run in Supabase SQL Editor to enable HUD codes on linked game profiles.

alter table public.user_game_profiles
  add column if not exists hud_code text null,
  add column if not exists hud_layout text null;

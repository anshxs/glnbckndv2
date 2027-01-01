-- Strategy maps & places catalog (replaces hardcoded Flutter maps list & places.json)
-- Run in Supabase SQL Editor. Idempotent and safe to re-run.

create table if not exists public.strategy_maps (
  id text primary key,
  game_id uuid references public.games(id) on delete set null,
  game_slug text,
  name text not null,
  image_url text not null,
  coins_overlay_url text,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_strategy_maps_active_order
  on public.strategy_maps (is_active, sort_order, name);

create index if not exists idx_strategy_maps_game_id
  on public.strategy_maps (game_id);

create table if not exists public.strategy_map_places (
  id text primary key default gen_random_uuid()::text,
  map_id text not null references public.strategy_maps(id) on delete cascade,
  slug text not null,
  name text not null,
  image_url text,
  image_urls text[] not null default '{}'::text[],
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (map_id, slug)
);

create index if not exists idx_strategy_map_places_map_order
  on public.strategy_map_places (map_id, is_active, sort_order, name);

-- Store which game each saved user strategy belongs to.
alter table public.user_map_strategies
  add column if not exists game_id uuid references public.games(id) on delete set null;

alter table public.user_map_strategies
  add column if not exists game_slug text;

alter table public.user_map_strategies
  add column if not exists game_name text;

create index if not exists idx_user_map_strategies_game_id
  on public.user_map_strategies (game_id);

-- Row Level Security: anyone can read active catalog rows; writes go through service_role / backend.
alter table public.strategy_maps enable row level security;
alter table public.strategy_map_places enable row level security;

drop policy if exists "strategy_maps_read_active" on public.strategy_maps;
create policy "strategy_maps_read_active"
  on public.strategy_maps
  for select
  using (is_active = true);

drop policy if exists "strategy_map_places_read_active" on public.strategy_map_places;
create policy "strategy_map_places_read_active"
  on public.strategy_map_places
  for select
  using (is_active = true);

-- Updated-at trigger helper
create or replace function public.set_strategy_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_strategy_maps_updated_at on public.strategy_maps;
create trigger trg_strategy_maps_updated_at
  before update on public.strategy_maps
  for each row execute function public.set_strategy_updated_at();

drop trigger if exists trg_strategy_map_places_updated_at on public.strategy_map_places;
create trigger trg_strategy_map_places_updated_at
  before update on public.strategy_map_places
  for each row execute function public.set_strategy_updated_at();

-- Seed existing Free Fire maps (keeps existing bundled asset paths until you replace them with remote URLs).
with ff_game as (
  select id from public.games where slug = 'free-fire' limit 1
)
insert into public.strategy_maps (id, game_id, game_slug, name, image_url, coins_overlay_url, sort_order, is_active)
select v.id, ff_game.id, 'free-fire', v.name, v.image_url, v.coins_overlay_url, v.sort_order, true
from (
  values
    ('bermuda',   'Bermuda',   'assets/images/maps/bermuda/bermuda.webp',     'assets/images/maps/bermuda/bermuda_coins.png',     1),
    ('purgatory', 'Purgatory', 'assets/images/maps/purgatory/purgatory.webp', 'assets/images/maps/purgatory/purgatory_coins.png', 2),
    ('kalahari',  'Kalahari',  'assets/images/maps/kalahari/kalahari.webp',   'assets/images/maps/kalahari/kalahari_coins.png',   3),
    ('alpine',    'Alpine',    'assets/images/maps/alpine/alpine.webp',       'assets/images/maps/alpine/alpine_coins.png',       4),
    ('nexterra',  'Nexterra',  'assets/images/maps/nexterra/nexterra.webp',   'assets/images/maps/nexterra/nexterra_coins.png',   5),
    ('solara',    'Solara',    'assets/images/maps/solara/solara.webp',       'assets/images/maps/solara/solara_coins.png',       6)
) as v(id, name, image_url, coins_overlay_url, sort_order)
left join ff_game on true
on conflict (id) do nothing;

-- Seed existing Bermuda places (supports adding more images via image_urls array).
insert into public.strategy_map_places (id, map_id, slug, name, image_url, image_urls, sort_order, is_active)
values
  ('bermuda:bimasakti-strip', 'bermuda', 'bimasakti-strip', 'Bimasakti Strip', 'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/bimasakti%20strip.jpg', array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/bimasakti%20strip.jpg'], 1, true),
  ('bermuda:bullseye',        'bermuda', 'bullseye',        'Bullseye',        'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/bullseye.jpg',             array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/bullseye.jpg'],             2, true),
  ('bermuda:cape-town',       'bermuda', 'cape-town',       'Cape Town',       'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/cape%20town.jpg',          array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/cape%20town.jpg'],          3, true),
  ('bermuda:clock-tower',     'bermuda', 'clock-tower',     'Clock Tower',     'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/clock%20tower.jpg',        array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/clock%20tower.jpg'],        4, true),
  ('bermuda:factory',         'bermuda', 'factory',         'Factory',         'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/factory.jpg',              array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/factory.jpg'],              5, true),
  ('bermuda:graveyard',       'bermuda', 'graveyard',       'Graveyard',       'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/graveyard.jpg',            array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/graveyard.jpg'],            6, true),
  ('bermuda:hangar',          'bermuda', 'hangar',          'Hangar',          'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/hangar.jpg',               array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/hangar.jpg'],               7, true),
  ('bermuda:katulistiwa',     'bermuda', 'katulistiwa',     'Katulistiwa',     'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/katulistiwa.jpg',          array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/katulistiwa.jpg'],          8, true),
  ('bermuda:keraton',         'bermuda', 'keraton',         'Keraton',         'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/keraton.jpg',              array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/keraton.jpg'],              9, true),
  ('bermuda:kota-tua',        'bermuda', 'kota-tua',        'Kota Tua',        'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/kota%20tua.jpg',           array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/kota%20tua.jpg'],           10, true),
  ('bermuda:mars-electric',   'bermuda', 'mars-electric',   'Mars Electric',   'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/mars%20electric.jpg',      array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/mars%20electric.jpg'],      11, true),
  ('bermuda:mill',            'bermuda', 'mill',            'Mill',            'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/mill.jpg',                 array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/mill.jpg'],                 12, true),
  ('bermuda:nurek-dam',       'bermuda', 'nurek-dam',       'Nurek Dam',       'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/nurek%20dam.jpg',          array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/nurek%20dam.jpg'],          13, true),
  ('bermuda:observatory',     'bermuda', 'observatory',     'Observatory',     'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/observatory.jpg',          array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/observatory.jpg'],          14, true),
  ('bermuda:peak',            'bermuda', 'peak',            'Peak',            'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/peak.jpg',                 array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/peak.jpg'],                 15, true),
  ('bermuda:plantation',      'bermuda', 'plantation',      'Plantation',      'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/plantation.jpg',           array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/plantation.jpg'],           16, true),
  ('bermuda:pochinok',        'bermuda', 'pochinok',        'Pochinok',        'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/pochinok.jpg',             array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/pochinok.jpg'],             17, true),
  ('bermuda:rim-nam-village', 'bermuda', 'rim-nam-village', 'Rim Nam Village', 'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/rim%20nam%20village.jpg',  array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/rim%20nam%20village.jpg'],  18, true),
  ('bermuda:riverside',       'bermuda', 'riverside',       'Riverside',       'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/riverside.jpg',            array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/riverside.jpg'],            19, true),
  ('bermuda:salon-house',     'bermuda', 'salon-house',     'Salon House',     'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/salon%20house.jpg',        array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/salon%20house.jpg'],        20, true),
  ('bermuda:sentosa',         'bermuda', 'sentosa',         'Sentosa',         'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/sentosa.jpg',              array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/sentosa.jpg'],              21, true),
  ('bermuda:shipyard',        'bermuda', 'shipyard',        'Shipyard',        'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/shipyard.jpg',             array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/shipyard.jpg'],             22, true),
  ('bermuda:unnamed-1',       'bermuda', 'unnamed-1',       'Unnamed 1',       'https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/unnamed%201.jpg',          array['https://raw.githubusercontent.com/anshxs/chars/refs/heads/main/unnamed%201.jpg'],          23, true)
on conflict (id) do nothing;

-- Backfill existing saved user strategies with game info from strategy_maps / games.
update public.user_map_strategies ums
set
  game_id = coalesce(ums.game_id, sm.game_id),
  game_slug = coalesce(ums.game_slug, sm.game_slug),
  game_name = coalesce(ums.game_name, g.name)
from public.strategy_maps sm
left join public.games g on g.id = sm.game_id
where ums.map_id = sm.id
  and (ums.game_id is null or ums.game_slug is null or ums.game_name is null);

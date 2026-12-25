-- GFX Artists / Designers Marketplace + Products + Payment QRs + Protected Chat
-- Run in Supabase SQL Editor. Idempotent and backwards-compatible with existing `public.designers` rows.

-- 1. Link designers to auth.users (`is_verified` already exists and remains admin-only)
alter table public.designers
  add column if not exists user_id uuid null references auth.users (id) on delete set null;

create unique index if not exists designers_user_id_uidx
  on public.designers (user_id)
  where user_id is not null;

-- 2. Designer Products (Tournament Posters, Logos, Thumbnails, Banners, etc.)
create table if not exists public.designer_products (
  id uuid not null default gen_random_uuid(),
  designer_id uuid not null references public.designers (id) on delete cascade,
  title text not null,
  category text not null default 'Tournament Poster',
  description text null,
  price_inr integer not null default 0,
  turnaround_hours integer not null default 24,
  images text[] not null default '{}'::text[],
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamp with time zone not null default timezone('utc'::text, now()),
  updated_at timestamp with time zone not null default timezone('utc'::text, now()),
  constraint designer_products_pkey primary key (id),
  constraint designer_products_price_check check (price_inr >= 0),
  constraint designer_products_turnaround_check check (turnaround_hours > 0)
);

create index if not exists designer_products_designer_idx
  on public.designer_products (designer_id, is_active, sort_order, created_at desc);

-- 3. Designer Payment QRs (Default + Multiple QRs, managed inside designer profile / chat)
create table if not exists public.designer_payment_qrs (
  id uuid not null default gen_random_uuid(),
  designer_id uuid not null references public.designers (id) on delete cascade,
  label text not null default 'Primary UPI',
  upi_id text not null,
  payee_name text not null default '',
  qr_image_url text null,
  is_default boolean not null default false,
  created_at timestamp with time zone not null default timezone('utc'::text, now()),
  constraint designer_payment_qrs_pkey primary key (id)
);

create index if not exists designer_payment_qrs_designer_idx
  on public.designer_payment_qrs (designer_id, is_default desc, created_at desc);

-- 4. Dedicated Designer <-> Client Chats (Separate from normal DMs, monitored by Glenn)
create table if not exists public.designer_chats (
  id uuid not null default gen_random_uuid(),
  designer_id uuid not null references public.designers (id) on delete cascade,
  designer_user_id uuid not null references auth.users (id) on delete cascade,
  client_user_id uuid not null references auth.users (id) on delete cascade,
  product_id uuid null references public.designer_products (id) on delete set null,
  status text not null default 'active',
  last_message_preview text null,
  last_message_at timestamp with time zone not null default timezone('utc'::text, now()),
  created_at timestamp with time zone not null default timezone('utc'::text, now()),
  constraint designer_chats_pkey primary key (id),
  constraint designer_chats_unique_pair unique (designer_id, client_user_id),
  constraint designer_chats_distinct_users check (designer_user_id <> client_user_id)
);

create index if not exists designer_chats_designer_user_idx
  on public.designer_chats (designer_user_id, last_message_at desc);

create index if not exists designer_chats_client_user_idx
  on public.designer_chats (client_user_id, last_message_at desc);

-- 5. Messages inside Designer Chats (text, image, audio, qr_payment, protected_design)
create table if not exists public.designer_chat_messages (
  id uuid not null default gen_random_uuid(),
  chat_id uuid not null references public.designer_chats (id) on delete cascade,
  sender_id uuid not null references auth.users (id) on delete cascade,
  message_type text not null default 'text',
  text text null,
  media_urls text[] not null default '{}'::text[],
  metadata jsonb not null default '{}'::jsonb,
  is_view_once boolean not null default false,
  viewed_by_recipient_at timestamp with time zone null,
  created_at timestamp with time zone not null default timezone('utc'::text, now()),
  constraint designer_chat_messages_pkey primary key (id),
  constraint designer_chat_messages_type_check check (
    message_type in ('text', 'image', 'audio', 'qr_payment', 'protected_design')
  )
);

create index if not exists designer_chat_messages_chat_created_idx
  on public.designer_chat_messages (chat_id, created_at asc);

-- 6. Enable RLS (API uses service_role with explicit auth checks; direct reads restricted safely)
alter table public.designer_products enable row level security;
alter table public.designer_payment_qrs enable row level security;
alter table public.designer_chats enable row level security;
alter table public.designer_chat_messages enable row level security;

drop policy if exists "designer_products_public_read" on public.designer_products;
create policy "designer_products_public_read"
  on public.designer_products for select
  using (is_active = true);

drop policy if exists "designer_chats_participants_read" on public.designer_chats;
create policy "designer_chats_participants_read"
  on public.designer_chats for select
  using (auth.uid() = designer_user_id or auth.uid() = client_user_id);

drop policy if exists "designer_chat_messages_participants_read" on public.designer_chat_messages;
create policy "designer_chat_messages_participants_read"
  on public.designer_chat_messages for select
  using (
    exists (
      select 1 from public.designer_chats c
      where c.id = chat_id
        and (c.designer_user_id = auth.uid() or c.client_user_id = auth.uid())
    )
  );

-- Enable realtime on designer chat messages (ignore if already added)
do $$
begin
  alter publication supabase_realtime add table public.designer_chat_messages;
exception
  when duplicate_object then null;
end $$;

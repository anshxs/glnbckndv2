-- Add per-message read tracking for GFX designer chats (separate from view-once viewed_by_recipient_at)
-- Run in Supabase SQL Editor. Idempotent.

alter table public.designer_chat_messages
  add column if not exists read_at timestamp with time zone null;

create index if not exists designer_chat_messages_unread_idx
  on public.designer_chat_messages (chat_id, sender_id)
  where read_at is null;

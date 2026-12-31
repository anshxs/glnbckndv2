-- Backward-compatible pagination for DM inbox (`get_user_conversations`) + indexes.
-- Run this in Supabase SQL Editor.
--
-- Behavior:
--   • No offset asked (p_offset IS NULL — e.g. old app builds calling with 1 arg):
--       capped at LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100) (default 50 most recent)
--   • Offset explicitly provided (p_offset IS NOT NULL):
--       NO artificial cap — if p_limit IS NULL or <= 0 returns all rows from p_offset onward;
--       if p_limit > 0 returns that page slice.

BEGIN;

-- 1. Move the existing 1-arg function aside without altering its columns, filters, or grants
DO $$
DECLARE
  v_result_type text;
BEGIN
  IF to_regprocedure('public.get_user_conversations_base(uuid)') IS NULL THEN
    IF to_regprocedure('public.get_user_conversations(uuid)') IS NULL THEN
      RAISE EXCEPTION 'public.get_user_conversations(uuid) not found. Aborting safely.';
    END IF;
    ALTER FUNCTION public.get_user_conversations(uuid)
      RENAME TO get_user_conversations_base;
  END IF;

  -- Drop any prior 3-arg wrapper before recreating
  DROP FUNCTION IF EXISTS public.get_user_conversations(uuid, integer, integer);

  -- Match the exact return TABLE(...) signature of the existing function dynamically
  SELECT pg_get_function_result('public.get_user_conversations_base(uuid)'::regprocedure)
    INTO v_result_type;

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION public.get_user_conversations(
      user_uuid uuid,
      p_limit integer DEFAULT NULL,
      p_offset integer DEFAULT NULL
    )
    RETURNS %s
    LANGUAGE sql
    STABLE
    SECURITY INVOKER
    SET search_path = public
    AS $body$
      SELECT *
      FROM public.get_user_conversations_base(user_uuid)
      ORDER BY last_message_created_at DESC NULLS LAST
      LIMIT (
        CASE
          WHEN p_offset IS NULL THEN LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
          WHEN p_limit IS NULL OR p_limit <= 0 THEN NULL
          ELSE p_limit
        END
      )
      OFFSET GREATEST(COALESCE(p_offset, 0), 0);
    $body$;
  $fn$, v_result_type);
END $$;

GRANT EXECUTE ON FUNCTION public.get_user_conversations(uuid, integer, integer)
  TO authenticated, service_role;

-- 2. Cursor pagination indexes for fast DM and group message lookups
CREATE INDEX IF NOT EXISTS idx_directmsgs_sender_receiver_created_at
  ON public.directmsgs (sender_id, receiver_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_directmsgs_receiver_sender_created_at
  ON public.directmsgs (receiver_id, sender_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_group_messages_group_created_at
  ON public.chat_group_messages (group_id, created_at DESC);

COMMIT;

NOTIFY pgrst, 'reload schema';

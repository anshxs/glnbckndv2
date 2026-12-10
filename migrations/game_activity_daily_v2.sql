-- Game Activity Daily Summary v2
-- Stores one compact summary row per (user_id, activity_date) instead of every raw session.

DROP TABLE IF EXISTS public.game_activity_sessions;

CREATE TABLE IF NOT EXISTS public.game_activity_daily (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  activity_date date NOT NULL,
  total_seconds integer NOT NULL DEFAULT 0 CHECK (total_seconds >= 0 AND total_seconds <= 86400),
  session_count integer NOT NULL DEFAULT 0 CHECK (session_count >= 0),
  longest_session_seconds integer NOT NULL DEFAULT 0 CHECK (longest_session_seconds >= 0),
  games_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, activity_date)
);

CREATE INDEX IF NOT EXISTS idx_game_activity_daily_user_date
  ON public.game_activity_daily (user_id, activity_date DESC);

ALTER TABLE public.game_activity_daily ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_activity_daily FROM anon;

DROP POLICY IF EXISTS "game_activity_daily_select_own"
  ON public.game_activity_daily;
CREATE POLICY "game_activity_daily_select_own"
  ON public.game_activity_daily
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "game_activity_daily_insert_own"
  ON public.game_activity_daily;
CREATE POLICY "game_activity_daily_insert_own"
  ON public.game_activity_daily
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "game_activity_daily_update_own"
  ON public.game_activity_daily;
CREATE POLICY "game_activity_daily_update_own"
  ON public.game_activity_daily
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "game_activity_daily_delete_own"
  ON public.game_activity_daily;
CREATE POLICY "game_activity_daily_delete_own"
  ON public.game_activity_daily
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- Game Activity Tracker & Gaming Streaks v1
CREATE TABLE IF NOT EXISTS public.game_activity_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  game_id text NOT NULL,
  game_name text NOT NULL,
  game_icon_url text,
  source text NOT NULL DEFAULT 'casual',
  duration_seconds integer NOT NULL CHECK (duration_seconds > 0 AND duration_seconds <= 86400),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz NOT NULL DEFAULT now(),
  activity_date date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_game_activity_user_date
  ON public.game_activity_sessions (user_id, activity_date DESC);

ALTER TABLE public.game_activity_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.game_activity_sessions FROM anon;

DROP POLICY IF EXISTS "game_activity_select_own"
  ON public.game_activity_sessions;
CREATE POLICY "game_activity_select_own"
  ON public.game_activity_sessions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "game_activity_insert_own"
  ON public.game_activity_sessions;
CREATE POLICY "game_activity_insert_own"
  ON public.game_activity_sessions
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "game_activity_delete_own"
  ON public.game_activity_sessions;
CREATE POLICY "game_activity_delete_own"
  ON public.game_activity_sessions
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

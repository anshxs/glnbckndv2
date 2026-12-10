-- Profile Cosmetics v1: Avatar Frames & Profile Screen Themes
CREATE TABLE IF NOT EXISTS public.user_cosmetics (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  avatar_frame_id text,
  profile_theme_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_cosmetics ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_cosmetics FROM anon;

DROP POLICY IF EXISTS "user_cosmetics_select_authenticated"
  ON public.user_cosmetics;
CREATE POLICY "user_cosmetics_select_authenticated"
  ON public.user_cosmetics
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "user_cosmetics_insert_own"
  ON public.user_cosmetics;
CREATE POLICY "user_cosmetics_insert_own"
  ON public.user_cosmetics
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "user_cosmetics_update_own"
  ON public.user_cosmetics;
CREATE POLICY "user_cosmetics_update_own"
  ON public.user_cosmetics
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "user_cosmetics_delete_own"
  ON public.user_cosmetics;
CREATE POLICY "user_cosmetics_delete_own"
  ON public.user_cosmetics
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

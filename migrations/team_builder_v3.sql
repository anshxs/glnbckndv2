-- Team Builder v3 forward migration:
-- 1. Remove `team_links` from `sensitive_userdata` (if added by v2).
-- 2. Create dedicated `team_builder_cards` table with strict RLS.
-- 3. Ensure `team_builder_interactions` has `dismissed_until` and strict RLS.

ALTER TABLE public.sensitive_userdata
  DROP COLUMN IF EXISTS team_links;

CREATE TABLE IF NOT EXISTS public.team_builder_cards (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  roles text[] NOT NULL DEFAULT '{}'::text[],
  description text NOT NULL DEFAULT '',
  links jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_team_builder_cards_active_updated
  ON public.team_builder_cards (is_active, updated_at DESC);

ALTER TABLE public.team_builder_cards ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.team_builder_cards FROM anon;

DROP POLICY IF EXISTS "team_builder_cards_select_authenticated"
  ON public.team_builder_cards;
CREATE POLICY "team_builder_cards_select_authenticated"
  ON public.team_builder_cards
  FOR SELECT
  TO authenticated
  USING (is_active = true OR auth.uid() = user_id);

DROP POLICY IF EXISTS "team_builder_cards_insert_own"
  ON public.team_builder_cards;
CREATE POLICY "team_builder_cards_insert_own"
  ON public.team_builder_cards
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "team_builder_cards_update_own"
  ON public.team_builder_cards;
CREATE POLICY "team_builder_cards_update_own"
  ON public.team_builder_cards
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "team_builder_cards_delete_own"
  ON public.team_builder_cards;
CREATE POLICY "team_builder_cards_delete_own"
  ON public.team_builder_cards
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

ALTER TABLE public.team_builder_interactions
  ADD COLUMN IF NOT EXISTS dismissed_until timestamptz;

CREATE INDEX IF NOT EXISTS idx_team_builder_interactions_actor_action
  ON public.team_builder_interactions (actor_id, action, dismissed_until);

ALTER TABLE public.team_builder_interactions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.team_builder_interactions FROM anon;

DROP POLICY IF EXISTS "team_builder_interactions_select_own"
  ON public.team_builder_interactions;
CREATE POLICY "team_builder_interactions_select_own"
  ON public.team_builder_interactions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = actor_id OR auth.uid() = target_id);

DROP POLICY IF EXISTS "team_builder_interactions_insert_own"
  ON public.team_builder_interactions;
CREATE POLICY "team_builder_interactions_insert_own"
  ON public.team_builder_interactions
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = actor_id AND actor_id <> target_id);

DROP POLICY IF EXISTS "team_builder_interactions_update_own"
  ON public.team_builder_interactions;
CREATE POLICY "team_builder_interactions_update_own"
  ON public.team_builder_interactions
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = actor_id)
  WITH CHECK (auth.uid() = actor_id AND actor_id <> target_id);

DROP POLICY IF EXISTS "team_builder_interactions_delete_own"
  ON public.team_builder_interactions;
CREATE POLICY "team_builder_interactions_delete_own"
  ON public.team_builder_interactions
  FOR DELETE
  TO authenticated
  USING (auth.uid() = actor_id);

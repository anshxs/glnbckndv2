-- Team Builder v2 migration:
-- Dedicated `team_builder_cards` table (only players who create their own public card)
-- + `team_builder_interactions` table (30-day dismiss cooldown, save, message)
-- Both tables protected by strict Row Level Security.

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

CREATE TABLE IF NOT EXISTS public.team_builder_interactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  target_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('saved', 'dismissed', 'messaged')),
  dismissed_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id, target_id)
);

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

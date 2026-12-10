-- Team Builder v2 migration:
-- 1. Add JSONB `team_links` column on `sensitive_userdata` for arbitrary social/video links.
-- 2. Ensure `team_builder_interactions` exists with `dismissed_until` for 30-day dismiss cooldown.

ALTER TABLE public.sensitive_userdata
  ADD COLUMN IF NOT EXISTS team_links jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Backfill team_links from legacy Instagram/YouTube columns where empty
UPDATE public.sensitive_userdata
SET team_links = (
  SELECT jsonb_agg(item)
  FROM (
    SELECT jsonb_build_object('label', 'Instagram', 'url', team_instagram_url) AS item
    WHERE coalesce(trim(team_instagram_url), '') <> ''
    UNION ALL
    SELECT jsonb_build_object('label', 'YouTube', 'url', team_youtube_url) AS item
    WHERE coalesce(trim(team_youtube_url), '') <> ''
  ) sub
)
WHERE (team_links IS NULL OR team_links = '[]'::jsonb)
  AND (
    coalesce(trim(team_instagram_url), '') <> ''
    OR coalesce(trim(team_youtube_url), '') <> ''
  );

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

-- Enable strict Row Level Security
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

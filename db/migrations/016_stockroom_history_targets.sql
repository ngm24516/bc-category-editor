-- Stockroom: what each import looked like (to show what changed between imports) and the profile's targets.
-- User data: row-level security like 001_init.sql.

-- One row per import that changed a character's inventory: { "Base.Axe": 3, ... } at that time.
CREATE TABLE stockroom_snapshots (
  id           bigserial PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id uuid NOT NULL REFERENCES stockroom_characters(id) ON DELETE CASCADE,
  sequence     bigint NOT NULL DEFAULT 0,
  items        jsonb NOT NULL,
  imported_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stockroom_snapshots_character ON stockroom_snapshots (character_id, imported_at DESC);
ALTER TABLE stockroom_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_snapshots FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_stockroom_snapshots ON stockroom_snapshots
  USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- Targets for a profile's Stockroom:
--   item      key = full type,        target = how many to keep
--   category  key = display category, target = how many items of it
--   value     key = display category or null for everything, target = market value to reach
CREATE TABLE stockroom_targets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  set_id     uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('item', 'category', 'value')),
  key        text CHECK (key IS NULL OR length(key) BETWEEN 1 AND 200),
  target     numeric NOT NULL CHECK (target > 0 AND target <= 1e12),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'value' OR key IS NOT NULL),
  UNIQUE NULLS NOT DISTINCT (set_id, kind, key),
  FOREIGN KEY (set_id, user_id) REFERENCES category_sets(id, user_id) ON DELETE CASCADE
);
ALTER TABLE stockroom_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_targets FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_stockroom_targets ON stockroom_targets
  USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- Each existing inventory is its first snapshot.
ALTER TABLE stockroom_characters NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_snapshots NO FORCE ROW LEVEL SECURITY;
INSERT INTO stockroom_snapshots (user_id, character_id, sequence, items, imported_at)
SELECT user_id, id, sequence, items, imported_at FROM stockroom_characters;
ALTER TABLE stockroom_characters FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_snapshots FORCE ROW LEVEL SECURITY;

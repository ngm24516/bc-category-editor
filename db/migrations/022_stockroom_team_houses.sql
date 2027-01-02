-- Stockroom teams track safehouses, not characters (server/teams.js). 021 as first deployed let teammates read
-- each other's characters; a base two members both scanned was then counted twice. The Stockroom mod names each
-- safehouse "plot:<owner>:<x>:<y>:<w>:<h>" (the safehouse's owner in the game, not whoever scanned it), so the team
-- now keeps one copy of each safehouse, which any member's import updates unless the team has a newer scan (by the
-- save's in-game time). Members' own characters stay private again.
--
-- 021 was briefly changed on main to do this itself, so a database built from that version already has all of it:
-- everything here is written to run either way.

DROP POLICY IF EXISTS team_stockroom ON stockroom_characters;

-- The team's safehouses: team data rather than one user's, so no user_id; updated_by says who imported the scan
-- shown. house_key is "<host:port>|<world>|plot:..." (or "singleplayer|<world>|plot:...").
CREATE TABLE IF NOT EXISTS stockroom_team_houses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id    uuid NOT NULL REFERENCES stockroom_teams(id) ON DELETE CASCADE,
  house_key  text NOT NULL CHECK (length(house_key) BETWEEN 1 AND 500),
  title      text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  containers integer NOT NULL DEFAULT 0 CHECK (containers >= 0),
  items      jsonb NOT NULL DEFAULT '{}',                 -- { "Base.Axe": 3, ... } in this safehouse
  scanned_at double precision NOT NULL DEFAULT 0,         -- the scan's in-game time (world age, hours); 0 = unknown
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, house_key)
);
ALTER TABLE stockroom_team_houses ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_houses FORCE  ROW LEVEL SECURITY;

-- Members read, add and update them; the owner, or whoever imported the scan shown, removes one.
DROP POLICY IF EXISTS team_houses_read ON stockroom_team_houses;
DROP POLICY IF EXISTS team_houses_add ON stockroom_team_houses;
DROP POLICY IF EXISTS team_houses_update ON stockroom_team_houses;
DROP POLICY IF EXISTS team_houses_remove ON stockroom_team_houses;
CREATE POLICY team_houses_read ON stockroom_team_houses FOR SELECT
  USING (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id()));
CREATE POLICY team_houses_add ON stockroom_team_houses FOR INSERT
  WITH CHECK (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id()) AND updated_by = app_user_id());
CREATE POLICY team_houses_update ON stockroom_team_houses FOR UPDATE
  USING (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id()))
  WITH CHECK (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id()) AND updated_by = app_user_id());
CREATE POLICY team_houses_remove ON stockroom_team_houses FOR DELETE
  USING (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id())
     AND (updated_by = app_user_id() OR team_id IN (SELECT id FROM stockroom_teams WHERE owner_id = app_user_id())));

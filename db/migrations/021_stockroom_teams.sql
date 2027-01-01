-- Stockroom teams. One user makes a team from one of their profiles and becomes its owner; others join with an
-- invite link the owner shares, each bringing one of their own profiles. Every member's characters stay theirs:
-- each member imports their own Stockroom saves, and each character (with its safehouses) is kept and updated
-- separately. Teammates can read each other's characters, never change them, to see the team's totals.
--
-- Row-level security like 001_init.sql, with no policy that reads its own table (Postgres refuses those as
-- recursive), so membership is kept in two tables:
--   stockroom_team_access   one row per member: you see your own rows, and the owner sees the team's. The other
--                           policies ask "is this one of my teams?" through it.
--   stockroom_team_members  the roster (the profile each member shares, role, when they joined), seen by the team
--                           and by someone holding one of its invites.
--   stockroom_team_invites  SHA-256 hashes of invite tokens (the token itself is never stored). The owner sees them,
--                           and so does someone who has the token: the server puts its hash in app.invite_hash for
--                           that one transaction.
-- owner_id is repeated on the member rows so the owner can remove members without a policy on stockroom_teams.

CREATE TABLE stockroom_teams (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  server_id  uuid REFERENCES servers(id) ON DELETE SET NULL,   -- the owner's profile's server: members join with one on it
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, owner_id)
);

CREATE TABLE stockroom_team_invites (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id    uuid NOT NULL,
  owner_id   uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (team_id, owner_id) REFERENCES stockroom_teams(id, owner_id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX stockroom_team_invites_team ON stockroom_team_invites (team_id);

-- set_id: the member's profile whose Stockroom is shared. Deleting the profile takes the member out of the team.
CREATE TABLE stockroom_team_access (
  team_id  uuid NOT NULL,
  user_id  uuid NOT NULL,
  owner_id uuid NOT NULL,
  set_id   uuid NOT NULL UNIQUE,                                -- a profile is in one team at most
  PRIMARY KEY (team_id, user_id),
  UNIQUE (team_id, user_id, set_id),
  FOREIGN KEY (team_id, owner_id) REFERENCES stockroom_teams(id, owner_id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (set_id, user_id) REFERENCES category_sets(id, user_id) ON DELETE CASCADE
);
CREATE INDEX stockroom_team_access_user ON stockroom_team_access (user_id);

CREATE TABLE stockroom_team_members (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id   uuid NOT NULL,
  user_id   uuid NOT NULL,
  owner_id  uuid NOT NULL,
  set_id    uuid NOT NULL UNIQUE,
  role      text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  invite_id uuid REFERENCES stockroom_team_invites(id) ON DELETE SET NULL,   -- the link they joined with
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, user_id),
  FOREIGN KEY (team_id, user_id, set_id) REFERENCES stockroom_team_access(team_id, user_id, set_id) ON DELETE CASCADE,
  FOREIGN KEY (team_id, owner_id) REFERENCES stockroom_teams(id, owner_id) ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE stockroom_teams        ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_teams        FORCE  ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_invites FORCE  ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_access  ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_access  FORCE  ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE stockroom_team_members FORCE  ROW LEVEL SECURITY;

-- Access: your own rows (you can only add yourself); the owner sees and removes the team's.
CREATE POLICY team_access ON stockroom_team_access
  USING (user_id = app_user_id() OR owner_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- Invites: the owner's; anyone holding the token can read that one.
CREATE POLICY team_invites_owner ON stockroom_team_invites
  USING (owner_id = app_user_id()) WITH CHECK (owner_id = app_user_id());
CREATE POLICY team_invites_token ON stockroom_team_invites FOR SELECT
  USING (token_hash = nullif(current_setting('app.invite_hash', true), '') AND expires_at > now());

-- Teams: seen by their members and by someone holding one of their invites; changed by the owner only.
CREATE POLICY team_read ON stockroom_teams FOR SELECT
  USING (id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id())
      OR id IN (SELECT team_id FROM stockroom_team_invites));
CREATE POLICY team_owner ON stockroom_teams
  USING (owner_id = app_user_id()) WITH CHECK (owner_id = app_user_id());

-- Roster: seen by the team, and by someone holding an open invite (to see who they'd join); you add yourself;
-- you or the owner remove you.
CREATE POLICY team_members_read ON stockroom_team_members FOR SELECT
  USING (team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id())
      OR team_id IN (SELECT team_id FROM stockroom_team_invites));
CREATE POLICY team_members_write ON stockroom_team_members
  USING (user_id = app_user_id() OR owner_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- Stockroom inventories: members can read the characters of every profile on their teams' rosters (not someone
-- who only holds an invite; writes stay the owner's own through own_stockroom). Leaving or being removed ends it.
CREATE POLICY team_stockroom ON stockroom_characters FOR SELECT
  USING (EXISTS (SELECT 1 FROM stockroom_team_members m
                  WHERE m.set_id = stockroom_characters.set_id AND m.user_id = stockroom_characters.user_id
                    AND m.team_id IN (SELECT team_id FROM stockroom_team_access WHERE user_id = app_user_id())));

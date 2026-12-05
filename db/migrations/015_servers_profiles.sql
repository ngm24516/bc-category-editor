-- Servers and profiles.
--
-- A server is a Project Zomboid game server (e.g. OneLife), set up by an admin: its mods, its marketplace (whose
-- Server Economy settings it uses) and the extra services the editor offers for it (Stockroom). Shared, read-only
-- for users, like the catalog.
--
-- A profile is one of a user's PZ accounts on a server: the old "setup" (category_sets), now with the server it's
-- on and the player name. Creating a profile on a server copies the server's mods once; after that the list is
-- the profile's own. A profile without a server works as before.
CREATE TABLE servers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 80),
  description    text NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  marketplace_id uuid REFERENCES marketplaces(id) ON DELETE SET NULL,
  services       text[] NOT NULL DEFAULT '{}' CHECK (services <@ ARRAY['stockroom']::text[]),
  enabled        boolean NOT NULL DEFAULT true,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- The server's mods in load order (the base game is always there and isn't listed).
CREATE TABLE server_mods (
  server_id uuid NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  mod_id    uuid NOT NULL REFERENCES mods(id) ON DELETE CASCADE,
  position  integer NOT NULL,
  PRIMARY KEY (server_id, mod_id)
);

ALTER TABLE category_sets
  ADD COLUMN server_id   uuid REFERENCES servers(id) ON DELETE SET NULL,
  ADD COLUMN player_name text CHECK (player_name IS NULL OR length(player_name) BETWEEN 1 AND 60);

-- Stockroom inventories belong to a profile (the PZ account whose safehouse they are).
-- (set_id, user_id) proves the profile is the same user's; deleting the profile keeps the inventory, unattached.
ALTER TABLE stockroom_characters
  ADD COLUMN set_id uuid,
  ADD FOREIGN KEY (set_id, user_id) REFERENCES category_sets(id, user_id) ON DELETE SET NULL (set_id);

-- Existing setups become OneLife profiles. OneLife takes the marketplace called OneLife (if there is one), the
-- Stockroom service and the mods of the biggest existing setup; each user's Stockroom goes to their most recently
-- saved profile. Row-level security is lifted for these updates only (the migration isn't a signed-in user).
ALTER TABLE category_sets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE set_mods NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_characters NO FORCE ROW LEVEL SECURITY;

INSERT INTO servers (name, description, marketplace_id, services)
SELECT 'OneLife', 'OneLife Project Zomboid server',
       (SELECT id FROM marketplaces WHERE lower(name) = 'onelife' ORDER BY created_at LIMIT 1), '{stockroom}'
 WHERE EXISTS (SELECT 1 FROM category_sets);

INSERT INTO server_mods (server_id, mod_id, position)
SELECT (SELECT id FROM servers WHERE name = 'OneLife'), sm.mod_id, sm.position
  FROM set_mods sm
 WHERE sm.set_id = (SELECT set_id FROM set_mods GROUP BY set_id ORDER BY count(*) DESC, set_id LIMIT 1);

UPDATE category_sets SET server_id = (SELECT id FROM servers WHERE name = 'OneLife')
 WHERE EXISTS (SELECT 1 FROM servers WHERE name = 'OneLife');

UPDATE stockroom_characters c
   SET set_id = (SELECT s.id FROM category_sets s WHERE s.user_id = c.user_id ORDER BY s.updated_at DESC LIMIT 1);

ALTER TABLE category_sets FORCE ROW LEVEL SECURITY;
ALTER TABLE set_mods FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_characters FORCE ROW LEVEL SECURITY;

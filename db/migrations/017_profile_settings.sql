-- Profile settings, and one Stockroom character per PZ character.
--
-- 1. What used to be per account (the marketplace choice, the seller names) or per browser (the ATM settings)
--    belongs to the profile now, so each PZ account can have its own:
--      marketplace_id  where prices come from; null = the server's marketplace
--      seller_names    other names the player sells under (the player name always counts)
--      economy         the player's own Server Economy settings over the server's ({ "SellValuePercent": 200, ... })
ALTER TABLE category_sets
  ADD COLUMN marketplace_id uuid REFERENCES marketplaces(id) ON DELETE SET NULL,
  ADD COLUMN seller_names   text[] NOT NULL DEFAULT '{}' CHECK (cardinality(seller_names) <= 10),
  ADD COLUMN economy        jsonb;

-- 2. A Stockroom save names its character "host:port:server name|world|character"; the server's display name can
--    change ("OneLife", "One/Life"), which made a second character instead of a new import of the same one. The
--    identity keeps only host:port now; duplicates are merged into the newest, keeping all their imports.
ALTER TABLE category_sets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_characters NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_snapshots NO FORCE ROW LEVEL SECURITY;

-- Existing choices go to every profile of their user (servers' marketplaces still win when no choice was made).
UPDATE category_sets s SET marketplace_id = um.marketplace_id
  FROM user_marketplaces um WHERE um.user_id = s.user_id AND s.server_id IS NULL;
UPDATE category_sets s SET seller_names = n.names
  FROM user_seller_names n WHERE n.user_id = s.user_id;

CREATE TEMP TABLE char_norm ON COMMIT DROP AS
SELECT id, user_id, imported_at,
       regexp_replace(identity, '^([^:|]+:[0-9]+):[^|]*', '\1') AS norm
  FROM stockroom_characters;
CREATE TEMP TABLE char_keep ON COMMIT DROP AS
SELECT DISTINCT ON (user_id, norm) user_id, norm, id AS keep
  FROM char_norm ORDER BY user_id, norm, imported_at DESC;
UPDATE stockroom_snapshots s SET character_id = k.keep
  FROM char_norm n JOIN char_keep k USING (user_id, norm)
 WHERE s.character_id = n.id AND n.id <> k.keep;
DELETE FROM stockroom_characters c USING char_norm n JOIN char_keep k USING (user_id, norm)
 WHERE c.id = n.id AND n.id <> k.keep;
UPDATE stockroom_characters c SET identity = n.norm FROM char_norm n WHERE c.id = n.id AND c.identity <> n.norm;

ALTER TABLE category_sets FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_characters FORCE ROW LEVEL SECURITY;
ALTER TABLE stockroom_snapshots FORCE ROW LEVEL SECURITY;

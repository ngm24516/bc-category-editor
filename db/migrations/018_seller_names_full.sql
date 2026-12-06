-- "You sell as" is now the profile's full list of seller names, starting out as the player name, instead of
-- "other names besides the player name". Put the player name at the front of the lists already saved, so nothing
-- changes for existing profiles. An empty list still means "just the player name".
ALTER TABLE category_sets NO FORCE ROW LEVEL SECURITY;

UPDATE category_sets
   SET seller_names = array_prepend(player_name, seller_names)
 WHERE player_name IS NOT NULL
   AND cardinality(seller_names) BETWEEN 1 AND 9
   AND NOT (player_name = ANY (seller_names));

ALTER TABLE category_sets FORCE ROW LEVEL SECURITY;

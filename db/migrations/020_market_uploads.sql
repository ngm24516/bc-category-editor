-- Marketplace data uploaded by admins (the game's shop export, e.g. shop_<server>_latest.json), merged with what the
-- market job reads from the marketplace's API. The rule is "the newest look at a shop wins": an upload replaces the
-- listings of the shops it has full details for, when it saw them after the API's data for that shop last changed
-- (market_shop_api below: a checksum per shop, because the API can serve the same stale data for hours under a new
-- snapshot time); the API's reads leave those shops alone until their data changes again. Every other shop keeps
-- its API listings.

-- Where each listing came from, for the admin page and the merge.
ALTER TABLE market_listings ADD COLUMN source text NOT NULL DEFAULT 'api' CHECK (source IN ('api', 'upload'));

-- The last time an upload saw each shop in full. A shop is its owner and name, lower-cased ("owner|shop"), the same
-- as the API's owner_display_name and shop_name.
CREATE TABLE market_shop_seen (
  marketplace_id  uuid NOT NULL REFERENCES marketplaces(id) ON DELETE CASCADE,
  shop_key        text NOT NULL CHECK (length(shop_key) <= 260),
  observed_at     timestamptz NOT NULL,
  PRIMARY KEY (marketplace_id, shop_key)
);

-- What the API says about each shop, and since when it has said exactly that. The market job keeps a checksum of
-- each shop's listings; while a shop's checksum stays the same from one hourly read to the next, its data hasn't
-- changed, however often the API's snapshot time moves on. "since" is the first read (or that read's snapshot time,
-- if earlier) with this checksum: how new the API's view of the shop really is. An upload wins for a shop when it saw
-- the shop after that.
CREATE TABLE market_shop_api (
  marketplace_id  uuid NOT NULL REFERENCES marketplaces(id) ON DELETE CASCADE,
  shop_key        text NOT NULL CHECK (length(shop_key) <= 260),
  checksum        text,                          -- NULL: not computed yet (the next read takes it as the baseline)
  since           timestamptz NOT NULL,
  PRIMARY KEY (marketplace_id, shop_key)
);
-- The shops the API lists now. Their checksum comes with the next read; until then "since" is the newest of their
-- current listings' first sightings (when the shop's listings last grew), capped by the API's snapshot time.
INSERT INTO market_shop_api (marketplace_id, shop_key, checksum, since)
SELECT l.marketplace_id, lower(coalesce(l.owner_name, '')) || '|' || lower(coalesce(l.shop_name, '')), NULL,
       least(max(l.first_seen), coalesce(m.last_snapshot_at, max(l.first_seen)))
  FROM market_listings l JOIN marketplaces m ON m.id = l.marketplace_id
 WHERE l.last_seen = m.last_crawl_at
 GROUP BY l.marketplace_id, 2, m.last_snapshot_at;

-- Every upload: who sent it, what it held and what it changed (admins only; no player data beyond shop names).
CREATE TABLE market_uploads (
  id              bigserial PRIMARY KEY,
  marketplace_id  uuid NOT NULL REFERENCES marketplaces(id) ON DELETE CASCADE,
  uploaded_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at     timestamptz NOT NULL DEFAULT now(),
  observed_at     timestamptz NOT NULL,          -- when the game wrote the file
  game_server     text CHECK (length(game_server) <= 100),
  shops           integer NOT NULL,              -- shops in the file
  detailed_shops  integer NOT NULL,              -- shops with their listings in the file
  applied_shops   integer NOT NULL,              -- of those, newer than what we had, so applied
  listings        integer NOT NULL,              -- listings in the applied shops
  added           integer NOT NULL,              -- not current before
  removed         integer NOT NULL               -- current before, gone from an applied shop (sold or taken down)
);
CREATE INDEX market_uploads_market ON market_uploads (marketplace_id, uploaded_at DESC);

-- The game server's address an upload must come from (set by the first upload, e.g. 198.27.75.78:16261).
ALTER TABLE marketplaces ADD COLUMN game_server text CHECK (game_server IS NULL OR length(game_server) <= 100);

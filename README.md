# Better Containers Category Editor

A web editor for the Project Zomboid mod **Better Containers**: browse every item (vanilla plus Workshop
mods), change its category, and download the two `.ini` files the mod reads. Sign in with Discord to keep
your setups in your account and open them on any PC.

## How it fits together

```
Browser ──► Azure Container Apps (one container, one origin)
              ├─ /              the editor page (web/)
              ├─ /auth/discord  "Log in with Discord" (OAuth2, scope: identify)
              └─ /api           your setups (JSON)
                                   │
                                   ▼
                       Azure Database for PostgreSQL
```

- **Identity:** Discord. We store your Discord ID, username and avatar, nothing else. The Discord token is
  used once to learn who you are, then revoked.
- **Sessions:** a random token in an `HttpOnly`, `SameSite=Lax` cookie; the database keeps only its SHA-256 hash.
- **Authorization:** every user-data query runs in a transaction tagged with your user id, and Postgres
  **row-level security** (forced, even for the table owner) returns only your rows. Tests prove another
  user can't read, change or delete your data, through the API or with raw SQL.
- **CSRF:** state-changing requests must come from the site's own origin.
- **Catalog:** the base game plus every Workshop mod anyone has imported, shared by all users. Each setup picks
  which mods it uses; the editor shows the base game plus those mods' newest versions.
- **Importing:** signed-in users paste a Workshop mod or collection link. The API asks Steam what it is and
  queues what the catalog lacks; the **importer** (`importer/worker.py`, an Azure Container Apps Job) downloads
  each item anonymously with SteamCMD, reads its files and writes a new catalog version. Every request is
  recorded against the account that made it, and each mod shows who first added it. Limits: 10 new mods or
  1 collection a day per user (admins exempt). An hourly job queues new versions of mods that changed.
- **Mod features:** while importing, the importer also notes tools a mod provides, from its file names
  (`importer/pzcatalog/features.py`, stored in `mod_versions.features`). The editor shows **Stockroom books…**
  only when a mod in the setup ships Stockroom (`media/lua/*/Stockroom/Storage.lua`).
- **Marketplace prices** (`server/market.js`, `importer/market.py`, migration 006): admins add an in-game
  marketplace's listings API on the dashboard (checked first; https and public addresses only). The hourly
  `<app>-market` job reads every page and stores each listing once per price (`market_listings`). Each account
  picks a marketplace (`user_marketplaces`, RLS) and the item list gets **Avg / Low / High** columns over the
  whole history, plus **Now**: the cheapest listing in the last full read (`last_seen = last_crawl_at`) and its
  owner. All sortable, for items whose full type is exactly a library item. Prices are per item. Overpriced
  listings are left out when prices are read (kept in the history): at or above a placeholder price (99,999), or
  over 10× the item's median (3+ listings, price ≥ 100); admins change both per marketplace (migration 011).
- **Stockroom inventory** (`server/stockroom.js`, migration 007): when a mod with Stockroom is in the setup (found
  by its files or its mod.info id `Stockroom`), the avatar menu links to **/stockroom** (`web/stockroom.html`, its own
  page like `/admin`; names and icons via `POST /api/catalog/lookup`). Users import their Stockroom save
  (`%USERPROFILE%\Zomboid\Lua\Stockroom`); the page decodes it (`web/stockroom-codec.js`, shared with the
  editor's Stockroom books tool) and saves only each character's item totals to
  the account (`stockroom_characters`, RLS). The view lists every item with quantity, Avg / Low / High market price
  and value (quantity × average), sortable and searchable; with an economy mod in the catalog, also the ATM price
  per item and the total ATM payout (same ATM sell % as the editor).
- **Stockroom teams** (`server/teams.js`, migration 021): the Stockroom page's **Team** tab. A user makes a team from
  one of their profiles and owns it; their invite links (`/stockroom#join=<token>`, only a SHA-256 hash is stored,
  expire in 1–30 days, can be turned off) let others join with one of their own profiles on the same server. The
  team tracks safehouses (`stockroom_team_houses`): imports now keep each safehouse's own counts under the mod's key
  for it (`plot:<owner>:<x>:<y>:<w>:<h>`, the same whoever scanned it), and a member's import on their team profile
  updates the team's copy unless the team has a newer scan (the save's in-game time). So a shared base is counted
  once and any member keeps it current. Members' own characters stay private. Membership lives in
  `stockroom_team_access` (own rows) and `stockroom_team_members` (the roster) so no policy reads its own table.
- **Weight and ATM columns:** every item shows its script `Weight` (the game's 1.0 when unset). When a mod with an
  ATM is in the setup (Server Economy: `HZEconomySellables.lua`, mod id `ServerEconomy`), an **ATM** column shows
  what the ATM pays for one: `baseValue` × the **ATM sell %** in the sidebar (the server's `SellValuePercent`,
  25 by default). The importer reads the table as text (`importer/pzcatalog/economy.py`); each update of the mod
  is a new version with its whole current table, and the editor only uses the newest. Versions record a data
  `format` (2 = weights and ATM values): the base game seed loads again, and the hourly check re-imports mods
  still in format 1 once.
- **What the ATM buys back from the gun shop:** Server Economy also buys every firearm, ammunition box/carton/crate,
  magazine and weapon attachment its shop sells, at 10% of the shop price (5% for some), built by code at the end
  of `HZEconomySellables.lua`. The importer doesn't run that code: it reads `HZEconomyProducts.lua` and, for Guns of
  Marz, `HZEconomyGunsOfMarzProducts.lua`'s price tables, and applies the same rules (format 3; mods with an ATM
  are re-imported once). With both `SWMG` and `GunsOfMarz` in the setup, the Guns of Marz table replaces the plain
  one (`mod_versions.atm_extra`, migration 012), in the editor and on the Stockroom page (which gets the setup's
  mod ids from the editor). Firearms pay less when worn (down to 25%); the price shown is at full condition.
- **Your server's ATM settings:** the ATM's prices depend on the server's sandbox settings (`SellValuePercent`,
  each sell category's percent, the gun shop's price and sellback percents). **Server settings…** under ATM sell %
  takes them pasted from the server console's sandbox list or `SandboxVars.lua`, keeps only those options in the
  browser (`bcedit.atmserver.v1`, shared with the Stockroom page) and works the prices out like the mod
  (`web/atm.js`, matching `atm_value` in `importer/pzcatalog/economy.py`). For that, versions since format 4 keep
  the numbers behind each value and the mod's defaults in `atm_extra` (`raw`, `defaults`); prices are rounded down
  like the ATM shows them.
- **Item hover card** (`web/item-card.js`, editor and Stockroom): rest the pointer on an item to see its weight, what
  the ATM pays, what the server store sells it for (`floor(basePrice × GlobalPricePercent × <Category>PricePercent)`,
  which the store then moves with its stock by up to `MaxFluctuationPercent`), what the Black Market trader pays
  for Narcotics & Crime products (an estimate: the mod's Java code quotes from the middle of each item's band ×
  `PayoutPercent` × the family's percent, more at DMZ sites), and the marketplace's prices. Format 5 stores the
  store prices (`atm_extra.shop`) and the Black Market's products (`atm_extra.blackMarket`).
- **Server settings per marketplace** (migration 013): one marketplace is one game server, so an admin pastes that
  server's Server Economy sandbox settings once (Admin › Marketplaces › Server settings) and everyone who picks it
  gets its prices. Settings a user pastes in the editor win over them.
- **Now** shows how many are listed at the cheapest price, in parentheses.
- **Price history:** every listing is kept with its price and when it was first and last seen, so prices per day
  are rebuilt on request (`GET /api/markets/:id/history?ft=`): daily low, average, high, listings and quantity.
  Click a price cell or double-click an item (or click an item on the Stockroom page) for the item window: its
  facts and a chart over 7, 30, 90 days or everything.
- **Undercut:** under Prices from, **You sell as** takes the owner name(s) on your listings (kept in your account,
  `user_seller_names`, RLS). Items you list that someone else now lists cheaper get an orange outline (editor and
  Stockroom), the hover card says by how much, and **My listings** / **Undercut** under Show filter to them
  (`GET /api/markets/:id/sellers?names=`).
- **Admin dashboard** (`/admin`, `web/admin.html` + `server/admin.js`): for the Discord ids in
  `ADMIN_DISCORD_IDS`. Shows the queue, when the importer and the hourly update check run next and last, every
  finished import with its worker log, and each importer run (`importer_runs`). Every mod whose latest import
  failed is listed with Retry and Retry all; admins also get Retry on failed imports in the editor's Mods dialog.
  Everyone else gets 403; the account menu at the top right links there for admins only.
  Sections (sidebar, `#overview`, `#queue`, `#failed`, `#history`, `#runs`, `#servers`, `#markets`, `#users`): an
  overview with KPI tiles, a 14-day imports chart and the schedule (`GET /api/admin/overview?summary=1`), and paged,
  searchable tables (`GET /api/admin/jobs?view=…`, `/runs`, `/users`; `page`, `limit` 10–100). Users shows accounts
  only; profiles and Stockroom stay behind row-level security.
- **Server services** (`servers.services`, migration 019): `marketplace` (prices, undercut marks, the Marketplace
  menu and settings for profiles on that server; the server's `marketplace_id` is the default source) and
  `stockroom`. A profile without a server can pick any marketplace. Profile deletions are logged
  (`profile_deleted` with user, Discord id and profile).
- **Uploading shop data** (`server/market-upload.js`, migration 020): marketplace APIs update slowly, so admins can upload
  the game's shop export (`shop_<server>_latest.json`) on the admin page (Marketplaces → Upload shop data…). It previews
  first (`POST /api/admin/markets/:id/upload?dryRun=1`), then applies. The rule is "the newest look at a shop wins": shops
  with their listings in the file (`listingSource: "detail"`) seen after the API's data for that shop last changed get
  exactly the file's listings (closed shops: none); other shops keep the API's. The API's snapshot time isn't trusted
  (it can move on while serving the same data): the market job keeps a checksum of each shop's listings and the time
  they last changed (`market_shop_api.since`), and leaves uploaded shops alone (`market_shop_seen`) until their API
  data actually changes after the upload. Uploads are logged in `market_uploads`; the first one sets the
  marketplace's game server, and files from another server are refused. No Steam ids, places or balances are kept.
- **Switching Discord accounts:** login normally uses `prompt=none`, so Discord signs in silently as whoever is logged
  in to discord.com in that browser. After a logout (or `/auth/discord/login?switch=1`) the next login shows
  Discord's screen instead, where the account can be checked or changed.
- **Dialogs** (`web/modal-x.js`): every `.modal` gets an ✕ and Escape closes the top one, through the dialog's own
  close or cancel button when it has one.
- Signed out, the editor still works and keeps edits (and the chosen mods) in that browser only.

## Pipeline

| When | What runs |
|---|---|
| Every pull request | **CI**: lint, API tests against a real Postgres, migrations on an empty database, container build + smoke test |
| Merge to `main` | **Deploy**: build the image once → deploy to **staging** → smoke test → **wait for approval** → same image to **production** |

Azure sign-in from GitHub uses OIDC, so no Azure password is stored in GitHub.
One-time setup: [docs/SETUP-AZURE.md](docs/SETUP-AZURE.md).

## Run it locally

You need Docker Desktop and a Discord application (see setup step 1).

```powershell
copy .env.example .env      # then fill in DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET
docker compose up --build
```

Open <http://localhost:3000>.

## Styles

The page is styled with Tailwind CSS v4. Edit `web/src/app.css`, then build `web/app.css` (not committed;
the Docker image and CI build it):

```powershell
npm run build:css     # once
npm run dev:css       # rebuild on every save while you work
```

## Tests

```powershell
docker compose up -d db
npm ci
$env:TEST_DATABASE_URL = "postgres://bc_app:bc_app@localhost:5432/bceditor_test"
npm test
npm run lint
```

## Layout

| Path | What |
|---|---|
| `web/` | The editor page |
| `seed/vanilla/` | The base game's items and icons, loaded into the catalog on start-up (built by `importer/seed_vanilla.py`) |
| `importer/` | `pzcatalog/` reads game and Workshop files into catalog data; `worker.py` is the import job and hourly update check |
| `Dockerfile.importer` | The importer image: SteamCMD + Python |
| `server/` | Express app: `auth.js` (Discord + sessions), `sets.js` (setups API), `catalog.js` (shared item catalog), `imports.js` + `steam.js` (import requests), `migrate.js`, `app.js` (wiring) |
| `db/migrations/` | SQL migrations, applied in order on start-up (append only; never edit one that has shipped) |
| `test/` | API tests (real Postgres, fake Discord) |
| `infra/` | Bicep for all Azure resources |
| `.github/workflows/` | CI and Deploy |

## Servers and profiles

- **Servers** (admin dashboard › Servers, `servers` + `server_mods`, migration 015) are presets for a Project Zomboid
  game server: its mods, the marketplace it prices from (with that marketplace's Server Economy settings) and the
  services the editor offers for it (`stockroom`). Admins only; everyone can list enabled ones (`GET /api/servers`).
- **Profiles** are what used to be setups (`category_sets`): one of your PZ accounts on a server, with
  `server_id` and `player_name`. A new profile on a server copies the server's mods once; after that the list is the
  profile's own. The profile's server decides the marketplace (and so the ATM, store and Black Market prices), and its
  player name is always one of your seller names. Existing setups became OneLife profiles in migration 015.
- The **server menu** (top bar) shows the profile's server and its services: Stockroom, and Reset Stockroom books.
- **Profile settings** (`#settings` in the editor, `PATCH /api/sets/:id/settings`, migration 017) is where a profile's
  children live: server and player name, prices from (`marketplace_id`, else the server's), the names you sell as
  (`seller_names`), ATM sell % and other Server Economy overrides (`economy`), mods, .ini load/save and Stockroom. A new
  profile asks for prices from, sell-as names and ATM sell % up front. Migration 017 copied the old per-user
  marketplace choice and seller names into profiles.
- **Zomboid folder** (`web/zomboid-folder.js`): in Chrome and Edge the user connects `%USERPROFILE%\Zomboid`
  once (the handle is kept in IndexedDB); then file windows open in `mod_storage\eury_containers` (Better
  Containers, since its mod_storage update) or `Lua\Stockroom`, and .ini files load and save there in one click.
  Loading falls back to the old `Lua\BetterContainers`. A connection to the Lua folder from before the update still
  reaches Stockroom and the old folder, and asks for the Zomboid folder to save. Other browsers fall back to the
  normal file input.

## Stockroom

- Inventories belong to a profile (`stockroom_characters.set_id`). A character's identity drops the server's
  display name (it changes between saves), so re-imports stay one character; migration 017 merged duplicates. Each import that changed a character's
  inventory is kept (`stockroom_snapshots`, last 100), and **Changes** compares any two imports: what came in and went
  out, with the value change at average daily lows.
- **Targets** (`stockroom_targets`, migration 016): how many of an item to keep, how many items of a game category,
  or a market value to reach (everything or one category). The picker adds many at once: search, filter by
  category, tick items (or all shown) or categories, and give one number, or "what I have now + N". The Targets tab shows a progress ring and a bar per target,
  with what's missing and what buying the missing items would cost; item targets also get a column in the inventory.

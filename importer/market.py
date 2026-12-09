"""The market job: records every listing of every enabled marketplace, so the editor can show each item's
average, lowest and highest price over the whole history.

  python3 worker.py market     (an Azure Container Apps Job runs this every hour)

A marketplace's API answers pages of its current listings, for example
  GET https://api.onelifepz.com/portal/marketplace?search=&shop=&sort=newest&page=1&pageSize=100
  -> {"total": 3829, "meta": {"snapshot_updated_at": 1795460182}, "listings": [
        {"listing_id": "...", "full_type": "Base.Axe", "price": 120, "quantity": 1, "shop_name": "..."}, ...]}
The job reads every page (100 a time), skips a marketplace whose snapshot hasn't changed since the last crawl,
and stores each listing once per price it was seen at (market_listings). Prices are per item.

Only marketplaces an admin added are called, and only over https to public internet addresses: the address is
resolved first, every answer must be a public IP, and the connection goes to that checked IP (so a DNS answer
can't be swapped for an internal one between the check and the request). Redirects aren't followed.

Environment: DATABASE_URL, MARKET_MAX_PAGES (default 300), MARKET_ALLOW_PRIVATE=1 (tests only: allows http and
local addresses for a fake marketplace).
"""
import hashlib
import http.client
import ipaddress
import json
import math
import os
import re
import socket
import ssl
import time
import urllib.parse
from datetime import datetime, timezone

import worker
from worker import log

PAGE_SIZE = 100
MAX_BYTES = 8 * 1024 * 1024
FULL_TYPE = re.compile(r"^[A-Za-z0-9_\-]+\.[A-Za-z0-9_.\-]+$")


class MarketError(Exception):
    pass


# ------------------------------------------------------------------ safe HTTP
def _allow_private():
    return os.environ.get("MARKET_ALLOW_PRIVATE") == "1"


def _resolve(host, port):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as e:
        raise MarketError(f"Can't find {host}: {e}") from None
    addrs = list(dict.fromkeys(i[4][0] for i in infos))
    if not addrs:
        raise MarketError(f"Can't find {host}")
    if not _allow_private():
        for a in addrs:
            if not ipaddress.ip_address(a).is_global:
                raise MarketError(f"{host} points to a private or local address ({a}); only public sites are allowed")
    return addrs[0]


class _PinnedHTTPS(http.client.HTTPSConnection):
    """HTTPS to an address we already checked, still verifying the certificate for the real host name."""
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


def get_json(url, timeout=20):
    u = urllib.parse.urlsplit(url)
    if u.scheme != "https" and not (u.scheme == "http" and _allow_private()):
        raise MarketError("Marketplace addresses must start with https://")
    if not u.hostname:
        raise MarketError("That address has no host name")
    port = u.port or (443 if u.scheme == "https" else 80)
    ip = _resolve(u.hostname, port)
    conn = (_PinnedHTTPS if u.scheme == "https" else _PinnedHTTP)(u.hostname, port, ip, timeout)
    path = (u.path or "/") + (f"?{u.query}" if u.query else "")
    try:
        conn.request("GET", path, headers={"Accept": "application/json", "User-Agent": "bc-category-editor market job"})
        r = conn.getresponse()
        if r.status != 200:
            raise MarketError(f"The marketplace answered HTTP {r.status}")
        body = r.read(MAX_BYTES + 1)
    except (OSError, http.client.HTTPException) as e:
        raise MarketError(f"Couldn't reach the marketplace: {e}") from None
    finally:
        conn.close()
    if len(body) > MAX_BYTES:
        raise MarketError("The marketplace's answer was too large")
    try:
        return json.loads(body)
    except ValueError:
        raise MarketError("The marketplace didn't answer with JSON") from None


# ------------------------------------------------------------------ reading a marketplace
def page_url(api_url, page):
    u = urllib.parse.urlsplit(api_url)
    q = dict(urllib.parse.parse_qsl(u.query, keep_blank_values=True))
    q.update({"page": str(page), "pageSize": str(PAGE_SIZE)})
    q.setdefault("sort", "newest")
    return urllib.parse.urlunsplit((u.scheme, u.netloc, u.path, urllib.parse.urlencode(q), ""))


def clean_listing(x):
    """(listing_id, price, full_type, quantity, shop_name, owner_name) or None for anything malformed."""
    if not isinstance(x, dict):
        return None
    lid, ft, price = x.get("listing_id"), x.get("full_type"), x.get("price")
    if not isinstance(lid, str) or not lid or len(lid) > 200:
        return None
    if not isinstance(ft, str) or len(ft) > 200 or not FULL_TYPE.match(ft):
        return None
    if isinstance(price, bool) or not isinstance(price, (int, float)) or not math.isfinite(price) or price < 0 or price >= 1e12:
        return None
    qty = x.get("quantity")
    qty = qty if isinstance(qty, int) and not isinstance(qty, bool) and 0 <= qty < 2**31 else None
    shop = x.get("shop_name") if isinstance(x.get("shop_name"), str) else None
    owner = x.get("owner_display_name") if isinstance(x.get("owner_display_name"), str) else None
    return (lid, round(float(price), 2), ft, qty, shop[:120] if shop else None, owner[:120] if owner else None)


def snapshot_time(body):
    meta = body.get("meta") if isinstance(body.get("meta"), dict) else {}
    t = meta.get("snapshot_updated_at")
    if not isinstance(t, (int, float)):
        times = [x.get("snapshot_updated_at") for x in body.get("listings") or [] if isinstance(x, dict)]
        times = [t for t in times if isinstance(t, (int, float))]
        t = max(times) if times else None
    return datetime.fromtimestamp(int(t), timezone.utc) if t else None


def read_marketplace(api_url, known_snapshot=None):
    """(snapshot time, [listings]) or (snapshot time, None) when the snapshot is the one we already have."""
    first = get_json(page_url(api_url, 1))
    if not isinstance(first, dict) or not isinstance(first.get("listings"), list):
        raise MarketError("The answer has no \"listings\" list")
    snap = snapshot_time(first)
    if snap and known_snapshot and snap == known_snapshot:
        return snap, None
    total = first.get("total") if isinstance(first.get("total"), int) else len(first["listings"])
    pages = min(max(1, math.ceil(total / PAGE_SIZE)), int(os.environ.get("MARKET_MAX_PAGES", "300")))
    seen, raw = set(), list(first["listings"])
    for p in range(2, pages + 1):
        time.sleep(0.2)  # be gentle with someone else's server
        body = get_json(page_url(api_url, p))
        batch = body.get("listings") if isinstance(body, dict) else None
        if not isinstance(batch, list) or not batch:
            break
        raw.extend(batch)
    rows = []
    for x in raw:
        row = clean_listing(x)
        if row and (row[0], row[1]) not in seen:
            seen.add((row[0], row[1]))
            rows.append(row)
    return snap, rows


# ------------------------------------------------------------------ the job
def shop_key(owner, shop):
    """The owner and name of a shop as one key, the same as server/market-upload.js shopKey and its SQL."""
    return f"{(owner or '').lower()}|{(shop or '').lower()}"


SQL_KEY = "lower(coalesce(owner_name, '')) || '|' || lower(coalesce(shop_name, ''))"


def shop_checksums(rows):
    """{shop key: checksum of its listings}. The same listings (ids, prices, amounts, items) give the same checksum
    whatever order the API sends them in."""
    by_shop = {}
    for lid, price, ft, qty, shop, owner in rows:
        by_shop.setdefault(shop_key(owner, shop), []).append(f"{lid}\t{price:.2f}\t{qty}\t{ft}")
    return {k: hashlib.sha256("\n".join(sorted(v)).encode()).hexdigest() for k, v in by_shop.items()}


EMPTY = hashlib.sha256(b"").hexdigest()   # a shop the API no longer lists


def save(conn, market_id, snap, rows):
    """Record one full read of the API, merged with admins' uploads (server/market-upload.js), shop by shop.

    Each shop's listings get a checksum. While it stays the same from read to read, the API's data for the shop hasn't
    changed, even when the API's snapshot time has, so its "since" (market_shop_api) stays at the first read that had
    it. A shop an upload saw after that keeps its uploaded listings, and this read's listings for it are left out.
    """
    now = datetime.now(timezone.utc)
    with conn.cursor() as cur:
        # Locked, so an upload and this save never interleave.
        cur.execute("SELECT last_crawl_at FROM marketplaces WHERE id = %s FOR UPDATE", (market_id,))
        prev = cur.fetchone()[0]
        cur.execute("SELECT shop_key, checksum, since FROM market_shop_api WHERE marketplace_id = %s", (market_id,))
        before = {k: (c, t) for k, c, t in cur.fetchall()}
        sums = shop_checksums(rows)
        for k in before:
            sums.setdefault(k, EMPTY)
        # New data for a shop is as new as this read, or the API's snapshot time if that's earlier.
        fresh = min(now, snap) if snap else now
        since = {}
        for k, c in sums.items():
            old = before.get(k)
            # Same checksum, or none yet (a shop recorded before checksums): the data is as old as before.
            since[k] = old[1] if old and (old[0] == c or old[0] is None) else fresh
        cur.executemany("""INSERT INTO market_shop_api (marketplace_id, shop_key, checksum, since) VALUES (%s, %s, %s, %s)
                           ON CONFLICT (marketplace_id, shop_key) DO UPDATE SET checksum = EXCLUDED.checksum, since = EXCLUDED.since""",
                        [(market_id, k, c, since[k]) for k, c in sums.items()])
        # Shops an upload saw after the API's data for them last changed (or that the API has never listed).
        cur.execute("SELECT shop_key, observed_at FROM market_shop_seen WHERE marketplace_id = %s", (market_id,))
        held = [k for k, seen in cur.fetchall() if k not in since or seen > since[k]]
        if held:
            keep = set(held)
            rows = [r for r in rows if shop_key(r[5], r[4]) not in keep]
        # now() is the transaction's start time, so every listing in this read gets the same last_seen as
        # last_crawl_at: "current" listings are exactly those with last_seen = last_crawl_at.
        cur.executemany("""INSERT INTO market_listings (marketplace_id, listing_id, price, full_type, quantity, shop_name, owner_name, source)
                           VALUES (%s, %s, %s, %s, %s, %s, %s, 'api')
                           ON CONFLICT (marketplace_id, listing_id, price) DO UPDATE
                              SET last_seen = now(), quantity = EXCLUDED.quantity, shop_name = EXCLUDED.shop_name,
                                  owner_name = EXCLUDED.owner_name, full_type = EXCLUDED.full_type, source = 'api'""",
                        [(market_id, *r) for r in rows])
        if held and prev:
            # The held shops' uploaded listings stay current.
            cur.execute(f"""UPDATE market_listings SET last_seen = now()
                             WHERE marketplace_id = %s AND last_seen = %s AND {SQL_KEY} = ANY(%s)""", (market_id, prev, held))
        cur.execute("""UPDATE marketplaces SET last_checked_at = now(), last_crawl_at = now(), last_snapshot_at = %s,
                              last_listings = (SELECT count(*) FROM market_listings WHERE marketplace_id = %s AND last_seen = now()),
                              last_error = NULL WHERE id = %s""", (snap, market_id, market_id))
    conn.commit()
    return len(rows), len(held)


def cmd_market():
    with worker.connect() as conn:
        run_id = worker.start_run(conn, "market")
        with conn.cursor() as cur:
            # A marketplace never fully read with owners and a "current" marker (last_crawl_at) is read in full even
            # when its snapshot hasn't changed, so the current lowest price and seller show without waiting for one.
            cur.execute("""SELECT id, name, api_url, CASE WHEN last_crawl_at IS NULL THEN NULL ELSE last_snapshot_at END
                             FROM marketplaces WHERE enabled ORDER BY created_at""")
            markets = cur.fetchall()
        ok = failed = 0
        for market_id, name, api_url, known in markets:
            started = time.time()
            try:
                snap, rows = read_marketplace(api_url, known)
                if rows is None:
                    with conn.cursor() as cur:
                        cur.execute("UPDATE marketplaces SET last_checked_at = now(), last_error = NULL WHERE id = %s",
                                    (market_id,))
                    conn.commit()
                    log(f"{name}: no new snapshot since {known:%Y-%m-%d %H:%M} UTC")
                else:
                    saved, held = save(conn, market_id, snap, rows)
                    log(f"{name}: recorded {saved} listings in {time.time() - started:.0f}s"
                        + (f"; kept {held} shop(s) from a newer upload" if held else ""))
                ok += 1
            except Exception as e:  # noqa: BLE001 - one marketplace failing mustn't stop the others
                conn.rollback()
                msg = str(e) if isinstance(e, MarketError) else f"{type(e).__name__}: {e}"
                with conn.cursor() as cur:
                    cur.execute("UPDATE marketplaces SET last_checked_at = now(), last_error = %s WHERE id = %s",
                                (msg[:500], market_id))
                conn.commit()
                log(f"{name}: failed: {msg}")
                failed += 1
        worker.end_run(conn, run_id, len(markets), ok, failed,
                       None if not failed else f"{failed} of {len(markets)} marketplace(s) failed")
        log(f"Checked {len(markets)} marketplace(s): {ok} ok, {failed} failed")
        return ok

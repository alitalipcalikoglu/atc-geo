# atc-geo

Geo and reference lookups for the other services and your applications: IP address to country, city, coordinates, time zone and ASN from a MaxMind DB file read with a built-in reader (GeoLite2, DB-IP, IPinfo, GeoIP2), 249 countries with localized names, calling codes, currencies and time zones, currency symbols and decimals, zone offsets and DST right now, E.164 phone normalization, great-circle distance, and your own place collections with nearby search. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage is SQLite via `node:sqlite` (built into Node 22.13+); names and offsets come from Node's ICU. The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set GEO_API_KEYS; MMDB_PATH for IP geolocation
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory and the MMDB files):

```bash
docker build -t atc-geo .
docker run -p 3012:3012 -v atc-geo-data:/data -v /var/lib/geo:/mmdb:ro -e MMDB_PATH=/mmdb/GeoLite2-City.mmdb --env-file .env atc-geo
# with MMDB_REFRESH_URL the MMDB directory must be writable: mount it without :ro
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **IP lookup** classifies the address first (`public`, `private`, `loopback`, `link-local`, `multicast`, `reserved`, `unspecified`) and consults the database only for public ones. Results have one shape whatever the vendor: country (enriched with calling codes, currency, EU flag), registered country, continent, region, city, postal code, coordinates with accuracy radius, time zone, ASN, `network` (the matched record as a masked CIDR, `81.0.0.0/8`) and `flags`. Databases reload in place (`POST /v1/database/reload` or `SIGHUP`); a failed reload keeps the previous data.
- **CIDR lookup** (`POST /v1/ip/cidr`, up to 100 networks): host bits are cleared, the network address is looked up, and the answer names the database record it hit (`matchedNetwork`) and whether the requested range is wider than that record (`spansMultiple`: other parts of it may geolocate differently).
- **MMDB refresh** (`MMDB_REFRESH_URL` + `MMDB_REFRESH_SHA256_URL`, every `MMDB_REFRESH_HOURS`): the file is downloaded next to `MMDB_PATH`, checked against the published SHA-256, decompressed when the URL ends in `.gz`, validated with real lookups, renamed over `MMDB_PATH` (a `<path>.sha256` sidecar is rewritten in the same tick) and reloaded. Any failure deletes the temp files, keeps the current file and is tried again after 5 minutes, doubling up to the interval. The first run is due when the file is older than the interval. See [examples/mmdb-refresh.md](examples/mmdb-refresh.md).
- **Network flags** (`IP_FLAGS_FILE`): a CSV of `cidr,flag` lines, flags `vpn`, `hosting`, `tor`, `proxy`, matched with a prefix trie per address family; every IP lookup returns `flags: [...]` (every matching prefix counts, so a `/16` inside a flagged `/8` gets both). Loaded at start and on `SIGHUP`; a file with a bad line is rejected whole and the previous list keeps serving.
- **Time zone from coordinates** (`TZ_FILE`, a GeoJSON FeatureCollection of `tzid` polygons such as a timezone-boundary-builder release): point in polygon (holes respected, the smallest overlapping polygon wins) with a 1-degree grid index over polygon bounding boxes. A point no polygon covers gets the nautical zone of its longitude (`Etc/GMT+2`, `source: "nautical"`). Without a loaded file the route answers `503 TIMEZONE_UNAVAILABLE` and `/v1/info` omits `timezone-lookup`.
- **Reference data**: countries (alpha-2, alpha-3, numeric, continent, EU, calling codes, currency, primary IANA zones, flag), currencies (name, symbol, decimals, users), time zones (offset, abbreviation, DST state, local time, countries). Names in any language ICU knows.
- **Phone**: E.164 normalization from the calling-code table with trunk-prefix handling and shared-code disambiguation, number type and validity from the national plans in `src/data/phone-plans.json`, length only elsewhere.
- **Distance**: haversine km/m/mi and bearing.
- **Places**: named collections of `{ id, name, lat, lng, attrs }`, upserted all-or-nothing; nearby search within a radius with attribute filters, nearest first; reverse lookup (`GET /v1/reverse`: the nearest 1-10 places to a point, in one collection or across all, widening the search up to `MAX_RADIUS_KM`); name search (`GET /v1/places/search`: names starting with `q`, case, accents and spacing ignored, cursor-paged).
- **Keys** are `id:secret[:role]` with the platform roles `read`, `write`, `readwrite` (default), `admin` (does everything `readwrite` does). A key without the role gets `403 FORBIDDEN` before the body is validated.

## Boundaries

**Purpose:** IP geolocation, phone normalization, distance, and place-collection lookups.

**Responsibilities:** IP/ASN lookup via MMDB, CIDR lookups and operator network flags; periodic verified MMDB download; E.164 phone normalization; distance calculation; time zone from coordinates over operator-supplied polygons; place collection CRUD, nearby search, reverse lookup and name search; manual and SIGHUP-triggered reloads.

**Non-responsibilities:** not authoritative for the MMDB data itself — it consumes a third-party database file and does not maintain or verify its accuracy beyond the optional byte-level checksum described in "Security notes" (a mismatch rejects the file; it says nothing about whether the data inside it is correct). Place collections are a convenience store, not a general-purpose geospatial database.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`: `VALIDATION_FAILED`, `INVALID_IP`, `INVALID_CIDR`, `INVALID_COORDINATES`, `INVALID_PHONE`, `INVALID_PLACE`, `INVALID_QUERY`, `INVALID_CURSOR` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `COUNTRY_NOT_FOUND`, `CURRENCY_NOT_FOUND`, `TIMEZONE_NOT_FOUND`, `COLLECTION_NOT_FOUND`, `PLACE_NOT_FOUND`, `NOT_FOUND` (404); `COLLECTION_EXISTS`, `DATABASE_RELOAD_FAILED`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `BATCH_TOO_LARGE` (413); `RATE_LIMITED` (429); `DATABASE_UNAVAILABLE`, `TIMEZONE_UNAVAILABLE` (503). Full contract: [openapi.yaml](openapi.yaml). `lang` (BCP 47) is accepted by every reference endpoint; an invalid tag or a language without data gets `DEFAULT_LANG`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, IP database when configured; cached 10 s); service identity (version, API version, capabilities, schema version, service-core version). |
| GET | `/v1/ip/:ip`, `/v1/ip/self` | read | Geolocation of an address, or of the caller (`self` is the socket peer, or the forwarded client address when the peer is one of the `TRUSTED_PROXIES`; behind an unlisted gateway, the gateway's own address). |
| POST | `/v1/ip/batch` | read | `{ ips: [...], lang? }` → per-address results or errors. |
| POST | `/v1/ip/cidr` | read | `{ cidrs: [≤100], lang? }` → per network: `network`, `address`, `prefixLength`, `matchedNetwork`, `spansMultiple`, `lookup`; more than 100 is `413 BATCH_TOO_LARGE`. |
| GET / POST | `/v1/database`, `/v1/database/reload` | read / write | Loaded databases, build dates, lookup counters, refresh schedule and runs, flags list, time zone polygons; reload the IP databases. |
| GET | `/v1/timezone` | read | `lat`, `lon`, `lang?` → `{ zone, source: polygon\|nautical, timezone }` from `TZ_FILE`; `503 TIMEZONE_UNAVAILABLE` without it. |
| GET | `/v1/countries`, `/v1/countries/:code` | read | `q`, `continent`, `eu`, `currency`, `lang`; one country by alpha-2, alpha-3 or numeric code. |
| GET | `/v1/currencies`, `/v1/currencies/:code` | read | Currencies in use with symbol, decimals, countries. |
| GET | `/v1/timezones`, `/v1/timezones/:name` | read | `country`, `q`; one zone with current offset and DST state. |
| GET / POST | `/v1/phone`, `/v1/phone/batch` | read | `number`, `country?` → E.164, country candidates, validity, number type (national plans for TR, NANP, GB, DE, FR, NL, ES, IT, RU, KZ, AZ). |
| GET | `/v1/distance` | read | `from=lat,lng&to=lat,lng` → km, m, mi, bearing. |
| GET / POST | `/v1/collections` | read / write | Collections with place counts; `{ name, description? }` → `201`. |
| GET / PATCH / DELETE | `/v1/collections/:name` | read / write | One collection; description; delete with its places. |
| POST | `/v1/collections/:name/clear` | write | Remove every place → `{ removed }`. |
| PUT / GET | `/v1/collections/:name/places` | write / read | `{ places: [...] }` upsert → `{ created, updated, total }`; browse (`limit`, `cursor`). |
| GET / DELETE | `/v1/collections/:name/places/:id` | read / write | One place; delete. |
| GET | `/v1/collections/:name/nearby` | read | `lat`, `lng`, `radius` (km), `limit`, `filter.<key>=v` → nearest places with distance and bearing. |
| GET | `/v1/reverse` | read | `lat`, `lon`, `collection?`, `limit?` (1-10, default 1) → `{ from, searchedKm, items, nextCursor: null }`, nearest first with collection, distance and bearing. |
| GET | `/v1/places/search` | read | `q`, `collection?`, `limit?` (1-100, default 20), `cursor?` → `{ q, items, nextCursor }`, names starting with `q`. |
| GET | `/v1/stats` | read | Database info, counts, sizes. |
| GET | `/metrics` | read | Prometheus text: lookups by result, database loaded and build epoch (`geo_mmdb_built_at`), refresh runs by result, flag entries, time zone polygons, collections, places, database size, uptime. |

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor` (opaque; anything else is `400 INVALID_CURSOR`). Reference lists and collections are complete (`nextCursor: null`); nearby results are the nearest `limit` places and also end with `nextCursor: null` (a top-N, not a page: widen the radius or raise `limit` for more, a documented exception); reverse results are a top-N without a cursor; places page by name; name search pages by normalised name. Collection names and place ids are natural keys; a place id is 1-200 characters of any text and a place name up to 200 characters. Place cursors carry the full position (name, collection, id), so they keep working when the last place of a page is deleted; their limit is 3342 characters, the worst case of those lengths once JSON-escaped and base64url-encoded.
- Collection creation and clear honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`. Lookups and batch lookups are read-only.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

Environment only; see [.env.example](.env.example). Required: `GEO_API_KEYS`. Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after SIGTERM; the force-exit budget is 5 000 + `AUDIT_DRAIN_MS` + 5 000 = 15 000 ms by default and PM2's `kill_timeout` (20 000) must stay above it, see [docs/READINESS.md](docs/READINESS.md). IP geolocation needs `MMDB_PATH` (and optionally `ASN_MMDB_PATH`); see [examples/ip-databases.md](examples/ip-databases.md) for free databases. Optional: `MMDB_REFRESH_URL` + `MMDB_REFRESH_SHA256_URL` (https; both or neither; need `MMDB_PATH` in a writable directory; exclude `MMDB_SHA256`), `MMDB_REFRESH_HOURS` (default 24, 1-480), `ALLOW_INSECURE_URLS` (default false: plain http for those URLs, local installs only), `IP_FLAGS_FILE`, `TZ_FILE`. Notable: `MMDB_MAX_AGE_DAYS` (default 60; `/ready` shows `ipDatabase.ageDays` and `stale`, `/metrics` has `geo_database_stale`), `MMDB_SHA256` / `ASN_MMDB_SHA256` (optional checksum verification, see "Security notes"), `DEFAULT_LANG`, `MAX_BATCH`, `MAX_POINTS`, `MAX_RADIUS_KM`, `RATE_LIMIT_MAX`, `TRUSTED_PROXIES` (needed for `/v1/ip/self` behind a proxy), `TLS_CERT_PATH` / `TLS_KEY_PATH`.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

## Security notes

- API keys: compared in constant time against every configured key (SHA-256 digest + `timingSafeEqual`, no early exit), so timing never reveals whether, or which, key matched (`@atc-web/atc-service-core/auth`, `ApiKeyAuth`).
- Roles: `read`/`write`/`readwrite`, enforced per route (`ApiKeyAuth.require`); no per-collection scoping — any `read`/`write` key can reach every place collection.
- MMDB checksum verification (Stage 10): when `MMDB_SHA256` / `ASN_MMDB_SHA256` is set, or a `<path>.sha256` sidecar file exists next to the database, the SHA-256 of the file's bytes is checked before it is parsed as an MMDB, on every load and reload; a mismatch rejects the candidate and keeps the previously loaded database serving. The env var takes precedence over the sidecar file when both are present. Checksum verification is optional and never blocks startup: with neither an env var nor a sidecar present, a database loads unverified as before. A freshly opened database is additionally validated with real lookups against known public IPs before it replaces the one currently serving; a candidate that fails either check never goes live.
- MMDB refresh: both URLs must be https (unless `ALLOW_INSECURE_URLS=true`), and so must the final URL after redirects; the published SHA-256 must match the downloaded bytes, and the candidate passes the same open-and-validate gate as a reload before it is renamed over `MMDB_PATH`. Download size is capped at 1 GiB (2 GiB decompressed). URLs are never logged or returned (a vendor license key in the query stays private).
- Request bodies capped at `BODY_LIMIT` (default 2 MiB, sized for place uploads); `Cache-Control: no-store` on every response.
- Container runs as the unprivileged `node` user.

## Code layout

```
src/
  config.js                 Config.fromEnv, key parsing
  db.js                     SQLite connection, migrations, transactions (collections, places)
  application.js            composition root, lifecycle, SIGHUP reload
  geo/ip-address.js         IPv4/IPv6 parsing to 16 bytes, special-range classification (node:net BlockList)
  geo/mmdb.js               MaxMind DB reader: search tree, data section, pointers, metadata
  geo/geo-point.js          coordinate validation, haversine, bearing, bounding boxes
  geo/prefix-trie.js        binary prefix trie with flag bitmasks (IP_FLAGS_FILE)
  geo/timezone-index.js     time zone polygons, grid index, point in polygon, nautical zones
  geo/name-normalizer.js    search form of place names
  domain/ip-flags.js        IP_FLAGS_FILE loading and lookups
  domain/timezone-locator.js  TZ_FILE loading, /v1/timezone
  domain/zone-clock.js      time zone offsets and names, one Intl formatter per zone
  domain/recent-map.js      size-limited map behind the name caches
  domain/mmdb-refresher.js  MMDB_REFRESH_URL download, verify, swap, reload
  domain/ip-lookup.js       normalised geolocation over city/country and ASN databases, reload
  domain/reference.js       countries, currencies, time zones over data/countries.json + Intl
  domain/phone.js           E.164 normalisation, national plans from data/phone-plans.json
  domain/places-service.js  collections, all-or-nothing upserts, nearby search
  data/countries.json       249 rows: codes, continent, calling codes, currency, zones, EU
  store/                    CollectionStore, PlaceStore
  http/geo-api.js           Fastify routes, error mapping, probes, metrics
  http/api-key-auth.js      constant-time bearer auth, roles
test/                       node:test suites; test/mmdb-writer.js builds MMDB files for the reader tests
examples/                   one walkthrough per feature
```

## Out of scope by design

- Geocoding and address normalization (street address to coordinates and back): needs a map dataset or a provider; call one from your application and store the result in a place collection if you need nearby search on it.
- Bundled time zone polygons: `/v1/timezone` answers from the file you configure in `TZ_FILE`; the service ships none.
- MaxMind's `.tar.gz` downloads: `MMDB_REFRESH_URL` must serve the `.mmdb` file itself or a gzip of it (DB-IP Lite, IPinfo, a mirror you control).
- Reverse geocoding to addresses: `/v1/reverse` returns your own places, not street addresses.
- National phone numbering plans beyond the common ones in `src/data/phone-plans.json` (Turkey, NANP, UK and Crown dependencies, Germany, France, the Netherlands, Spain, Italy, Russia, Kazakhstan, Azerbaijan): elsewhere the service validates E.164 shape and country only. The plans are simplified to number type and length; operator ranges, portability and whether a number is assigned are not known.
- Spatial queries beyond radius search (polygons, routing): use PostGIS or a routing engine.

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## Scaling model

Single-node stateful for place collections (one process owns the SQLite file); the IP/reference
lookups are read-only and in-memory once loaded, which would scale independently if ever split out
— it is not split out today, so the service as a whole is classified single-node.

## Observability

Accepts an inbound `X-Request-Id` of up to 128 characters (a longer one is replaced by a fresh id) and logs it via Fastify's default request
logging. Also parses an inbound `traceparent`, trusted only from one of the `TRUSTED_PROXIES` — the caller's
trace-id is continued with a fresh span-id for this hop, both logged as `traceId`/`spanId` via
`@atc-web/atc-service-core`'s `registerRequestContext`. See
[OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md).

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

Back up the database (place collections); the MMDB file is a vendor download, not this service's
own state, and is not part of the backup (nor are `IP_FLAGS_FILE` and `TZ_FILE`, which you supply). Use `stack backup`/`stack restore` from the workspace
root (see `atc-stack/docs/UPGRADE.md`) to do this consistently alongside the rest of the stack. On
every start, before applying a pending migration to an existing database, the service itself also
snapshots the file to `DB_PATH.pre-v<N>-<timestamp>` (directory overridable with
`DB_BACKUP_DIR`) — a manual last resort if `stack restore` is unavailable.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it.

See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## License

MIT, Ali Talip CALIKOGLU.

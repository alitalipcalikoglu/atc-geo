# geo readiness contract

## Purpose

IP geolocation (own MaxMind DB reader over GeoLite2/GeoIP2/DB-IP/IPinfo-format files, no vendor
library), 249-country reference data (calling codes, currencies, time zones), currency and time
zone lookups via ICU, E.164 phone normalisation, great-circle distance, and your own named place
collections with radius search, reverse lookup and name search, CIDR lookups, operator network
flags (`IP_FLAGS_FILE`), time zone from coordinates over operator-supplied polygons (`TZ_FILE`), and an
optional periodic MMDB download (`MMDB_REFRESH_URL`). Out of scope: geocoding, national phone
numbering plans, spatial queries beyond radius search.

## Dependencies

audit (`AUDIT_URL`/`AUDIT_API_KEY`), optional, both-or-neither. The MMDB refresh source
(`MMDB_REFRESH_URL` + `MMDB_REFRESH_SHA256_URL`), optional, https only: an unreachable source fails the
run (`geo_mmdb_refresh_total{result="failed"}`) and the current file keeps serving; it is never a
readiness dependency. The MMDB files, `IP_FLAGS_FILE`, `TZ_FILE` and `data/countries.json` are local
files.

## Persistence

SQLite (`DB_PATH`): `collections` and `places` only (place data you upload) — standard migration
mechanism, two migrations: the base schema, and v2 (`places.name_norm` plus the name-search and
cross-collection coordinate indexes; rows from v1 get `name_norm` once when `PlaceStore` opens). The MMDB files (`MMDB_PATH`, optional; `ASN_MMDB_PATH`, optional) are read entirely into
memory at load time (`readFileSync` into a `Buffer`); `data/countries.json` (bundled with the code)
is a plain, versioned JSON table, not written to at runtime.

## Health endpoint

`GET /health`: static `{"status":"ok"}`.

## Readiness endpoint

`GET /ready`: `db.ping()` **and**, when `MMDB_PATH` is configured, that the IP database is actually
loaded. Cached 10 s. Read-only. A failure answers `503 { status: 'unavailable', error: 'a dependency is not
ready' }` and logs the cause (never returned: the route needs no credentials).

## Graceful shutdown

SIGTERM/SIGINT → `app.close()` → `MmdbRefresher.stop()` (clears the timer, aborts a download in
progress and removes its temp files; an abort settles at once, so the budget below does not grow) →
`audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the
buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()`
(one last request per pending batch, no backoff; what still fails is lost and logged once) → close the
database → exit 0. The force-exit budget is derived, not fixed: `Config.forceExitMs` = 5 000 (request
drain; lookups are database and MMDB reads) + `AUDIT_DRAIN_MS` (5 000) + 5 000 margin = 15 000 ms by
default; PM2 `kill_timeout` is 20 000 ms and must stay above it (`test/shutdown.test.js` checks the
default). An unhandled rejection runs the same steps and exits 1. `SIGHUP` is handled separately, not
as a shutdown signal: it reloads the IP databases, `IP_FLAGS_FILE` and `TZ_FILE` (each keeps its
previous data on failure), the process keeps running.

## Resource limits

`MAX_BATCH` (IPs/phone numbers per batch call), `MAX_POINTS` (places per collection),
`MAX_RADIUS_KM` (largest radius a nearby query may ask for). `max_memory_restart`: 600M — the MMDB
file is held entirely in memory (a GeoLite2-City file is roughly 70 MB; larger commercial databases
need a correspondingly higher ceiling, noted in `ecosystem.config.cjs`).

## Timeouts

None in the request path — every lookup is served from in-memory data or the local SQLite file (the
audit forwarder is fire-and-forget, off the request path). The MMDB refresh runs off the request
path: 30 s for the checksum fetch, 15 min for the download, at most 1 GiB downloaded and 2 GiB
decompressed.

## Retry policy

The MMDB read path is synchronous and in-memory, nothing to retry. A failed scheduled refresh is retried
after 5 minutes, doubling up to `MMDB_REFRESH_HOURS`. A manual database reload
(`POST /v1/database/reload`) is a one-shot operation the caller repeats if it wants to try again.

## Idempotency

`PUT /v1/collections/:name/places` upserts by place `id`, all-or-nothing per call (one bad row
rejects the whole batch, nothing partially written). A database reload is naturally idempotent:
reloading the same file twice leaves the same data loaded.
`POST /v1/collections` and `POST /v1/collections/:name/clear` honour `Idempotency-Key` (core
`Idempotency`, 24 h, per API key and caller): a repeat replays the first 2xx answer.

## Backup

Place collections (the database) only — the MMDB files are a vendor download, not this service's
own state, and `data/countries.json` ships with the code.

## Restore

Restore the database and restart; separately ensure the MMDB file at `MMDB_PATH` is present (it is
not part of the database backup).

## Metrics

`GET /metrics`: `geo_collections`, `geo_places_total`, `geo_db_bytes`, `geo_database_loaded`,
`geo_database_build_epoch`, `geo_mmdb_built_at` (same value under the name the refresh alerts use),
`geo_ip_flags_entries`, `geo_timezone_polygons` are computed live (durable, or a fact about the
loaded file, not a counter). `geo_ip_lookups_total{result}` and
`geo_mmdb_refresh_total{result="updated|unchanged|failed"}` (only with `MMDB_REFRESH_URL`) are
process-local counters since start. Alert on a rising `failed`, or on `time() - geo_mmdb_built_at`
growing past twice the vendor's release cycle.

`audit_forward_enabled`, `audit_forward_events_total{result}`, `audit_forward_pending` and
`audit_forward_refused_status` cover audit forwarding (process-local, reset on restart):
alert on a rising `dropped`, a `pending` that does not drain or a non-zero `refused_status`.

## Logging

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify's default request logging (with the inbound `X-Request-Id` of up to 128 characters).
Redacts `authorization`.

## Tracing

Accepts an inbound `X-Request-Id` of up to 128 characters (a longer one is replaced by a fresh id). Also parses an inbound `traceparent` via
`@atc-web/atc-service-core`'s `registerRequestContext`, trust-gated on `TRUSTED_PROXIES` (same boundary as
`X-Forwarded-*`): trusted, the caller's trace-id is continued with a fresh span-id; untrusted or
malformed, a fresh trace is started. Both `traceId`/`spanId` are logged on every request line. See
[OBSERVABILITY.md](../../atc-stack/docs/OBSERVABILITY.md).

## Security model

API keys (`id:secret[:role]`, roles `read`/`write`/`readwrite`; write covers collections, places,
and database reload). The MMDB file is checksum-verified before every load and reload: an expected
SHA-256 (`MMDB_SHA256`/`ASN_MMDB_SHA256`, or a `<path>.sha256` sidecar file) is compared against the
file on disk before it's parsed, and a mismatch aborts the load — a candidate file is also opened
and validated with real lookups before it's ever swapped in, so a corrupted or unverified file never
becomes the live database. No verification is performed if no expected checksum is configured either
way (env var or sidecar) — that is an operator configuration choice, not an implicit trust decision
the code makes for you. No secret rotation beyond changing the key list.

## Scaling model

**A for lookups and reference data** (in-memory, read-only once loaded — any number of instances
could serve identical answers from identical files with no coordination), **B for place
collections** (one process owns the SQLite file). Overall classified **B** because one process owns
both, and there is no supported way to run the SQLite-backed half on more than one instance today.

## Single-node / multi-node guarantees

One process per database file, matching every other stateful service here; the read-only, in-memory
half (IP/reference lookups) would be safe to scale independently if it were ever split out, but it
is not split out today — `docs/READINESS.md`'s classification is for the service as shipped.

## Known failure modes

- A configured but unreadable/corrupt MMDB file at startup: recorded as a load error, `/ready`
  answers 503 for the "loaded" check, IP lookups answer `503 DATABASE_UNAVAILABLE`; every other
  feature (reference data, phone, distance, places) is unaffected.
- Manual reload failure (bad new file): as of Stage 0, `POST /v1/database/reload` answers
  `409 DATABASE_RELOAD_FAILED` with the reason, the previous, still-working database keeps serving
  — before Stage 0 this path threw an opaque 500 and left the recorded error stale, contradicting
  what the docs already claimed.
- MMDB decoder given a truncated-but-not-obviously-invalid file: the reader has no exhaustive
  bounds checking against every offset it reads (`src/geo/mmdb.js`) — a crafted or corrupted file
  could throw at lookup time rather than at load time; low risk in practice since the file is
  operator-supplied, not attacker-controlled, but noted as a known gap, not fixed in this stage.
- Two instances pointed at the same database file: unsupported; avoid.
- MMDB refresh failure (source down, checksum mismatch, a file that fails validation, an http
  redirect): the run is counted as `failed` with the reason in `/v1/database.refresh.lastError`, its
  temp files are removed and the current file keeps serving; the next run is 5 minutes later, doubling
  with every further failure up to the interval.
- A bad `IP_FLAGS_FILE` or `TZ_FILE` at start: logged, the feature stays off (`flags: []`; `/v1/timezone`
  answers `503 TIMEZONE_UNAVAILABLE` and `/v1/info` omits `timezone-lookup`); a bad file on SIGHUP keeps
  the previous data.

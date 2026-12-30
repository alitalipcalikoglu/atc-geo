# Automatic MMDB refresh

The service can download a new city database on a schedule, verify it, swap it in and reload it, so `MMDB_PATH` never goes stale.

## Configure

```bash
MMDB_PATH=/var/lib/geo/dbip-city-lite.mmdb
MMDB_REFRESH_URL=https://mirror.example.com/geo/dbip-city-lite.mmdb.gz
MMDB_REFRESH_SHA256_URL=https://mirror.example.com/geo/dbip-city-lite.mmdb.gz.sha256
MMDB_REFRESH_HOURS=24
```

- Both URLs are required, and both must be https. `ALLOW_INSECURE_URLS=true` allows plain http for a local install.
- The checksum file is in `sha256sum` format: a 64-character hex digest, optionally followed by a file name.
- A URL whose path ends in `.gz` is decompressed after the checksum check, because the vendor's digest covers the archive.
- The directory of `MMDB_PATH` must be writable. The temp files are created there, so the final rename is atomic.
- `MMDB_SHA256` cannot be combined with refresh, because a pinned digest would reject every new release. A `<path>.sha256` sidecar works: the refresh rewrites it for every new file.

## What one run does

1. Fetch the checksum (30 s timeout). If it equals the digest of the current file, or of the last archive applied, the run ends as `unchanged`.
2. Stream the file to `.<name>.<random>.download` next to `MMDB_PATH`, hashing it on the way. The download is capped at 1 GiB and 15 minutes.
3. Compare the digests. A mismatch fails the run.
4. Decompress `.gz` downloads, capped at 2 GiB.
5. Open the candidate and run the validation lookups that a manual reload uses.
6. Rename the candidate over `MMDB_PATH`, rewrite the sidecar if one exists, and reload.

Any failure before step 6 deletes the temp files and keeps the current file serving.

## Schedule

The first run is due when the file is older than `MMDB_REFRESH_HOURS`, or at once when the file is missing. After that, runs repeat every interval. A failed run is tried again after 5 minutes, then 10, 20 and so on up to the interval, until one succeeds; `nextAt` shows the time. A restart does not download again while the file is fresh.

## Watch it

```bash
gcurl $GEO/v1/database | jq .refresh
```

```json
{
  "enabled": true, "everyHours": 24, "running": false,
  "lastAttemptAt": "2026-12-13T03:00:00.000Z", "lastResult": "updated", "lastError": null,
  "lastSuccessAt": "2026-12-13T03:00:00.000Z", "nextAt": "2026-12-14T03:00:00.000Z",
  "runs": { "updated": 1, "unchanged": 0, "failed": 0 }
}
```

```
geo_mmdb_refresh_total{result="updated"} 1
geo_mmdb_refresh_total{result="unchanged"} 0
geo_mmdb_refresh_total{result="failed"} 0
geo_mmdb_built_at 1765594800
```

Alert on a rising `failed` count, or on `time() - geo_mmdb_built_at` growing past twice the vendor's release cycle.

## Failures

| Cause | `lastError` begins with |
|---|---|
| Checksum URL down or not 2xx | `checksum URL answered 503` |
| Checksum file malformed | `checksum file does not start with a 64-character SHA-256 hex digest` |
| Download corrupted or replaced | `checksum mismatch: published …, downloaded …` |
| Not an MMDB file | `not an MMDB file: metadata marker missing` |
| A redirect to http | `refusing a non-https URL` |
| Shutdown during a download | `shutting down` (the download is aborted and the temp files are removed) |

URLs are never logged or returned, so a license key in the query string stays private.

## Pitfalls

- MaxMind serves `.tar.gz` archives. A tar archive is not unpacked: point `MMDB_REFRESH_URL` at the `.mmdb` file itself, at a gzip of it, or at a mirror you control.
- During the reload the old and the new database are both in memory for a moment. Leave room under `max_memory_restart`.

# CIDR lookups

`POST /v1/ip/cidr` looks up whole networks: the network address of each CIDR is looked up, and the answer names the database record it hit. Use it to label the ranges in a firewall list, a customer's allowlist or an abuse report.

## Request

```bash
gcurl -X POST $GEO/v1/ip/cidr -d '{
  "cidrs": ["81.5.6.7/16", "8.8.8.0/24", "2a02:6b8:1::/48", "10.0.0.0/8", "not-a-network"],
  "lang": "en"
}'
```

## Response

```json
{
  "items": [
    {
      "cidr": "81.5.6.7/16", "ok": true,
      "result": {
        "network": "81.5.0.0/16", "address": "81.5.0.0", "prefixLength": 16,
        "matchedNetwork": "81.0.0.0/8", "spansMultiple": false,
        "lookup": { "ip": "81.5.0.0", "kind": "public", "found": true, "network": "81.0.0.0/8", "country": { "code": "TR", "...": "..." }, "flags": [], "...": "..." }
      }
    },
    { "cidr": "8.8.8.0/24", "ok": true, "result": { "network": "8.8.8.0/24", "matchedNetwork": "8.8.8.0/24", "spansMultiple": false, "...": "..." } },
    { "cidr": "2a02:6b8:1::/48", "ok": true, "result": { "network": "2a02:6b8:1::/48", "matchedNetwork": "2a02:6b8::/32", "...": "..." } },
    { "cidr": "10.0.0.0/8", "ok": true, "result": { "lookup": { "kind": "private", "found": false, "...": "..." }, "...": "..." } },
    { "cidr": "not-a-network", "ok": false, "error": { "code": "INVALID_CIDR", "message": "\"not-a-network\" is not an IP network (address/prefix)" } }
  ]
}
```

- `network` is the CIDR with host bits cleared: `81.5.6.7/16` becomes `81.5.0.0/16`. A bare address is a host route (`/32` or `/128`).
- `lookup` is the normal IP lookup of `address`, flags included.
- `matchedNetwork` is the database record that answered. It is `null` when the address is not covered.
- `spansMultiple: true` means the requested range is wider than that record (for example a `/16` that hit a `/24` record). The rest of the range may geolocate differently; split it and look up the parts.
- `::ffff:1.2.3.0/120` is treated as the IPv4 network `1.2.3.0/24`.

## Limits and errors

| Case | Answer |
|---|---|
| More than 100 networks | `413 BATCH_TOO_LARGE`, before the items are validated |
| Empty list, unknown field | `400 VALIDATION_FAILED` |
| One bad network | that item answers `ok: false` with `INVALID_CIDR`; the others are answered |
| No city database | public networks answer `ok: false` with `DATABASE_UNAVAILABLE` |

## Pitfalls

- Only the network address is looked up. A range whose first address is not covered answers `found: false`, even when a later part of it is covered.
- The limit of 100 is fixed. It does not follow `MAX_BATCH`, which applies to `/v1/ip/batch` and `/v1/phone/batch`.

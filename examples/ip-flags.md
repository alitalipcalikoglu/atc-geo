# Network flags

`IP_FLAGS_FILE` names a CSV of networks you want to mark. Every IP lookup then returns the flags of the networks that contain the address. Use it to step up verification for logins from VPNs, Tor exits or hosting providers.

## The file

```csv
cidr,flag
# exits from the public Tor list, refreshed nightly by cron
185.220.100.0/22,tor
# cloud ranges
3.0.0.0/9,hosting
2600:1f00::/24,hosting
# a commercial VPN
45.83.88.0/22,vpn
45.83.88.17,proxy
```

- There is one `cidr,flag` per line. The flag is `vpn`, `hosting`, `tor` or `proxy`, case-insensitive.
- Blank lines, `#` comments and a `cidr,flag` header are allowed. A bare address counts as `/32` or `/128`.
- A network may appear on several lines with different flags.

## What lookups answer

```bash
gcurl $GEO/v1/ip/45.83.88.17 | jq .flags
```

```json
["vpn", "proxy"]
```

Every prefix that contains the address counts, so `45.83.88.17` gets both `vpn` (from the `/22`) and `proxy` (from its own line). Flags come in the order `vpn`, `hosting`, `tor`, `proxy`. Without a file, or when nothing matches, `flags` is `[]`. Flags also apply to private and reserved addresses, and to `/v1/ip/batch` and `/v1/ip/cidr` results.

## Reload

```bash
cp new-flags.csv /etc/geo/flags.csv && pm2 sendSignal SIGHUP atc-geo
```

A file with any bad line is rejected as a whole. The log names the line, for example `line 12: flag "bot" is not one of vpn, hosting, tor, proxy`, and the previous list keeps serving.

```bash
gcurl $GEO/v1/database | jq .flags
```

```json
{ "configured": true, "loaded": true, "entries": 5, "byFlag": { "vpn": 1, "hosting": 2, "tor": 1, "proxy": 1 }, "loadedAt": "...", "modifiedAt": "...", "error": null }
```

`geo_ip_flags_entries` in `/metrics` is the number of lines loaded. `/v1/info` lists `ip-flags` while a list is loaded.

## Pitfalls

- The service does not fetch lists itself. Build the CSV with your own job, then send `SIGHUP`.
- A flag says the address is inside a listed range, and nothing more. Treat it as a risk signal, not a verdict.

# Time zone from coordinates

`GET /v1/timezone?lat=&lon=` answers the IANA zone of a coordinate from the polygons in `TZ_FILE`.

## Set up

Download a release of [timezone-boundary-builder](https://github.com/evansiroky/timezone-boundary-builder), for example `timezones-1970.geojson.zip` or `timezones-with-oceans-1970.geojson.zip`, unzip it, and point `TZ_FILE` at the `.geojson`:

```bash
TZ_FILE=/var/lib/geo/combined-1970.json
```

Any GeoJSON FeatureCollection works if each feature has `properties.tzid` and a Polygon or MultiPolygon geometry. The file is loaded at start and on `SIGHUP`. A file that fails to parse keeps the previous polygons serving.

## Request

```bash
gcurl "$GEO/v1/timezone?lat=41.0082&lon=28.9784&lang=tr"
```

```json
{
  "lat": 41.0082, "lon": 28.9784, "zone": "Europe/Istanbul", "source": "polygon",
  "timezone": { "name": "Europe/Istanbul", "offset": "+03:00", "dst": false, "...": "..." }
}
```

- `zone` is the polygon's `tzid`.
- `timezone` is the same view as `GET /v1/timezones/:name`. It is `null` when Node's ICU does not know the zone name.
- `source` is `polygon`, or `nautical` when no polygon covers the point. A land-only build does not cover the open sea, so those points get the 15-degree band zone of their longitude: `lon=-30` answers `Etc/GMT+2` (POSIX sign, UTC-2).
- Where polygons overlap, the one with the smallest bounding box wins.

## Without a file

```json
{ "error": { "code": "TIMEZONE_UNAVAILABLE", "message": "no time zone polygons configured (TZ_FILE)" } }
```

The status is `503`. `/v1/info` lists `timezone-lookup` only while polygons are loaded, so callers can check before they ask. `/v1/database` shows `timezones: { loaded, zones, polygons, error }`, and `/metrics` has `geo_timezone_polygons`.

## Pitfalls

- Memory: the full timezone-boundary-builder file holds millions of points. Prefer a simplified build, and raise `max_memory_restart` in `ecosystem.config.cjs` if you load a full one. Parsing at start takes a few seconds for large files.
- Coordinates are `lat` and `lon`. `lng` is refused with `400`.

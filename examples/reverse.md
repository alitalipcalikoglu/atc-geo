# Reverse lookup

`GET /v1/reverse?lat=&lon=` answers the nearest of your own places to a coordinate, across every collection or in one. Use it to label a GPS fix with the closest branch, depot or locker.

## Request

```bash
gcurl "$GEO/v1/reverse?lat=41.03&lon=28.98&limit=3"
```

```json
{
  "from": { "lat": 41.03, "lng": 28.98 },
  "searchedKm": 1,
  "items": [
    { "collection": "lockers", "id": "l1", "name": "Locker Galata", "lat": 41.0256, "lng": 28.9741, "attrs": {}, "updatedAt": "...", "distanceKm": 0.68, "bearing": 225 },
    { "collection": "branches", "id": "taksim", "name": "Taksim", "lat": 41.037, "lng": 28.985, "attrs": { "type": "locker" }, "updatedAt": "...", "distanceKm": 0.876, "bearing": 28 },
    { "collection": "branches", "id": "besiktas", "...": "..." }
  ],
  "nextCursor": null
}
```

- `limit` is 1 to 10 and defaults to 1. `collection` restricts the search to one collection (`404 COLLECTION_NOT_FOUND` if it does not exist).
- The search widens through 1, 5, 25, 100, 500 … km, up to `MAX_RADIUS_KM`, until `limit` places lie within the radius. `searchedKm` is the radius it stopped at. Places beyond `MAX_RADIUS_KM` are never returned, so a point far from every place answers `items: []`.
- Items are nearest first, with `distanceKm` (3 decimals) and `bearing` (degrees from north).

## Pitfalls

- The coordinate parameters are `lat` and `lon` here; the nearby endpoint uses `lat` and `lng`.
- Reverse lookup returns your places, not street addresses. Street-level reverse geocoding is out of scope.

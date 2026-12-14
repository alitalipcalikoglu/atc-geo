# Place name search

`GET /v1/places/search?q=` finds places whose name starts with `q`, ignoring case, accents and extra spaces. Use it for a type-ahead box over your branches or lockers.

## Request

```bash
gcurl "$GEO/v1/places/search?q=kadi&limit=2"
```

```json
{
  "q": "kadi",
  "items": [
    { "collection": "branches", "id": "kadikoy", "name": "Kadıköy", "lat": 40.9903, "lng": 29.0252, "attrs": { "type": "store" }, "updatedAt": "..." },
    { "collection": "lockers", "id": "k2", "name": "kadikoy moda", "...": "..." }
  ],
  "nextCursor": "eyJuYW1lIjoia2FkaWtveSBtb2RhIiwiYyI6ImxvY2tlcnMiLCJpZCI6ImsyIn0"
}
```

Pass `nextCursor` back as `cursor` for the next page; it is `null` on the last page. The cursor holds the last place's name, collection and id in full, so it does not depend on that place still existing; with the longest names and ids it reaches 3342 characters, the documented `maxLength`.

```bash
gcurl "$GEO/v1/places/search?q=kadi&limit=2&cursor=eyJuYW1lIjoia2FkaWtveSBtb2RhIiwiYyI6ImxvY2tlcnMiLCJpZCI6ImsyIn0"
```

## Matching

- The name and `q` are both reduced to a search form: decomposed, accents dropped, lower-cased, `ı` to `i`, `ß` to `ss`, `ł` to `l`, `ø` to `o`, runs of spaces to one. So `KADI`, `kadı` and `Kadi` all match `Kadıköy`, and `ankara kiz` matches `Ankara Kızılay`.
- Matching is on the start of the whole name. `köy` does not match `Kadıköy`.
- Results are ordered by search form, then collection, then id. With `collection=` they come from that collection only.
- `limit` is 1 to 100, default 20.

## Errors

| Case | Answer |
|---|---|
| `q` missing or longer than 100 characters | `400 VALIDATION_FAILED` |
| `q` with no letter or digit after normalisation | `400 INVALID_QUERY` |
| A cursor not from this endpoint | `400 INVALID_CURSOR` |
| A cursor longer than 3342 characters | `400 VALIDATION_FAILED` |
| Unknown collection | `404 COLLECTION_NOT_FOUND` |

## Pitfalls

- Places written before this feature get their search form once, when the service starts on the new schema (migration v2). No action is needed.

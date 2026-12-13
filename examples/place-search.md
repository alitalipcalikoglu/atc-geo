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
  "nextCursor": "WyJrYWRpa295IG1vZGEiLCJsb2NrZXJzIiwiazIiXQ"
}
```

Pass `nextCursor` back as `cursor` for the next page; it is `null` on the last page.

```bash
gcurl "$GEO/v1/places/search?q=kadi&limit=2&cursor=WyJrYWRpa295IG1vZGEiLCJsb2NrZXJzIiwiazIiXQ"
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
| Unknown collection | `404 COLLECTION_NOT_FOUND` |

## Pitfalls

- Places written before this feature get their search form once, when the service starts on the new schema (migration v2). No action is needed.

import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. Holds place collections only. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE collections (
      name        TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE places (
      collection TEXT NOT NULL REFERENCES collections(name) ON DELETE CASCADE,
      id         TEXT NOT NULL,
      name       TEXT NOT NULL,
      lat        REAL NOT NULL,
      lng        REAL NOT NULL,
      attrs      TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (collection, id)
    ) WITHOUT ROWID;
    -- Bounding-box prefilter for nearby queries; the exact distance is computed in the service.
    CREATE INDEX places_lat_lng ON places (collection, lat, lng);
    `,
    // v2: name search and reverse lookup across collections. `name_norm` is filled for new and
    // updated rows by PlaceStore; rows from v1 are backfilled once when the store opens (the
    // normalisation is JavaScript, not SQL).
    `
    ALTER TABLE places ADD COLUMN name_norm TEXT;
    CREATE INDEX places_name_norm ON places (collection, name_norm, id);
    CREATE INDEX places_name_norm_any ON places (name_norm, collection, id);
    CREATE INDEX places_lat_lng_any ON places (lat, lng);
    `,
  ];
}

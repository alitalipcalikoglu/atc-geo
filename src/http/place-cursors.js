import { Cursor, CursorError } from '@atc-web/atc-service-core/pagination';
import { NameNormalizer } from '../geo/name-normalizer.js';

/** @typedef {import('../store/place-store.js').PlaceStore} PlaceStore */
/** @typedef {import('../types.js').PlaceRow} PlaceRow */

/**
 * Opaque cursors (core `Cursor`) of the two place lists. A cursor normally carries the full keyset
 * position of the previous page's last row: `{ n, c, id }` (normalised name, collection, id) for the
 * search, `{ name, id }` inside one collection. Names may be up to 200 characters of any script, so
 * that position can exceed `Cursor.MAX_LENGTH`; the cursor then carries only the row's key
 * (`{ c, id }` / `{ id }`), always short because place ids are capped at
 * `PlacesService.MAX_ID_BYTES`, and the name is read back from the row. Such a cursor stops working
 * if that one row is deleted before the next page is asked for (`400 INVALID_CURSOR`).
 */
export class PlaceCursors {
  /** @param {PlaceStore} places */
  constructor(places) {
    this.places = places;
  }

  /** @param {[string, string, string]} last name_norm, collection, id of the page's last row. */
  static search([n, c, id]) {
    const full = Cursor.encode({ n, c, id });
    return full.length <= Cursor.MAX_LENGTH ? full : Cursor.encode({ c, id });
  }

  /** @param {PlaceRow} last */
  static list(last) {
    const full = Cursor.encode({ name: last.name, id: last.id });
    return full.length <= Cursor.MAX_LENGTH ? full : Cursor.encode({ id: last.id });
  }

  /**
   * @param {string} raw
   * @returns {[string, string, string]}
   */
  searchAfter(raw) {
    const p = Cursor.decode(raw, PlaceCursors.#isSearch);
    if (typeof p.n === 'string') return [p.n, p.c, p.id];
    const row = this.places.get(p.c, p.id);
    if (!row) throw new CursorError('the place this cursor points at no longer exists');
    return [NameNormalizer.normalize(row.name), p.c, p.id];
  }

  /**
   * @param {string} collection
   * @param {string} raw
   * @returns {[string, string]}
   */
  listAfter(collection, raw) {
    const p = Cursor.decode(raw, PlaceCursors.#isList);
    if (typeof p.name === 'string') return [p.name, p.id];
    const row = this.places.get(collection, p.id);
    if (!row) throw new CursorError('the place this cursor points at no longer exists');
    return [row.name, p.id];
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { n?: string, c: string, id: string }}
   */
  static #isSearch(p) {
    return typeof p.c === 'string' && typeof p.id === 'string' && (p.n === undefined || typeof p.n === 'string') && Object.keys(p).length === (p.n === undefined ? 2 : 3);
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { name?: string, id: string }}
   */
  static #isList(p) {
    return typeof p.id === 'string' && (p.name === undefined || typeof p.name === 'string') && Object.keys(p).length === (p.name === undefined ? 1 : 2);
  }
}

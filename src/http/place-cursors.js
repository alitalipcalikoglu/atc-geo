import { Cursor } from '@atc-web/atc-service-core/pagination';
import { NameNormalizer } from '../geo/name-normalizer.js';
import { Schemas } from './schemas.js';

/** @typedef {import('../types.js').PlaceRow} PlaceRow */

/**
 * Opaque cursors (core `Cursor`) of the two place lists. A cursor carries the full keyset position
 * of the previous page's last row: `{ name, c, id }` (stored name, collection, id) for the search,
 * `{ name, id }` inside one collection. The search orders by normalised name; the cursor holds the
 * stored name and normalises it on the way back, so its size follows the schema limits of name and
 * id and never the normalised form (a decomposition can make that one many times longer). The
 * worst case is above core `Cursor.MAX_LENGTH`, so both lists decode with their own bound,
 * `Schemas.placeCursor.maxLength`. A cursor needs no row lookup: it keeps working after its row
 * is deleted.
 */
export class PlaceCursors {
  static MAX_LENGTH = Schemas.placeCursor.maxLength;

  /** @param {[string, string, string]} last Stored name, collection, id of the page's last row. */
  static search([name, c, id]) {
    return Cursor.encode({ name, c, id });
  }

  /** @param {PlaceRow} last */
  static list(last) {
    return Cursor.encode({ name: last.name, id: last.id });
  }

  /**
   * Keyset position of a search cursor: normalised name, collection, id.
   * @param {string} raw
   * @returns {[string, string, string]}
   */
  static searchAfter(raw) {
    const p = Cursor.decode(raw, PlaceCursors.#isSearch, { maxLength: PlaceCursors.MAX_LENGTH });
    return [NameNormalizer.normalize(p.name), p.c, p.id];
  }

  /**
   * Keyset position of a place list cursor: name, id.
   * @param {string} raw
   * @returns {[string, string]}
   */
  static listAfter(raw) {
    const p = Cursor.decode(raw, PlaceCursors.#isList, { maxLength: PlaceCursors.MAX_LENGTH });
    return [p.name, p.id];
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { name: string, c: string, id: string }}
   */
  static #isSearch(p) {
    return typeof p.name === 'string' && typeof p.c === 'string' && typeof p.id === 'string' && Object.keys(p).length === 3;
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { name: string, id: string }}
   */
  static #isList(p) {
    return typeof p.name === 'string' && typeof p.id === 'string' && Object.keys(p).length === 2;
  }
}

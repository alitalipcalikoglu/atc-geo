/**
 * A map with a size limit that drops the entry unused for longest. For values derived from request
 * input, where the number of distinct keys is not ours to bound.
 * @template V
 */
export class RecentMap {
  /** @type {Map<string, V>} oldest use first */
  #entries = new Map();

  /** @param {number} limit */
  constructor(limit) {
    this.limit = limit;
  }

  get size() {
    return this.#entries.size;
  }

  /** The value under `key`, made on first use. @param {string} key @param {() => V} make @returns {V} */
  obtain(key, make) {
    const known = this.#entries.has(key);
    const value = known ? /** @type {V} */ (this.#entries.get(key)) : make();
    if (known) this.#entries.delete(key);
    this.#entries.set(key, value);
    if (this.#entries.size > this.limit) this.#entries.delete(/** @type {string} */ (this.#entries.keys().next().value));
    return value;
  }
}

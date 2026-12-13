import { readFileSync } from 'node:fs';
import { TimezoneIndex } from '../geo/timezone-index.js';
import { GeoError } from './errors.js';

/**
 * Time zone of a coordinate from the polygons in `TZ_FILE`. Loaded at start and on `SIGHUP`; a
 * failed reload keeps the previous polygons. Without a loaded file every lookup is
 * `503 TIMEZONE_UNAVAILABLE`. A point no polygon covers (open sea in a land-only build) gets the
 * nautical zone of its longitude.
 */
export class TimezoneLocator {
  /**
   * @param {object} deps
   * @param {string} deps.path Empty = feature off.
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {(path: string) => string} [deps.read]
   */
  constructor({ path, logger, read = (p) => readFileSync(p, 'utf8') }) {
    this.path = path;
    this.logger = logger;
    this.read = read;
    /** @type {TimezoneIndex|null} */ this.index = null;
    /** @type {string|null} */ this.loadError = null;
    this.loadedAt = 0;
  }

  get available() {
    return this.index !== null;
  }

  /** @returns {{ ok: boolean, error: string|null }} */
  reload() {
    if (!this.path) return { ok: true, error: null };
    try {
      const started = Date.now();
      this.index = TimezoneIndex.parse(this.read(this.path));
      this.loadError = null;
      this.loadedAt = Date.now();
      this.logger?.info({ path: this.path, zones: this.index.zones, polygons: this.index.polygons.length, ms: this.loadedAt - started }, 'time zone polygons loaded');
      return { ok: true, error: null };
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.logger?.error({ path: this.path, err: this.loadError }, 'time zone polygons failed to load; the previous polygons keep serving');
      return { ok: false, error: this.loadError };
    }
  }

  /**
   * @param {{ lat: number, lng: number }} p
   * @returns {{ zone: string, source: 'polygon'|'nautical' }}
   */
  locate(p) {
    if (!this.index) throw new GeoError('TIMEZONE_UNAVAILABLE', this.path ? `time zone polygons failed to load: ${this.loadError ?? 'unknown'}` : 'no time zone polygons configured (TZ_FILE)');
    const zone = this.index.lookup(p.lat, p.lng);
    return zone ? { zone, source: 'polygon' } : { zone: TimezoneIndex.nautical(p.lng), source: 'nautical' };
  }

  info() {
    return { configured: Boolean(this.path), loaded: this.index !== null, zones: this.index?.zones ?? 0, polygons: this.index?.polygons.length ?? 0, loadedAt: this.loadedAt ? new Date(this.loadedAt).toISOString() : null, error: this.loadError };
  }
}

import { RecentMap } from './recent-map.js';

/** @typedef {{ format: Intl.DateTimeFormat, year: number, offsets: [number, number] }} Zone */

/**
 * Offsets and names of time zones through Intl. Building a formatter costs far more than using
 * one, so each zone keeps a single formatter that answers both the offset and the abbreviation,
 * the January and July offsets are computed once per year, and long names (which need a formatter
 * per language) are kept as text.
 */
export class ZoneClock {
  /** Zones kept; ICU knows about 430 names, the rest is room for aliases and plain offsets. */
  static MAX_ZONES = 1_000;
  /** Languages whose long names are kept. */
  static MAX_LANGS = 32;
  /** Long names per language: every zone in standard and daylight time. */
  static MAX_NAMES = 2_000;

  constructor() {
    /** @type {RecentMap<Zone>} */
    this.zones = new RecentMap(ZoneClock.MAX_ZONES);
    /** @type {RecentMap<RecentMap<string>>} */
    this.longNames = new RecentMap(ZoneClock.MAX_LANGS);
  }

  /**
   * @param {string} name IANA name, valid for Intl.
   * @param {number} now ms
   * @param {string} lang
   */
  read(name, now, lang) {
    const zone = this.zones.obtain(name, () => ({ format: ZoneClock.#format(name), year: Number.NaN, offsets: [0, 0] }));
    const { offset, abbreviation } = ZoneClock.#at(zone.format, now);
    const year = new Date(now).getUTCFullYear();
    if (zone.year !== year) {
      zone.offsets = [ZoneClock.#at(zone.format, Date.UTC(year, 0, 1)).offset, ZoneClock.#at(zone.format, Date.UTC(year, 6, 1)).offset];
      zone.year = year;
    }
    const [january, july] = zone.offsets;
    const longName = this.longNames.obtain(lang, () => new RecentMap(ZoneClock.MAX_NAMES)).obtain(`${name} ${offset} ${abbreviation}`, () => ZoneClock.#longName(name, now, lang));
    return { offset, abbreviation, longName, observesDst: january !== july, dst: january !== july && offset === Math.max(january, july) };
  }

  /** @param {string} name */
  static #format(name) {
    return new Intl.DateTimeFormat('en-US', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', timeZoneName: 'short' });
  }

  /** Minutes east of UTC and the abbreviation at an instant. @param {Intl.DateTimeFormat} format @param {number} ms */
  static #at(format, ms) {
    /** @type {Record<string, string>} */ const p = {};
    for (const { type, value } of format.formatToParts(ms)) p[type] = value;
    const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    return { offset: Math.round((local - ms) / 60_000), abbreviation: p.timeZoneName ?? '' };
  }

  /** @param {string} name @param {number} now @param {string} lang */
  static #longName(name, now, lang) {
    try {
      return new Intl.DateTimeFormat(lang, { timeZone: name, timeZoneName: 'long' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? name;
    } catch {
      return name;
    }
  }
}

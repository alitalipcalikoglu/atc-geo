import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { IpAddress } from '../geo/ip-address.js';
import { MmdbReader } from '../geo/mmdb.js';
import { GeoError } from './errors.js';

/**
 * IP geolocation over the configured MMDB files, normalised to one response shape whatever the
 * vendor (GeoLite2/GeoIP2 City, Country, DB-IP Lite, IPinfo). Reloadable at runtime.
 */
export class IpLookup {
  /**
   * Public, non-reserved anycast addresses used to sanity-check a freshly opened database before
   * it replaces the one currently serving: a real tree-walk + data-section decode for plausible
   * input, exercising the same bounds-checked paths a request would. "Not found" is an acceptable
   * outcome (a Country-only or oddly-partitioned build may not cover every address); only a thrown
   * error rejects the candidate.
   */
  static VALIDATION_IPS = ['1.1.1.1', '8.8.8.8'];

  /**
   * @param {object} deps
   * @param {import('./reference.js').Reference} deps.reference
   * @param {{ mmdbPath: string, asnMmdbPath: string, mmdbSha256?: string|null, asnMmdbSha256?: string|null }} deps.paths
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {(path: string) => MmdbReader} [deps.open]
   * @param {import('./ip-flags.js').IpFlags} [deps.flags] Operator network flags; every result carries `flags: []` without it.
   */
  constructor({ reference, paths, logger, open = MmdbReader.open, flags }) {
    this.reference = reference;
    this.flags = flags;
    this.paths = paths;
    this.logger = logger;
    this.open = open;
    /** @type {MmdbReader|null} */ this.city = null;
    /** @type {MmdbReader|null} */ this.asn = null;
    /** @type {string|null} */ this.loadError = null;
    this.loadedAt = 0;
    /** Lookups since start by outcome. */
    this.counts = { hit: 0, miss: 0, special: 0 };
  }

  /**
   * (Re)load the files named in the configuration. Throws when a configured file cannot be read,
   * fails its checksum, or fails validation; the previous readers stay untouched in every failure
   * case. Both candidates are opened and validated into local variables first, and only assigned to
   * `this.city`/`this.asn` once everything has fully passed, so there is no window where a
   * not-yet-validated reader is visible to a concurrent lookup.
   */
  load() {
    const city = this.paths.mmdbPath ? this.#openVerified(this.paths.mmdbPath, this.paths.mmdbSha256 ?? null, 'city') : null;
    const asn = this.paths.asnMmdbPath ? this.#openVerified(this.paths.asnMmdbPath, this.paths.asnMmdbSha256 ?? null, 'ASN') : null;
    this.city = city;
    this.asn = asn;
    this.loadError = null;
    this.loadedAt = Date.now();
    this.logger?.info({ city: city?.info().type ?? null, asn: asn?.info().type ?? null }, city ? 'IP database loaded' : 'no IP database configured');
  }

  /**
   * Checksum (if configured) → open (decodes metadata) → validation lookups, in that order: the
   * checksum is the cheapest gate and runs before the file is parsed as an MMDB at all.
   * @param {string} path @param {string|null} expectedSha256 @param {string} label
   */
  #openVerified(path, expectedSha256, label) {
    this.#verifyChecksum(path, expectedSha256, label);
    const reader = this.open(path);
    IpLookup.validate(reader, label);
    return reader;
  }

  /**
   * @param {string} path @param {string|null} expectedSha256 @param {string} label
   */
  #verifyChecksum(path, expectedSha256, label) {
    const expected = expectedSha256 ?? this.#sidecarChecksum(path, label);
    if (!expected) return;
    const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
    if (actual !== expected) throw new Error(`${label} database checksum mismatch for ${path}: expected ${expected}, got ${actual}`);
  }

  /**
   * `<path>.sha256` sidecar, in the standard `sha256sum` output format: a 64-hex-char digest
   * followed by whitespace and (ignored) a filename. Returns null when the sidecar is absent.
   * @param {string} path @param {string} label
   */
  #sidecarChecksum(path, label) {
    const sidecarPath = `${path}.sha256`;
    if (!existsSync(sidecarPath)) return null;
    const hex = readFileSync(sidecarPath, 'utf8').trim().split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`${label} checksum sidecar ${sidecarPath} does not contain a 64-character SHA-256 hex digest`);
    return hex.toLowerCase();
  }

  /**
   * Runs a real lookup for each of {@link VALIDATION_IPS} against the freshly opened reader. A
   * thrown error (a bounds violation surfacing from a corrupted node table or data section)
   * rejects the candidate; a `null` result (address not covered by this database edition) does not.
   * Public so a downloaded candidate (`MmdbRefresher`) passes the same gate before it is swapped in.
   * @param {MmdbReader} reader @param {string} label
   */
  static validate(reader, label) {
    for (const text of IpLookup.VALIDATION_IPS) {
      const ip = /** @type {NonNullable<ReturnType<typeof IpAddress.parse>>} */ (IpAddress.parse(text));
      try {
        reader.lookup(ip.bytes, ip.version);
      } catch (err) {
        throw new Error(`${label} database failed validation (lookup for ${text}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * (Re)load without throwing: catches a failure, keeps the previous readers serving, records the
   * error for {@link info}, and reports whether it worked. Used by the manual reload endpoint,
   * which needs the outcome to answer the caller; {@link tryLoad} is the fire-and-forget form used
   * at start-up and on `SIGHUP`, where nothing is listening for a return value.
   * @returns {{ ok: boolean, error: string|null }}
   */
  reload() {
    try {
      this.load();
      return { ok: true, error: null };
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.logger?.error({ err }, 'IP database failed to load');
      return { ok: false, error: this.loadError };
    }
  }

  /** Same as {@link reload} but discards the outcome (used at start-up and on `SIGHUP`). */
  tryLoad() {
    this.reload();
  }

  get available() {
    return this.city !== null;
  }

  info() {
    return { configured: Boolean(this.paths.mmdbPath), loaded: this.city !== null, error: this.loadError, loadedAt: this.loadedAt ? new Date(this.loadedAt).toISOString() : null, city: this.city?.info() ?? null, asn: this.asn?.info() ?? null, lookups: { ...this.counts } };
  }

  /**
   * @param {string} text
   * @param {string} lang
   */
  lookup(text, lang) {
    const ip = IpAddress.parse(text);
    if (!ip) throw new GeoError('INVALID_IP', `"${text}" is not an IP address`);
    return this.#lookupParsed(ip, lang);
  }

  /**
   * A network: the lookup of its network address (host bits cleared), plus the database record's
   * own network and whether the requested range is wider than that record (then other parts of it
   * may geolocate differently).
   * @param {string} text
   * @param {string} lang
   */
  lookupCidr(text, lang) {
    const net = IpAddress.parseCidr(text);
    if (!net) throw new GeoError('INVALID_CIDR', `"${String(text).slice(0, 64)}" is not an IP network (address/prefix)`);
    const result = this.#lookupParsed(net, lang);
    const matchedPrefix = result.network ? Number(result.network.slice(result.network.lastIndexOf('/') + 1)) : null;
    return { network: `${net.text}/${net.prefixLength}`, address: net.text, prefixLength: net.prefixLength, matchedNetwork: result.network, spansMultiple: matchedPrefix !== null && matchedPrefix > net.prefixLength, lookup: result };
  }

  /** @param {{ version: 4|6, bytes: Uint8Array, text: string }} ip @param {string} lang */
  #lookupParsed(ip, lang) {
    const kind = IpAddress.classify(ip);
    const base = { ip: ip.text, version: ip.version, kind, flags: this.flags?.lookup(ip) ?? [] };
    if (kind !== 'public') { this.counts.special++; return { ...base, found: false, network: null, country: null, registeredCountry: null, continent: null, region: null, city: null, postal: null, location: null, timezone: null, asn: this.#asn(ip), source: null }; }
    if (!this.city) throw new GeoError('DATABASE_UNAVAILABLE', this.loadError ? `IP database failed to load: ${this.loadError}` : 'no IP database configured (MMDB_PATH)');
    const hit = this.city.lookup(ip.bytes, ip.version);
    if (!hit) { this.counts.miss++; return { ...base, found: false, network: null, country: null, registeredCountry: null, continent: null, region: null, city: null, postal: null, location: null, timezone: null, asn: this.#asn(ip), source: this.city.info().type }; }
    this.counts.hit++;
    const d = /** @type {any} */ (hit.data);
    const pick = (/** @type {any} */ names) => (names && typeof names === 'object' ? names[lang] ?? names[lang.split('-')[0]] ?? names.en ?? Object.values(names)[0] ?? null : typeof names === 'string' ? names : null);
    const countryCode = d.country?.iso_code ?? d.country_code ?? null;
    const country = countryCode ? this.#country(String(countryCode), d.country?.names, lang) : null;
    const region = d.subdivisions?.[0] ? { code: d.subdivisions[0].iso_code ?? null, name: pick(d.subdivisions[0].names) } : d.region ? { code: null, name: String(d.region) } : null;
    const cityName = pick(d.city?.names) ?? (typeof d.city === 'string' ? d.city : null);
    const loc = d.location;
    const tz = loc?.time_zone ?? d.timezone ?? (country && this.reference.byAlpha2.get(country.code)?.timezones.length === 1 ? this.reference.byAlpha2.get(country.code)?.timezones[0] : null) ?? null;
    return {
      ...base,
      found: true,
      network: IpAddress.network(ip, hit.prefixLength),
      country,
      registeredCountry: d.registered_country?.iso_code ? this.#country(d.registered_country.iso_code, d.registered_country.names, lang) : null,
      continent: d.continent?.code ? { code: d.continent.code, name: pick(d.continent.names) ?? d.continent.code } : country ? { code: this.reference.byAlpha2.get(country.code)?.continent ?? null, name: null } : null,
      region,
      city: cityName ? { name: cityName } : null,
      postal: d.postal?.code ?? null,
      location: loc && typeof loc.latitude === 'number' ? { lat: loc.latitude, lng: loc.longitude, accuracyKm: loc.accuracy_radius ?? null } : null,
      timezone: tz,
      asn: this.#asn(ip),
      source: this.city.info().type,
    };
  }

  /** @param {string} code @param {unknown} names @param {string} lang */
  #country(code, names, lang) {
    const ref = this.reference.byAlpha2.get(code.toUpperCase());
    const name = this.reference.name('region', code.toUpperCase(), lang);
    return { code: code.toUpperCase(), name: name === code.toUpperCase() && names && typeof names === 'object' ? /** @type {any} */ (names).en ?? name : name, eu: ref?.eu ?? false, callingCodes: ref?.callingCodes.map((c) => `+${c}`) ?? [], currency: ref?.currency ?? null };
  }

  /** @param {{ bytes: Uint8Array, version: 4|6 }} ip */
  #asn(ip) {
    if (!this.asn) return null;
    const hit = /** @type {any} */ (this.asn.lookup(ip.bytes, ip.version));
    if (!hit) return null;
    const d = hit.data;
    const number = d.autonomous_system_number ?? (typeof d.asn === 'string' ? Number(d.asn.replace(/^AS/i, '')) : d.asn) ?? null;
    return { number: number === null ? null : Number(number), organization: d.autonomous_system_organization ?? d.name ?? d.organization ?? null, network: IpAddress.network(ip, hit.prefixLength) };
  }
}

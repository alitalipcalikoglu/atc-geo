import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, jsonParser, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { GeoError } from '../domain/errors.js';
import { PlacesService } from '../domain/places-service.js';
import { Reference } from '../domain/reference.js';
import { GeoPoint } from '../geo/geo-point.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { AuditMetrics } from '../audit-metrics.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/** HTTP surface: lookups and reference data (read role), collections, places and database reload (write). */
export class GeoApi {
  static READY_CACHE_MS = 10_000;
  static CAPABILITIES = ['ip-lookup', 'phone-normalize', 'distance', 'place-search', 'manual-reload', 'ip-cidr', 'reverse', 'place-name-search'];
  static MAX_CIDRS = 100;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/ip-lookup.js').IpLookup} deps.ipLookup
   * @param {import('../domain/reference.js').Reference} deps.reference
   * @param {import('../domain/phone.js').Phone} deps.phone
   * @param {import('../domain/places-service.js').PlacesService} deps.places
   * @param {import('../store/collection-store.js').CollectionStore} deps.collections
   * @param {import('../store/place-store.js').PlaceStore} deps.placeStore
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('../domain/ip-flags.js').IpFlags} [deps.flags]
   * @param {import('../domain/timezone-locator.js').TimezoneLocator} [deps.timezones]
   * @param {import('../domain/mmdb-refresher.js').MmdbRefresher|null} [deps.refresher]
   */
  constructor({ config, audit, ipLookup, reference, phone, places, collections, placeStore, db, version, logger, flags, timezones, refresher = null }) {
    this.config = config;
    this.flags = flags;
    this.timezones = timezones;
    this.refresher = refresher;
    /** `/v1/info` capabilities; the conditional ones follow what is loaded ({@link syncCapabilities}). */
    this.capabilities = [...GeoApi.CAPABILITIES];
    this.audit = audit;
    this.ipLookup = ipLookup;
    this.reference = reference;
    this.phone = phone;
    this.places = places;
    this.collections = collections;
    this.placeStore = placeStore;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
    /** @type {() => void} Set once `build()` registers the probes. */
    this.invalidateReady = () => {};
  }

  /** @returns {Promise<FastifyInstance>} */
  /** Age of the IP database for `/ready`: it stays ready when old (a stale database still answers), but says so. */
  /**
   * Decode an opaque keyset cursor: base64url JSON array of `size` strings.
   * @template {number} N
   * @param {string} cursor @param {N} size
   * @returns {N extends 3 ? [string, string, string] : [string, string]}
   */
  static #after(cursor, size) {
    try {
      const v = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (Array.isArray(v) && v.length === size && v.every((x) => typeof x === 'string')) return /** @type {any} */ (v);
    } catch { /* falls through */ }
    throw new GeoError('INVALID_CURSOR', 'invalid cursor');
  }

  /** @param {string[]} keys */
  static #cursor(keys) {
    return Buffer.from(JSON.stringify(keys)).toString('base64url');
  }

  /**
   * Bring the conditional capabilities in line with what is loaded: `timezone-lookup` with time
   * zone polygons, `ip-flags` with a flags file, `mmdb-refresh` with a refresh URL. The array is
   * the one `/v1/info` serves, so a SIGHUP that loads (or a failed start that never loaded) shows.
   */
  syncCapabilities() {
    const want = [...GeoApi.CAPABILITIES, ...(this.timezones?.available ? ['timezone-lookup'] : []), ...(this.flags?.data ? ['ip-flags'] : []), ...(this.refresher ? ['mmdb-refresh'] : [])];
    this.capabilities.splice(0, this.capabilities.length, ...want);
  }

  /** `/v1/database`: the IP databases plus the refresh schedule, the flags list and the time zone polygons. */
  #databaseInfo() {
    return { ...this.ipLookup.info(), refresh: this.refresher?.info() ?? { enabled: false }, flags: this.flags?.info() ?? null, timezones: this.timezones?.info() ?? null };
  }

  #ipDatabaseState() {
    const info = this.ipLookup.info();
    if (!info.loaded || !info.city) return { configured: info.configured, loaded: false, builtAt: null, ageDays: null, stale: false };
    const ageDays = Math.floor((Date.now() - info.city.buildEpoch * 1000) / 86_400_000);
    return { configured: true, loaded: true, builtAt: info.city.builtAt, ageDays, stale: this.config.mmdbMaxAgeDays > 0 && ageDays > this.config.mmdbMaxAgeDays };
  }

  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ logger: this.logger, logLevel: config.logLevel }),
      trustProxy: config.trustProxy,
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustProxy: config.trustProxy });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    jsonParser(app);
    app.setErrorHandler(createErrorHandler(GeoError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    const { invalidate } = registerProbes(app, () => {
      this.db.ping();
      if (this.ipLookup.paths.mmdbPath && !this.ipLookup.available) throw new Error(`IP database not loaded: ${this.ipLookup.loadError ?? 'unknown'}`);
    }, { cacheMs: GeoApi.READY_CACHE_MS, extra: () => ({ ipDatabase: this.#ipDatabaseState() }) });
    this.invalidateReady = invalidate;
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    this.syncCapabilities();
    registerInfo(app, {
      service: 'atc-geo',
      version: this.version,
      capabilities: this.capabilities,
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const ref = this.reference;
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const query = (/** @type {FastifyRequest} */ r) => /** @type {Record<string, string|undefined>} */ (r.query);
    const lang = (/** @type {FastifyRequest} */ r, /** @type {string} */ fromBody = '') => Reference.lang(fromBody || query(r).lang, this.config.defaultLang);
    const name = (/** @type {FastifyRequest} */ r) => /** @type {{ name: string }} */ (r.params).name;
    const batch = (/** @type {unknown[]} */ items) => { if (items.length > this.config.maxBatch) throw new GeoError('BATCH_TOO_LARGE', `at most ${this.config.maxBatch} items per batch`); };
    const attempt = (/** @type {() => unknown} */ fn) => { try { return { ok: true, result: fn() }; } catch (err) { if (err instanceof GeoError) return { ok: false, error: { code: err.code, message: err.message } }; throw err; } };

    // ---- ip
    api.get('/ip/self', { ...read, schema: { querystring: Schemas.langQuery } }, async (request) => this.ipLookup.lookup(request.ip, lang(request)));
    api.get('/ip/:ip', { ...read, schema: { params: Schemas.ipParams, querystring: Schemas.langQuery } }, async (request) => this.ipLookup.lookup(/** @type {{ ip: string }} */ (request.params).ip, lang(request)));
    api.post('/ip/batch', { ...read, schema: { body: Schemas.ipBatch } }, async (request) => {
      const b = /** @type {{ ips: string[], lang?: string }} */ (request.body);
      batch(b.ips);
      const l = lang(request, b.lang);
      return { items: b.ips.map((ip) => ({ ip, ...attempt(() => this.ipLookup.lookup(ip, l)) })) };
    });
    // More than MAX_CIDRS is 413 whatever else the body holds, so the check runs before validation.
    const cidrCap = async (/** @type {FastifyRequest} */ request) => {
      const b = /** @type {{ cidrs?: unknown }|null} */ (request.body);
      if (b && Array.isArray(b.cidrs) && b.cidrs.length > GeoApi.MAX_CIDRS) throw new GeoError('BATCH_TOO_LARGE', `at most ${GeoApi.MAX_CIDRS} networks per request`);
    };
    api.post('/ip/cidr', { preValidation: [ApiKeyAuth.require('read'), cidrCap], schema: { body: Schemas.cidrBatch } }, async (request) => {
      const b = /** @type {{ cidrs: string[], lang?: string }} */ (request.body);
      const l = lang(request, b.lang);
      return { items: b.cidrs.map((cidr) => ({ cidr, ...attempt(() => this.ipLookup.lookupCidr(cidr, l)) })) };
    });
    api.get('/database', read, async () => this.#databaseInfo());
    api.post('/database/reload', { config: { audit: AuditClient.route('atc-geo.database.reload', () => null, (_r, b) => ({ type: b?.city?.type ?? null })) }, ...write }, async () => {
      const outcome = this.ipLookup.reload();
      this.invalidateReady(); // force the next /ready to re-check rather than serve a cached verdict from before the reload
      if (!outcome.ok) throw new GeoError('DATABASE_RELOAD_FAILED', `IP database failed to reload: ${outcome.error}`);
      return this.#databaseInfo();
    });

    // ---- reference
    api.get('/countries', { ...read, schema: { querystring: Schemas.countriesQuery } }, async (request) => {
      const q = query(request);
      return { items: ref.countries({ q: q.q, continent: q.continent, eu: q.eu === undefined ? undefined : q.eu === 'true', currency: q.currency }, lang(request)), nextCursor: null };
    });
    api.get('/countries/:code', { ...read, schema: { params: Schemas.codeParams, querystring: Schemas.langQuery } }, async (request) => ({ country: ref.countryView(ref.requireCountry(/** @type {{ code: string }} */ (request.params).code), lang(request)) }));
    api.get('/currencies', { ...read, schema: { querystring: Schemas.langQuery } }, async (request) => ({ items: ref.currencies(lang(request)), nextCursor: null }));
    api.get('/currencies/:code', { ...read, schema: { params: Schemas.codeParams, querystring: Schemas.langQuery } }, async (request) => ({ currency: ref.currency(/** @type {{ code: string }} */ (request.params).code, lang(request)) }));
    api.get('/timezones', { ...read, schema: { querystring: Schemas.timezonesQuery } }, async (request) => { const q = query(request); return { items: ref.timezones({ country: q.country, q: q.q }, Date.now(), lang(request)), nextCursor: null }; });
    api.get('/timezone', { ...read, schema: { querystring: Schemas.timezoneQuery } }, async (request) => {
      const q = query(request);
      const p = GeoPoint.validate(q.lat, q.lon);
      if (!this.timezones) throw new GeoError('TIMEZONE_UNAVAILABLE', 'no time zone polygons configured (TZ_FILE)');
      const { zone, source } = this.timezones.locate(p);
      let view = null;
      try { view = ref.timezone(zone, Date.now(), lang(request)); } catch (err) { if (!(err instanceof GeoError)) throw err; }
      return { lat: p.lat, lon: p.lng, zone, source, timezone: view };
    });
    api.get('/timezones/*', { ...read, schema: { querystring: Schemas.langQuery } }, async (request) => ({ timezone: ref.timezone(/** @type {{ '*': string }} */ (request.params)['*'], Date.now(), lang(request)) }));
    api.get('/phone', { ...read, schema: { querystring: Schemas.phoneQuery } }, async (request) => { const q = query(request); return this.phone.normalize(/** @type {string} */ (q.number), { country: q.country }); });
    api.post('/phone/batch', { ...read, schema: { body: Schemas.phoneBatch } }, async (request) => {
      const b = /** @type {{ numbers: string[], country?: string }} */ (request.body);
      batch(b.numbers);
      return { items: b.numbers.map((number) => ({ number, ...attempt(() => this.phone.normalize(number, { country: b.country })) })) };
    });
    api.get('/distance', { ...read, schema: { querystring: Schemas.distanceQuery } }, async (request) => {
      const q = query(request);
      const from = GeoPoint.parse(/** @type {string} */ (q.from));
      const to = GeoPoint.parse(/** @type {string} */ (q.to));
      const km = GeoPoint.distanceKm(from, to);
      return { from, to, km: Math.round(km * 1000) / 1000, m: Math.round(km * 1000), mi: Math.round(km * 0.621371 * 1000) / 1000, bearing: Math.round(GeoPoint.bearing(from, to) * 10) / 10 };
    });

    // ---- places
    api.get('/reverse', { ...read, schema: { querystring: Schemas.reverseQuery } }, async (request) => {
      const q = query(request);
      return this.places.reverse(GeoPoint.validate(q.lat, q.lon), { collection: q.collection, limit: q.limit ? Number(q.limit) : undefined });
    });
    api.get('/places/search', { ...read, schema: { querystring: Schemas.placeSearchQuery } }, async (request) => {
      const q = query(request);
      const r = this.places.search(/** @type {string} */ (q.q), { collection: q.collection, limit: q.limit ? Number(q.limit) : undefined, after: q.cursor ? GeoApi.#after(q.cursor, 3) : undefined });
      return { q: r.q, items: r.items, nextCursor: r.next ? GeoApi.#cursor(r.next) : null };
    });
    const view = (/** @type {import('../types.js').CollectionRow} */ c, /** @type {Map<string, number>} */ counts) => Views.collection(c, counts.get(c.name) ?? 0);
    api.get('/collections', read, async () => { const counts = this.collections.counts(); return { items: this.collections.all().map((c) => view(c, counts)), nextCursor: null }; });
    api.post('/collections', { config: { idempotent: true, audit: AuditClient.route('atc-geo.collection.create', (_r, b) => ({ type: 'collection', id: b.collection.name })) }, ...write, schema: { body: Schemas.createCollection } }, async (request, reply) => {
      const row = this.places.createCollection(/** @type {any} */ (request.body), request.apiKey.id);
      reply.header('location', `/v1/collections/${row.name}`);
      return reply.code(201).send({ collection: Views.collection(row, 0) });
    });
    api.get('/collections/:name', { ...read, schema: { params: Schemas.nameParams } }, async (request) => ({ collection: view(this.collections.require(name(request)), this.collections.counts()) }));
    api.patch('/collections/:name', { config: { audit: AuditClient.route('atc-geo.collection.update', (r) => ({ type: 'collection', id: /** @type {any} */ (r.params).name }), (r) => ({ patch: r.body })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.patchCollection } }, async (request) => ({ collection: view(this.places.updateCollection(name(request), /** @type {any} */ (request.body)), this.collections.counts()) }));
    api.delete('/collections/:name', { config: { audit: AuditClient.route('atc-geo.collection.delete', (r) => ({ type: 'collection', id: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.nameParams } }, async (request, reply) => { this.places.removeCollection(name(request)); return reply.code(204).send(); });
    api.post('/collections/:name/clear', { config: { idempotent: true, audit: AuditClient.route('atc-geo.collection.clear', (r) => ({ type: 'collection', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ removed: b?.removed })) }, ...write, schema: { params: Schemas.nameParams } }, async (request) => ({ removed: this.places.clear(name(request)) }));
    api.put('/collections/:name/places', { config: { audit: AuditClient.route('atc-geo.places.upsert', (r) => ({ type: 'collection', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ created: b?.created, updated: b?.updated })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.upsertPlaces } }, async (request) => this.places.upsert(name(request), /** @type {{ places: any[] }} */ (request.body).places));
    api.get('/collections/:name/places', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.listQuery } }, async (request) => {
      const q = query(request);
      const n = name(request);
      this.collections.require(n);
      const limit = Number(q.limit ?? 50);
      const rows = this.placeStore.list(n, limit + 1, q.cursor ? GeoApi.#after(q.cursor, 2) : undefined);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map(PlacesService.view), total: this.placeStore.count(n), nextCursor: rows.length > limit ? GeoApi.#cursor([last.name, last.id]) : null };
    });
    api.get('/collections/:name/places/:id', { ...read, schema: { params: Schemas.placeParams } }, async (request) => ({ place: PlacesService.view(this.places.get(name(request), /** @type {{ id: string }} */ (request.params).id)) }));
    api.delete('/collections/:name/places/:id', { config: { audit: AuditClient.route('atc-geo.place.delete', (r) => ({ type: 'place', id: /** @type {any} */ (r.params).id }), (r) => ({ collection: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.placeParams } }, async (request, reply) => { this.places.remove(name(request), /** @type {{ id: string }} */ (request.params).id); return reply.code(204).send(); });
    api.get('/collections/:name/nearby', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.nearbyQuery } }, async (request) => {
      const q = query(request);
      /** @type {Record<string, string>} */ const filter = {};
      for (const [k, v] of Object.entries(q)) if (k.startsWith('filter.') && v !== undefined) filter[k.slice(7)] = v;
      return { ...this.places.nearby(name(request), GeoPoint.validate(q.lat, q.lng), { radiusKm: q.radius ? Number(q.radius) : undefined, limit: q.limit ? Number(q.limit) : undefined, filter }), nextCursor: null };
    });

    api.get('/stats', read, async () => {
      const counts = this.collections.counts();
      const items = this.collections.all().map((c) => view(c, counts));
      return { database: this.#databaseInfo(), countries: ref.all.length, collections: items.length, places: this.placeStore.total(), dbBytes: this.db.sizeBytes(), items: items.map((c) => ({ name: c.name, places: c.places, updatedAt: c.updatedAt })) };
    });
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const info = this.ipLookup.info();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP geo_ip_lookups_total IP lookups since process start, by result (hit, miss, special).',
        '# TYPE geo_ip_lookups_total counter',
        ...Object.entries(info.lookups).map(([k, v]) => `geo_ip_lookups_total{result="${k}"} ${v}`),
        '# HELP geo_database_loaded 1 when an IP database is loaded.',
        '# TYPE geo_database_loaded gauge',
        `geo_database_loaded ${info.loaded ? 1 : 0}`,
        '# HELP geo_database_build_epoch Build time of the loaded IP database, seconds since epoch (0 when none).',
        '# TYPE geo_database_build_epoch gauge',
        `geo_database_build_epoch ${info.city?.buildEpoch ?? 0}`,
        '# HELP geo_mmdb_built_at Build time of the loaded city database, seconds since epoch (0 when none).',
        '# TYPE geo_mmdb_built_at gauge',
        `geo_mmdb_built_at ${info.city?.buildEpoch ?? 0}`,
        '# HELP geo_mmdb_refresh_total MMDB_REFRESH_URL runs since process start, by result (updated, unchanged, failed).',
        '# TYPE geo_mmdb_refresh_total counter',
        ...(this.refresher ? Object.entries(this.refresher.counts).map(([k, v]) => `geo_mmdb_refresh_total{result="${k}"} ${v}`) : []),
        '# HELP geo_ip_flags_entries Networks loaded from IP_FLAGS_FILE.',
        '# TYPE geo_ip_flags_entries gauge',
        `geo_ip_flags_entries ${this.flags?.data?.entries ?? 0}`,
        '# HELP geo_timezone_polygons Time zone polygons loaded from TZ_FILE.',
        '# TYPE geo_timezone_polygons gauge',
        `geo_timezone_polygons ${this.timezones?.index?.polygons.length ?? 0}`,
        '# HELP geo_database_stale 1 when the IP database is older than MMDB_MAX_AGE_DAYS.',
        '# TYPE geo_database_stale gauge',
        `geo_database_stale ${this.#ipDatabaseState().stale ? 1 : 0}`,
        '# HELP geo_collections Place collections.',
        '# TYPE geo_collections gauge',
        `geo_collections ${this.collections.all().length}`,
        '# HELP geo_places_total Places in every collection.',
        '# TYPE geo_places_total gauge',
        `geo_places_total ${this.placeStore.total()}`,
        '# HELP geo_db_bytes Database size.',
        '# TYPE geo_db_bytes gauge',
        `geo_db_bytes ${this.db.sizeBytes()}`,
        ...AuditMetrics.lines(this.audit),
        '# HELP geo_process_uptime_seconds Process uptime.',
        '# TYPE geo_process_uptime_seconds gauge',
        `geo_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}

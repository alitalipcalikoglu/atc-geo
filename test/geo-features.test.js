import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { Config, ConfigError } from '../src/config.js';
import { Database } from '../src/db.js';
import { IpFlags } from '../src/domain/ip-flags.js';
import { IpLookup } from '../src/domain/ip-lookup.js';
import { MmdbRefresher } from '../src/domain/mmdb-refresher.js';
import { IpAddress } from '../src/geo/ip-address.js';
import { NameNormalizer } from '../src/geo/name-normalizer.js';
import { PlaceCursors } from '../src/http/place-cursors.js';
import { Schemas } from '../src/http/schemas.js';
import { TimezoneIndex } from '../src/geo/timezone-index.js';
import { PlaceStore } from '../src/store/place-store.js';
import { cityDatabase } from './mmdb-writer.js';
import { BRANCHES, READ_KEY, RW_KEY, TEST_FILES, bearer, buildApp, reference, testEnv } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'geo-features-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const sha = (/** @type {Buffer} */ b) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------- IP flags

test('IpFlags: parses cidr,flag CSV with header and comments, ORs every matching prefix, rejects a bad file whole', () => {
  const d = IpFlags.parse('﻿cidr,flag\n# comment\n\n10.0.0.0/8,hosting\n10.1.0.0/16,vpn\r\n10.1.2.3,tor\n2001:db8::/32,proxy\n10.200.0.0/16, VPN \n');
  assert.deepEqual([d.entries, d.byFlag], [5, { vpn: 2, hosting: 1, tor: 1, proxy: 1 }]);
  const flags = new IpFlags({ path: 'x', read: () => '10.0.0.0/8,hosting\n10.1.0.0/16,vpn\n10.1.2.3,tor\n2001:db8::/32,proxy\n' });
  flags.reload();
  const ip = (/** @type {string} */ t) => /** @type {NonNullable<ReturnType<typeof IpAddress.parse>>} */ (IpAddress.parse(t));
  assert.deepEqual(flags.lookup(ip('10.1.2.3')), ['vpn', 'hosting', 'tor']);
  assert.deepEqual(flags.lookup(ip('10.9.9.9')), ['hosting']);
  assert.deepEqual(flags.lookup(ip('11.0.0.1')), []);
  assert.deepEqual(flags.lookup(ip('2001:db8::1')), ['proxy']);
  assert.deepEqual(flags.lookup(ip('2001:db9::1')), []);
  for (const [text, re] of [['10.0.0.0/8', /line 1: expected "cidr,flag"/], ['10.0.0.0/8,hosting,x', /line 1/], ['ok,vpn', /line 1: "ok" is not an IP network/], ['10.0.0.0/8,hosting\n10.0.0.0/33,vpn', /line 2/], ['10.0.0.0/8,bot', /line 1: flag "bot" is not one of vpn, hosting, tor, proxy/]]) {
    assert.throws(() => IpFlags.parse(/** @type {string} */ (text)), /** @type {RegExp} */ (re), String(text));
  }
  // A bad reload keeps the list that was serving.
  flags.read = () => 'garbage';
  assert.deepEqual(flags.reload().ok, false);
  assert.deepEqual([flags.lookup(ip('10.9.9.9')), flags.info().loaded, flags.info().entries, /line 1/.test(String(flags.info().error))], [['hosting'], true, 4, true]);
});

test('API: IP lookups carry flags from IP_FLAGS_FILE; empty without the file; capability follows the load', async (t) => {
  const { app } = await buildApp({ IP_FLAGS_FILE: 'flags.csv' });
  t.after(() => app.close());
  const get = async (/** @type {string} */ ip) => json(await app.inject({ url: `/v1/ip/${ip}`, headers: bearer(READ_KEY) })).flags;
  assert.deepEqual([await get('81.5.6.7'), await get('81.9.9.9'), await get('8.8.8.8'), await get('8.8.4.4'), await get('2a02:6b8::1'), await get('10.0.0.1')], [['vpn', 'hosting'], ['hosting'], ['proxy'], [], ['tor'], []]);
  const info = json(await app.inject({ url: '/v1/info' }));
  assert.ok(info.capabilities.includes('ip-flags'));
  const db = json(await app.inject({ url: '/v1/database', headers: bearer(READ_KEY) }));
  assert.deepEqual([db.flags.loaded, db.flags.entries, db.flags.byFlag], [true, 4, { vpn: 1, hosting: 1, tor: 1, proxy: 1 }]);
  const metrics = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
  assert.match(metrics, /^geo_ip_flags_entries 4$/m);
  const none = await buildApp();
  t.after(() => none.app.close());
  assert.deepEqual(json(await none.app.inject({ url: '/v1/ip/81.5.6.7', headers: bearer(READ_KEY) })).flags, []);
  assert.ok(!json(await none.app.inject({ url: '/v1/info' })).capabilities.includes('ip-flags'));
});

// ---------------------------------------------------------------- CIDR lookup

test('API: POST /v1/ip/cidr looks up the network address, reports the matched record, 413 above 100', async (t) => {
  const { app } = await buildApp({ IP_FLAGS_FILE: 'flags.csv' });
  t.after(() => app.close());
  let res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: ['81.5.6.7/16', '81.0.0.0/7', '8.8.8.8', '2a02:6b8:1::/48', '10.0.0.0/8', 'nope', '1.2.3.4/40'], lang: 'tr' } });
  assert.equal(res.statusCode, 200, res.body);
  const [a, b, c, d, e, f, g] = json(res).items;
  assert.deepEqual([a.cidr, a.ok, a.result.network, a.result.address, a.result.prefixLength, a.result.matchedNetwork, a.result.spansMultiple, a.result.lookup.country.name, a.result.lookup.flags], ['81.5.6.7/16', true, '81.5.0.0/16', '81.5.0.0', 16, '81.0.0.0/8', false, 'Türkiye', ['vpn', 'hosting']]);
  assert.deepEqual([b.result.network, b.result.lookup.found, b.result.matchedNetwork, b.result.spansMultiple], ['80.0.0.0/7', false, null, false], 'the network address 80.0.0.0 is outside the 81/8 record');
  assert.deepEqual([c.result.network, c.result.matchedNetwork, c.result.lookup.country.code], ['8.8.8.8/32', '8.8.8.0/24', 'US']);
  assert.deepEqual([d.result.network, d.result.matchedNetwork], ['2a02:6b8:1::/48', '2a02:6b8::/32']);
  assert.deepEqual([e.result.lookup.kind, e.result.lookup.found], ['private', false]);
  assert.deepEqual([f.ok, f.error.code, g.error.code], [false, 'INVALID_CIDR', 'INVALID_CIDR']);
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: ['81.0.0.0/4'] } });
  assert.deepEqual([json(res).items[0].result.network, json(res).items[0].result.spansMultiple], ['80.0.0.0/4', false]);
  // A wider range whose network address hits a narrower record spans several records.
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: ['8.8.8.0/16'] } });
  assert.deepEqual([json(res).items[0].result.network, json(res).items[0].result.lookup.found], ['8.8.0.0/16', false]);
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: ['81.0.0.0/6'] } });
  assert.equal(json(res).items[0].result.lookup.found, false);
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: ['81.0.0.0/8'] } });
  assert.deepEqual([json(res).items[0].result.matchedNetwork, json(res).items[0].result.spansMultiple], ['81.0.0.0/8', false]);
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: Array.from({ length: 101 }, () => 'x') } });
  assert.deepEqual([res.statusCode, json(res).error.code], [413, 'BATCH_TOO_LARGE'], '413 before the items are validated');
  res = await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload: { cidrs: Array.from({ length: 100 }, () => '8.8.8.8') } });
  assert.equal(res.statusCode, 200);
  for (const payload of [{}, { cidrs: [] }, { cidrs: ['8.8.8.8'], extra: 1 }]) assert.equal((await app.inject({ method: 'POST', url: '/v1/ip/cidr', headers: bearer(READ_KEY), payload })).statusCode, 400, JSON.stringify(payload));
  assert.equal((await app.inject({ method: 'POST', url: '/v1/ip/cidr', payload: { cidrs: ['8.8.8.8'] } })).statusCode, 401);
});

test('IpLookup.lookupCidr: spansMultiple when the requested range is wider than the record it hit', () => {
  // A database whose only record is a /24 (prefix counted over the 128-bit tree, as the reader reports it).
  const reader = /** @type {any} */ ({ lookup: () => ({ data: { country: { iso_code: 'TR' } }, prefixLength: 96 + 24 }), info: () => ({ type: 'T' }) });
  const lookup = new IpLookup({ reference, paths: { mmdbPath: 'c', asnMmdbPath: '' }, open: () => reader });
  lookup.load();
  const r = lookup.lookupCidr('81.0.0.0/16', 'en');
  assert.deepEqual([r.network, r.matchedNetwork, r.spansMultiple], ['81.0.0.0/16', '81.0.0.0/24', true]);
});

// ---------------------------------------------------------------- time zone polygons

test('TimezoneIndex: point in polygon with holes, smallest overlapping polygon wins, nautical fallback, parse errors', () => {
  const idx = TimezoneIndex.parse(/** @type {string} */ (TEST_FILES.get('tz.geojson')));
  assert.deepEqual([idx.zones, idx.polygons.length], [3, 3]);
  assert.equal(idx.lookup(41.01, 28.97), 'Europe/Istanbul');
  assert.equal(idx.lookup(38.5, 30.5), null, 'inside the hole');
  assert.equal(idx.lookup(35.1, 33.4), 'Asia/Nicosia', 'covered by both; the smaller wins');
  assert.equal(idx.lookup(52.52, 13.4), 'Europe/Berlin');
  assert.equal(idx.lookup(0, -30), null);
  assert.deepEqual([TimezoneIndex.nautical(-30), TimezoneIndex.nautical(30.5), TimezoneIndex.nautical(5), TimezoneIndex.nautical(180)], ['Etc/GMT+2', 'Etc/GMT-2', 'Etc/GMT', 'Etc/GMT-12']);
  for (const [text, re] of [['nope', /not valid JSON/], ['{"type":"Feature"}', /FeatureCollection/], ['{"type":"FeatureCollection","features":[]}', /no polygons/], ['{"type":"FeatureCollection","features":[{"properties":{},"geometry":{"type":"Polygon","coordinates":[]}}]}', /no properties.tzid/], ['{"type":"FeatureCollection","features":[{"properties":{"tzid":"X"},"geometry":{"type":"Point","coordinates":[1,2]}}]}', /not a Polygon/], ['{"type":"FeatureCollection","features":[{"properties":{"tzid":"X"},"geometry":{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,0]]]}}]}', /at least 4 positions/], ['{"type":"FeatureCollection","features":[{"properties":{"tzid":"X"},"geometry":{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,200],[0,0]]]}}]}', /position 2/]]) {
    assert.throws(() => TimezoneIndex.parse(/** @type {string} */ (text)), /** @type {RegExp} */ (re), String(text));
  }
});

test('API: GET /v1/timezone answers from TZ_FILE; 503 TIMEZONE_UNAVAILABLE and no capability without it', async (t) => {
  const { app, timezones } = await buildApp({ TZ_FILE: 'tz.geojson' });
  t.after(() => app.close());
  let res = await app.inject({ url: '/v1/timezone?lat=41.01&lon=28.97&lang=tr', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([json(res).zone, json(res).source, json(res).lat, json(res).lon, json(res).timezone.name, typeof json(res).timezone.offset], ['Europe/Istanbul', 'polygon', 41.01, 28.97, 'Europe/Istanbul', 'string']);
  res = await app.inject({ url: '/v1/timezone?lat=0&lon=-30', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).zone, json(res).source, json(res).timezone.name], ['Etc/GMT+2', 'nautical', 'Etc/GMT+2']);
  assert.equal((await app.inject({ url: '/v1/timezone?lat=91&lon=0', headers: bearer(READ_KEY) })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/timezone?lat=10', headers: bearer(READ_KEY) })).statusCode, 400);
  assert.ok(json(await app.inject({ url: '/v1/info' })).capabilities.includes('timezone-lookup'));
  assert.match((await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body, /^geo_timezone_polygons 3$/m);
  // A failed reload keeps the polygons serving.
  timezones.read = () => '{';
  assert.equal(timezones.reload().ok, false);
  assert.equal(json(await app.inject({ url: '/v1/timezone?lat=52.5&lon=13.4', headers: bearer(READ_KEY) })).zone, 'Europe/Berlin');

  const none = await buildApp();
  t.after(() => none.app.close());
  res = await none.app.inject({ url: '/v1/timezone?lat=41&lon=29', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [503, 'TIMEZONE_UNAVAILABLE']);
  assert.ok(!json(await none.app.inject({ url: '/v1/info' })).capabilities.includes('timezone-lookup'));
  const broken = await buildApp({ TZ_FILE: 'missing.geojson' });
  t.after(() => broken.app.close());
  res = await broken.app.inject({ url: '/v1/timezone?lat=41&lon=29', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code, /ENOENT/.test(json(res).error.message)], [503, 'TIMEZONE_UNAVAILABLE', true]);
  assert.ok(!json(await broken.app.inject({ url: '/v1/info' })).capabilities.includes('timezone-lookup'));
});

// ---------------------------------------------------------------- reverse and name search

test('API: GET /v1/reverse returns the nearest places with distance, in one collection or across all, limit up to 10', async (t) => {
  const { app } = await buildApp({ MAX_POINTS: '100' });
  t.after(() => app.close());
  for (const name of ['branches', 'lockers']) await app.inject({ method: 'POST', url: '/v1/collections', headers: bearer(RW_KEY), payload: { name } });
  await app.inject({ method: 'PUT', url: '/v1/collections/branches/places', headers: bearer(RW_KEY), payload: { places: BRANCHES } });
  await app.inject({ method: 'PUT', url: '/v1/collections/lockers/places', headers: bearer(RW_KEY), payload: { places: [{ id: 'l1', name: 'Locker Galata', lat: 41.0256, lng: 28.9741 }] } });
  let res = await app.inject({ url: '/v1/reverse?lat=41.03&lon=28.98', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([json(res).items.length, json(res).items[0].id, json(res).items[0].collection, json(res).searchedKm, typeof json(res).items[0].distanceKm, typeof json(res).items[0].bearing], [1, 'l1', 'lockers', 1, 'number', 'number']);
  assert.equal(json(res).nextCursor, null, 'every list answers { items, nextCursor } (regression: reverse lacked nextCursor)');
  res = await app.inject({ url: '/v1/reverse?lat=41.03&lon=28.98&limit=10&collection=branches', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['taksim', 'besiktas', 'kadikoy', 'ankara'], 'widened up to MAX_RADIUS_KM, nearest first');
  assert.equal(json(res).searchedKm, 500);
  const d = json(res).items.map((/** @type {any} */ p) => p.distanceKm);
  assert.deepEqual(d, [...d].sort((x, y) => x - y));
  res = await app.inject({ url: '/v1/reverse?lat=0&lon=0&limit=3', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items, json(res).searchedKm], [[], 500]);
  assert.equal((await app.inject({ url: '/v1/reverse?lat=41&lon=29&collection=nope', headers: bearer(READ_KEY) })).statusCode, 404);
  for (const q of ['lat=41&lon=29&limit=11', 'lat=41&lon=29&limit=0', 'lat=41', 'lat=41&lng=29', 'lat=41&lon=181']) assert.equal((await app.inject({ url: `/v1/reverse?${q}`, headers: bearer(READ_KEY) })).statusCode, 400, q);
});

test('NameNormalizer: case, accents, Turkish dotless i and spacing fold to one search form', () => {
  assert.deepEqual(['Kızılay  Şubesi', 'KIZILAY şubesi', 'İstanbul', 'Straße', 'Łódź', 'Ærø'].map((s) => NameNormalizer.normalize(s)), ['kizilay subesi', 'kizilay subesi', 'istanbul', 'strasse', 'lodz', 'aero']);
});

test('API: GET /v1/places/search matches normalised name prefixes, pages with an opaque cursor, filters by collection', async (t) => {
  const { app } = await buildApp({ MAX_POINTS: '100' });
  t.after(() => app.close());
  for (const name of ['branches', 'lockers']) await app.inject({ method: 'POST', url: '/v1/collections', headers: bearer(RW_KEY), payload: { name } });
  await app.inject({ method: 'PUT', url: '/v1/collections/branches/places', headers: bearer(RW_KEY), payload: { places: BRANCHES } });
  await app.inject({ method: 'PUT', url: '/v1/collections/lockers/places', headers: bearer(RW_KEY), payload: { places: [{ id: 'k1', name: 'Kadıköy Rıhtım', lat: 40.99, lng: 29.02 }, { id: 'k2', name: 'kadikoy moda', lat: 40.98, lng: 29.03 }] } });
  let res = await app.inject({ url: `/v1/places/search?q=${encodeURIComponent('KADI')}`, headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([json(res).q, json(res).items.map((/** @type {any} */ p) => `${p.collection}/${p.id}`), json(res).nextCursor], ['kadi', ['branches/kadikoy', 'lockers/k2', 'lockers/k1'], null]);
  res = await app.inject({ url: `/v1/places/search?q=${encodeURIComponent('beş')}`, headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.name), ['Beşiktaş']);
  res = await app.inject({ url: '/v1/places/search?q=ankara%20kiz', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['ankara']);
  // Paging.
  res = await app.inject({ url: '/v1/places/search?q=kad&limit=2', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['kadikoy', 'k2']);
  assert.match(json(res).nextCursor, /^[A-Za-z0-9_-]+$/);
  res = await app.inject({ url: `/v1/places/search?q=kad&limit=2&cursor=${json(res).nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.map((/** @type {any} */ p) => p.id), json(res).nextCursor], [['k1'], null]);
  res = await app.inject({ url: '/v1/places/search?q=kad&collection=lockers&limit=1', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['k2']);
  res = await app.inject({ url: `/v1/places/search?q=kad&collection=lockers&limit=1&cursor=${json(res).nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.map((/** @type {any} */ p) => p.id), json(res).nextCursor], [['k1'], null]);
  // Errors.
  res = await app.inject({ url: '/v1/places/search?q=kad&cursor=bm9wZQ', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_CURSOR']);
  res = await app.inject({ url: `/v1/places/search?q=${encodeURIComponent('́ ')}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_QUERY']);
  assert.equal((await app.inject({ url: '/v1/places/search?q=a&collection=nope', headers: bearer(READ_KEY) })).statusCode, 404);
  assert.equal((await app.inject({ url: '/v1/places/search', headers: bearer(READ_KEY) })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/places/search?q=a&limit=101', headers: bearer(READ_KEY) })).statusCode, 400);
  // A renamed place moves in the search order.
  await app.inject({ method: 'PUT', url: '/v1/collections/lockers/places', headers: bearer(RW_KEY), payload: { places: [{ id: 'k1', name: 'Moda İskele', lat: 40.99, lng: 29.02 }] } });
  res = await app.inject({ url: '/v1/places/search?q=moda%20i', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['k1']);
});

test('migration v2: places written by v1 get their search form when the store opens', () => {
  const file = join(dir, 'v1.db');
  class V1 extends Database { static MIGRATIONS = [Database.MIGRATIONS[0]]; }
  const old = new V1(file);
  old.raw.prepare(`INSERT INTO collections (name, description, created_by, created_at, updated_at) VALUES ('c', '', 't', 0, 0)`).run();
  old.raw.prepare(`INSERT INTO places (collection, id, name, lat, lng, attrs, updated_at) VALUES ('c', 'p1', 'Şişli Merkez', 41.06, 28.98, '{}', 0)`).run();
  old.close();
  const db = new Database(file);
  try {
    assert.equal(db.schemaVersion, 2);
    const store = new PlaceStore(db);
    assert.deepEqual(store.search('sisli', undefined, 10).map((r) => [r.id, r.name_norm]), [['p1', 'sisli merkez']]);
    assert.equal(Number(/** @type {any} */ (db.raw.prepare('SELECT COUNT(*) AS n FROM places WHERE name_norm IS NULL').get()).n), 0);
  } finally { db.close(); }
});

// ---------------------------------------------------------------- MMDB refresh

/**
 * @param {Record<string, { status?: number, body: Buffer|string, url?: string }>} routes
 * @param {{ calls: string[] }} [log]
 */
function fakeFetch(routes, log = { calls: [] }) {
  return /** @type {typeof fetch} */ (async (url, init) => {
    log.calls.push(String(url));
    const r = routes[String(url)];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    if (init?.signal?.aborted) throw init.signal.reason;
    const res = new Response(typeof r.body === 'string' ? r.body : new Uint8Array(r.body), { status: r.status ?? 200 });
    Object.defineProperty(res, 'url', { value: r.url ?? String(url) });
    return res;
  });
}

/** @param {string} name */
function setup(name) {
  const d = mkdtempSync(join(dir, `${name}-`));
  const target = join(d, 'city.mmdb');
  const old = cityDatabase({ buildEpoch: 1_700_000_000 });
  writeFileSync(target, old);
  const ipLookup = new IpLookup({ reference, paths: { mmdbPath: target, asnMmdbPath: '' } });
  ipLookup.load();
  return { d, target, old, ipLookup };
}

test('MmdbRefresher: downloads, verifies the published sha256, swaps atomically and reloads; unchanged next time', async () => {
  const { d, target, ipLookup } = setup('ok');
  const fresh = cityDatabase({ buildEpoch: 1_800_000_000 });
  const log = { calls: /** @type {string[]} */ ([]) };
  const r = new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/city.mmdb.sha256', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: fakeFetch({ 'https://dl.test/city.mmdb': { body: fresh }, 'https://dl.test/city.mmdb.sha256': { body: `${sha(fresh)}  city.mmdb\n` } }, log) });
  assert.deepEqual(await r.refresh(), { result: 'updated', error: null });
  assert.deepEqual(readFileSync(target), fresh);
  assert.equal(ipLookup.info().city?.buildEpoch, 1_800_000_000, 'reloaded');
  assert.deepEqual(readdirSync(d), ['city.mmdb'], 'no temp files left');
  assert.deepEqual(await r.refresh(), { result: 'unchanged', error: null });
  assert.deepEqual(log.calls.filter((u) => u.endsWith('.mmdb')).length, 1, 'the unchanged run fetched only the checksum');
  assert.deepEqual(r.counts, { updated: 1, unchanged: 1, failed: 0 });
  assert.deepEqual([r.info().lastResult, r.info().everyHours, r.info().runs.updated], ['unchanged', 24, 1]);
});

test('MmdbRefresher: a mismatch, a broken file, an http URL or an http redirect keeps the current file and leaves no temp files', async () => {
  const { d, target, old, ipLookup } = setup('fail');
  const fresh = cityDatabase({ buildEpoch: 1_800_000_000 });
  const opts = { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 24 };
  /** @param {Record<string, any>} routes @param {Partial<typeof opts>} [o] @param {boolean} [insecure] */
  const run = (routes, o = {}, insecure = false) => new MmdbRefresher({ options: { ...opts, ...o }, target, allowInsecure: insecure, ipLookup, fetch: fakeFetch(routes) }).refresh();
  const cases = [
    [{ 'https://dl.test/city.mmdb': { body: fresh }, 'https://dl.test/sum': { body: 'a'.repeat(64) } }, {}, /checksum mismatch/],
    [{ 'https://dl.test/city.mmdb': { body: Buffer.from('not an mmdb') }, 'https://dl.test/sum': { body: sha(Buffer.from('not an mmdb')) } }, {}, /metadata marker missing/],
    [{ 'https://dl.test/sum': { body: 'nonsense' } }, {}, /64-character SHA-256/],
    [{ 'https://dl.test/sum': { status: 404, body: '' } }, {}, /answered 404/],
    [{ 'https://dl.test/city.mmdb': { status: 500, body: '' }, 'https://dl.test/sum': { body: sha(fresh) } }, {}, /answered 500/],
    [{}, { sha256Url: 'http://dl.test/sum' }, /non-https/],
    [{ 'https://dl.test/sum': { body: sha(fresh), url: 'http://evil.test/sum' } }, {}, /non-https/],
  ];
  for (const [routes, o, re] of cases) {
    const out = await run(/** @type {any} */ (routes), /** @type {any} */ (o));
    assert.equal(out.result, 'failed');
    assert.match(String(out.error), /** @type {RegExp} */ (re));
    assert.deepEqual(readFileSync(target), old, 'current file kept');
    assert.deepEqual(readdirSync(d), ['city.mmdb']);
  }
  assert.equal(ipLookup.info().city?.buildEpoch, 1_700_000_000, 'the loaded database never changed');
  // ALLOW_INSECURE_URLS lets plain http through (local installs).
  const out = await run({ 'http://dl.test/city.mmdb': { body: fresh }, 'http://dl.test/sum': { body: sha(fresh) } }, { url: 'http://dl.test/city.mmdb', sha256Url: 'http://dl.test/sum' }, true);
  assert.equal(out.result, 'updated');
});

test('MmdbRefresher: a checksum answer without an end is given up at its size limit, not read to the last byte', async () => {
  const { target, ipLookup } = setup('endless');
  let chunks = 0;
  const endless = /** @type {typeof fetch} */ (async (url) => {
    const res = new Response(new ReadableStream({ pull(c) { if (++chunks > 64) c.close(); else c.enqueue(new Uint8Array(1_048_576).fill(97)); } }));
    Object.defineProperty(res, 'url', { value: String(url) });
    return res;
  });
  const out = await new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: endless }).refresh();
  assert.equal(out.result, 'failed');
  assert.match(String(out.error), /exceeds 4096 bytes/);
  assert.ok(chunks < 5, `${chunks} MiB read`);
});

test('MmdbRefresher: a .gz URL is verified against the archive digest and decompressed; a sha256 sidecar follows the new file', async () => {
  const { target, ipLookup } = setup('gz');
  writeFileSync(`${target}.sha256`, `${sha(readFileSync(target))}  city.mmdb\n`);
  ipLookup.load();
  const fresh = cityDatabase({ buildEpoch: 1_800_000_000 });
  const gz = gzipSync(fresh);
  const r = new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb.gz', sha256Url: 'https://dl.test/city.mmdb.gz.sha256', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: fakeFetch({ 'https://dl.test/city.mmdb.gz': { body: gz }, 'https://dl.test/city.mmdb.gz.sha256': { body: sha(gz) } }) });
  assert.deepEqual(await r.refresh(), { result: 'updated', error: null });
  assert.deepEqual(readFileSync(target), fresh);
  assert.equal(readFileSync(`${target}.sha256`, 'utf8').split(/\s+/)[0], sha(fresh), 'the sidecar names the new file, so a SIGHUP reload accepts it');
  assert.equal(ipLookup.reload().ok, true);
  assert.equal((await r.refresh()).result, 'unchanged', 'same archive digest as the last one applied');
});

test('MmdbRefresher: stop() aborts a download in progress and cleans up; start() schedules by file age', async () => {
  const { d, target, old, ipLookup } = setup('stop');
  /** @type {(v?: unknown) => void} */ let release = () => {};
  const slow = /** @type {typeof fetch} */ (async (url, init) => {
    if (String(url).endsWith('sum')) return new Response('b'.repeat(64));
    const body = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(1024)); },
      pull() { return new Promise((resolve) => { release = () => resolve(); init?.signal?.addEventListener('abort', () => resolve(undefined)); }); },
    });
    return new Response(body);
  });
  const r = new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: slow });
  const p = r.refresh();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await r.stop();
  release();
  const out = await p;
  assert.equal(out.result, 'failed');
  assert.deepEqual(readFileSync(target), old);
  assert.deepEqual(readdirSync(d), ['city.mmdb']);

  const fresh = new MmdbRefresher({ options: { url: 'https://dl.test/x', sha256Url: 'https://dl.test/s', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: slow, now: () => Date.now() });
  fresh.start();
  const due = Date.parse(/** @type {string} */ (fresh.info().nextAt)) - Date.now();
  assert.ok(due > 23 * 3_600_000 && due <= 24 * 3_600_000, `a fresh file waits about the full interval, got ${due} ms`);
  await fresh.stop();
  assert.equal(fresh.info().nextAt, null);
  const missing = new MmdbRefresher({ options: { url: 'https://dl.test/x', sha256Url: 'https://dl.test/s', everyHours: 24 }, target: join(d, 'absent.mmdb'), allowInsecure: false, ipLookup, fetch: slow });
  missing.start();
  assert.ok(Date.parse(/** @type {string} */ (missing.info().nextAt)) - Date.now() <= 1_000, 'a missing file is fetched right away');
  await missing.stop();
  assert.equal(existsSync(join(d, 'absent.mmdb')), false);
});

test('API: /v1/database and /metrics report the refresh schedule and runs; mmdb-refresh capability', async (t) => {
  const { target, ipLookup } = setup('api');
  const refresher = new MmdbRefresher({ options: { url: 'https://dl.test/x', sha256Url: 'https://dl.test/s', everyHours: 12 }, target, allowInsecure: false, ipLookup, fetch: fakeFetch({ 'https://dl.test/s': { status: 503, body: '' } }) });
  await refresher.refresh();
  const { app } = await buildApp(undefined, { refresher });
  t.after(() => app.close());
  const db = json(await app.inject({ url: '/v1/database', headers: bearer(READ_KEY) }));
  assert.deepEqual([db.refresh.enabled, db.refresh.everyHours, db.refresh.lastResult, /503/.test(db.refresh.lastError)], [true, 12, 'failed', true]);
  const metrics = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
  assert.match(metrics, /^geo_mmdb_refresh_total\{result="failed"\} 1$/m);
  assert.match(metrics, /^geo_mmdb_built_at 1760000000$/m);
  assert.ok(json(await app.inject({ url: '/v1/info' })).capabilities.includes('mmdb-refresh'));
  const plain = await buildApp();
  t.after(() => plain.app.close());
  assert.deepEqual(json(await plain.app.inject({ url: '/v1/database', headers: bearer(READ_KEY) })).refresh, { enabled: false });
});

// ---------------------------------------------------------------- configuration

test('Config: MMDB refresh, IP flags and time zone file settings', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual([c.mmdbRefresh, c.allowInsecureUrls, c.ipFlagsFile, c.tzFile], [null, false, '', '']);
  const on = Config.fromEnv(testEnv({ MMDB_REFRESH_URL: 'https://dl.test/city.mmdb', MMDB_REFRESH_SHA256_URL: 'https://dl.test/city.mmdb.sha256', IP_FLAGS_FILE: '/etc/geo/flags.csv', TZ_FILE: '/srv/tz.geojson' }));
  assert.deepEqual([on.mmdbRefresh, on.ipFlagsFile, on.tzFile], [{ url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/city.mmdb.sha256', everyHours: 24 }, '/etc/geo/flags.csv', '/srv/tz.geojson']);
  assert.equal(Config.fromEnv(testEnv({ MMDB_REFRESH_URL: 'http://localhost/a', MMDB_REFRESH_SHA256_URL: 'http://localhost/b', ALLOW_INSECURE_URLS: 'true', MMDB_REFRESH_HOURS: '6' })).mmdbRefresh?.everyHours, 6);
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message), JSON.stringify(o));
  bad({ MMDB_REFRESH_URL: 'https://dl.test/a' }, /must be set together/);
  bad({ MMDB_REFRESH_SHA256_URL: 'https://dl.test/a' }, /must be set together/);
  bad({ MMDB_REFRESH_URL: 'http://dl.test/a', MMDB_REFRESH_SHA256_URL: 'https://dl.test/b' }, /MMDB_REFRESH_URL must use https/);
  bad({ MMDB_REFRESH_URL: 'https://dl.test/a', MMDB_REFRESH_SHA256_URL: 'https://dl.test/b', MMDB_PATH: '' }, /needs MMDB_PATH/);
  bad({ MMDB_REFRESH_URL: 'https://dl.test/a', MMDB_REFRESH_SHA256_URL: 'https://dl.test/b', MMDB_SHA256: 'a'.repeat(64) }, /exclude each other/);
  bad({ MMDB_REFRESH_HOURS: '0' }, />= 1/);
  bad({ MMDB_REFRESH_HOURS: '481' }, /<= 480/);
});

test('API: place cursors hold the full position at the worst-case size; past core Cursor.MAX_LENGTH they still page, and a deleted row does not break them', async (t) => {
  const { app } = await buildApp({ MAX_POINTS: '100' });
  t.after(() => app.close());
  // Worst case: an 80-character collection, 200-character names and ids made of characters JSON
  // escapes into 6 bytes each.
  const coll = `w${'x'.repeat(79)}`;
  await app.inject({ method: 'POST', url: '/v1/collections', headers: bearer(RW_KEY), payload: { name: coll } });
  const ctl = '\u0001';
  const places = ['a', 'b', 'c'].map((c) => ({ id: `${c}${ctl.repeat(199)}`, name: `k${c}${ctl.repeat(198)}`, lat: 1, lng: 1 }));
  assert.equal((await app.inject({ method: 'PUT', url: `/v1/collections/${coll}/places`, headers: bearer(RW_KEY), payload: { places } })).statusCode, 200);
  const max = Schemas.placeCursor.maxLength;
  assert.equal(PlaceCursors.MAX_LENGTH, max);

  let res = await app.inject({ url: `/v1/collections/${coll}/places?limit=1`, headers: bearer(READ_KEY) });
  const listCursor = json(res).nextCursor;
  assert.ok(listCursor.length > Cursor.MAX_LENGTH && listCursor.length <= max, `list cursor ${listCursor.length} chars: past the core default, inside the list bound`);
  res = await app.inject({ url: `/v1/collections/${coll}/places?limit=1&cursor=${listCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id[0]), ['b']);

  res = await app.inject({ url: '/v1/places/search?q=k&limit=1', headers: bearer(READ_KEY) });
  const searchCursor = json(res).nextCursor;
  assert.ok(searchCursor.length > Cursor.MAX_LENGTH && searchCursor.length <= max, `search cursor ${searchCursor.length} chars`);
  const worst = Cursor.encode({ name: ctl.repeat(200), c: coll, id: ctl.repeat(200) });
  assert.equal(worst.length, max, 'the worst-case search cursor is exactly the documented bound');
  res = await app.inject({ url: `/v1/places/search?q=k&limit=1&cursor=${searchCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id[0]), ['b']);

  // No row lookup: deleting the row a cursor points at changes nothing for the next page.
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/collections/${coll}/places/${encodeURIComponent(places[0].id)}`, headers: bearer(RW_KEY) })).statusCode, 204);
  res = await app.inject({ url: `/v1/collections/${coll}/places?limit=1&cursor=${listCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).items.map((/** @type {any} */ p) => p.id[0])], [200, ['b']]);
  res = await app.inject({ url: `/v1/places/search?q=k&limit=1&cursor=${searchCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).items.map((/** @type {any} */ p) => p.id[0])], [200, ['b']]);

  // One character past the bound is refused by the query schema; the old key-only forms are invalid.
  res = await app.inject({ url: `/v1/places/search?q=k&cursor=${'A'.repeat(max + 1)}`, headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 400);
  for (const bad of [Cursor.encode({ c: coll, id: 'x' }), Cursor.encode({ n: 'k', c: coll, id: 'x' })]) {
    res = await app.inject({ url: `/v1/places/search?q=k&cursor=${bad}`, headers: bearer(READ_KEY) });
    assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_CURSOR']);
  }
});

test('API: the search cursor holds the stored name, so a name whose normalised form is much longer still pages', async (t) => {
  const { app } = await buildApp({ MAX_POINTS: '100' });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/collections', headers: bearer(RW_KEY), payload: { name: 'nfkd' } });
  // U+FDFA decomposes into 18 characters: 199 of them would normalise to over 3500 characters.
  const places = ['a', 'b'].map((c) => ({ id: c, name: `q${c}${'\uFDFA'.repeat(198)}`, lat: 1, lng: 1 }));
  assert.ok(NameNormalizer.normalize(places[0].name).length > 3_000);
  await app.inject({ method: 'PUT', url: '/v1/collections/nfkd/places', headers: bearer(RW_KEY), payload: { places } });
  let res = await app.inject({ url: '/v1/places/search?q=q&limit=1', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ p) => p.id), ['a']);
  res = await app.inject({ url: `/v1/places/search?q=q&limit=1&cursor=${json(res).nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).items.map((/** @type {any} */ p) => p.id)], [200, ['b']]);
});

test('API: a place list cursor with the full position keeps working after its row is deleted', async (t) => {
  const { app } = await buildApp({ MAX_POINTS: '100' });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/collections', headers: bearer(RW_KEY), payload: { name: 'short' } });
  await app.inject({ method: 'PUT', url: '/v1/collections/short/places', headers: bearer(RW_KEY), payload: { places: [{ id: 'a', name: 'A', lat: 1, lng: 1 }, { id: 'b', name: 'B', lat: 1, lng: 1 }] } });
  const cursor = json(await app.inject({ url: '/v1/collections/short/places?limit=1', headers: bearer(READ_KEY) })).nextCursor;
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/collections/short/places/a', headers: bearer(RW_KEY) })).statusCode, 204);
  const res = await app.inject({ url: `/v1/collections/short/places?limit=1&cursor=${cursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).items.map((/** @type {any} */ p) => p.id)], [200, ['b']]);
});

test('MmdbRefresher: a failed run is tried again after minutes, backing off up to the interval; a good run restores it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const { d, ipLookup } = setup('retry');
  const fresh = cityDatabase({ buildEpoch: 1_800_000_000 });
  let up = false;
  const fetch = /** @type {typeof globalThis.fetch} */ (async (url, init) => {
    if (!up) throw new Error('source down');
    return fakeFetch({ 'https://dl.test/city.mmdb': { body: fresh }, 'https://dl.test/sum': { body: sha(fresh) } })(url, init);
  });
  const r = new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 1 }, target: join(d, 'new.mmdb'), allowInsecure: false, ipLookup, fetch });
  t.after(() => r.stop());
  const wait = () => (Date.parse(/** @type {string} */ (r.info().nextAt)) - Date.now()) / 60_000;
  const step = async (/** @type {number} */ minutes) => {
    t.mock.timers.tick(minutes * 60_000);
    await r.running;
    await new Promise((resolve) => setImmediate(resolve));
  };
  r.start();
  const waits = [];
  await step(1);
  for (let i = 0; i < 6; i++) { waits.push(wait()); await step(wait()); }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60]);
  up = true;
  await step(wait());
  assert.equal(r.last?.result === 'failed', false, String(r.last?.error));
  assert.equal(wait(), 60);
});

test('MmdbRefresher: a refused download releases its connection', async () => {
  const { target, ipLookup } = setup('refused');
  let cancelled = false;
  const fetch = /** @type {typeof globalThis.fetch} */ (async (url) => {
    const sum = String(url).endsWith('sum');
    const res = new Response(sum ? 'c'.repeat(64) : new ReadableStream({ cancel() { cancelled = true; } }), { status: sum ? 200 : 503 });
    Object.defineProperty(res, 'url', { value: String(url) });
    return res;
  });
  const out = await new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch }).refresh();
  assert.deepEqual([out.error, cancelled], ['download URL answered 503', true]);
});

test('PlaceStore: nearby finds places across the pole, each once', async (t) => {
  const { app } = await buildApp({ MAX_RADIUS_KM: '5000' });
  t.after(() => app.close());
  const headers = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/collections', headers, payload: { name: 'polar' } });
  await app.inject({ method: 'PUT', url: '/v1/collections/polar/places', headers, payload: { places: [{ id: 'far-side', name: 'a', lat: 88, lng: -170 }, { id: 'edge', name: 'b', lat: 84, lng: 90 }, { id: 'seam', name: 'c', lat: 86, lng: 180 }] } });
  const near = async (/** @type {string} */ q) => json(await app.inject({ url: `/v1/collections/polar/nearby?${q}`, headers })).items.map((/** @type {any} */ i) => i.id);
  assert.deepEqual(await near('lat=86&lng=10&radius=1000'), ['far-side', 'edge', 'seam']);
  assert.deepEqual(json(await app.inject({ url: '/v1/reverse?lat=86&lon=10&limit=3', headers })).items.length, 3);
});

test('MmdbRefresher: a file that was swapped in but did not load is loaded by the next run, and a removed file is downloaded again', async () => {
  const { d, target, ipLookup } = setup('reload');
  const asn = join(d, 'asn.mmdb');
  const good = cityDatabase({ buildEpoch: 1_700_000_001 });
  ipLookup.paths.asnMmdbPath = asn;
  writeFileSync(asn, 'broken');
  const fresh = cityDatabase({ buildEpoch: 1_800_000_000 });
  const r = new MmdbRefresher({ options: { url: 'https://dl.test/city.mmdb', sha256Url: 'https://dl.test/sum', everyHours: 24 }, target, allowInsecure: false, ipLookup, fetch: fakeFetch({ 'https://dl.test/city.mmdb': { body: fresh }, 'https://dl.test/sum': { body: sha(fresh) } }) });
  assert.equal((await r.refresh()).result, 'failed');
  const again = await r.refresh();
  assert.deepEqual([again.result, r.failures], ['failed', 2], 'still not loaded: not a success');
  writeFileSync(asn, good);
  assert.deepEqual(await r.refresh(), { result: 'updated', error: null });
  assert.equal(ipLookup.info().city?.buildEpoch, 1_800_000_000);
  assert.equal((await r.refresh()).result, 'unchanged');
  rmSync(target);
  assert.equal((await r.refresh()).result, 'updated');
  assert.deepEqual(readFileSync(target), fresh);
});

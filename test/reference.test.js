import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GeoError } from '../src/domain/errors.js';
import { Phone } from '../src/domain/phone.js';
import { Reference } from '../src/domain/reference.js';
import { GeoPoint } from '../src/geo/geo-point.js';
import { reference as ref } from './helpers.js';

test('Reference: table is complete and consistent', () => {
  assert.equal(ref.all.length, 249);
  for (const c of ref.all) {
    assert.match(c.alpha2, /^[A-Z]{2}$/); assert.match(c.alpha3, /^[A-Z]{3}$/); assert.match(c.numeric, /^\d{3}$/);
    assert.ok(Reference.CONTINENTS[c.continent], `${c.alpha2} continent`);
    for (const z of c.timezones) assert.doesNotThrow(() => new Intl.DateTimeFormat('en', { timeZone: z }), `${c.alpha2} zone ${z}`);
    assert.notEqual(ref.name('region', c.alpha2, 'en'), c.alpha2, `${c.alpha2} has an ICU name`);
    if (c.currency) assert.notEqual(ref.name('currency', c.currency, 'en'), c.currency, `${c.alpha2} currency ${c.currency} has an ICU name`);
  }
  assert.equal(ref.all.filter((c) => c.eu).length, 27);
});

test('Reference: countries by any code, localized names, filters and search', () => {
  const tr = ref.countryView(ref.requireCountry('tur'), 'tr');
  assert.deepEqual([tr.code, tr.alpha3, tr.numeric, tr.name, tr.continent.code, tr.callingCodes, tr.currency, tr.timezones, tr.flag, tr.eu], ['TR', 'TUR', '792', 'Türkiye', 'AS', ['+90'], { code: 'TRY', name: 'Türk lirası' }, ['Europe/Istanbul'], '🇹🇷', false]);
  assert.equal(ref.country('276')?.alpha2, 'DE');
  assert.equal(ref.country('20')?.alpha2, 'AD', 'numeric codes are zero-padded');
  assert.throws(() => ref.requireCountry('ZZ'), (e) => e instanceof GeoError && e.code === 'COUNTRY_NOT_FOUND');
  assert.deepEqual(ref.countries({ q: 'türk' }, 'en').map((c) => c.code), ['TR', 'TM', 'TC'], 'accent and dotless i folded');
  assert.deepEqual(ref.countries({ q: 'deu' }, 'en').map((c) => c.code), ['DE'], 'alpha-3 prefix');
  assert.equal(ref.countries({ continent: 'eu', eu: true }, 'en').length, 27);
  assert.deepEqual(ref.countries({ currency: 'xof' }, 'en').map((c) => c.code), ['BJ', 'BF', 'CI', 'GW', 'ML', 'NE', 'SN', 'TG']);
  assert.equal(ref.countries({}, 'de')[0].name, 'Afghanistan');
});

test('Reference: currencies and time zones through Intl', () => {
  assert.deepEqual(ref.currency('try', 'en'), { code: 'TRY', name: 'Turkish Lira', symbol: 'TRY', decimals: 2, countries: ['TR'] });
  assert.deepEqual([ref.currency('JPY', 'en').decimals, ref.currency('BHD', 'en').decimals, ref.currency('EUR', 'de').symbol], [0, 3, '€']);
  assert.throws(() => ref.currency('XYZ', 'en'), (e) => e instanceof GeoError && e.code === 'CURRENCY_NOT_FOUND');
  assert.ok(ref.currencies('en').length > 150);
  const winter = Date.UTC(2026, 0, 15, 12);
  const summer = Date.UTC(2026, 6, 15, 12);
  const ny = ref.timezone('America/New_York', summer, 'en');
  assert.deepEqual([ny.offset, ny.offsetMinutes, ny.abbreviation, ny.dst, ny.observesDst, ny.localTime, ny.countries], ['-04:00', -240, 'EDT', true, true, '2026-07-15T08:00:00', ['US']]);
  assert.deepEqual([ref.timezone('America/New_York', winter, 'en').offset, ref.timezone('America/New_York', winter, 'en').dst], ['-05:00', false]);
  assert.deepEqual([ref.timezone('europe/istanbul', summer, 'tr').offset, ref.timezone('Europe/Istanbul', summer, 'tr').observesDst], ['+03:00', false]);
  assert.equal(ref.timezone('Asia/Kolkata', summer, 'en').offset, '+05:30');
  assert.equal(ref.timezone('Europe/Kiev', summer, 'en').name, 'Europe/Kiev', 'aliases resolve');
  assert.throws(() => ref.timezone('Mars/Olympus', summer, 'en'), (e) => e instanceof GeoError && e.code === 'TIMEZONE_NOT_FOUND');
  assert.deepEqual(ref.timezones({ country: 'pt' }, summer, 'en').map((z) => z.name), ['Europe/Lisbon', 'Atlantic/Madeira', 'Atlantic/Azores']);
  assert.ok(ref.timezones({ q: 'istanbul' }, summer, 'en').length === 1);
  assert.deepEqual(ref.timezones({}, summer, 'en').length > 400, true);
  assert.equal(Reference.formatOffset(-570), '-09:30');
});

test('Phone: E.164 normalisation and country resolution', () => {
  const p = new Phone(ref);
  assert.deepEqual(p.normalize('+90 (532) 123 45 67'), { input: '+90 (532) 123 45 67', e164: '+905321234567', valid: true, reason: null, type: 'mobile', country: 'TR', countries: ['TR'], callingCode: '+90', national: '5321234567' });
  assert.deepEqual([p.normalize('0532 123 45 67', { country: 'tr' }).e164, p.normalize('00 90 532 123 45 67').e164, p.normalize('532-123-4567', { country: 'TR' }).e164], ['+905321234567', '+905321234567', '+905321234567']);
  const us = p.normalize('+1 212 555 0100');
  assert.deepEqual([us.country, us.countries.slice(0, 2), us.callingCode, us.national], ['US', ['US', 'CA'], '+1', '2125550100']);
  assert.deepEqual([p.normalize('(212) 555-0100', { country: 'US' }).e164, p.normalize('1 212 555 0100', { country: 'US' }).e164, p.normalize('011 44 20 7946 0958', { country: 'US' }).e164], ['+12125550100', '+12125550100', '+442079460958']);
  assert.deepEqual([p.normalize('+1 268 555 0100').country, p.normalize('+1 809 555 0100').country, p.normalize('+7 495 123 4567').country, p.normalize('+7 495 123 4567', { country: 'KZ' }).country, p.normalize('+7 701 123 4567').country], ['AG', 'DO', 'RU', 'RU', 'KZ'], 'the plan that accepts the number wins over the hint');
  assert.deepEqual([p.normalize('+44 1481 700000').country, p.normalize('+44 1481 700000', { country: 'gg' }).country], ['GB', 'GG']);
  const short = p.normalize('+90 12');
  assert.deepEqual([short.valid, short.reason, short.e164], [false, 'E.164 numbers have 8 to 15 digits', '+9012']);
  assert.deepEqual([p.normalize('+999 123 4567').valid, p.normalize('+999 123 4567').reason], [false, 'unknown calling code']);
  assert.deepEqual([p.normalize('532 123 45 67').valid, p.normalize('532 123 45 67').reason], [false, 'no country and no international prefix']);
  assert.throws(() => p.normalize('+90 532 ABC'), (e) => e instanceof GeoError && e.code === 'INVALID_PHONE');
  assert.throws(() => p.normalize('   '), (e) => e instanceof GeoError && e.code === 'INVALID_PHONE');
  assert.throws(() => p.normalize('123', { country: 'ZZ' }), (e) => e instanceof GeoError && e.code === 'COUNTRY_NOT_FOUND');
});

test('Phone: national plans give the type and reject numbers outside the plan', () => {
  const p = new Phone(ref);
  /** @param {string} n @param {string} [country] */
  const t = (n, country) => { const r = p.normalize(n, { country }); return [r.e164, r.valid, r.type, r.country]; };
  assert.deepEqual(t('0212 555 12 12', 'TR'), ['+902125551212', true, 'fixed', 'TR']);
  assert.deepEqual(t('+90 444 1 444'), ['+904441444', true, 'shared-cost', 'TR']);
  assert.deepEqual(t('+90 800 211 00 00'), ['+908002110000', true, 'toll-free', 'TR']);
  assert.deepEqual(t('+90 12 345 6789'), ['+90123456789', false, null, 'TR']);
  assert.equal(p.normalize('+90 12 345 6789').reason, 'does not match the TR numbering plan');
  assert.deepEqual(t('+90 532 123 45 6'), ['+90532123456', false, null, 'TR'], 'one digit short');
  assert.deepEqual(t('+1 800 555 0100'), ['+18005550100', true, 'toll-free', 'US']);
  assert.deepEqual(t('+1 212 155 0100'), ['+12121550100', false, null, 'US'], 'NANP exchange cannot start with 1');
  assert.deepEqual(t('+44 7911 123456'), ['+447911123456', true, 'mobile', 'GB']);
  assert.deepEqual(t('+49 151 23456789'), ['+4915123456789', true, 'mobile', 'DE']);
  assert.deepEqual(t('+33 6 12 34 56 78'), ['+33612345678', true, 'mobile', 'FR']);
  assert.deepEqual(t('+31 6 12345678'), ['+31612345678', true, 'mobile', 'NL']);
  assert.deepEqual(t('+34 912 345 678'), ['+34912345678', true, 'fixed', 'ES']);
  assert.deepEqual(t('06 1234 5678', 'IT'), ['+390612345678', true, 'fixed', 'IT'], 'Italy keeps the leading 0');
  assert.deepEqual(t('+39 333 123 4567'), ['+393331234567', true, 'mobile', 'IT']);
  assert.deepEqual(t('+7 727 123 4567'), ['+77271234567', true, 'fixed', 'KZ']);
  assert.deepEqual(t('+994 50 123 45 67'), ['+994501234567', true, 'mobile', 'AZ']);
  assert.deepEqual(t('+61 2 9876 5432'), ['+61298765432', true, 'unknown', 'AU'], 'no plan: E.164 length only');
});

test('GeoPoint: validation, distance, bearing, bounding box', () => {
  const ist = { lat: 41.0082, lng: 28.9784 };
  const ank = { lat: 39.9334, lng: 32.8597 };
  assert.equal(Math.round(GeoPoint.distanceKm(ist, ank)), 349);
  assert.equal(Math.round(GeoPoint.bearing(ist, ank)), 109);
  assert.equal(GeoPoint.distanceKm(ist, ist), 0);
  assert.deepEqual(GeoPoint.parse(' 41.0082 , 28.9784 '), ist);
  for (const bad of ['91,0', '0,181', 'x,y', '1,2,3']) assert.throws(() => GeoPoint.parse(bad), (e) => e instanceof GeoError && e.code === 'INVALID_COORDINATES');
  const box = GeoPoint.boundingBox(ist, 10);
  assert.ok(box.minLat < ist.lat && box.maxLat > ist.lat && box.maxLat - box.minLat < 0.2 && box.maxLng - box.minLng > box.maxLat - box.minLat);
  assert.deepEqual(GeoPoint.boundingBox({ lat: 89.9, lng: 0 }, 100).maxLng, 180, 'near the pole the box spans every longitude');
});

test('GeoPoint: the bounding box of a circle holds every point of it, near the poles too', () => {
  for (const [lat, lng, km] of [[80, 0, 1000], [85, 170, 500], [89.9, 10, 100], [-78, -175, 1200], [90, 0, 50], [60, 20, 2500], [0, 0, 3000], [41, 29, 50], [10, 0, 20_000]]) {
    const c = { lat, lng };
    const b = GeoPoint.boundingBox(c, km);
    let missed = 0;
    for (let la = -90; la <= 90; la += 0.5) for (let lo = -180; lo <= 180; lo += 1) {
      if (GeoPoint.distanceKm(c, { lat: la, lng: lo }) > km) continue;
      if (la < b.minLat || la > b.maxLat || ![lo - 360, lo, lo + 360].some((x) => x >= b.minLng && x <= b.maxLng)) missed++;
    }
    assert.equal(missed, 0, `${lat},${lng} within ${km} km: points outside the box`);
  }
});

test('Reference: request languages collapse to the locale ICU answers with, so the caches cannot be grown from outside', () => {
  assert.deepEqual(['en-XX', 'en-x-a1', 'en-u-ca-buddhist', 'tr-TR', 'pt-br', 'zh-Hant-TW'].map((l) => Reference.lang(l, 'de')), ['en', 'en', 'en', 'tr-TR', 'pt-BR', 'zh-Hant-TW']);
  assert.deepEqual(['xx', 'qq-QQ', 'a', undefined].map((l) => Reference.lang(l, 'de')), ['de', 'de', 'de', 'de'], 'a language without data gets the default, not the locale of the process');
  const r = Reference.load();
  const now = Date.UTC(2026, 6, 15);
  for (let i = 0; i < 500; i++) { const l = Reference.lang(`tr-x-v${i}`, 'en'); r.name('region', 'TR', l); r.timezone('Europe/Istanbul', now, l); }
  assert.deepEqual([r.displayNames.size, r.zoneClock.longNames.size], [1, 1]);
  // Whatever reaches name(), the number of tables kept has a limit.
  for (let i = 0; i < 500; i++) assert.equal(r.name('region', 'DE', `en-x-v${i}`), 'Germany');
  assert.equal(r.displayNames.size, Reference.MAX_DISPLAY_NAMES);
});

test('Reference: listing every time zone builds no formatter once the zones are known, across a DST change too', (t) => {
  const r = Reference.load();
  const winter = Date.UTC(2026, 0, 15, 12);
  const first = r.timezones({}, winter, 'en');
  const Original = Intl.DateTimeFormat;
  let built = 0;
  t.after(() => { Intl.DateTimeFormat = Original; });
  Intl.DateTimeFormat = /** @type {any} */ (class extends Original { constructor(/** @type {any[]} */ ...a) { super(...a); built++; } });
  assert.deepEqual(r.timezones({}, winter, 'en'), first);
  assert.equal(built, 0, `${built} formatters built for a repeated list`);
  const ny = () => r.timezone('America/New_York', Date.UTC(2026, 6, 15, 12), 'en');
  assert.deepEqual([ny().offset, ny().abbreviation, ny().longName, ny().dst], ['-04:00', 'EDT', 'Eastern Daylight Time', true]);
  assert.equal(built, 1, 'one new long name');
  const next = r.timezone('America/New_York', Date.UTC(2027, 0, 1), 'en');
  assert.deepEqual([next.offset, next.dst, next.observesDst, next.localTime], ['-05:00', false, true, '2026-12-31T19:00:00']);
});

test('Phone: the Turkish non-geographic ranges of the national plan are valid', () => {
  const p = new Phone(ref);
  const types = Object.fromEntries(['800', '811', '812', '850', '888', '898', '900', '592', '822', '860'].map((ndc) => [ndc, p.normalize(`0${ndc} 123 45 67`, { country: 'TR' }).type]));
  assert.deepEqual(types, { 800: 'toll-free', 811: 'uan', 812: 'uan', 850: 'voip', 888: 'premium', 898: 'premium', 900: 'premium', 592: 'mobile', 822: null, 860: null });
  assert.equal(p.normalize('+90 850 123 45 6').valid, false, 'one digit short');
});

test('Phone: the trunk prefix of the country is dropped, a leading 0 that belongs to the number stays', () => {
  const p = new Phone(ref);
  const e164 = (/** @type {string} */ n, /** @type {string} */ country) => { const r = p.normalize(n, { country }); return r.valid ? r.e164 : r.reason; };
  for (const [country, number, expected] of [
    ['CI', '07 07 12 34 56', '+2250707123456'], ['CG', '06 612 3456', '+242066123456'], ['BJ', '01 90 01 12 34', '+2290190011234'], ['IT', '06 1234 5678', '+390612345678'],
    ['RU', '8 (495) 123-45-67', '+74951234567'], ['RU', '8 800 200 01 22', '+78002000122'], ['RU', '800 200 01 22', '+78002000122'], ['RU', '495 123 45 67', '+74951234567'],
    ['KZ', '8 701 123 45 67', '+77011234567'], ['LT', '8 612 34567', '+37061234567'], ['LT', '0 612 34567', '+37061234567'], ['LT', '800 12345', '+37080012345'],
    ['BY', '8 029 123 45 67', '+375291234567'], ['BY', '80 29 123 45 67', '+375291234567'], ['TM', '8 66 123456', '+99366123456'],
    ['HU', '06 30 123 4567', '+36301234567'], ['HU', '06 1 234 5678', '+3612345678'], ['MH', '1 235 1234', '+6922351234'],
    ['TR', '0532 123 45 67', '+905321234567'], ['AU', '02 9876 5432', '+61298765432'], ['GA', '011 12 34 56', '+24111123456'],
  ]) assert.equal(e164(number, country), expected, `${country} ${number}`);
});

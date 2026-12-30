import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults and key roles', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'readwrite'], ['site', 'read'], ['loader', 'write']]);
  assert.deepEqual([c.port, c.mmdbPath, c.asnMmdbPath, c.maxBatch, c.maxPoints, c.maxRadiusKm, c.defaultLang, c.bodyLimit], [0, 'city.mmdb', 'asn.mmdb', 3, 6, 500, 'en', 2_097_152]);
  assert.equal(Config.fromEnv(testEnv({ DEFAULT_LANG: 'tr-TR' })).defaultLang, 'tr-TR');
  assert.ok(Object.isFrozen(c));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ GEO_API_KEYS: '' }, /GEO_API_KEYS is required/);
  bad({ GEO_API_KEYS: 'a:short' }, /at least 32/);
  bad({ GEO_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /one of read, write, readwrite, admin/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  assert.deepEqual(Config.fromEnv({ ...testEnv(), GEO_API_KEYS: `ops:${'z'.repeat(40)}:admin` }).apiKeys.map((k) => k.role), ['admin'], 'admin is a role');
  bad({ GEO_API_KEYS: `a:${'a'.repeat(40)}:read:extra` }, /id:secret\[:role\]/);
  bad({ DEFAULT_LANG: 'no such lang!' }, /valid language tag/);
  bad({ MAX_RADIUS_KM: '0' }, />= 1/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
  bad({ MMDB_SHA256: 'not-hex' }, /MMDB_SHA256 must be a 64-character SHA-256 hex digest/);
  bad({ MMDB_SHA256: 'a'.repeat(63) }, /MMDB_SHA256 must be a 64-character SHA-256 hex digest/);
  bad({ ASN_MMDB_SHA256: 'a'.repeat(65) }, /ASN_MMDB_SHA256 must be a 64-character SHA-256 hex digest/);
});

test('Config: MMDB_SHA256/ASN_MMDB_SHA256 are optional and lower-cased', () => {
  assert.deepEqual([Config.fromEnv(testEnv()).mmdbSha256, Config.fromEnv(testEnv()).asnMmdbSha256], [null, null]);
  const hex = 'A'.repeat(64);
  const c = Config.fromEnv(testEnv({ MMDB_SHA256: hex, ASN_MMDB_SHA256: hex }));
  assert.deepEqual([c.mmdbSha256, c.asnMmdbSha256], ['a'.repeat(64), 'a'.repeat(64)]);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});

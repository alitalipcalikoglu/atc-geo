import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { ResponseBody } from '@atc-web/atc-service-core/http';
import { MmdbReader } from '../geo/mmdb.js';
import { IpLookup } from './ip-lookup.js';

/**
 * Periodic download of the city database (`MMDB_REFRESH_URL`), verified against a published
 * SHA-256 (`MMDB_REFRESH_SHA256_URL`), swapped in atomically and reloaded. Order of one run:
 *
 * 1. fetch the checksum; equal to the last applied one (or to the current file's digest) = done;
 * 2. stream the file to a temp file next to `MMDB_PATH` (same file system, so the rename is
 *    atomic), hashing on the way, capped at {@link MAX_BYTES};
 * 3. digest mismatch = reject; a `.gz` URL is decompressed after the check (the vendor's checksum
 *    covers the archive);
 * 4. open and validate the candidate with the same gate a reload uses;
 * 5. rename over `MMDB_PATH` (and refresh a `<path>.sha256` sidecar if one exists), then reload.
 *
 * Any failure before step 5 deletes the temp files and keeps the current file serving.
 */
export class MmdbRefresher {
  static MAX_BYTES = 1024 * 1024 * 1024;
  static MAX_UNZIPPED_BYTES = 2 * 1024 * 1024 * 1024;
  static CHECKSUM_MAX_BYTES = 4096;
  static CHECKSUM_TIMEOUT_MS = 30_000;
  static DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
  /** Wait after a failed run; doubles with every further failure, up to the interval. */
  static RETRY_MS = 5 * 60_000;

  /**
   * @param {object} deps
   * @param {{ url: string, sha256Url: string, everyHours: number }} deps.options
   * @param {string} deps.target MMDB_PATH.
   * @param {boolean} deps.allowInsecure ALLOW_INSECURE_URLS: plain http allowed (development only).
   * @param {IpLookup} deps.ipLookup
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {typeof fetch} [deps.fetch]
   * @param {() => number} [deps.now]
   * @param {(path: string) => MmdbReader} [deps.open]
   */
  constructor({ options, target, allowInsecure, ipLookup, logger, fetch: fetchImpl = globalThis.fetch, now = Date.now, open = MmdbReader.open }) {
    this.options = options;
    this.target = target;
    this.allowInsecure = allowInsecure;
    this.ipLookup = ipLookup;
    this.logger = logger;
    this.fetch = fetchImpl;
    this.now = now;
    this.open = open;
    /** Runs since start by result. */
    this.counts = { updated: 0, unchanged: 0, failed: 0 };
    /** @type {string|null} Digest (as published) of the last file this process applied. */
    this.lastApplied = null;
    /** @type {{ at: number, result: 'updated'|'unchanged'|'failed', error: string|null }|null} */
    this.last = null;
    /** Failed runs since the last good one. */
    this.failures = 0;
    this.lastSuccessAt = 0;
    this.nextAt = 0;
    /** @type {NodeJS.Timeout|null} */ this.timer = null;
    /** @type {Promise<unknown>|null} */ this.running = null;
    /** @type {AbortController|null} */ this.abort = null;
    this.stopped = false;
  }

  get everyMs() {
    return this.options.everyHours * 3_600_000;
  }

  /**
   * Schedule runs. The first one is due when the current file is older than the interval (now, if
   * the file is missing); then every interval, or sooner after a failed run ({@link delayMs}).
   */
  start() {
    let age = Infinity;
    try { age = this.now() - statSync(this.target).mtimeMs; } catch { age = Infinity; }
    this.#schedule(Math.max(1_000, Math.min(this.everyMs, this.everyMs - age)));
  }

  /** Time from the end of the last run to the next one. */
  get delayMs() {
    return this.failures ? Math.min(this.everyMs, MmdbRefresher.RETRY_MS * 2 ** (this.failures - 1)) : this.everyMs;
  }

  /** @param {number} delay */
  #schedule(delay) {
    if (this.stopped) return;
    this.nextAt = this.now() + delay;
    this.timer = setTimeout(() => { this.refresh().finally(() => this.#schedule(this.delayMs)); }, delay);
    this.timer.unref();
  }

  /** Cancel the timer and abort a download in progress; resolves once the run has cleaned up. */
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort(new Error('shutting down'));
    await this.running?.catch(() => {});
  }

  /** One run; never throws. Concurrent calls share the run in progress. */
  refresh() {
    if (this.running) return /** @type {Promise<{ result: 'updated'|'unchanged'|'failed', error: string|null }>} */ (this.running);
    const run = this.#run().finally(() => { this.running = null; this.abort = null; });
    this.running = run;
    return run;
  }

  /** @returns {Promise<{ result: 'updated'|'unchanged'|'failed', error: string|null }>} */
  async #run() {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const tmp = join(dirname(this.target), `.${basename(this.target)}.${randomBytes(6).toString('hex')}`);
    const download = `${tmp}.download`;
    const candidate = `${tmp}.mmdb`;
    /** @type {'updated'|'unchanged'|'failed'} */ let result = 'failed';
    /** @type {string|null} */ let error = null;
    try {
      const expected = await this.#checksum(signal);
      const gz = new URL(this.options.url).pathname.endsWith('.gz');
      if (existsSync(this.target) && (expected === this.lastApplied || (!gz && MmdbRefresher.digest(readFileSync(this.target)) === expected))) {
        // The file is here, but an earlier reload may have failed (a broken ASN file next to it): the old data would keep serving.
        if (this.ipLookup.loadError !== null) {
          this.#reload();
          result = 'updated';
        } else result = 'unchanged';
        this.lastApplied = expected;
      } else {
        const actual = await this.#download(download, signal);
        if (actual !== expected) throw new Error(`checksum mismatch: published ${expected}, downloaded ${actual}`);
        if (gz) {
          let n = 0;
          const cap = new Transform({ transform(chunk, _enc, cb) { n += chunk.length; cb(n > MmdbRefresher.MAX_UNZIPPED_BYTES ? new Error(`decompressed file exceeds ${MmdbRefresher.MAX_UNZIPPED_BYTES} bytes`) : null, chunk); } });
          await pipeline(createReadStream(download), createGunzip(), cap, createWriteStream(candidate, { mode: 0o644 }), { signal });
        } else {
          renameSync(download, candidate);
        }
        const reader = this.open(candidate);
        IpLookup.validate(reader, 'downloaded city');
        const sidecar = `${this.target}.sha256`;
        const hasSidecar = existsSync(sidecar);
        if (hasSidecar) writeFileSync(`${tmp}.sha256`, `${MmdbRefresher.digest(readFileSync(candidate))}  ${basename(this.target)}\n`);
        // Both renames run in the same tick: a SIGHUP reload cannot see the new file with the old sidecar.
        renameSync(candidate, this.target);
        if (hasSidecar) renameSync(`${tmp}.sha256`, sidecar);
        this.lastApplied = expected;
        this.#reload();
        result = 'updated';
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      for (const f of [download, candidate, `${tmp}.sha256`]) rmSync(f, { force: true });
    }
    this.counts[result]++;
    this.last = { at: this.now(), result, error };
    this.failures = result === 'failed' ? this.failures + 1 : 0;
    if (result !== 'failed') this.lastSuccessAt = this.last.at;
    if (error) this.logger?.error({ err: error }, 'IP database refresh failed; the current file keeps serving');
    else this.logger?.info({ result, type: this.ipLookup.info().city?.type ?? null }, 'IP database refresh');
    return { result, error };
  }

  #reload() {
    const reload = this.ipLookup.reload();
    if (!reload.ok) throw new Error(`downloaded file swapped in but failed to load: ${reload.error}`);
  }

  /** @param {string} url */
  #assertUrl(url) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(this.allowInsecure && u.protocol === 'http:')) throw new Error(`refusing a non-https URL: ${u.protocol}//${u.host}`);
  }

  /** @param {AbortSignal} signal */
  async #checksum(signal) {
    this.#assertUrl(this.options.sha256Url);
    const res = await this.fetch(this.options.sha256Url, { signal: AbortSignal.any([signal, AbortSignal.timeout(MmdbRefresher.CHECKSUM_TIMEOUT_MS)]) });
    this.#assertUrl(res.url || this.options.sha256Url);
    if (!res.ok) {
      await ResponseBody.discard(res);
      throw new Error(`checksum URL answered ${res.status}`);
    }
    const text = await ResponseBody.text(res, MmdbRefresher.CHECKSUM_MAX_BYTES);
    const hex = text.trim().split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('checksum file does not start with a 64-character SHA-256 hex digest');
    return hex.toLowerCase();
  }

  /** @param {string} path @param {AbortSignal} signal */
  async #download(path, signal) {
    this.#assertUrl(this.options.url);
    const res = await this.fetch(this.options.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(MmdbRefresher.DOWNLOAD_TIMEOUT_MS)]) });
    this.#assertUrl(res.url || this.options.url);
    if (!res.ok || !res.body) {
      await ResponseBody.discard(res);
      throw new Error(`download URL answered ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MmdbRefresher.MAX_BYTES) {
      await ResponseBody.discard(res);
      throw new Error(`download is ${declared} bytes, more than ${MmdbRefresher.MAX_BYTES}`);
    }
    const hash = createHash('sha256');
    let n = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        n += chunk.length;
        if (n > MmdbRefresher.MAX_BYTES) { cb(new Error(`download exceeds ${MmdbRefresher.MAX_BYTES} bytes`)); return; }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream} */ (res.body)), meter, createWriteStream(path, { mode: 0o644 }), { signal });
    return hash.digest('hex');
  }

  /** @param {Buffer} buf */
  static digest(buf) {
    return createHash('sha256').update(buf).digest('hex');
  }

  info() {
    return {
      enabled: true,
      everyHours: this.options.everyHours,
      running: this.running !== null,
      lastAttemptAt: this.last ? new Date(this.last.at).toISOString() : null,
      lastResult: this.last?.result ?? null,
      lastError: this.last?.error ?? null,
      lastSuccessAt: this.lastSuccessAt ? new Date(this.lastSuccessAt).toISOString() : null,
      nextAt: this.nextAt && !this.stopped ? new Date(this.nextAt).toISOString() : null,
      runs: { ...this.counts },
    };
  }
}

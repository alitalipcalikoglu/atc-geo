import { readFileSync, statSync } from 'node:fs';
import { IpAddress } from '../geo/ip-address.js';
import { PrefixTrie } from '../geo/prefix-trie.js';

/**
 * Operator-supplied network flags (`IP_FLAGS_FILE`): a CSV of `cidr,flag` lines, flag one of
 * {@link FLAGS}. Loaded at start and on `SIGHUP`; a file with any bad line is rejected as a whole
 * and the previous list keeps serving. Lookups walk one prefix trie per address family.
 */
export class IpFlags {
  /** @type {readonly ['vpn', 'hosting', 'tor', 'proxy']} */
  static FLAGS = ['vpn', 'hosting', 'tor', 'proxy'];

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
    /** @type {{ v4: PrefixTrie, v6: PrefixTrie, entries: number, byFlag: Record<string, number> }|null} */
    this.data = null;
    /** @type {string|null} */ this.loadError = null;
    this.loadedAt = 0;
  }

  get configured() {
    return Boolean(this.path);
  }

  /**
   * Parse CSV text into tries. Blank lines and lines starting with `#` are skipped, and so is a
   * `cidr,flag` header line. Throws with the line number on the first bad line.
   * @param {string} text
   */
  static parse(text) {
    const v4 = new PrefixTrie(32);
    const v6 = new PrefixTrie(128);
    /** @type {Record<string, number>} */ const byFlag = Object.fromEntries(IpFlags.FLAGS.map((f) => [f, 0]));
    let entries = 0;
    const lines = text.replace(/^﻿/, '').split(/\r?\n/);
    for (const [i, raw] of lines.entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (entries === 0 && /^cidr\s*,\s*flag$/i.test(line)) continue;
      const fields = line.split(',').map((f) => f.trim());
      if (fields.length !== 2) throw new Error(`line ${i + 1}: expected "cidr,flag"`);
      const net = IpAddress.parseCidr(fields[0]);
      if (!net) throw new Error(`line ${i + 1}: "${fields[0].slice(0, 60)}" is not an IP network`);
      const flag = fields[1].toLowerCase();
      const bit = IpFlags.FLAGS.indexOf(/** @type {any} */ (flag));
      if (bit < 0) throw new Error(`line ${i + 1}: flag "${fields[1].slice(0, 30)}" is not one of ${IpFlags.FLAGS.join(', ')}`);
      if (net.version === 4) v4.insert(net.bytes, 12, net.prefixLength, 1 << bit);
      else v6.insert(net.bytes, 0, net.prefixLength, 1 << bit);
      byFlag[flag]++;
      entries++;
    }
    return { v4, v6, entries, byFlag };
  }

  /**
   * (Re)load the file without throwing. A failure keeps the previous list.
   * @returns {{ ok: boolean, error: string|null }}
   */
  reload() {
    if (!this.path) return { ok: true, error: null };
    try {
      this.data = IpFlags.parse(this.read(this.path));
      this.loadError = null;
      this.loadedAt = Date.now();
      this.logger?.info({ path: this.path, entries: this.data.entries }, 'IP flags loaded');
      return { ok: true, error: null };
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.logger?.error({ path: this.path, err: this.loadError }, 'IP flags failed to load; the previous list keeps serving');
      return { ok: false, error: this.loadError };
    }
  }

  /**
   * @param {{ version: 4|6, bytes: Uint8Array }} ip
   * @returns {string[]} Flags in {@link FLAGS} order; empty when none match or the feature is off.
   */
  lookup(ip) {
    if (!this.data) return [];
    const mask = ip.version === 4 ? this.data.v4.lookup(ip.bytes, 12) : this.data.v6.lookup(ip.bytes, 0);
    return mask === 0 ? [] : IpFlags.FLAGS.filter((_f, i) => (mask >> i) & 1);
  }

  info() {
    let modifiedAt = null;
    if (this.path) { try { modifiedAt = new Date(statSync(this.path).mtimeMs).toISOString(); } catch { modifiedAt = null; } }
    return { configured: this.configured, loaded: this.data !== null, entries: this.data?.entries ?? 0, byFlag: this.data ? { ...this.data.byFlag } : null, loadedAt: this.loadedAt ? new Date(this.loadedAt).toISOString() : null, modifiedAt, error: this.loadError };
  }
}

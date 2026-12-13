/**
 * Binary prefix trie over address bits with a small bitmask per prefix. One trie holds one address
 * family; a lookup ORs the masks of every prefix on the path, so an address inside both
 * `10.0.0.0/8` and `10.1.0.0/16` gets the flags of both. Nodes live in plain number arrays (index
 * 0 is the root) rather than one object per node, which keeps a list of a few hundred thousand
 * networks to a few tens of megabytes.
 */
export class PrefixTrie {
  /** @param {number} bits Address width: 32 or 128. */
  constructor(bits) {
    this.bits = bits;
    /** @type {number[]} */ this.left = [0];
    /** @type {number[]} */ this.right = [0];
    /** @type {number[]} */ this.mask = [0];
    this.size = 0;
  }

  /**
   * @param {Uint8Array} bytes Address bytes, most significant first; `offset` bytes are skipped.
   * @param {number} offset
   * @param {number} prefixLength
   * @param {number} value Bitmask ORed into the prefix's node.
   */
  insert(bytes, offset, prefixLength, value) {
    let node = 0;
    for (let i = 0; i < prefixLength; i++) {
      const bit = (bytes[offset + (i >> 3)] >> (7 - (i & 7))) & 1;
      const side = bit ? this.right : this.left;
      let next = side[node];
      if (next === 0) {
        next = this.mask.length;
        this.left.push(0); this.right.push(0); this.mask.push(0);
        side[node] = next;
      }
      node = next;
    }
    if (this.mask[node] === 0) this.size++;
    this.mask[node] |= value;
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @returns {number} OR of the masks of every stored prefix containing the address.
   */
  lookup(bytes, offset) {
    let node = 0;
    let acc = this.mask[0];
    for (let i = 0; i < this.bits; i++) {
      const bit = (bytes[offset + (i >> 3)] >> (7 - (i & 7))) & 1;
      node = bit ? this.right[node] : this.left[node];
      if (node === 0) break;
      acc |= this.mask[node];
    }
    return acc;
  }
}

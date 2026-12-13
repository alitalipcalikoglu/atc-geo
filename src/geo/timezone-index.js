/**
 * Time zone polygons with a grid index for point lookups. Built from a GeoJSON FeatureCollection
 * whose features carry `properties.tzid` and a Polygon or MultiPolygon geometry (the format of
 * timezone-boundary-builder releases). Rings are kept as flat `Float64Array`s of lon,lat pairs; a
 * 1-degree grid maps every cell to the polygons whose bounding box touches it, so a lookup tests
 * only a handful of candidates, bounding box first, then even-odd ray casting with holes.
 */
export class TimezoneIndex {
  static CELL_DEG = 1;

  /**
   * @param {{ tzid: string, bbox: [number, number, number, number], rings: Float64Array[], area: number }[]} polygons
   */
  constructor(polygons) {
    this.polygons = polygons;
    this.zones = new Set(polygons.map((p) => p.tzid)).size;
    /** @type {Map<number, number[]>} */
    this.grid = new Map();
    for (const [i, p] of polygons.entries()) {
      const [minLon, minLat, maxLon, maxLat] = p.bbox;
      for (let y = TimezoneIndex.#row(minLat); y <= TimezoneIndex.#row(maxLat); y++) {
        for (let x = TimezoneIndex.#col(minLon); x <= TimezoneIndex.#col(maxLon); x++) {
          const key = y * 360 + x;
          const list = this.grid.get(key);
          if (list) list.push(i); else this.grid.set(key, [i]);
        }
      }
    }
  }

  /** @param {number} lat */
  static #row(lat) { return Math.min(179, Math.max(0, Math.floor(lat + 90))); }
  /** @param {number} lon */
  static #col(lon) { return Math.min(359, Math.max(0, Math.floor(lon + 180))); }

  /**
   * @param {string} text GeoJSON.
   * @returns {TimezoneIndex}
   */
  static parse(text) {
    /** @type {any} */ let doc;
    try { doc = JSON.parse(text); } catch (err) { throw new Error(`not valid JSON: ${err instanceof Error ? err.message : err}`); }
    if (!doc || doc.type !== 'FeatureCollection' || !Array.isArray(doc.features)) throw new Error('expected a GeoJSON FeatureCollection');
    /** @type {{ tzid: string, bbox: [number, number, number, number], rings: Float64Array[], area: number }[]} */
    const polygons = [];
    for (const [i, f] of doc.features.entries()) {
      const tzid = f?.properties?.tzid;
      if (typeof tzid !== 'string' || !tzid) throw new Error(`feature ${i} has no properties.tzid`);
      const g = f.geometry;
      const parts = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : null;
      if (!Array.isArray(parts)) throw new Error(`feature ${i} (${tzid}) is not a Polygon or MultiPolygon`);
      for (const rings of parts) {
        if (!Array.isArray(rings) || rings.length === 0) throw new Error(`feature ${i} (${tzid}) has an empty polygon`);
        const flat = rings.map((ring, r) => TimezoneIndex.#ring(ring, `feature ${i} (${tzid}) ring ${r}`));
        const outer = flat[0];
        let minLon = Infinity; let minLat = Infinity; let maxLon = -Infinity; let maxLat = -Infinity;
        for (let k = 0; k < outer.length; k += 2) {
          if (outer[k] < minLon) minLon = outer[k];
          if (outer[k] > maxLon) maxLon = outer[k];
          if (outer[k + 1] < minLat) minLat = outer[k + 1];
          if (outer[k + 1] > maxLat) maxLat = outer[k + 1];
        }
        polygons.push({ tzid, bbox: [minLon, minLat, maxLon, maxLat], rings: flat, area: (maxLon - minLon) * (maxLat - minLat) });
      }
    }
    if (polygons.length === 0) throw new Error('the FeatureCollection has no polygons');
    return new TimezoneIndex(polygons);
  }

  /** @param {unknown} ring @param {string} where */
  static #ring(ring, where) {
    if (!Array.isArray(ring) || ring.length < 4) throw new Error(`${where} needs at least 4 positions`);
    const out = new Float64Array(ring.length * 2);
    for (const [k, pos] of ring.entries()) {
      const lon = Array.isArray(pos) ? pos[0] : NaN;
      const lat = Array.isArray(pos) ? pos[1] : NaN;
      if (typeof lon !== 'number' || typeof lat !== 'number' || !(lon >= -180 && lon <= 180) || !(lat >= -90 && lat <= 90)) throw new Error(`${where} position ${k} is not a [lon, lat] pair in range`);
      out[k * 2] = lon;
      out[k * 2 + 1] = lat;
    }
    return out;
  }

  /** Even-odd test of one ring. @param {Float64Array} ring @param {number} lon @param {number} lat */
  static #inRing(ring, lon, lat) {
    let inside = false;
    const n = ring.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = ring[i * 2]; const yi = ring[i * 2 + 1];
      const xj = ring[j * 2]; const yj = ring[j * 2 + 1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /**
   * The zone whose polygon contains the point; where polygons overlap, the one with the smallest
   * bounding box wins (the more specific zone).
   * @param {number} lat
   * @param {number} lon
   * @returns {string|null}
   */
  lookup(lat, lon) {
    const candidates = this.grid.get(TimezoneIndex.#row(lat) * 360 + TimezoneIndex.#col(lon));
    if (!candidates) return null;
    /** @type {{ tzid: string, area: number }|null} */ let best = null;
    for (const i of candidates) {
      const p = this.polygons[i];
      const [minLon, minLat, maxLon, maxLat] = p.bbox;
      if (lon < minLon || lon > maxLon || lat < minLat || lat > maxLat) continue;
      if (best && best.area <= p.area) continue;
      if (!TimezoneIndex.#inRing(p.rings[0], lon, lat)) continue;
      if (p.rings.slice(1).some((hole) => TimezoneIndex.#inRing(hole, lon, lat))) continue;
      best = p;
    }
    return best?.tzid ?? null;
  }

  /**
   * The nautical zone for a longitude (15-degree bands): `Etc/GMT-3` is UTC+3 (POSIX sign).
   * @param {number} lon
   */
  static nautical(lon) {
    const offset = Math.round(lon / 15);
    return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
  }
}

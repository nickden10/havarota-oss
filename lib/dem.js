// DEM çekirdeği (Node + tarayıcı): AWS Open Data "Terrain Tiles" (Terrarium PNG, SRTM/GMTED kökenli)
// karolarından çift doğrusal (bilinear) yükseklik okur. Karo yükleyici ortama göre verilir:
// Node: lib/dem-node.js (disk önbelleği + node:zlib PNG çözücü), tarayıcı: lib/dem-web.js (canvas).
// Neden: Open-Meteo yükseklik API'si koordinat başına 1 kota birimi harcar (600/dk, 10.000/gün);
// bir planlama 3.000+ nokta isteyebiliyordu. Karolar bir kez indirilir, sonrası ücretsiz.
export const DEM_TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

/** Terrarium RGB(A) piksellerini metreye çevirir */
export function terrariumToMeters(px, bpp, count) {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = px[i * bpp] * 256 + px[i * bpp + 1] + px[i * bpp + 2] / 256 - 32768;
  return out;
}

/**
 * loadTile(z, x, y) -> Promise<Float32Array(256*256)> alan bir yükleyiciyle demElevations üretir.
 * Bellek önbelleği (en fazla memMax karo) burada tutulur.
 */
export function createDem(loadTile, { zoom = 12, memMax = 400 } = {}) {
  const Z = zoom;
  const mem = new Map();
  const getTile = (x, y) => {
    const key = `${Z}/${x}/${y}`;
    if (mem.has(key)) return mem.get(key);
    const p = loadTile(Z, x, y);
    p.catch(() => mem.delete(key));
    mem.set(key, p);
    if (mem.size > memMax) mem.delete(mem.keys().next().value);
    return p;
  };
  function tileXY(lon, lat) {
    const n = 2 ** Z;
    const x = ((lon + 180) / 360) * n;
    const s = Math.sin((lat * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
    return [x, y];
  }

  /** points: [[lon,lat],...] -> metre. Karolar en fazla `concurrency` paralel indirilir. */
  async function demElevations(points, concurrency = 6) {
    const fx = points.map(([lon, lat]) => tileXY(lon, lat).map((v) => v * 256 - 0.5));
    const need = new Set();
    for (const [px, py] of fx) for (const dx of [0, 1]) for (const dy of [0, 1]) need.add(`${Math.floor((Math.floor(px) + dx) / 256)}/${Math.floor((Math.floor(py) + dy) / 256)}`);
    const keys = [...need];
    const tiles = new Map();
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
      while (i < keys.length) { const k = keys[i++]; const [x, y] = k.split('/').map(Number); tiles.set(k, await getTile(x, y)); }
    }));
    const at = (gx, gy) => {
      const t = tiles.get(`${Math.floor(gx / 256)}/${Math.floor(gy / 256)}`);
      return t[(gy & 255) * 256 + (gx & 255)];
    };
    return fx.map(([px, py]) => {
      const x0 = Math.floor(px), y0 = Math.floor(py), tx = px - x0, ty = py - y0;
      const v = at(x0, y0) * (1 - tx) * (1 - ty) + at(x0 + 1, y0) * tx * (1 - ty) + at(x0, y0 + 1) * (1 - tx) * ty + at(x0 + 1, y0 + 1) * tx * ty;
      return Math.round(v * 10) / 10;
    });
  }
  return demElevations;
}

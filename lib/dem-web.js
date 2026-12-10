// Tarayıcı DEM karo yükleyici: PNG'yi createImageBitmap + canvas ile çözer (S3 CORS: *)
import { createDem, DEM_TILE_URL, terrariumToMeters } from './dem.js';

async function loadTile(Z, x, y) {
  let err;
  for (let k = 0; k < 3; k++) {
    try {
      const res = await fetch(DEM_TILE_URL(Z, x, y), { mode: 'cors' });
      if (!res.ok) throw new Error(`DEM karo ${res.status}`);
      const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(256, 256) : Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
      const ctx = cv.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
      ctx.drawImage(bmp, 0, 0);
      return terrariumToMeters(ctx.getImageData(0, 0, 256, 256).data, 4, 256 * 256);
    } catch (e) { err = e; await new Promise((r) => setTimeout(r, 400 * (k + 1))); }
  }
  throw err;
}

export const demElevations = createDem(loadTile, { zoom: 12, memMax: 150 });

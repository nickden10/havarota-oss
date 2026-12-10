// Node DEM karo yükleyici: diskte önbellek (.cache/dem) + bağımlılıksız PNG çözücü (node:zlib)
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDem, DEM_TILE_URL, terrariumToMeters } from './dem.js';

const CACHE_DIR = process.env.DEM_CACHE || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.cache', 'dem');

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('PNG değil');
  let pos = 8, w = 0, h = 0, ctype = 0, depth = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; if (data[12]) throw new Error('interlace desteklenmiyor'); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = ctype === 2 ? 3 : ctype === 6 ? 4 : 0;
  if (!bpp || depth !== 8) throw new Error(`PNG tipi desteklenmiyor (${ctype}/${depth})`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = y * stride, prev = row - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[row + i - bpp] : 0;
      const b = y ? px[prev + i] : 0;
      const c = y && i >= bpp ? px[prev + i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[row + i] = v & 255;
    }
  }
  return terrariumToMeters(px, bpp, w * h);
}

async function loadTile(Z, x, y) {
  const file = path.join(CACHE_DIR, `${Z}-${x}-${y}.png`);
  let buf;
  try { buf = await fs.readFile(file); } catch {
    let err;
    for (let k = 0; k < 3 && !buf; k++) {
      try {
        const res = await fetch(DEM_TILE_URL(Z, x, y), { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`DEM karo ${res.status}`);
        buf = Buffer.from(await res.arrayBuffer());
      } catch (e) { err = e; await new Promise((r) => setTimeout(r, 400 * (k + 1))); }
    }
    if (!buf) throw err;
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(file, buf).catch(() => {});
  }
  return decodePng(buf);
}

export const demElevations = createDem(loadTile, { zoom: Number(process.env.DEM_ZOOM || 12) });

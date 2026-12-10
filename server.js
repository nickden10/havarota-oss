// HavaRota prototip sunucusu. Çalıştırma: node server.js  ->  http://localhost:3000
// Planlama mantığı lib/plan.js'tedir; aynı kod tarayıcıdaki sunucusuz sürümde (web/index.html) de çalışır.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, setDemSource, suggest } from './lib/providers.js';
import { demElevations } from './lib/dem-node.js';
import { plan, ANKARA, setLocalCandidates, setGraphMetrics } from './lib/plan.js';
import { loadAnkaraGraph, localCandidates, graphMetrics } from './lib/plan-local.js';
import { SCENARIOS, roadConditions } from './lib/risk.js';

setDemSource(demElevations);
// Ankara yerel rota motoru: yokuştan kaçınan adaylar + tüm şehir içi adaylar için grafikten eğim/kavşak/ışık
// (bkz. README.md, "Mimari" bölümü). Dosya yoksa ya da yüklenemezse yalnız OSRM + DEM ile devam edilir.
setLocalCandidates(localCandidates);
setGraphMetrics(graphMetrics);
const GRAPH_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web', 'ankara-graph.bin.gz');
fs.readFile(GRAPH_FILE)
  .then((b) => loadAnkaraGraph({ buffer: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), useWorker: false }))
  .then((i) => console.log(`Ankara yol ağı yüklendi: ${i.V} düğüm, ${i.E} kenar`))
  .catch((e) => { setLocalCandidates(null); setGraphMetrics(null); console.warn('Ankara yol ağı yüklenemedi, yalnız OSRM:', e.message); });
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = Number(process.env.PORT || 3000);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

function parseNear(s) {
  const m = String(s || '').match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  return m ? [Number(m[2]), Number(m[1])] : ANKARA; // "enlem,boylam"
}

const server = http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/api/plan') {
        const q = Object.fromEntries(url.searchParams);
        if (!q.from?.trim() || !q.to?.trim()) throw new HttpError('from ve to gerekli', 400);
        const t0 = Date.now();
        const data = await plan({ from: q.from, to: q.to, dep: q.dep, scenario: q.scenario || 'live', near: parseNear(q.near), level: q.level });
        console.log(`plan ${q.from} -> ${q.to} [${q.scenario || 'live'}/${data.mode}] ${data.routes.length} rota, ${Date.now() - t0} ms`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(data));
      }
      if (url.pathname === '/api/suggest') {
        // Yazarken öneri (Photon). İstemci bağlantıyı kapatırsa (yeni harf yazıldı) dış istek de iptal edilir.
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        const q = url.searchParams.get('q') || '';
        const near = url.searchParams.get('near') ? parseNear(url.searchParams.get('near')) : undefined;
        const data = await suggest(q, { near, signal: ac.signal });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(data));
      }
      if (url.pathname === '/api/conditions') {
        const q = Object.fromEntries(url.searchParams);
        const data = await roadConditions(parseNear(q.near), { scenario: q.scenario || 'live' });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(data));
      }
      if (url.pathname === '/api/scenarios') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ live: 'Canlı tahmin', ...Object.fromEntries(Object.entries(SCENARIOS).map(([k, v]) => [k, v.label])) }));
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      const file = path.join(ROOT, path.normalize(rel));
      if (!file.startsWith(ROOT + path.sep)) throw new HttpError('yok', 404);
      const body = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch (e) {
      if (e?.name === 'AbortError' && res.destroyed) return; // istemci vazgeçti
      const status = e.status && e.status >= 400 && e.status < 500 ? e.status : e.code === 'ENOENT' ? 404 : e.status === 429 ? 503 : 502;
      if (status >= 500) console.error(e);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: status === 502 ? `Dış servis hatası: ${e.message}` : e.message }));
    }
  })
  .listen(PORT, () => console.log(`HavaRota: http://localhost:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));

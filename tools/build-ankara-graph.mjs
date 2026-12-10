// Ankara araç yol grafiği üretici: OSM (PBF) + DEM -> web/ankara-graph.bin.gz
// Çalıştırma: node tools/build-ankara-graph.mjs [--pbf .cache/osm/central_anatolia.osm.pbf]
//
// Adımlar
//  1) OSM ayıklama (önbellek: .cache/osm/ankara-roads.json): bbox içindeki araç yolları
//     (motorway..residential/unclassified/living_street + *_link), ışık/stop/yol ver düğümleri,
//     dönüş yasakları. access=no/private, service, track, footway vb. hariç.
//  2) Kavşaklarda (≥2 yolun paylaştığı düğüm), yol uçlarında ve ışık/stop düğümlerinde böl.
//  3) Her yol parçası (way run) boyunca ~20 m eşit adımla DEM örnekle (lib/dem-node.js, z12 ≈ 29 m),
//     5'li medyan + 3'lü ortalama ile yumuşat (bina/çatı ve tekil piksel gürültüsü), tünel/köprüde
//     uç noktalar arasında doğrusal profil. Eğim ±40 m pencereyle, payda en az 60 m (kısa kenarda abartı yok),
//     |eğim| ≤ %25 ile sınırlı.
//  4) Kenar başına: uzunluk, serbest akış hızı, yönlü dik uzunluklar (≥%8, ≥%12), maks. yokuş/iniş,
//     tırmanış/iniş metresi, uçlardaki varış eğimi, keskin viraj/firkete, sınıf, tünel/köprü/döner kavşak,
//     ad/ref, başlangıç/bitiş yönü, sadeleştirilmiş geometri (DP 3 m).
//  5) Ana güçlü bağlı bileşen dışındaki adacıklar atılır (kopuk otopark yolları vb.).
//  6) İkili çıktı (küçük-endian typed array bölümleri, delta kodlama) + gzip.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readPbf } from './osm-pbf.mjs';
import { demElevations } from '../lib/dem-node.js';
import { haversine, bearing, angleDiff, simplify } from '../lib/geo.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PBF = path.resolve(ROOT, arg('--pbf', '.cache/osm/central_anatolia.osm.pbf'));
const EXTRACT = path.join(ROOT, '.cache/osm/ankara-roads.json');
const OUT = path.join(ROOT, 'web/ankara-graph.bin.gz');
export const BBOX = { s: 39.80, w: 32.60, n: 40.05, e: 33.05 };
const PAD = 0.004; // bbox dışına taşan yolların ilk düğümünü de al

// Sınıf sırası ikili biçimin parçasıdır (lib/router-web.js ile aynı olmalı)
const CLASSES = ['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified', 'residential', 'living_street'];
// Ankara şehir içi serbest akış hızları (km/s), maxspeed yoksa
const DEFAULT_KMH = { motorway: 90, motorway_link: 45, trunk: 70, trunk_link: 40, primary: 55, primary_link: 35, secondary: 45, secondary_link: 30, tertiary: 38, tertiary_link: 28, unclassified: 28, residential: 22, living_street: 10 };
const STEP = 20; // DEM örnekleme adımı (m)
const GRADE_WIN = 40; // eğim penceresi yarı genişliği (m)
const GRADE_MIN_SPAN = 60; // eğim paydası alt sınırı (kısa kenar/kısa yol abartısını keser)
const ARRIVE_WIN = 60; // kavşağa varış eğimi penceresi (m)
const MAX_GRADE = 25;
const CURVE_STEP = 25, CURVE_WIN = 6, SHARP_DEG = 60, HAIRPIN_DEG = 120; // risk.js ile aynı tanım

// ---------------------------------------------------------------------------
// 1) OSM ayıklama
const BAD_ACCESS = /^(no|private|agricultural|forestry|delivery)$/;
function keepWay(t) {
  if (!t.highway || !CLASSES.includes(t.highway)) return false;
  if (t.area === 'yes' || t.oneway === 'reversible') return false;
  const mv = t.motorcar ?? t.motor_vehicle ?? t.vehicle;
  if (mv != null) return !BAD_ACCESS.test(mv);
  if (t.access && BAD_ACCESS.test(t.access)) return false;
  return true;
}
const KEEP_TAGS = ['highway', 'name', 'ref', 'oneway', 'junction', 'maxspeed', 'tunnel', 'bridge', 'layer', 'toll'];

function extract() {
  if (fs.existsSync(EXTRACT) && fs.statSync(EXTRACT).mtimeMs > fs.statSync(PBF).mtimeMs) {
    console.log('OSM ayıklama önbellekten:', path.relative(ROOT, EXTRACT));
    return JSON.parse(fs.readFileSync(EXTRACT, 'utf8'));
  }
  console.log('PBF okunuyor:', path.relative(ROOT, PBF));
  const nodes = new Map(); // id -> [lon, lat, ctrl]
  const ways = [], rels = [];
  const t0 = Date.now();
  readPbf(PBF, {
    node(id, lat, lon, tags) {
      if (lat < BBOX.s - PAD || lat > BBOX.n + PAD || lon < BBOX.w - PAD || lon > BBOX.e + PAD) return;
      let ctrl = 0;
      const h = tags?.highway;
      if (h === 'traffic_signals' || tags?.crossing === 'traffic_signals') ctrl = 1;
      else if (h === 'stop') ctrl = 2;
      else if (h === 'give_way') ctrl = 3;
      nodes.set(id, [Math.round(lon * 1e7) / 1e7, Math.round(lat * 1e7) / 1e7, ctrl]);
    },
    way(id, tags, refs) {
      if (!keepWay(tags)) return;
      if (!refs.some((r) => nodes.has(r))) return;
      const t = {};
      for (const k of KEEP_TAGS) if (tags[k] != null) t[k] = tags[k];
      ways.push({ id, t, refs });
    },
    relation(id, tags, members) {
      if (tags.type !== 'restriction') return;
      const r = tags['restriction:motorcar'] || tags.restriction;
      if (!r || /motorcar/.test(tags.except || '')) return;
      const from = members.filter((m) => m.role === 'from' && m.type === 'way');
      const to = members.filter((m) => m.role === 'to' && m.type === 'way');
      const via = members.filter((m) => m.role === 'via');
      if (from.length !== 1 || to.length !== 1 || via.length !== 1 || via[0].type !== 'node') return; // yalnız düğüm-via
      rels.push({ id, r, from: from[0].ref, via: via[0].ref, to: to[0].ref });
    },
    progress(p, s) { if (Math.random() < 0.002) process.stdout.write(`\r  %${((p / s) * 100).toFixed(0)}`); },
  });
  // Yalnız kullanılan düğümleri sakla
  const used = new Set();
  for (const w of ways) for (const r of w.refs) used.add(r);
  for (const r of rels) used.add(r.via);
  const out = { bbox: BBOX, source: path.basename(PBF), built: new Date().toISOString(), nodes: {}, ways, rels };
  for (const id of used) { const n = nodes.get(id); if (n) out.nodes[id] = n; }
  fs.mkdirSync(path.dirname(EXTRACT), { recursive: true });
  fs.writeFileSync(EXTRACT, JSON.stringify(out));
  console.log(`\n  ${ways.length} yol, ${Object.keys(out.nodes).length} düğüm, ${rels.length} dönüş yasağı (${((Date.now() - t0) / 1000).toFixed(1)} sn)`);
  return out;
}

// ---------------------------------------------------------------------------
function parseMaxspeed(s) {
  if (!s) return 0;
  const m = String(s).match(/^(\d+)/);
  if (m) return /mph/.test(s) ? Number(m[1]) * 1.609 : Number(m[1]);
  return { 'TR:urban': 50, 'TR:rural': 90, 'TR:motorway': 120, 'TR:trunk': 110, 'TR:living_street': 20 }[s] || 0;
}
function speedOf(t) {
  const def = DEFAULT_KMH[t.highway];
  const ms = parseMaxspeed(t.maxspeed);
  if (!ms) return def;
  return Math.max(8, Math.min(ms * 0.8, def * 1.5));
}
const truthy = (v) => v != null && v !== 'no' && v !== '0';
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

async function build() {
  const X = extract();
  const node = (id) => X.nodes[id];

  // 2) Yol parçaları (run): bbox içi ardışık düğümler; oneway=-1 ters çevrilir
  const runs = [];
  for (const w of X.ways) {
    let refs = w.refs;
    const t = w.t;
    let oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' || t.junction === 'roundabout' || t.junction === 'circular' || t.highway === 'motorway' || (t.highway === 'motorway_link' && t.oneway !== 'no');
    if (t.oneway === '-1') { refs = [...refs].reverse(); oneway = true; }
    if (t.oneway === 'no') oneway = false;
    let cur = [];
    const flush = () => { if (cur.length >= 2) runs.push({ w, t, oneway, refs: cur }); cur = []; };
    for (const r of refs) {
      if (!node(r)) { flush(); continue; }
      if (cur[cur.length - 1] !== r) cur.push(r);
    }
    flush();
  }
  // Düğüm kullanım sayısı -> kavşaklar
  const uses = new Map();
  const bump = (r, k = 1) => uses.set(r, (uses.get(r) || 0) + k);
  for (const run of runs) run.refs.forEach((r, i) => bump(r, i === 0 || i === run.refs.length - 1 ? 2 : 1));
  const isVertex = (r) => uses.get(r) >= 2 || node(r)[2] > 0;

  // 3) DEM: her run için eşit adımlı örnekler
  console.log(`${runs.length} yol parçası; DEM örnekleniyor…`);
  const allPts = [];
  for (const run of runs) {
    const c = run.refs.map((r) => [node(r)[0], node(r)[1]]);
    const cum = [0];
    for (let i = 1; i < c.length; i++) cum.push(cum[i - 1] + haversine(c[i - 1], c[i]));
    const L = cum[cum.length - 1];
    const n = Math.max(1, Math.ceil(L / STEP));
    const sd = [], sc = [];
    let j = 0;
    for (let k = 0; k <= n; k++) {
      const d = (L * k) / n;
      while (j < c.length - 2 && cum[j + 1] < d) j++;
      const seg = cum[j + 1] - cum[j] || 1;
      const tt = Math.min(1, Math.max(0, (d - cum[j]) / seg));
      sc.push([c[j][0] + (c[j + 1][0] - c[j][0]) * tt, c[j][1] + (c[j + 1][1] - c[j][1]) * tt]);
      sd.push(d);
    }
    Object.assign(run, { c, cum, L, sd, sOff: allPts.length, sN: sc.length });
    for (const p of sc) allPts.push(p);
  }
  const rawE = new Float32Array(allPts.length);
  for (let i = 0; i < allPts.length; i += 100_000) {
    const e = await demElevations(allPts.slice(i, i + 100_000));
    rawE.set(e, i);
    process.stdout.write(`\r  DEM ${Math.min(allPts.length, i + 100_000)}/${allPts.length}`);
  }
  console.log();

  // 4) Kenarlar
  const vIndex = new Map(); // osm id -> vertex
  const vList = [];
  const vid = (r) => { let v = vIndex.get(r); if (v == null) { v = vList.length; vIndex.set(r, v); vList.push(r); } return v; };
  const edges = [];
  const wayEdges = new Map(); // osm way id -> [edge idx]
  let curvesTotal = 0;
  for (const run of runs) {
    const { c, cum, L, sd, t } = run;
    const raw = Array.from(rawE.subarray(run.sOff, run.sOff + run.sN));
    // yumuşatma: 5'li medyan + 3'lü ortalama (≈ ±40 m)
    const med = raw.map((_, i) => median(raw.slice(Math.max(0, i - 2), i + 3)));
    let E = med.map((_, i) => { const a = med.slice(Math.max(0, i - 1), i + 2); return a.reduce((x, y) => x + y, 0) / a.length; });
    const structure = truthy(t.tunnel) ? 'tunnel' : truthy(t.bridge) ? 'bridge' : null;
    if (structure) { const e0 = E[0], e1 = E[E.length - 1]; E = E.map((_, i) => e0 + ((e1 - e0) * sd[i]) / Math.max(1, L)); }
    const elevAt = (d) => {
      if (d <= 0) return E[0];
      if (d >= L) return E[E.length - 1];
      const k = Math.min(E.length - 2, Math.floor((d / L) * (E.length - 1)));
      const tt = (d - sd[k]) / Math.max(1e-9, sd[k + 1] - sd[k]);
      return E[k] + (E[k + 1] - E[k]) * tt;
    };
    const gradeWin = (d0, d1, minSpan) => {
      const a = Math.max(0, d0), b = Math.min(L, d1);
      const g = ((elevAt(b) - elevAt(a)) / Math.max(minSpan, b - a)) * 100;
      return Math.max(-MAX_GRADE, Math.min(MAX_GRADE, g));
    };
    const gradeAt = (d) => gradeWin(d - GRADE_WIN, d + GRADE_WIN, GRADE_MIN_SPAN);

    // virajlar (run boyunca, 25 m adım, 150 m pencere)
    const curves = [];
    if (L > CURVE_STEP * CURVE_WIN) {
      const n = Math.floor(L / CURVE_STEP);
      const P = [];
      let j = 0;
      for (let k = 0; k <= n; k++) {
        const d = k * CURVE_STEP;
        while (j < c.length - 2 && cum[j + 1] < d) j++;
        const seg = cum[j + 1] - cum[j] || 1, tt = Math.min(1, (d - cum[j]) / seg);
        P.push([c[j][0] + (c[j + 1][0] - c[j][0]) * tt, c[j][1] + (c[j + 1][1] - c[j][1]) * tt]);
      }
      const hd = P.slice(0, -1).map((p, i) => bearing(p, P[i + 1]));
      for (let i = 0; i + CURVE_WIN < hd.length; i++) {
        const ch = angleDiff(hd[i], hd[i + CURVE_WIN]);
        if (ch < SHARP_DEG) continue;
        curves.push({ d: (i + CURVE_WIN / 2) * CURVE_STEP, hairpin: ch >= HAIRPIN_DEG });
        i += CURVE_WIN;
      }
    }

    // kenarlara böl
    const cuts = [0];
    for (let i = 1; i < run.refs.length - 1; i++) if (isVertex(run.refs[i])) cuts.push(i);
    cuts.push(run.refs.length - 1);
    // kendine dönen kenar (kapalı yol) -> ortadan böl
    for (let k = 0; k < cuts.length - 1; k++) {
      if (run.refs[cuts[k]] === run.refs[cuts[k + 1]] && cuts[k + 1] - cuts[k] >= 2) cuts.splice(k + 1, 0, (cuts[k] + cuts[k + 1]) >> 1);
    }
    for (let k = 0; k < cuts.length - 1; k++) {
      const i0 = cuts[k], i1 = cuts[k + 1];
      const d0 = cum[i0], d1 = cum[i1];
      const len = d1 - d0;
      if (len < 0.5 && run.refs[i0] === run.refs[i1]) continue;
      // yönlü eğim istatistikleri (ileri yön)
      let up8 = 0, up12 = 0, dn8 = 0, dn12 = 0, maxUp = 0, maxDn = 0, rise = 0, fall = 0;
      const ns = Math.max(1, Math.ceil(len / 10));
      let prevE = elevAt(d0);
      for (let s = 0; s < ns; s++) {
        const a = d0 + (len * s) / ns, b = d0 + (len * (s + 1)) / ns, sl = b - a;
        const g = gradeAt((a + b) / 2);
        if (g >= 8) up8 += sl; if (g >= 12) up12 += sl;
        if (g <= -8) dn8 += sl; if (g <= -12) dn12 += sl;
        maxUp = Math.max(maxUp, g); maxDn = Math.max(maxDn, -g);
        const e = elevAt(b);
        if (e > prevE) rise += e - prevE; else fall += prevE - e;
        prevE = e;
      }
      // kavşağa varış eğimi: son 60 m (ileri yönde uç), ilk 60 m (geri yönde başlangıç; işaret ileri yöne göre)
      const gEnd = gradeWin(d1 - ARRIVE_WIN, d1, 40);
      const gStart = gradeWin(d0, d0 + ARRIVE_WIN, 40);
      const nc = curves.filter((cv) => cv.d >= d0 && cv.d < d1);
      curvesTotal += nc.length;
      const geom = c.slice(i0, i1 + 1);
      const brgAt = (from, dir) => { // ~15 m'lik ilk/son kısım yönü
        let k = from, acc = 0;
        while (k + dir >= 0 && k + dir < geom.length && acc < 15) { acc += haversine(geom[k], geom[k + dir]); k += dir; }
        return dir > 0 ? bearing(geom[from], geom[k]) : bearing(geom[k], geom[from]);
      };
      const e = {
        u: vid(run.refs[i0]), v: vid(run.refs[i1]), len, way: run.w.id, t,
        cls: CLASSES.indexOf(t.highway), kmh: speedOf(t),
        fwd: true, bwd: !run.oneway, tunnel: structure === 'tunnel', bridge: structure === 'bridge', round: t.junction === 'roundabout' || t.junction === 'circular',
        up8, up12, dn8, dn12, maxUp, maxDn, rise, fall, gStart, gEnd,
        sharp: nc.filter((x) => !x.hairpin).length, hairpin: nc.filter((x) => x.hairpin).length,
        b0: brgAt(0, 1), b1: brgAt(geom.length - 1, -1),
        geom: simplify(geom, 3),
      };
      edges.push(e);
      if (!wayEdges.has(run.w.id)) wayEdges.set(run.w.id, []);
      wayEdges.get(run.w.id).push(edges.length - 1);
    }
  }
  console.log(`${vList.length} düğüm, ${edges.length} kenar, ${curvesTotal} keskin viraj`);

  // 5) Ana güçlü bağlı bileşen: Kızılay'a en yakın düğümden ileri + geri erişilebilenler
  const V = vList.length;
  const outA = Array.from({ length: V }, () => []), inA = Array.from({ length: V }, () => []);
  for (const e of edges) {
    if (e.fwd) { outA[e.u].push(e.v); inA[e.v].push(e.u); }
    if (e.bwd) { outA[e.v].push(e.u); inA[e.u].push(e.v); }
  }
  let seed = 0, bd = Infinity;
  for (let v = 0; v < V; v++) { const n = node(vList[v]); const d = haversine([n[0], n[1]], [32.8543, 39.9208]); if (d < bd && outA[v].length > 1) { bd = d; seed = v; } }
  const reach = (adj) => { const seen = new Uint8Array(V); const st = [seed]; seen[seed] = 1; while (st.length) { const x = st.pop(); for (const y of adj[x]) if (!seen[y]) { seen[y] = 1; st.push(y); } } return seen; };
  const f = reach(outA), b = reach(inA);
  const keepV = new Uint8Array(V);
  let kept = 0;
  for (let v = 0; v < V; v++) if (f[v] && b[v]) { keepV[v] = 1; kept++; }
  console.log(`Ana bileşen: ${kept}/${V} düğüm`);

  // Düğümleri uzamsal (Morton) sıraya diz -> delta kodlama iyi sıkışır
  const morton = (x, y) => { let z = 0; for (let i = 15; i >= 0; i--) z = z * 4 + ((y >> i) & 1) * 2 + ((x >> i) & 1); return z; };
  const order = [];
  for (let v = 0; v < V; v++) if (keepV[v]) {
    const n = node(vList[v]);
    const q = (x, lo, hi) => Math.max(0, Math.min(65535, Math.round(((x - lo) / (hi - lo)) * 65535)));
    order.push([v, morton(q(n[0], BBOX.w - PAD, BBOX.e + PAD), q(n[1], BBOX.s - PAD, BBOX.n + PAD))]);
  }
  order.sort((a, b2) => a[1] - b2[1]);
  const newId = new Int32Array(V).fill(-1);
  order.forEach(([v], i) => { newId[v] = i; });
  const NV = order.length;

  // Kenarlar: iki ucu da ana bileşende; geri yönde hiç geçilemeyen ve ileri yönde de anlamsız olanlar kalmaz
  const E2 = [];
  const oldToNewEdge = new Int32Array(edges.length).fill(-1);
  edges.forEach((e, i) => {
    if (!keepV[e.u] || !keepV[e.v]) return;
    let u = newId[e.u], v = newId[e.v];
    E2.push({ ...e, u, v, old: i });
  });
  E2.sort((a, b2) => a.u - b2.u || a.v - b2.v);
  E2.forEach((e, i) => { oldToNewEdge[e.old] = i; });
  const NE = E2.length;

  // Dönüş yasakları -> (giriş yayı, çıkış yayı) çiftleri. Yay: 2*e (ileri), 2*e+1 (geri)
  const banned = [];
  let rOk = 0;
  for (const r of X.rels) {
    const viaOld = vIndex.get(r.via);
    if (viaOld == null || !keepV[viaOld]) continue;
    const via = newId[viaOld];
    const fromE = (wayEdges.get(r.from) || []).map((i) => oldToNewEdge[i]).filter((i) => i >= 0 && (E2[i].u === via || E2[i].v === via));
    const toE = (wayEdges.get(r.to) || []).map((i) => oldToNewEdge[i]).filter((i) => i >= 0 && (E2[i].u === via || E2[i].v === via));
    if (!fromE.length || !toE.length) continue;
    const inArcs = fromE.flatMap((i) => [E2[i].v === via && E2[i].fwd ? 2 * i : -1, E2[i].u === via && E2[i].bwd ? 2 * i + 1 : -1]).filter((x) => x >= 0);
    const outOf = (i) => [E2[i].u === via && E2[i].fwd ? 2 * i : -1, E2[i].v === via && E2[i].bwd ? 2 * i + 1 : -1].filter((x) => x >= 0);
    const toArcs = toE.flatMap(outOf);
    if (/^no_/.test(r.r)) { for (const a of inArcs) for (const o of toArcs) banned.push(a, o); rOk++; }
    else if (/^only_/.test(r.r)) {
      const all = [];
      E2.forEach((e, i) => { if (e.u === via || e.v === via) all.push(...outOf(i)); });
      for (const a of inArcs) for (const o of all) if (!toArcs.includes(o)) banned.push(a, o);
      rOk++;
    }
  }
  console.log(`Dönüş yasağı: ${rOk} ilişki -> ${banned.length / 2} yasak çift`);

  // 6) İkili yazım
  const strings = [''], sIdx = new Map([['', 0]]);
  const str = (s) => { s = s || ''; let i = sIdx.get(s); if (i == null) { i = strings.length; strings.push(s); sIdx.set(s, i); } return i; };
  const vLon = new Int32Array(NV), vLat = new Int32Array(NV), vCtrl = new Uint8Array(NV);
  let pl = 0, pa = 0;
  order.forEach(([v], i) => {
    const n = node(vList[v]);
    const lo = Math.round(n[0] * 1e6), la = Math.round(n[1] * 1e6);
    vLon[i] = lo - pl; vLat[i] = la - pa; pl = lo; pa = la;
    vCtrl[i] = n[2];
  });
  const eFromD = new Uint8Array(NE); // u sıralı: ardışık fark (0..255; taşma yok kontrolü aşağıda)
  const eTo = new Int32Array(NE);
  const eLen = new Uint16Array(NE), eCls = new Uint8Array(NE), eKmh = new Uint8Array(NE), eFlags = new Uint8Array(NE);
  const eUp8 = new Uint16Array(NE), eUp12 = new Uint16Array(NE), eDn8 = new Uint16Array(NE), eDn12 = new Uint16Array(NE);
  const eMaxUp = new Uint8Array(NE), eMaxDn = new Uint8Array(NE), eRise = new Uint16Array(NE), eFall = new Uint16Array(NE);
  const eG0 = new Int8Array(NE), eG1 = new Int8Array(NE), eCurve = new Uint8Array(NE), eB0 = new Uint8Array(NE), eB1 = new Uint8Array(NE);
  const eName = new Uint32Array(NE), eRef = new Uint16Array(NE), eShapeN = new Uint16Array(NE);
  const shape = [];
  let prevU = 0, overflow = 0;
  E2.forEach((e, i) => {
    let du = e.u - prevU;
    if (du > 255) { overflow++; du = 255; }
    eFromD[i] = du; prevU = e.u;
    eTo[i] = e.v - e.u;
    eLen[i] = Math.max(1, Math.min(65535, Math.round(e.len)));
    eCls[i] = e.cls; eKmh[i] = Math.round(e.kmh);
    eFlags[i] = (e.fwd ? 1 : 0) | (e.bwd ? 2 : 0) | (e.tunnel ? 4 : 0) | (e.bridge ? 8 : 0) | (e.round ? 16 : 0) | (e.t.toll === 'yes' ? 32 : 0);
    eUp8[i] = Math.round(e.up8); eUp12[i] = Math.round(e.up12); eDn8[i] = Math.round(e.dn8); eDn12[i] = Math.round(e.dn12);
    eMaxUp[i] = Math.round(e.maxUp * 5); eMaxDn[i] = Math.round(e.maxDn * 5);
    eRise[i] = Math.min(65535, Math.round(e.rise * 10)); eFall[i] = Math.min(65535, Math.round(e.fall * 10));
    eG0[i] = Math.round(e.gStart * 4); eG1[i] = Math.round(e.gEnd * 4); // 0,25 % birim, ±25 % -> ±100
    eCurve[i] = Math.min(15, e.sharp) | (Math.min(15, e.hairpin) << 4);
    eB0[i] = Math.round((e.b0 / 360) * 256) & 255; eB1[i] = Math.round((e.b1 / 360) * 256) & 255;
    eName[i] = str(e.t.name); eRef[i] = str(e.t.ref);
    // ara şekil noktaları: önceki noktaya göre 1e-5° delta (Int16); büyük sıçramada ara nokta eklenir
    const inner = e.geom.slice(1, -1);
    let px = Math.round(e.geom[0][0] * 1e5), py = Math.round(e.geom[0][1] * 1e5), cnt = 0;
    for (const p of inner) {
      const x = Math.round(p[0] * 1e5), y = Math.round(p[1] * 1e5);
      const dx = x - px, dy = y - py;
      const parts = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 30000) || 1;
      let lx = px, ly = py;
      for (let k = 1; k <= parts; k++) {
        const tx = px + Math.round((dx * k) / parts), ty = py + Math.round((dy * k) / parts);
        shape.push(tx - lx, ty - ly); lx = tx; ly = ty; cnt++;
      }
      px = x; py = y;
    }
    eShapeN[i] = cnt;
  });
  if (overflow) throw new Error(`eFrom delta taşması: ${overflow}`);
  const eNameN = strings.length > 65535 ? eName : new Uint16Array(eName);
  const sections = [
    ['vLon', vLon], ['vLat', vLat], ['vCtrl', vCtrl],
    ['eFromD', eFromD], ['eTo', eTo], ['eLen', eLen], ['eCls', eCls], ['eKmh', eKmh], ['eFlags', eFlags],
    ['eUp8', eUp8], ['eUp12', eUp12], ['eDn8', eDn8], ['eDn12', eDn12], ['eMaxUp', eMaxUp], ['eMaxDn', eMaxDn],
    ['eRise', eRise], ['eFall', eFall], ['eG0', eG0], ['eG1', eG1], ['eCurve', eCurve], ['eB0', eB0], ['eB1', eB1],
    ['eName', eNameN], ['eRef', eRef], ['eShapeN', eShapeN], ['shape', new Int16Array(shape)], ['banned', new Uint32Array(banned)],
  ];
  const meta = {
    format: 'havarota-graph', version: 1, bbox: BBOX, V: NV, E: NE, classes: CLASSES,
    built: new Date().toISOString(), osm: { source: X.source, extracted: X.built },
    dem: 'AWS Terrain Tiles (Terrarium z12, SRTM kökenli)',
    attribution: '© OpenStreetMap katkıda bulunanlar (ODbL 1.0)',
    units: { len: 'm', kmh: 'km/s', steep: 'm', maxGrade: '0.2 %', rise: 'dm', g: '0.25 %', bearing: '360/256', shape: '1e-5 derece delta' },
    sections: sections.map(([name, a]) => [name, a.constructor.name, a.length]),
    strings,
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const parts = [];
  const head = Buffer.alloc(12);
  head.write('HRG1', 0, 'ascii'); head.writeUInt32LE(1, 4); head.writeUInt32LE(metaBuf.length, 8);
  parts.push(head, metaBuf);
  let off = 12 + metaBuf.length;
  const pad = () => { const p = (4 - (off % 4)) % 4; if (p) { parts.push(Buffer.alloc(p)); off += p; } };
  for (const [, a] of sections) { pad(); const b2 = Buffer.from(a.buffer, a.byteOffset, a.byteLength); parts.push(b2); off += b2.length; }
  const bin = Buffer.concat(parts);
  const gz = zlib.gzipSync(bin, { level: 9 });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, gz);
  const sz = Object.fromEntries(sections.map(([n, a]) => [n, a.byteLength]));
  console.log('bölüm boyutları (bayt):', sz);
  console.log(`yazıldı: ${path.relative(ROOT, OUT)}  ham ${(bin.length / 1048576).toFixed(2)} MB, gzip ${(gz.length / 1048576).toFixed(2)} MB; ${NV} düğüm, ${NE} kenar, ${strings.length} ad, ${shape.length / 2} şekil noktası`);
}

build().catch((e) => { console.error(e); process.exit(1); });

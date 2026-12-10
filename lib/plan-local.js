// Ankara yerel rota motoru ile plan.js arasındaki köprü (Node + tarayıcı).
// - Grafik dosyasını (web/ankara-graph.bin.gz) fetch ile yükler, ilerlemeyi bildirir, Cache API'ye kaydetmeyi dener.
// - Hava (senaryo ya da canlı Open-Meteo) -> lib/risk.js hazards() -> yönlendirici risk katsayıları.
// - Normal / Dikkatli / Çok dikkatli seviyelerinde rota üretir ve OSRM rota nesnesi biçiminde döndürür
//   (coords, distance, duration, classes, maneuvers, intersections, roads, snap) ki lib/risk.js analyzeRoute
//   ve explain() yerel rotalara da aynen uygulansın.
// Bağlama: plan.js -> setLocalCandidates(localCandidates)  (bkz. README.md, "Mimari" bölümü)
import { createRouter } from './router-web.js';
import { hazards, SCENARIOS } from './risk.js';
import { forecasts, roadClass } from './providers.js';

export const ANKARA_BBOX = { s: 39.80, w: 32.60, n: 40.05, e: 33.05 };
export const GRAPH_VERSION = 1;
export const GRAPH_URL = `ankara-graph.bin.gz?v=${GRAPH_VERSION}`;
const CACHE_NAME = 'havarota-graph';

/** Seviyeler: w = risk ağırlığı (1 risk puanı = w x 90 s). Hava iyiyse risk 0 olduğundan hepsi en hızlıya iner. */
export const LOCAL_LEVELS = [
  { key: 'normal', label: 'Normal', w: 0.3 },
  { key: 'dikkatli', label: 'Dikkatli', w: 1 },
  { key: 'cok-dikkatli', label: 'Çok dikkatli', w: 3 },
];
const MAX_RATIO = 1.4; // en hızlı yerel rotaya göre süre sınırı (plan.js şehir maxDetour ile aynı; görev sınırı 1,5)

// risk.js COEF ile aynı katsayılar (orada dışa aktarılmıyor). Şiddet 1 iken; km / dik km / viraj / kavşak başına.
const COEF = {
  snow: { base: 0.3, steep: 4, up: 1.2, down: 0.8, curve: 0.4, hairpin: 1.5, junction: 1.0 },
  ice: { base: 0.3, steep: 3, up: 0.8, down: 1.3, curve: 0.5, hairpin: 1.5, junction: 1.2 },
  rain: { base: 0.2, steep: 0.5, up: 1, down: 1, curve: 0.6, hairpin: 1.5, junction: 0.1 },
  hail: { base: 0.6, steep: 0, up: 1, down: 1, curve: 0.2, hairpin: 0.5, junction: 0 },
  wind: { base: 0.2, steep: 0, up: 1, down: 1, curve: 0, hairpin: 0, junction: 0 },
  fog: { base: 0.3, steep: 0, up: 1, down: 1, curve: 0.6, hairpin: 1, junction: 0 },
};

export const inAnkara = (p) => p[1] >= ANKARA_BBOX.s && p[1] <= ANKARA_BBOX.n && p[0] >= ANKARA_BBOX.w && p[0] <= ANKARA_BBOX.e;

/** Tehlike şiddetlerinden ({snow, ice, ...}) yönlendirici katsayıları */
export function routeCoefs(hz = {}) {
  const K = { base: 0, steepUp: 0, steepDn: 0, curve: 0, hairpin: 0, junctionUp: 0, junctionDn: 0, bridge: 0, uturn: 0 };
  for (const [key, sev] of Object.entries(hz)) {
    const c = COEF[key];
    if (!c || !(sev > 0)) continue;
    K.base += sev * c.base;
    K.steepUp += sev * c.steep * c.up;
    K.steepDn += sev * c.steep * c.down;
    K.curve += sev * c.curve;
    K.hairpin += sev * c.hairpin;
    K.junctionUp += sev * c.junction * c.up;
    K.junctionDn += sev * c.junction * c.down;
  }
  // Köprü/viyadük tabliyesi zeminden önce donar (alttan soğur)
  K.bridge = (hz.ice || 0) * 0.5;
  return K;
}

const hourKey = (ms) => new Date(Math.floor(ms / 3600_000) * 3600_000).toISOString().slice(0, 13) + ':00';

/** Senaryo ya da canlı tahminden (rota ortası, kalkış saati) hava kaydı */
export async function weatherFor(a, b, { scenario = 'live', departure = Date.now() } = {}) {
  if (scenario !== 'live' && SCENARIOS[scenario]) return SCENARIOS[scenario];
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const [f] = await forecasts([mid]);
  const h = f?.hourly;
  const kk = h ? h.time.indexOf(hourKey(departure)) : -1;
  if (kk < 0) return null;
  const o = Object.fromEntries(Object.keys(h).filter((x) => x !== 'time').map((x) => [x, h[x][kk]]));
  let p48 = 0;
  for (let j = Math.max(0, kk - 48); j < kk; j++) p48 += h.precipitation?.[j] ?? 0;
  o.precip48 = +p48.toFixed(1);
  return o;
}

// ---- grafik yükleme ----------------------------------------------------------------------
let router = null, loading = null, graphInfo = null;
const cfg = { url: GRAPH_URL, useWorker: true, onProgress: null };

/** Yükleme ayarları: url (web/ altına göre), useWorker, onProgress(bytesLoaded, total) */
export function configureLocalGraph(opts = {}) { Object.assign(cfg, opts); }
export const localGraphInfo = () => graphInfo;

async function fetchBytes(url, onProgress) {
  let cache = null;
  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(url);
      if (hit) { const buf = await hit.arrayBuffer(); onProgress?.(buf.byteLength, buf.byteLength); return buf; }
    }
  } catch { cache = null; }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Grafik indirilemedi (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  let buf;
  if (res.body?.getReader && onProgress) {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.byteLength;
      onProgress(got, Math.max(total, got));
    }
    const u8 = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { u8.set(c, o); o += c.byteLength; }
    buf = u8.buffer;
  } else {
    buf = await res.arrayBuffer();
    onProgress?.(buf.byteLength, buf.byteLength);
  }
  try {
    if (cache) {
      // eski sürümleri temizle, yenisini yaz
      for (const k of await cache.keys()) if (!k.url.endsWith(url.replace(/^\.?\//, ''))) await cache.delete(k);
      await cache.put(url, new Response(buf.slice(0), { headers: { 'content-type': 'application/octet-stream' } }));
    }
  } catch { /* kota/özel mod: sessizce geç */ }
  return buf;
}

/**
 * Grafiği yükle (bir kez). buffer verilirse (Node testleri) indirme yapılmaz.
 * onProgress(bytesLoaded, total) indirme ilerlemesi. Dönen: { V, E, bbox, built, attribution, inWorker }
 */
export function loadAnkaraGraph({ url = cfg.url, buffer = null, onProgress = cfg.onProgress, useWorker = cfg.useWorker } = {}) {
  if (loading) return loading;
  loading = (async () => {
    const buf = buffer ?? (await fetchBytes(url, onProgress));
    const r = createRouter({ useWorker });
    const info = await r.load(buf);
    router = r;
    graphInfo = { ...info, inWorker: r.inWorker, bytes: buf.byteLength };
    return graphInfo;
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

// ---- rota nesnesine çevirme ----------------------------------------------------------------
const FALLBACK_CLASS = { motorway: 'otoyol', motorway_link: 'otoyol', trunk: 'bulvar', trunk_link: 'bulvar', primary: 'bulvar', primary_link: 'bulvar', secondary: 'cadde', secondary_link: 'cadde', tertiary: 'cadde', tertiary_link: 'cadde', unclassified: 'sokak', residential: 'sokak', living_street: 'sokak' };
function modifierOf(turn) {
  const a = Math.abs(turn);
  if (a >= 150) return 'uturn';
  const side = turn < 0 ? 'left' : 'right';
  return a >= 110 ? `sharp ${side}` : a >= 60 ? side : `slight ${side}`;
}

function toRoute(r, k, meta) {
  const classes = [];
  for (const [d0, d1, cls, name, ref] of r.steps) {
    let c = roadClass(ref, name);
    if (c === 'diğer') c = FALLBACK_CLASS[cls] || 'diğer';
    const label = name || (ref || '').split(';')[0] || '';
    const last = classes[classes.length - 1];
    if (last && last[2] === c && last[3] === label) last[1] = d1;
    else classes.push([d0, d1, c, label]);
  }
  const maneuvers = [{ c: r.coords[0], type: 'depart', modifier: '', name: classes[0]?.[3] || '' }];
  const intersections = [];
  for (const n of r.nodes) {
    if (n.roundIn) maneuvers.push({ c: n.c, type: 'roundabout', modifier: modifierOf(n.turn), name: n.name });
    else if (n.turning) maneuvers.push({ c: n.c, type: 'turn', modifier: modifierOf(n.turn), name: n.name });
    if (n.deg >= 3 || n.ctrl) intersections.push({ c: n.c, name: n.name, turn: n.turning, n: n.deg, signal: n.ctrl === 1, stop: n.ctrl === 2 });
  }
  maneuvers.push({ c: r.coords[r.coords.length - 1], type: 'arrive', modifier: '', name: classes[classes.length - 1]?.[3] || '' });
  const len = new Map();
  for (const [d0, d1, , name] of classes) if (name) len.set(name, (len.get(name) || 0) + d1 - d0);
  const st = r.stats;
  return {
    distance: r.distance,
    duration: st.time * k,
    coords: r.coords,
    snap: meta.snap,
    classes,
    maneuvers,
    intersections,
    roads: [...len].filter(([, d]) => d > 3000).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([n]) => n),
    source: 'yerel',
    // grafikten eğim/kavşak/ışık metrikleri (risk.js şehir modunda bunları kullanır; OSRM rotaları graphMetrics ile eşlenir)
    graph: r.graph,
    local: {
      ...meta.level,
      rawDuration: Math.round(st.time), calib: +k.toFixed(3),
      stats: {
        steepUpM: Math.round(st.steepUp), steepDownM: Math.round(st.steepDn), veryUpM: Math.round(st.veryUp), veryDownM: Math.round(st.veryDn),
        riseM: Math.round(st.rise), fallM: Math.round(st.fall), maxUpPct: +st.maxUp.toFixed(1), maxDownPct: +st.maxDn.toFixed(1),
        signals: st.signals, hillStops: st.hillStops, hillJunctions: st.hillJunctions, turnsLeft: st.turnsL, turnsRight: st.turnsR,
        residentialM: Math.round(st.residentialM), arterialM: Math.round(st.arterialM), risk: +st.risk.toFixed(2),
      },
    },
  };
}

/**
 * Yerel aday rotalar. a, b: [lon, lat]. ctx: { scenario, departure, refDuration (OSRM en hızlı süresi; kalibrasyon),
 * levels (varsayılan LOCAL_LEVELS), includeFastest (varsayılan true) }.
 * Ankara bbox dışında ya da grafik yüklenemezse [] döner (plan.js OSRM adaylarıyla devam eder).
 * Dönen rotalar OSRM rota nesnesi biçiminde + {source:'yerel', local:{key,label,levels,w,wUsed,stats,...}}.
 */
export async function localCandidates(a, b, { scenario = 'live', departure = Date.now(), refDuration = null, levels = LOCAL_LEVELS, includeFastest = true, level = null, onProgress } = {}) {
  if (!inAnkara(a) || !inAnkara(b)) return [];
  if (!router) { onProgress?.('Ankara yol ağı yükleniyor…'); await loadAnkaraGraph(); }
  const w = await weatherFor(a, b, { scenario, departure }).catch(() => null);
  const hz = hazards(w);
  const K = routeCoefs(hz);
  const res = await router.route(a, b, { K, levels, maxRatio: MAX_RATIO });
  if (res.error) throw new Error(res.error);
  const ft = res.fastest.route.stats.time;
  const k = refDuration ? Math.max(0.5, Math.min(1.6, refDuration / Math.max(1, ft))) : 1;
  const out = [];
  const fastestLevel = { key: 'en-hizli', label: 'En hızlı (yerel)', levels: [], w: 0, wUsed: 0 };
  const groups = new Map(); // aynı yolu veren seviyeleri birleştir
  for (const lv of res.levels) {
    const key = lv.same === 'fastest' ? 'en-hizli' : lv.same || lv.key;
    if (!groups.has(key)) groups.set(key, { lv, labels: [] });
    groups.get(key).labels.push(lv.label);
  }
  if (includeFastest || groups.has('en-hizli')) {
    fastestLevel.levels = groups.get('en-hizli')?.labels || [];
    out.push(toRoute(res.fastest.route, k, { snap: res.snap, level: fastestLevel }));
  }
  for (const [key, { lv, labels }] of groups) {
    if (key === 'en-hizli') continue;
    out.push(toRoute(lv.route, k, { snap: res.snap, level: { key: lv.key, label: labels.join(' / '), levels: labels, w: lv.w, wUsed: +lv.wUsed.toFixed(3) } }));
  }
  for (const r of out) r.local.hazards = hz;
  // Kullanıcının seçtiği seviyenin rotası öncelikli aday (plan.js maxRoutes kesmesinden etkilenmesin)
  const pick = level && out.findIndex((r) => r.local.key === level || r.local.levels.some((l) => levelKey(l) === level));
  if (pick > 0) out.unshift(...out.splice(pick, 1));
  out.ms = res.ms;
  return out;
}

const levelKey = (label) => LOCAL_LEVELS.find((l) => l.label === label)?.key;

/**
 * Rotaları (ör. OSRM) Ankara grafiğine eşleyip eğim/kavşak/ışık metriklerini döndürür (lib/risk.js tek doğruluk kaynağı).
 * routes: [{coords, graph?}] -> aynı sırada graph | null. Grafik yüklü değilse ya da rota bbox dışındaysa null.
 * Yerel rotalar (graph zaten var) yeniden eşlenmez.
 */
export async function graphMetrics(routes) {
  if (!router) {
    if (!loading) return routes.map((r) => r.graph || null);
    try { await loading; } catch { return routes.map((r) => r.graph || null); }
  }
  const need = routes.map((r) => (!r.graph && r.coords?.length > 1 && inAnkara(r.coords[0]) && inAnkara(r.coords[r.coords.length - 1]) ? r.coords : null));
  if (!need.some(Boolean)) return routes.map((r) => r.graph || null);
  const res = await router.match(need);
  return routes.map((r, i) => r.graph || res[i] || null);
}

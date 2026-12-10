// Planlama: geocode -> aday rotalar -> risk analizi -> öneri + kalkış saati karşılaştırması.
// Node (server.js) ve tarayıcı (web/index.html) tarafından ortak kullanılır.
import { geocode, osrmRoute, pmap, HttpError } from './providers.js';
import { haversine, bearing, offset, simplify, cumulative, overlapRatio, doubledLength } from './geo.js';
import { analyzeRoute, explain, SCENARIOS, MODES, CITY_MAX_KM } from './risk.js';

// 1 risk puanı kaç dakikaya bedel? Düşük = riski azaltmaya daha çok ağırlık
const MINUTES_PER_RISK = 1.5;
const DEP_OFFSETS_H = [0, 1, 2, 3, 6];
export const ANKARA = [32.8597, 39.9334]; // [lon, lat] — adres aramada varsayılan yakınlık
const LIMITS = {
  yol: { maxDetour: 1.6, maxRoutes: 5 },
  sehir: { maxDetour: 1.4, maxRoutes: 8 },
};

// İsteğe bağlı ek aday üreteci (şehir modu): ör. lib/plan-local.js Ankara yerel rota motoru.
// fn(a, b, { scenario, departure, refDuration, onProgress }) -> Promise<OSRM biçiminde rota[]>; bbox dışında [] döner.
let localSource = null;
export function setLocalCandidates(fn) { localSource = typeof fn === 'function' ? fn : null; }
// İsteğe bağlı grafik metrikleri (şehir modu): fn(routes) -> Promise<(graph|null)[]>, ör. lib/plan-local.js graphMetrics.
// Bağlanırsa Ankara içindeki TÜM adaylar (OSRM dahil) grafiğe eşlenir ve risk.js eğim/kavşak/ışığı oradan okur.
let graphSource = null;
export function setGraphMetrics(fn) { graphSource = typeof fn === 'function' ? fn : null; }

// Temkin seviyeleri (lib/plan-local.js LOCAL_LEVELS ile aynı ağırlıklar): maliyet = süre + w x risk
export const CAUTION = { normal: 0.3, dikkatli: 1, 'cok-dikkatli': 3 };

/** Rota üzerinde, başlangıçtan d metredeki nokta */
function pointAt(coords, cum, d) {
  let j = 0;
  while (j < cum.length - 1 && cum[j + 1] < d) j++;
  return coords[j];
}

/**
 * Aday rotalar: OSRM alternatifleri + sapma (via) noktaları.
 * Şehirlerarası: düz hattın iki yanına 8–60 km. Şehir: en hızlı rotanın %25/%50/%75 noktalarından
 * yola dik 400 m – 2,5 km (paralel caddeleri/vadi tabanını yakalamak için), 6 via.
 */
async function candidateRoutes(a, b, onProgress, ctx = {}) {
  const base = await osrmRoute([a, b], { alternatives: true });
  const mode = base[0].distance < CITY_MAX_KM * 1000 ? 'sehir' : 'yol';
  const L = LIMITS[mode];
  const direct = haversine(a, b);
  let vias;
  if (mode === 'sehir') {
    const f = base[0].coords, cum = cumulative(f), tot = cum[cum.length - 1];
    const off = Math.min(2500, Math.max(400, direct * 0.25));
    vias = [];
    for (const [frac, k] of [[0.5, 1], [0.33, 0.7], [0.67, 0.7]]) {
      const p = pointAt(f, cum, tot * frac);
      const q = pointAt(f, cum, Math.min(tot, tot * frac + 50));
      const brg = bearing(p, q);
      vias.push(offset(p, brg + 90, off * k), offset(p, brg - 90, off * k));
    }
  } else {
    const brg = bearing(a, b);
    const mid = offset(a, brg, direct / 2);
    const off = Math.min(60_000, Math.max(8_000, direct * 0.18));
    vias = [
      offset(mid, brg + 90, off), offset(mid, brg - 90, off),
      offset(offset(a, brg, direct / 3), brg + 90, off * 0.6), offset(offset(a, brg, (2 * direct) / 3), brg - 90, off * 0.6),
    ];
  }
  onProgress?.(`${vias.length + 1} aday rota isteniyor (OSRM, saniyede 1 istek)…`);
  // OSRM istekleri sağlayıcıda 1/sn ile sıraya giriyor
  const detours = await pmap(vias, (v) => osrmRoute([a, v, b]).then((r) => r[0]).catch(() => null), 2);
  // Yerel motor (yokuştan kaçınan yeni rotalar üretir); hata olursa yalnız OSRM adaylarıyla devam
  let local = [];
  if (localSource && mode === 'sehir') {
    try { local = (await localSource(a, b, { ...ctx, refDuration: base[0].duration, onProgress })) || []; }
    catch (e) { console.warn('Yerel rota motoru kullanılamadı:', e.message); }
  }

  const fastest = base[0].duration;
  const out = [];
  for (const r of [...base, ...local, ...detours]) {
    if (!r || r.duration > fastest * L.maxDetour) continue;
    // Via noktası çıkmaz yola düşüp "git-dön" yapan adayları ele
    if (r.snap?.length === 3 && doubledLength(r.coords, mode === 'sehir' ? 25 : 50, mode === 'sehir' ? 12 : 20, mode === 'sehir' ? 200 : 600) > Math.max(mode === 'sehir' ? 150 : 1500, r.distance * 0.01)) continue;
    // Geometrik olarak neredeyse aynı rotaları tekilleştir (mesafe benzerliği yetmez)
    const st = mode === 'sehir' ? 40 : 200, tol = mode === 'sehir' ? 25 : 120;
    const dup = out.some((o) => overlapRatio(r.coords, o.coords, st, tol) > 0.95 && overlapRatio(o.coords, r.coords, st, tol) > 0.95);
    if (!dup) out.push(r);
  }
  const routes = out.slice(0, L.maxRoutes);
  if (graphSource && mode === 'sehir') {
    try {
      const g = await graphSource(routes);
      routes.forEach((r, i) => { if (g?.[i]) r.graph = g[i]; });
    } catch (e) { console.warn('Grafik eşlemesi yapılamadı, DEM ile devam:', e.message); }
  }
  return { mode, routes };
}

/** Google Maps yön linki: rotayı zorlamak için mesafeye göre eşit aralıklı ara noktalar */
function gmapsLink(a, b, coords, mode) {
  const cum = cumulative(coords);
  const total = cum[cum.length - 1];
  const n = mode === 'sehir' ? Math.min(3, Math.max(1, Math.floor(total / 2500))) : Math.min(6, Math.max(1, Math.floor(total / 40_000)));
  const pts = [];
  for (let i = 1; i <= n; i++) pts.push(pointAt(coords, cum, (total * i) / (n + 1)));
  const ll = (p) => `${p[1].toFixed(5)},${p[0].toFixed(5)}`;
  return `https://www.google.com/maps/dir/?api=1&travelmode=driving&origin=${ll(a)}&destination=${ll(b)}&waypoints=${encodeURIComponent(pts.map(ll).join('|'))}`;
}

/** "2026-12-10T08:00" gibi saat dilimsiz değerleri Türkiye saati (UTC+3) kabul et */
export function parseDeparture(dep) {
  if (!dep) return Date.now();
  const s = String(dep).trim();
  const hasTz = /([zZ]|[+-]\d\d:?\d\d)$/.test(s);
  const ms = new Date(hasTz || !s.includes('T') ? s : s + '+03:00').getTime();
  if (!Number.isFinite(ms)) throw new HttpError(`Geçersiz kalkış zamanı: ${dep}`, 400);
  return ms;
}

const riskLevel = (perKm) => (perKm < 0.3 ? 'düşük' : perKm < 1.5 ? 'orta' : perKm < 3.5 ? 'yüksek' : 'çok yüksek');
const costOf = (r, w = 1) => w * r.totalRisk + r.duration / 60 / MINUTES_PER_RISK;
const hhmm = (ms) => new Date(ms).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' });

/**
 * from/to: metin ya da "enlem,boylam"; near: [lon,lat] adres arama yakınlığı (varsayılan Ankara);
 * onProgress: ilerleme mesajları (tarayıcı arayüzü için)
 */
export async function plan({ from, to, dep, scenario = 'live', near = ANKARA, level = 'dikkatli', onProgress } = {}) {
  if (scenario !== 'live' && !SCENARIOS[scenario]) throw new HttpError(`Bilinmeyen senaryo: ${scenario}`, 400);
  if (!CAUTION[level]) level = 'dikkatli';
  const W = CAUTION[level];
  const departure = parseDeparture(dep);
  onProgress?.('Adresler aranıyor…');
  // Nominatim 1 istek/sn: sağlayıcıdaki kuyruk sıralı gönderir. Varış, başlangıca yakın sonuçlara öncelik verir.
  const A = await geocode(from, { near });
  const B = await geocode(to, { near: A.c });
  if (haversine(A.c, B.c) < 300) throw new HttpError('Başlangıç ve varış noktası çok yakın (<300 m)', 400);
  onProgress?.('Rotalar hesaplanıyor…');
  const { mode, routes } = await candidateRoutes(A.c, B.c, onProgress, { scenario, departure, level });
  onProgress?.(`${routes.length} rota için yükseklik profili ve hava tahmini…`);
  const analyzed = await pmap(routes, (r) => analyzeRoute(r, { departure, scenario, mode }), 2);
  analyzed.forEach((r, i) => { r.source = routes[i].source || 'osrm'; r.local = routes[i].local || null; });
  const fastest = analyzed.reduce((x, y) => (y.duration < x.duration ? y : x));
  for (const r of analyzed) r.cost = costOf(r, W);
  let best = analyzed.reduce((x, y) => (y.cost < x.cost ? y : x));
  // Histerezis: en hızlıdan sapmak için risk en az %10 (ve şehirde ≥1, yolda ≥10 puan) düşmeli.
  // DEM gürültüsüne dayalı küçük farklar yüzünden ara sokaklarda zikzak önerilmesini engeller.
  const gain = fastest.totalRisk - best.totalRisk;
  if (best !== fastest && (gain < fastest.totalRisk * 0.1 || gain < (mode === 'sehir' ? 1 : 10))) best = fastest;
  analyzed.sort((x, y) => (y === best) - (x === best) || x.cost - y.cost); // önerilen her zaman ilk

  // Kalkış saati alternatifleri (yalnız canlı tahminde anlamlı). Arazi önbellekte, tahmin
  // ızgara önbelleğinde olduğundan ek dış istek gerektirmez.
  let departures = null;
  if (scenario === 'live') {
    onProgress?.('Kalkış saatleri karşılaştırılıyor…');
    const opts = [];
    for (const h of DEP_OFFSETS_H) {
      const t = departure + h * 3600_000;
      const res = h === 0 ? analyzed : await pmap(routes, (r) => analyzeRoute(r, { departure: t, scenario, mode }), 2);
      if (res.some((r) => r.missingWx > 0.5)) { opts.push({ offsetH: h, departure: t, available: false }); continue; }
      const bestAt = res.reduce((x, y) => (costOf(y, W) < costOf(x, W) ? y : x));
      opts.push({
        offsetH: h, departure: t, available: true,
        bestRoute: analyzed.findIndex((r) => r.coords === bestAt.coords),
        totalRisk: bestAt.totalRisk,
        durationMin: Math.round(bestAt.duration / 60),
        hazardTotals: bestAt.hazardTotals,
      });
    }
    const avail = opts.filter((d) => d.available);
    const now0 = avail.find((d) => d.offsetH === 0);
    const better = avail.filter((d) => d.offsetH > 0).sort((x, y) => x.totalRisk - y.totalRisk)[0];
    const minGain = mode === 'sehir' ? 2 : 10;
    departures = {
      options: opts,
      suggestion: now0 && better && better.totalRisk < now0.totalRisk * 0.7 && now0.totalRisk - better.totalRisk >= minGain
        ? `${better.offsetH} saat sonra (${hhmm(better.departure)}) yola çıkarsanız risk %${Math.round((1 - better.totalRisk / Math.max(0.1, now0.totalRisk)) * 100)} azalıyor.`
        : null,
    };
  }

  return {
    from: A, to: B, departure, scenario, mode, modeLabel: MODES[mode].label, level,
    scenarioLabel: SCENARIOS[scenario]?.label ?? 'Canlı tahmin (Open-Meteo)',
    departures,
    routes: analyzed.map((r, i) => {
      const line = simplify(r.coords.map((c, k) => [c[0], c[1], k]), mode === 'sehir' ? 4 : 12);
      const cum = cumulative(r.coords);
      const km = r.distance / 1000;
      return {
        id: i,
        recommended: r === best,
        fastest: r === fastest,
        distanceKm: +km.toFixed(mode === 'sehir' ? 2 : 1),
        durationMin: Math.max(1, Math.round(r.duration / 60)),
        totalRisk: r.totalRisk,
        riskPerKm: +(r.totalRisk / km).toFixed(2),
        riskLevel: riskLevel(r.totalRisk / km),
        hazardTotals: r.hazardTotals,
        terrain: r.terrain,
        structures: r.structures,
        roads: r.roads,
        roadNames: r.roadNames,
        wxSummary: r.wxSummary,
        // en belirgin dik kesimler (şehir modunda karar cümlesi için)
        ramps: [...(r.ramps || [])].sort((x, y) => y.max * y.len - x.max * x.len).slice(0, 3)
          .map((p) => ({ km: +(p.d0 / 1000).toFixed(2), len: p.len, max: p.max, dir: p.dir, very: p.very, name: p.name })),
        reasons: explain(r, fastest),
        source: r.source, // 'osrm' | 'yerel'
        // yerel motor seviyesi: {key, label ('Dikkatli / Çok dikkatli' gibi birleşik), levels[], stats{steepUpM, hillStops, ...}}
        local: r.local && { key: r.local.key, label: r.local.label, levels: r.local.levels, stats: r.local.stats },
        // eğim/kavşak metriklerinin kaynağı: grafiğe oturan oran (0..1); 0 = yalnız DEM
        graphCover: r.terrain.graphCover,
        gmaps: gmapsLink(A.c, B.c, r.coords, mode),
        // [lat, lon, km] — istemci parçaları km'ye göre renklendirir
        line: line.map(([x, y, k]) => [+y.toFixed(5), +x.toFixed(5), +(cum[k] / 1000).toFixed(3)]),
        chunks: r.chunks,
        curvePoints: r.curvePoints.map((c) => ({ c: [+c.c[1].toFixed(5), +c.c[0].toFixed(5)], hairpin: c.hairpin, deg: c.deg })),
        hillJunctions: r.hillJunctions.map((h) => ({ c: [+h.c[1].toFixed(5), +h.c[0].toFixed(5)], grade: h.grade, name: h.name, turn: h.turn, signal: !!(h.signal || h.stop), km: +(h.d / 1000).toFixed(2) })),
      };
    }),
  };
}

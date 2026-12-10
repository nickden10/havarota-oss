// Risk motoru: rota boyunca arazi (eğim, viraj, rakım, yokuşta kavşak) x hava (varış saatindeki tahmin)
// İki mod: 'yol' (şehirlerarası: 100 m profil, 2 km parça) ve 'sehir' (şehir içi: 40 m profil, 300 m parça,
// kısa dik rampalar, dik eğimdeki kavşak/dönüşler = yokuşta durup kalkma riski). Node + tarayıcıda çalışır.
import { resample, bearing, angleDiff, haversine } from './geo.js';
import { elevations, forecasts } from './providers.js';
import { cleanProfile } from './profile.js';

// Sayıdan sonra gelen ek, sayının okunuşundaki son kelimeye uyar: %12'ye (on iki), %8'e (sekiz), 23:00'ten (yirmi üç).
// [yönelme, ayrılma] ekleri; anahtar okunuştaki son kelime
const NUM_SUFFIX = { sıfır: ['a', 'dan'], bir: ['e', 'den'], iki: ['ye', 'den'], üç: ['e', 'ten'], dört: ['e', 'ten'], beş: ['e', 'ten'], altı: ['ya', 'dan'], yedi: ['ye', 'den'], sekiz: ['e', 'den'], dokuz: ['a', 'dan'], on: ['a', 'dan'], yirmi: ['ye', 'den'], otuz: ['a', 'dan'], kırk: ['a', 'tan'], elli: ['ye', 'den'], altmış: ['a', 'tan'], yetmiş: ['e', 'ten'], seksen: ['e', 'den'], doksan: ['a', 'dan'], yüz: ['e', 'den'], bin: ['e', 'den'] };
const ONES = ['sıfır', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz'];
const TENS = ['', 'on', 'yirmi', 'otuz', 'kırk', 'elli', 'altmış', 'yetmiş', 'seksen', 'doksan'];
function lastNumWord(n) {
  n = Math.abs(Math.round(Number(n))) || 0;
  if (n === 0) return 'sıfır';
  if (n % 10) return ONES[n % 10];
  if (n % 100) return TENS[(n % 100) / 10];
  return n % 1000 ? 'yüz' : 'bin';
}
/** Sayıya yönelme eki (apostrofsuz): numDative(12) -> 'ye' (%12'ye), numDative(8) -> 'e' */
export const numDative = (n) => NUM_SUFFIX[lastNumWord(n)][0];
/** Sayıya ayrılma eki (apostrofsuz): numAblative(23) -> 'ten' (23:00'ten), numAblative(9) -> 'dan' */
export const numAblative = (n) => NUM_SUFFIX[lastNumWord(n)][1];

/** Mod parametreleri */
export const MODES = {
  yol: { label: 'Şehirlerarası', chunk: 2000, step: 100, maxPts: 4000, gradeHalf: 200, steep: 6, verySteep: 9, wStep: 10_000, suspectPct: 12, maxRoadPct: 14 },
  // Şehir: SRTM 30 m DEM'in çözünürlüğüne yakın 40 m adım; ±80 m eğim tabanı; gerçek sokak eğimi %15-20'yi bulabildiği
  // için tünel/viyadük şüphe eşiği ve eğim zarfı yükseltildi.
  sehir: { label: 'Şehir içi', chunk: 300, step: 40, maxPts: 1500, gradeHalf: 80, steep: 8, verySteep: 12, wStep: 3000, suspectPct: 20, maxRoadPct: 22 },
};
export const CITY_MAX_KM = 40; // en hızlı rota bundan kısaysa şehir modu
export const STEEP_PCT = MODES.yol.steep;
const HILL_JUNCTION_PCT = 7; // bu eğimin üzerindeki kavşak = yokuşta dur-kalk
const CURVE_STEP = 25; // viraj analizi örnekleme adımı (m)
const CURVE_WIN = 6; // 6 x 25 m = 150 m pencere
const SHARP_DEG = 60; // 150 m içinde >= 60° yön değişimi: keskin viraj
const HAIRPIN_DEG = 120; // >= 120°: firkete
const LAPSE = 0.0065; // °C / m
const SCENARIO_REF_ELEV = 800; // senaryo sıcaklıkları bu rakım için tanımlı
// Yol sınıfı çarpanı: bölünmüş, geniş, öncelikli kürenen/tuzlanan yolda risk daha düşük
export const ROAD_MULT = { otoyol: 0.6, devlet: 1, il: 1.4, bulvar: 0.8, cadde: 1, sokak: 1.4, 'diğer': 1.2 };

// Kavşak dönüşlerini viraj sanmamak için bu manevra tiplerinin yakınını atla
const JUNCTION_TYPES = new Set(['turn', 'end of road', 'fork', 'roundabout', 'rotary', 'exit roundabout', 'exit rotary', 'merge', 'on ramp', 'off ramp', 'depart', 'arrive', 'roundabout turn']);

/**
 * Hava tipi başına katsayılar (şiddet 1 iken): base (km başına), steep (dik km başına; up/down yön çarpanı),
 * curve (keskin viraj başına), hairpin (firkete başına), high (yüksek rakım km başına; 800 m'den
 * itibaren doğrusal artar, 1500 m'de 1, 2000 m+ 1.7 ile sınırlı), junction (dik eğimdeki kavşak başına,
 * eğim katsayısıyla; dönüş yapılan kavşak x1,5)
 * Kar: yokuş yukarı tutunma (kalkış) daha zor -> up 1.2; buz: yokuş aşağı fren mesafesi -> down 1.3.
 */
const COEF = {
  snow: { base: 0.3, steep: 4, up: 1.2, down: 0.8, curve: 0.4, hairpin: 1.5, high: 1, junction: 1.0 },
  ice: { base: 0.3, steep: 3, up: 0.8, down: 1.3, curve: 0.5, hairpin: 1.5, high: 0.5, junction: 1.2 },
  rain: { base: 0.2, steep: 0.5, up: 1, down: 1, curve: 0.6, hairpin: 1.5, high: 0, junction: 0.1 },
  hail: { base: 0.6, steep: 0, up: 1, down: 1, curve: 0.2, hairpin: 0.5, high: 0, junction: 0 },
  wind: { base: 0.2, steep: 0, up: 1, down: 1, curve: 0, hairpin: 0, high: 1, junction: 0 },
  fog: { base: 0.3, steep: 0, up: 1, down: 1, curve: 0.6, hairpin: 1, high: 0, junction: 0 },
};

/**
 * Test/demonstrasyon için hava senaryoları (gerçek tahmin yerine). Sıcaklıklar 800 m için.
 * precip48: son 48 saatte toplam yağış (mm su eşdeğeri), snow_depth: m.
 */
export const SCENARIOS = {
  kar: { label: 'Yoğun kar', temperature_2m: -3, precipitation: 2, rain: 0, snowfall: 2, weather_code: 75, wind_gusts_10m: 25, visibility: 1500, dew_point_2m: -4, snow_depth: 0.1, precip48: 8 },
  tipi: { label: 'Tipi', temperature_2m: -6, precipitation: 2, rain: 0, snowfall: 2.5, weather_code: 75, wind_gusts_10m: 75, visibility: 300, dew_point_2m: -7, snow_depth: 0.15, precip48: 10 },
  ayaz: { label: 'Ankara ayazı / gizli buz (−10 °C, dün gece kar, şimdi açık)', temperature_2m: -10, precipitation: 0, rain: 0, snowfall: 0, weather_code: 0, wind_gusts_10m: 12, visibility: 10000, dew_point_2m: -11, snow_depth: 0.02, precip48: 4 },
  saganak: { label: 'Sağanak', temperature_2m: 12, precipitation: 12, rain: 12, snowfall: 0, weather_code: 65, wind_gusts_10m: 40, visibility: 2000 },
  buzlanma: { label: 'Buzlanma / dondurucu yağmur', temperature_2m: -1, precipitation: 1, rain: 1, snowfall: 0, weather_code: 67, wind_gusts_10m: 15, visibility: 4000, precip48: 3 },
  dolu: { label: 'Dolulu fırtına', temperature_2m: 15, precipitation: 15, rain: 15, snowfall: 0, weather_code: 99, wind_gusts_10m: 65, visibility: 2000 },
};

const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);

/** Tek bir saatlik hava kaydından tehlike şiddetleri (0..~4.5). elevAdjC: rakım düzeltmesi (°C) */
export function hazards(w, elevAdjC = 0) {
  if (!w) return {};
  const t = (w.temperature_2m ?? 10) + elevAdjC;
  let code = w.weather_code ?? 0;
  const precip = w.precipitation ?? 0;
  const gust = w.wind_gusts_10m ?? 0;
  // Faz düzeltmesi: rakımla soğuyan yerde yağmur kara, ısınan yerde kar yağmura döner
  let snowCm = w.snowfall ?? 0;
  let rainMm = w.rain ?? 0;
  if (t <= 0.5 && rainMm > 0 && ![66, 67].includes(code)) { snowCm += rainMm * 0.7; rainMm = 0; }
  if (t >= 1 && snowCm > 0) {
    const f = Math.min(1, (t - 1) / 2); // 1 °C'de tamamen kar, 3 °C'de tamamen yağmur (sulu kar arası)
    rainMm += (snowCm / 0.7) * f;
    snowCm *= 1 - f;
    if (f >= 1 && SNOW_CODES.has(code)) code = 63;
  }

  const h = {};
  let snow = Math.min(3, snowCm / 0.5);
  if (SNOW_CODES.has(code) && snowCm > 0) snow = Math.max(snow, code === 75 || code === 86 ? 2 : 1);
  if (snow > 0.05) h.snow = snow * (gust >= 50 ? 1.5 : 1); // tipi çarpanı

  // Buz: yağan dondurucu yağış > yakın zamanda ıslanmış/karlanmış zeminin donması (gizli buz)
  // > kırağı (çiy noktası ≈ sıcaklık) > kuru soğuk. Kurallardan en yükseği alınır.
  const recentWet = (w.precip48 ?? 0) >= 0.5 || (w.snow_depth ?? 0) >= 0.01;
  const dew = w.dew_point_2m != null ? w.dew_point_2m + elevAdjC : null;
  const frost = dew != null && t - dew <= 1.5;
  let ice = 0;
  if ([56, 57, 66, 67].includes(code) && t <= 1.5) ice = 2.5;
  if (t <= 2 && t >= -8 && precip > 0.1) ice = Math.max(ice, 1.5);
  if (t <= 0 && recentWet) ice = Math.max(ice, 2.0);
  if (t <= 0 && frost) ice = Math.max(ice, 1.2);
  if (t <= 0) ice = Math.max(ice, 0.5);
  if (t > 0 && t <= 2 && recentWet) ice = Math.max(ice, 0.7); // gece donma ihtimali
  if (ice) h.ice = ice;

  const rain = rainMm >= 8 ? 2 : rainMm >= 3 ? 1 : rainMm >= 1 ? 0.4 : 0;
  if (rain) h.rain = rain;
  const hail = code === 96 || code === 99 ? 2 : code === 95 ? 0.6 : 0;
  if (hail) h.hail = hail;
  const wind = gust >= 70 ? 1.5 : gust >= 50 ? 0.7 : 0;
  if (wind) h.wind = wind;
  const vis = w.visibility ?? 50_000;
  const fog = vis < 200 ? 1.2 : vis < 1000 ? 0.5 : 0;
  if (fog) h.fog = fog;
  return h;
}

function hourKey(ms) {
  return new Date(Math.floor(ms / 3600_000) * 3600_000).toISOString().slice(0, 13) + ':00';
}

/** Rakım katsayısı: 800 m altı 0, 1500 m'de 1, en fazla 1.7 (2000 m) */
const highFactor = (elev) => Math.max(0, Math.min(1.7, (elev - 800) / 700));
/** Kavşak eğim katsayısı: %7'de 0.4, %10'da 1, %12'de 1.4, en fazla 2 */
const junctionFactor = (g) => Math.max(0, Math.min(2, (Math.abs(g) - 5) / 5));
const fmtKm = (m) => (m / 1000).toFixed(1).replace('.', ',');

/** Basit ızgara indeksi: noktaya en yakın örnek noktayı bul (rota üzerindeki mesafeyi verir) */
function nearestIndex(samples) {
  const cell = 0.001;
  const grid = new Map();
  samples.forEach((p, i) => {
    const k = `${Math.floor(p.c[0] / cell)},${Math.floor(p.c[1] / cell)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  return (c) => {
    const gx = Math.floor(c[0] / cell), gy = Math.floor(c[1] / cell);
    let best = -1, bd = Infinity;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const i of grid.get(`${gx + dx},${gy + dy}`) || []) {
        const d = haversine(c, samples[i].c);
        if (d < bd) { bd = d; best = i; }
      }
    }
    return bd < 60 ? best : -1;
  };
}

/** Arazi analizi: DEM profili (tünel/viyadük temizlenmiş), eğim, virajlar, rampalar, yokuşta kavşaklar */
async function terrainOf(route, P) {
  const { coords, distance, maneuvers } = route;
  // 1) Yükseklik profili: yerel DEM; tünel/viyadük sezgisiyle temizlenir
  const step = Math.max(P.step, distance / P.maxPts);
  const ep = resample(coords, step);
  const raw = await elevations(ep.map((p) => p.c));
  const { E, structures } = cleanProfile(ep, raw, step, P);
  const k = Math.max(1, Math.round(P.gradeHalf / step));
  // İşaretli eğim: + yokuş yukarı, - yokuş aşağı (seyir yönünde)
  const grade = E.map((_, i) => {
    const a = Math.max(0, i - k), b = Math.min(E.length - 1, i + k);
    const dd = ep[b].d - ep[a].d;
    return dd > 0 ? ((E[b] - E[a]) / dd) * 100 : 0;
  });
  const gradeAt = (d) => grade[Math.max(0, Math.min(grade.length - 1, Math.round(d / step)))];
  const nameAt = (d) => (route.classes || []).find((c) => d >= c[0] && d < c[1])?.[3] || '';
  // Şehir modunda grafik metrikleri (Ankara yol ağı; lib/plan-local.js): eğim/kavşak/ışık grafikten okunur,
  // grafiğe oturmayan kesimlerde DEM yöntemine düşülür. Böylece yerel ve OSRM rotaları aynı ölçütle puanlanır.
  const G = P === MODES.sehir && route.graph?.segs?.length ? route.graph : null;
  const covered = G ? (d) => G.cover.some(([a, b]) => d >= a - 1 && d <= b + 1) : () => false;

  // 2) Virajlar: 25 m adımla yön değişimi, kavşak manevraları hariç
  const cp = resample(coords, CURVE_STEP);
  const hd = cp.slice(0, -1).map((p, i) => bearing(p.c, cp[i + 1].c));
  const junctions = maneuvers.filter((m) => JUNCTION_TYPES.has(m.type)).map((m) => m.c);
  const curves = [];
  for (let i = 0; i + CURVE_WIN < hd.length; i++) {
    const ch = angleDiff(hd[i], hd[i + CURVE_WIN]);
    if (ch < SHARP_DEG) continue;
    const mid = cp[i + CURVE_WIN / 2];
    if (junctions.some((j) => Math.abs(j[1] - mid.c[1]) < 0.002 && haversine(j, mid.c) < 90)) continue;
    curves.push({ d: mid.d, c: mid.c, deg: Math.round(ch), hairpin: ch >= HAIRPIN_DEG });
    i += CURVE_WIN; // aynı virajı iki kez sayma
  }

  // 3) Kısa dik rampalar: aynı yönde |eğim| >= steep olan ardışık kesimler (>= 2 örnek)
  const ramps = [];
  for (let i = 0; i < grade.length; ) {
    const g = grade[i];
    if (Math.abs(g) < P.steep) { i++; continue; }
    const dir = Math.sign(g);
    let j = i, mx = Math.abs(g);
    while (j + 1 < grade.length && Math.sign(grade[j + 1]) === dir && Math.abs(grade[j + 1]) >= P.steep) { j++; mx = Math.max(mx, Math.abs(grade[j])); }
    const len = (j - i + 1) * step;
    if (j > i && !covered((ep[i].d + ep[j].d) / 2)) ramps.push({ d0: ep[i].d, d1: ep[j].d, len: Math.round(len), max: +mx.toFixed(1), dir: dir > 0 ? 'yokuş' : 'iniş', very: mx >= P.verySteep, name: nameAt(ep[i].d) });
    i = j + 1;
  }
  if (G) ramps.push(...graphRamps(G.segs, P));
  ramps.sort((x, y) => x.d0 - y.d0);

  // 4) Yokuşta kavşaklar: OSRM kavşak noktaları, eğim >= %7 (şehirde dur-kalk; ışık/kavşak ayrımı yok)
  const hillJunctions = [];
  if (G) {
    // Grafik düğümleri: varış eğimi (kenarın son 60 m'si) >= %7 olan kavşak / ışık / dur / yol ver
    for (const j of G.junctions) {
      if (j.d < 60 || j.d > distance - 60 || Math.abs(j.grade) < HILL_JUNCTION_PCT) continue;
      const h = { d: j.d, c: j.c, grade: +j.grade.toFixed(1), name: j.name || nameAt(j.d), turn: !!j.turning, signal: j.ctrl === 1, stop: j.ctrl === 2, w: stopWeight(j), src: 'graf' };
      const dup = hillJunctions.find((x) => Math.abs(x.d - h.d) < 30);
      if (dup) { if (junctionScore(h) > junctionScore(dup)) Object.assign(dup, h); continue; }
      hillJunctions.push(h);
    }
  }
  const near = nearestIndex(cp);
  for (const it of route.intersections || []) {
    const idx = near(it.c);
    if (idx < 0) continue;
    const d = cp[idx].d;
    if (d < 60 || d > distance - 60) continue; // çıkış/varış noktası değil
    if (covered(d)) continue; // grafikten zaten okundu
    const g = gradeAt(d);
    if (Math.abs(g) < HILL_JUNCTION_PCT) continue;
    if (hillJunctions.some((h) => Math.abs(h.d - d) < 40)) continue;
    hillJunctions.push({ d, c: it.c, grade: +g.toFixed(1), name: it.name || nameAt(d), turn: !!it.turn });
  }

  hillJunctions.sort((x, y) => x.d - y.d);
  return { step, ep, E, structures, grade, curves, ramps, hillJunctions, G, covered };
}

/**
 * Grafik kesimlerinden dik rampalar: >= %8 metresi olan ardışık kesimler (aynı yön, aynı yol adı, < 40 m boşluk)
 * birleştirilir. len = dik metre (kesim uzunluğu değil), veryLen = >= %12 metre.
 */
function graphRamps(segs, P) {
  const out = [];
  for (const dir of ['yokuş', 'iniş']) {
    let cur = null;
    for (const s of segs) {
      const m = dir === 'yokuş' ? s.up8 : s.dn8;
      if (m < 5) { if (cur && s.d0 - cur.d1 > 40) cur = null; continue; }
      const v = dir === 'yokuş' ? s.up12 : s.dn12, mx = dir === 'yokuş' ? s.maxUp : s.maxDn;
      if (cur && s.d0 - cur.d1 <= 40 && (!cur.name || !s.name || cur.name === s.name)) {
        cur.d1 = s.d1; cur.len += m; cur.veryLen += v; cur.max = Math.max(cur.max, mx); cur.name ||= s.name;
      } else {
        cur = { d0: s.d0, d1: s.d1, len: m, veryLen: v, max: mx, dir, name: s.name, src: 'graf' };
        out.push(cur);
      }
    }
  }
  return out.filter((r) => r.len >= 30).map((r) => ({ ...r, len: Math.round(r.len), veryLen: Math.round(r.veryLen), max: +r.max.toFixed(1), very: r.max >= P.verySteep }));
}
/** Yokuşta durup kalkma ağırlığı (lib/router-web.js ile aynı): ışık/dur 1, yol ver 0,8, dönülen kavşak 0,6, düz geçilen 0,3 */
const stopWeight = (j) => (j.ctrl === 1 || j.ctrl === 2 ? 1 : j.ctrl === 3 ? 0.8 : j.turning ? 0.6 : 0.3);
const junctionScore = (h) => junctionFactor(h.grade) * (h.turn ? 1.5 : 1) * (h.w ?? 1);

/** Bir tahmin kaydından son 48 saat yağışını ve ETA saatindeki değerleri çıkar */
function wxAt(f, kk) {
  const o = Object.fromEntries(Object.keys(f).filter((x) => x !== 'time').map((x) => [x, f[x][kk]]));
  let p48 = 0;
  for (let j = Math.max(0, kk - 48); j < kk; j++) p48 += f.precipitation?.[j] ?? 0;
  o.precip48 = +p48.toFixed(1);
  return o;
}

/** Rota analizi: arazi profili + hava + risk. mode: 'yol' | 'sehir' */
export async function analyzeRoute(route, { departure = Date.now(), scenario = 'live', mode = 'yol' } = {}) {
  const { coords, distance, duration } = route;
  const P = MODES[mode] || MODES.yol;

  // Arazi (profil + viraj) hava/kalkıştan bağımsızdır: rota nesnesinde önbelleklenir
  route._terrain ??= {};
  route._terrain[mode] ??= terrainOf(route, P);
  const { step, ep, E, structures, grade, curves, ramps, hillJunctions, G, covered } = await route._terrain[mode];

  // Hava: şehirlerarası ~10 km, şehirde ~3 km'de bir nokta; o noktaya varış saatindeki tahmin
  const wStep = Math.max(P.wStep, distance / 45);
  const wp = resample(coords, wStep);
  const etaAt = (d) => departure + (duration * 1000 * d) / Math.max(1, distance);
  let wx, wxElev;
  let missingWx = 0;
  if (scenario !== 'live' && SCENARIOS[scenario]) {
    wx = wp.map(() => SCENARIOS[scenario]);
    wxElev = wp.map(() => SCENARIO_REF_ELEV);
  } else {
    const fc = await forecasts(wp.map((p) => p.c));
    wxElev = fc.map((f) => f?.elevation ?? null);
    wx = wp.map((p, i) => {
      const f = fc[i]?.hourly;
      const kk = f ? f.time.indexOf(hourKey(etaAt(p.d))) : -1;
      if (kk < 0) { missingWx++; return null; }
      return wxAt(f, kk);
    });
  }
  const tunnels = structures.filter((s) => s.kind === 'tünel');
  const bigTunnels = tunnels.filter((s) => s.maxDev >= 40).length;

  // Parçalara böl ve risk hesapla
  const chunks = [];
  for (let d0 = 0; d0 < distance; d0 += P.chunk) {
    const d1 = Math.min(distance, d0 + P.chunk);
    const lenKm = Math.max(0.001, (d1 - d0) / 1000);
    let upKm = 0, downKm = 0, maxGrade = 0, maxElev = -Infinity, highKm = 0;
    for (let i = Math.floor(d0 / step); i < ep.length && ep[i].d < d1; i++) {
      if (ep[i].d < d0) continue;
      const g = Math.abs(grade[i]);
      maxElev = Math.max(maxElev, E[i]);
      highKm += (step / 1000) * highFactor(E[i]);
      if (covered(ep[i].d)) continue; // eğim grafikten (aşağıda)
      maxGrade = Math.max(maxGrade, g);
      if (g >= P.steep) {
        const w = (step / 1000) * (g >= P.verySteep ? 2 : 1);
        if (grade[i] > 0) upKm += w; else downKm += w;
      }
    }
    let tunnelKmG = 0;
    if (G) for (const s of G.segs) {
      const ov = Math.min(d1, s.d1) - Math.max(d0, s.d0);
      if (ov <= 0) continue;
      const f = ov / Math.max(1, s.d1 - s.d0);
      // >= %12 metre iki kez sayılır (DEM yöntemindeki "very steep x2" ile aynı)
      upKm += ((s.up8 + s.up12) * f) / 1000;
      downKm += ((s.dn8 + s.dn12) * f) / 1000;
      maxGrade = Math.max(maxGrade, s.maxUp, s.maxDn);
      if (s.tunnel) tunnelKmG += ov / 1000;
    }
    if (maxElev === -Infinity) maxElev = E[Math.min(E.length - 1, Math.round(d0 / step))] ?? 0;
    const cap = Math.min(1, (lenKm * 2) / Math.max(1e-9, upKm + downKm));
    upKm *= cap; downKm *= cap;
    highKm = Math.min(highKm, lenKm * 1.7);
    const cs = curves.filter((c) => c.d >= d0 && c.d < d1);
    const nCurves = cs.filter((c) => !c.hairpin).length;
    const nHairpins = cs.filter((c) => c.hairpin).length;
    const hj = hillJunctions.filter((h) => h.d >= d0 && h.d < d1);
    const jScore = hj.reduce((a, h) => a + junctionScore(h), 0);
    // Tünel içindeki kısım kar/yağış/rüzgâra kapalı: maruziyet oranı
    const tunnelKm = Math.min(lenKm, Math.max(tunnelKmG, tunnels.reduce((a, t) => a + Math.max(0, Math.min(d1, t.d1) - Math.max(d0, t.d0)), 0) / 1000));
    const exposure = Math.max(0, 1 - tunnelKm / lenKm);
    // Parçadaki baskın yol sınıfı
    const clsLen = {};
    for (const [a0, a1, cls] of route.classes || []) {
      const ov = Math.min(d1, a1) - Math.max(d0, a0);
      if (ov > 0) clsLen[cls] = (clsLen[cls] || 0) + ov;
    }
    const roadCls = Object.entries(clsLen).sort((x, y) => y[1] - x[1])[0]?.[0] || 'diğer';
    const mult = exposure * ROAD_MULT[roadCls];

    const wi = Math.min(wx.length - 1, Math.round((d0 + d1) / 2 / wStep));
    const w = wx[wi];
    const adj = wxElev[wi] != null ? -LAPSE * (maxElev - wxElev[wi]) : 0;
    const hz = hazards(w, adj);
    let risk = 0;
    const parts = {};
    for (const [key, sev] of Object.entries(hz)) {
      const c = COEF[key];
      const r = mult * sev * (c.base * lenKm + c.steep * (c.up * upKm + c.down * downKm) + c.curve * nCurves + c.hairpin * nHairpins + c.high * highKm + c.junction * jScore);
      parts[key] = r;
      risk += r;
    }
    chunks.push({
      d0, d1, lenKm, steepKm: upKm + downKm, maxGrade, maxElev, nCurves, nHairpins, nJunctions: hj.length, risk, parts, hz, tunnelKm, roadCls,
      eta: etaAt((d0 + d1) / 2), temp: w?.temperature_2m != null ? w.temperature_2m + adj : null,
    });
  }

  // Hava özeti (gerekçeler için)
  const ws = wx.filter(Boolean);
  const wxSummary = ws.length ? {
    tMin: +Math.min(...ws.map((w) => w.temperature_2m ?? 99)).toFixed(1),
    precip48: +Math.max(...ws.map((w) => w.precip48 ?? 0)).toFixed(1),
    snowDepthCm: Math.round(Math.max(...ws.map((w) => w.snow_depth ?? 0)) * 100),
    frost: ws.some((w) => w.dew_point_2m != null && w.temperature_2m <= 0 && w.temperature_2m - w.dew_point_2m <= 1.5),
    snowing: ws.some((w) => (w.snowfall ?? 0) > 0.05),
  } : null;

  const sum = (f) => chunks.reduce((a, c) => a + f(c), 0);
  const totalRisk = sum((c) => c.risk);
  const pStep = Math.max(1, Math.ceil(ep.length / 400)); // istemciye en fazla ~400 profil noktası
  const rampLen = (f) => Math.round(ramps.filter(f).reduce((a, r) => a + r.len, 0));
  return {
    mode, distance, duration,
    coords,
    roadM: Object.fromEntries(Object.keys(ROAD_MULT).map((k) => [k, Math.round((route.classes || []).filter((c) => c[2] === k).reduce((x, c) => x + c[1] - c[0], 0))])),
    roads: route.roads,
    // isimli yollar, uzunluğa göre (arayüzdeki karar cümlesi için: "Dikmen Caddesi üzerinden")
    roadNames: (() => {
      const len = new Map();
      for (const [a0, a1, , name] of route.classes || []) if (name) len.set(name, (len.get(name) || 0) + a1 - a0);
      return [...len].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([n, m]) => [n, Math.round(m)]);
    })(),
    structures,
    missingWx: scenario === 'live' ? missingWx / Math.max(1, wp.length) : 0,
    wxSummary,
    terrain: {
      steepPct: P.steep, verySteepPct: P.verySteep,
      steepKm: +sum((c) => c.steepKm).toFixed(1),
      maxGrade: +Math.max(0, ...chunks.map((c) => c.maxGrade)).toFixed(1),
      maxElev: Math.round(Math.max(...E)),
      highKm: Math.round((ep.filter((_, i) => E[i] >= 1200).length * step) / 1000),
      curves: curves.filter((c) => !c.hairpin).length,
      hairpins: curves.filter((c) => c.hairpin).length,
      tunnels: bigTunnels,
      rampUpM: rampLen((r) => r.dir === 'yokuş'), rampDownM: rampLen((r) => r.dir === 'iniş'),
      rampVeryM: Math.round(ramps.reduce((a, r) => a + (r.veryLen ?? (r.very ? r.len : 0)), 0)),
      hillJunctions: hillJunctions.length, hillTurns: hillJunctions.filter((h) => h.turn).length,
      hillSignals: hillJunctions.filter((h) => h.signal || h.stop).length,
      graphCover: G ? +Math.min(1, G.cover.reduce((a, [x, y]) => a + y - x, 0) / Math.max(1, distance)).toFixed(2) : 0,
      roadKm: Object.fromEntries(Object.keys(ROAD_MULT).map((k) => [k, Math.round((route.classes || []).filter((c) => c[2] === k).reduce((a, c) => a + c[1] - c[0], 0) / 1000)])),
      elevProfile: ep.filter((_, i) => i % pStep === 0 || i === ep.length - 1).map((p) => [Math.round(p.d), Math.round(E[Math.round(p.d / step)] ?? E[E.length - 1])]),
    },
    totalRisk: Math.round(totalRisk * (mode === 'sehir' ? 10 : 1)) / (mode === 'sehir' ? 10 : 1),
    hazardTotals: Object.fromEntries(Object.keys(COEF).map((key) => [key, Math.round(sum((c) => c.parts[key] || 0))])),
    chunks: chunks.map((c) => ({
      d0: c.d0, d1: c.d1, risk: +c.risk.toFixed(2), density: +(c.risk / c.lenKm).toFixed(2),
      maxElev: Math.round(c.maxElev), maxGrade: +c.maxGrade.toFixed(1), curves: c.nCurves, hairpins: c.nHairpins, junctions: c.nJunctions, road: c.roadCls,
      hz: Object.fromEntries(Object.entries(c.hz).map(([key, v]) => [key, +v.toFixed(2)])), eta: c.eta, temp: c.temp != null ? +c.temp.toFixed(1) : null,
    })),
    curvePoints: curves.map((c) => ({ c: c.c, hairpin: c.hairpin, deg: c.deg })),
    ramps,
    hillJunctions,
    worst: [...chunks].sort((a, b) => b.risk - a.risk).slice(0, 3).filter((c) => c.risk > (mode === 'sehir' ? 0.3 : 0.5)),
  };
}

const HZ_TR = { snow: 'kar', ice: 'buzlanma', rain: 'sağanak', hail: 'dolu', wind: 'kuvvetli rüzgâr', fog: 'sis' };

/** İnsan tarafından okunabilir gerekçeler */
export function explain(a, fastest) {
  const out = [];
  const t = a.terrain;
  const city = a.mode === 'sehir';
  if (fastest && a !== fastest) {
    const dm = Math.round((a.duration - fastest.duration) / 60);
    const dk = (a.distance - fastest.distance) / 1000;
    out.push(dm > (city ? 0 : 2) ? `En hızlı rotadan ${dm} dk / ${city ? dk.toFixed(1).replace('.', ',') : Math.round(dk)} km daha uzun` : `En hızlı rotayla neredeyse aynı süre`);
    const dr = fastest.totalRisk - a.totalRisk;
    if (dr > 0 && fastest.totalRisk > 0) out.push(`En hızlı rotaya göre %${Math.round((dr / fastest.totalRisk) * 100)} daha düşük risk`);
  }
  const s = a.wxSummary;
  if (s && s.tMin <= 2) {
    const bits = [`${s.tMin.toLocaleString('tr-TR')} °C`];
    if (s.snowing) bits.push('kar yağışı');
    if (s.precip48 >= 0.5) bits.push(`son 48 saatte ${s.precip48.toLocaleString('tr-TR')} mm yağış`);
    if (s.snowDepthCm) bits.push(`${s.snowDepthCm} cm kar örtüsü`);
    if (s.frost) bits.push('kırağı koşulu (çiy noktası ≈ sıcaklık)');
    const lvl = s.tMin <= 0 && (s.precip48 >= 0.5 || s.snowDepthCm) ? 'Yüksek gizli buz riski' : s.tMin <= 0 && s.frost ? 'Kırağı/buz riski' : s.tMin <= 0 ? 'Kuru soğuk: düşük ama sıfır olmayan buz riski' : s.precip48 >= 0.5 || s.snowDepthCm ? 'Islak zemin, donma sınırında sıcaklık' : 'Donma sınırına yakın sıcaklık (zemin kuru)';
    out.push(`${lvl}: ${bits.join(', ')}`);
  }
  if (city) {
    out.push(`Dik kesim (≥%${t.steepPct}): ${t.rampUpM} m yokuş, ${t.rampDownM} m iniş${t.rampVeryM ? `; bunun ${t.rampVeryM} m'si ≥%${t.verySteepPct}` : ''}`);
    const rm = Object.fromEntries(Object.entries(a.roadM || {}).filter(([, v]) => v >= 50));
    if (rm.sokak || rm.bulvar || rm.cadde) out.push(`Yol tipi: ${[rm.bulvar && `${(rm.bulvar / 1000).toFixed(1).replace('.', ',')} km bulvar`, rm.cadde && `${(rm.cadde / 1000).toFixed(1).replace('.', ',')} km cadde`, rm.sokak && `${(rm.sokak / 1000).toFixed(1).replace('.', ',')} km sokak (tuzlama/küreme önceliği düşük)`].filter(Boolean).join(', ')}`);
    out.push(t.hillJunctions ? `${t.hillJunctions} kavşak dik eğimde (≥%${HILL_JUNCTION_PCT})${t.hillSignals ? `, ${t.hillSignals}'inde ışık/dur` : ''}${t.hillTurns ? `, ${t.hillTurns}'inde dönüş var` : ''} — yokuşta durup kalkma` : `Dik eğimde kavşak yok`);
    const top = [...a.hillJunctions].sort((x, y) => junctionScore(y) - junctionScore(x)).slice(0, 3);
    for (const h of top) out.push(`⚠ ${h.name || 'İsimsiz yol'} ${fmtKm(h.d)}. km: %${Math.abs(h.grade).toFixed(0)} ${h.grade > 0 ? 'yokuşta' : 'inişte'} ${h.signal ? 'trafik ışığı' : h.stop ? 'dur levhası' : 'kavşak'}${h.turn ? ' (dönüş)' : ''}`);
    const ramp = [...a.ramps].sort((x, y) => y.max * y.len - x.max * x.len)[0];
    if (ramp) out.push(`⚠ ${ramp.name || 'İsimsiz yol'} ${fmtKm(ramp.d0)}. km: ${ramp.len} m boyunca %${ramp.max.toFixed(0)}'${numDative(ramp.max.toFixed(0))} varan ${ramp.dir === 'iniş' ? 'dik iniş (buzda fren mesafesi)' : 'dik yokuş (kalkış/tutunma)'}`);
    if (a.missingWx > 0.5) out.push('Kalkış zamanı tahmin penceresi dışında: hava riski hesaplanamadı');
    return out;
  }
  out.push(`${t.steepKm} km dik (≥%${STEEP_PCT}) kesim, en dik ~%${Math.round(t.maxGrade)}`);
  out.push(`${t.curves} keskin viraj${t.hairpins ? `, ${t.hairpins} firkete` : ''}`);
  out.push(`En yüksek nokta ${t.maxElev} m${t.highKm ? `, ${t.highKm} km 1200 m üstünde` : ''}`);
  const rk = t.roadKm || {};
  const other = (rk['diğer'] || 0) + (rk.bulvar || 0) + (rk.cadde || 0) + (rk.sokak || 0);
  out.push(`Yol tipi: ${[rk.otoyol && `${rk.otoyol} km otoyol`, rk.devlet && `${rk.devlet} km devlet yolu`, rk.il && `${rk.il} km il yolu`, other && `${other} km şehir içi/diğer`].filter(Boolean).join(', ')}`);
  if (t.tunnels) out.push(`${t.tunnels} tünel tespit edildi (tünel içi hava etkisinden muaf sayıldı)`);
  if (a.missingWx > 0.5) out.push('Kalkış zamanı tahmin penceresi dışında: hava riski hesaplanamadı');
  for (const w of a.worst) {
    const hzs = Object.keys(w.hz).filter((key) => w.parts[key] > 0.2).map((key) => HZ_TR[key]);
    if (!hzs.length) continue;
    const time = new Date(w.eta).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' });
    const feats = [w.maxGrade >= STEEP_PCT && `%${w.maxGrade.toFixed(0)} eğim`, w.nHairpins && `${w.nHairpins} firkete`, w.nCurves && `${w.nCurves} viraj`].filter(Boolean).join(', ');
    out.push(`⚠ ${Math.round(w.d0 / 1000)}. km (~${time}, ${Math.round(w.maxElev)} m): ${hzs.join(' + ')}${feats ? ` + ${feats}` : ''}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Yol durumu kartı (ana ekran): tek nokta için anlık + önümüzdeki saatler + son 48 saat.
// Aynı tahmin önbelleğini (forecasts, 0,1° ızgara) kullanır; rota hesabı ek istek yapmaz.

/** Tehlike şiddetlerinden 3 seviyeli yol durumu: normal | dikkat | tehlikeli */
export function hazardLevel(hz = {}) {
  const v = (k) => hz[k] || 0;
  if (v('ice') >= 1.5 || v('snow') >= 1 || v('rain') >= 2 || v('hail') >= 2 || v('fog') >= 1.2 || v('wind') >= 1.5) return 'tehlikeli';
  if (Object.values(hz).some((s) => s >= 0.4)) return 'dikkat';
  return 'normal';
}
const LEVEL_RANK = { normal: 0, dikkat: 1, tehlikeli: 2 };

/** Baskın tehlikeden kısa Türkçe başlık */
function hazardTitle(hz, w) {
  const v = (k) => hz[k] || 0;
  if (v('snow') >= 0.05) return (w.wind_gusts_10m ?? 0) >= 50 ? 'Tipi: kar ve kuvvetli rüzgâr' : v('snow') >= 1 ? 'Kar yağıyor, yollar kaygan' : 'Hafif kar yağışı';
  if (v('ice') >= 2.5) return 'Dondurucu yağmur: yollar buz tutuyor';
  if (v('ice') >= 2) return 'Gizli buz riski yüksek';
  if (v('ice') >= 1.5) return 'Islak zemin donuyor: buzlanma riski';
  if (v('hail') >= 0.6) return 'Gök gürültülü fırtına / dolu';
  if (v('rain') >= 1) return 'Sağanak: yollar kaygan, görüş düşük';
  if (v('fog') >= 0.5) return 'Sis: görüş mesafesi düşük';
  if (v('wind') >= 0.7) return 'Kuvvetli rüzgâr';
  if (v('ice') >= 1.2) return 'Kırağı: köprü ve gölgede buz';
  if (v('ice') >= 0.7) return 'Islak zemin, gece donabilir';
  if (v('ice') >= 0.5) return 'Dondurucu soğuk: gölgede buz olabilir';
  if (v('rain') > 0) return 'Hafif yağmur, yollar ıslak';
  return 'Yollar kuru';
}
const ADVICE = { normal: 'Normal sürüş', dikkat: 'Dikkatli sür, yokuşlarda yavaş', tehlikeli: 'Dik yokuş ve inişlerden kaçın' };

/**
 * point: [lon, lat]. scenario: SCENARIOS anahtarı ya da 'live'.
 * Döner: { temp, level, title, advice, facts[], hours[{t, temp, code, level, snow, precip}], code, isDay, scenario }
 */
export async function roadConditions(point, { now = Date.now(), scenario = 'live' } = {}) {
  if (scenario !== 'live' && SCENARIOS[scenario]) {
    const w = SCENARIOS[scenario];
    const hz = hazards(w);
    const level = hazardLevel(hz);
    const facts = [];
    if (w.snow_depth) facts.push(`Yerde ${Math.round(w.snow_depth * 100)} cm kar`);
    if (w.precip48) facts.push(`Son 48 saatte ${String(w.precip48).replace('.', ',')} mm yağış`);
    return { temp: w.temperature_2m, level, title: hazardTitle(hz, w), advice: ADVICE[level], facts, hours: [], code: w.weather_code, isDay: true, hz, scenario, scenarioLabel: w.label };
  }
  const [f] = await forecasts([point]);
  const h = f?.hourly;
  const kk = h ? h.time.indexOf(hourKey(now)) : -1;
  if (kk < 0) throw new Error('Bu konum için hava tahmini alınamadı');
  const w = wxAt(h, kk);
  const hz = hazards(w);
  // Önümüzdeki 3 saatin en kötüsü durumu belirler (eve dönüş yolculuğu)
  let level = hazardLevel(hz), worstHz = hz, worstW = w;
  const hours = [];
  for (let j = kk; j <= kk + 6 && j < h.time.length; j++) {
    const wj = wxAt(h, j), hj = hazards(wj), lj = hazardLevel(hj);
    if (j > kk && j <= kk + 3 && LEVEL_RANK[lj] > LEVEL_RANK[level]) { level = lj; worstHz = hj; worstW = wj; }
    hours.push({ t: Date.parse(h.time[j] + 'Z'), temp: wj.temperature_2m, code: wj.weather_code, level: lj, snow: wj.snowfall ?? 0, precip: wj.precipitation ?? 0 });
  }
  const local = (ms) => Number(new Date(ms).toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/Istanbul' })) % 24;
  const dayIdx = (ms) => Math.floor((ms + 3 * 3600_000) / 86400_000);
  const facts = [];
  // Son 36 saatte en son kar yağışı
  let lastSnow = -1, snowSum = 0, rain24 = 0;
  for (let j = Math.max(0, kk - 36); j < kk; j++) if ((h.snowfall?.[j] ?? 0) >= 0.1) { lastSnow = j; snowSum += h.snowfall[j]; }
  for (let j = Math.max(0, kk - 24); j < kk; j++) rain24 += h.rain?.[j] ?? 0;
  if (lastSnow >= 0) {
    const t = Date.parse(h.time[lastSnow] + 'Z'), hr = local(t);
    const night = hr >= 19 || hr < 7;
    const ago = kk - lastSnow;
    facts.push(ago <= 2 ? 'Az önce kar yağdı' : dayIdx(t) === dayIdx(now) ? (night ? 'Bu gece kar yağdı' : 'Bugün kar yağdı') : night ? 'Dün gece kar yağdı' : 'Dün kar yağdı');
  } else if (rain24 >= 1) facts.push(`Son 24 saatte ${rain24.toFixed(0)} mm yağmur`);
  const depth = Math.round((w.snow_depth ?? 0) * 100);
  if (depth >= 1) facts.push(`Yerde ${depth} cm kar`);
  // Önümüzdeki saatlerde değişim
  const nextSnow = hours.slice(1).find((x) => x.snow >= 0.1);
  if (nextSnow && !(w.snowfall > 0.05)) facts.push(`${String(local(nextSnow.t)).padStart(2, '0')}:00 civarı kar bekleniyor`);
  else if (w.temperature_2m > 0) {
    const freeze = hours.slice(1).find((x) => x.temp <= 0);
    if (freeze) facts.push(`${String(local(freeze.t)).padStart(2, '0')}:00'${numAblative(local(freeze.t))} sonra donma riski`);
    else {
      const cold = hours.slice(1).find((x) => x.temp <= 1);
      if (cold && w.temperature_2m > 1) facts.push(`${String(local(cold.t)).padStart(2, '0')}:00'${numAblative(local(cold.t))} sonra 0 °C'ye yaklaşıyor`);
    }
  }
  if (w.dew_point_2m != null && w.temperature_2m <= 0 && w.temperature_2m - w.dew_point_2m <= 1.5) facts.push('Nem yüksek: kırağı oluşabilir');
  const hr = local(now);
  return {
    temp: w.temperature_2m, level, title: hazardTitle(worstHz, worstW), advice: ADVICE[level], facts: facts.slice(0, 3), hours,
    code: w.weather_code, isDay: hr >= 7 && hr < 18, hz, scenario: 'live', elevation: f.elevation,
  };
}

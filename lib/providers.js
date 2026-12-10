// Dış servisler: adres arama (Nominatim), rota (OSRM), yükseklik (yerel DEM karoları, yedek: Open-Meteo)
// ve hava (Open-Meteo). Not: OSRM ve Nominatim'in halka açık sunucuları yalnızca prototip içindir.
// Ürünleşirken kendi GraphHopper/Valhalla sunucumuz ve ticari geocoder kullanılmalı.
// Bu modül hem Node'da (server.js) hem tarayıcıda (web/index.html) çalışır; DEM kaynağı dışarıdan verilir.

const IS_NODE = typeof process !== 'undefined' && !!process.versions?.node;
// Kimlik bilgisi içermeyen, uygulamayı tanıtan genel UA (Nominatim politikası UA ister).
// Tarayıcı UA'yı kendisi gönderir; özel başlık CORS ön-isteğine yol açacağı için orada eklenmez.
const UA = 'havarota-prototype/0.1 (+route-risk research prototype)';
const HEADERS = IS_NODE ? { 'User-Agent': UA } : {};
let demSource = null;
/** Yükseklik kaynağını ayarla (Node: dem-node.js, tarayıcı: dem-web.js) */
export function setDemSource(fn) { demSource = fn; }
const CACHE_MAX = 2000;
const cache = new Map();

// Host başına asgari istek aralığı (ms). Nominatim: en fazla 1 istek/sn (kullanım politikası).
// router.project-osrm.org demo sunucusu da yoğun kullanım istemiyor; 1 istek/sn ile sınırlıyoruz.
// photon.komoot.io: otomatik tamamlama; istemcide 350 ms bekleme + önbellek var, yine de art arda istekleri seyreltiyoruz.
const MIN_GAP = { 'nominatim.openstreetmap.org': 1100, 'router.project-osrm.org': 1000, 'photon.komoot.io': 300 };
const nextSlot = new Map();
async function throttle(host) {
  const gap = MIN_GAP[host];
  if (!gap) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) || 0);
  nextSlot.set(host, at + gap);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export class HttpError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

async function getJSON(url, { ttl = 10 * 60_000 } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const host = new URL(url).host;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await throttle(host);
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(25_000) });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new HttpError(`${host} ${res.status} ${res.statusText} ${body.slice(0, 160)}`.trim(), res.status);
        // 4xx (429 hariç) kalıcıdır: tekrar deneme
        if (res.status >= 400 && res.status < 500 && res.status !== 429) { err.permanent = true; err.body = body; }
        throw err;
      }
      const v = await res.json();
      cache.set(url, { t: Date.now(), v });
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      return v;
    } catch (e) {
      lastErr = e;
      if (e.permanent) break;
      await new Promise((r) => setTimeout(r, (e.status === 429 ? 3000 : 600) * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** Sınırlı eşzamanlılıkla map */
export async function pmap(items, fn, concurrency = 4) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    })
  );
  return out;
}

/**
 * Türkçe katlama: büyük/küçük harf ve aksan farkını yok sayar ("Çiğdem Mahallesi" ~ "cigdem mahallesi").
 * Önbellek anahtarları ve son aramalar/Ev/İş eşleştirmesi için. Aynı kopya public/index.html içinde de var.
 */
export function fold(s) {
  return String(s ?? '').toLocaleLowerCase('tr').replace(/[ıöüşğçâîû]/g, (c) => FOLD_MAP[c]).replace(/\s+/g, ' ').trim();
}
const FOLD_MAP = { 'ı': 'i', 'ö': 'o', 'ü': 'u', 'ş': 's', 'ğ': 'g', 'ç': 'c', 'â': 'a', 'î': 'i', 'û': 'u' };

// Türkiye (+ çok az komşu) kutusu: minLon,minLat,maxLon,maxLat
const TR_BBOX = '25.6,35.8,44.9,42.2';
const PHOTON = 'https://photon.komoot.io/api/';
const SUGGEST_MAX = 60;
const suggestCache = new Map(); // küçük LRU: katlanmış sorgu + yakınlık -> sonuç dizisi

/** Photon özelliğinden görünen ad, alt satır ve tür */
function photonPlace(f) {
  const p = f.properties || {};
  const street = p.street ? `${p.street}${p.housenumber ? ' ' + p.housenumber : ''}` : '';
  const label = p.name || street || p.district || p.city || p.county || p.state || '';
  const parts = [];
  for (const x of [p.name ? street : '', p.locality, p.district, p.city || p.county, p.state]) {
    if (x && x !== label && !parts.some((y) => fold(y) === fold(x))) parts.push(x);
  }
  const [lon, lat] = f.geometry?.coordinates || [];
  return { label, sub: parts.join(', '), c: [Number(lon), Number(lat)], kind: p.osm_value || p.type || '', osm: p.osm_type && p.osm_id ? `${p.osm_type}${p.osm_id}` : '' };
}

/**
 * Yazarken öneri (Photon, OSM tabanlı; eksik/yanlış kelimeye toleranslı). near=[lon,lat] yakın sonuçları öne alır.
 * Döner: [{ label, sub, c: [lon, lat], kind, osm }]. signal: AbortSignal (eski istekleri iptal için).
 */
export async function suggest(q, { near, signal, limit = 6 } = {}) {
  const text = String(q ?? '').trim();
  if (fold(text).length < 3) return [];
  const key = `${fold(text)}|${near ? near.map((v) => v.toFixed(1)).join(',') : ''}|${limit}`;
  const hit = suggestCache.get(key);
  if (hit) { suggestCache.delete(key); suggestCache.set(key, hit); return hit; }
  let url = `${PHOTON}?q=${encodeURIComponent(text)}&limit=${limit}&lang=default&bbox=${TR_BBOX}`;
  if (near) url += `&lat=${near[1].toFixed(4)}&lon=${near[0].toFixed(4)}&location_bias_scale=0.3`;
  await throttle('photon.komoot.io');
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const timeout = AbortSignal.timeout(8000);
  const sig = signal ? (AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal) : timeout;
  const res = await fetch(url, { headers: HEADERS, signal: sig });
  if (!res.ok) throw new HttpError(`photon.komoot.io ${res.status} ${res.statusText}`.trim(), res.status);
  const data = await res.json();
  const seen = new Set();
  const out = [];
  for (const f of data.features || []) {
    const x = photonPlace(f);
    if (!x.label || !Number.isFinite(x.c[0]) || !Number.isFinite(x.c[1])) continue;
    const k = fold(x.label + '|' + x.sub);
    if (seen.has(k)) continue; // aynı yerin düğüm + alan kopyaları
    seen.add(k);
    out.push(x);
  }
  suggestCache.set(key, out);
  if (suggestCache.size > SUGGEST_MAX) suggestCache.delete(suggestCache.keys().next().value);
  return out;
}

// Nominatim tüm kelimelerin eşleşmesini ister; bu genel kelimeler çoğu zaman OSM adında yoktur
const GENERIC = new Set(['koyu', 'koy', 'mahallesi', 'mah', 'mh', 'mevkii', 'mevki', 'ankara']);
const words = (q) => q.split(/[\s,]+/).filter(Boolean);
const stripGeneric = (q) => words(q).filter((w) => !GENERIC.has(fold(w).replace(/\.$/, ''))).join(' ');

/**
 * Adres arama. near=[lon,lat] verilirse ±0,35° kutuda sonuçlar öne alınır (sınırlamadan; ör. "Dikmen" → Ankara).
 * "39.91,32.85" veya "Bulunduğum yer (39.91, 32.85)" gibi koordinat girdileri doğrudan kabul edilir
 * (öneri listesinden seçilen yerler bu biçimde gelir; ikinci bir arama yapılmaz).
 * Bulunamazsa: Photon (kelime toleranslı) → genel kelimeler ("Köyü", "Mahallesi", "Ankara"…) atılarak yeniden Nominatim.
 */
export async function geocode(q, { near } = {}) {
  const m = q.trim().match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\)?\s*$/) || q.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (m) {
    const lat = Number(m[1]), lon = Number(m[2]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new HttpError(`Geçersiz koordinat: ${q}`, 400);
    const label = q.replace(/\(?\s*-?\d{1,2}\.\d+\s*,\s*-?\d{1,3}\.\d+\)?\s*$/, '').trim() || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    return { name: label, short: label, c: [lon, lat] }; // "lat,lon"
  }
  const text = q.trim();
  const r = await nominatim(text, near, true);
  if (r) return r;
  // Photon: "çankaya kötü belediyesi" gibi fazla/yanlış kelimeli girdilerde de en iyi eşleşmeyi bulur
  try {
    const [p] = await suggest(text, { near }); // arayüzdeki öneriyle aynı önbellek anahtarı
    if (p) return { name: [p.label, p.sub].filter(Boolean).join(', '), short: p.label, c: p.c };
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.warn('Photon araması başarısız:', e?.message || e);
  }
  const stripped = stripGeneric(text);
  if (stripped && words(stripped).length < words(text).length) {
    const r2 = await nominatim(stripped, near, false);
    if (r2) return r2;
  }
  throw new HttpError(`Adres bulunamadı: ${q}`, 404);
}

async function nominatim(text, near, global) {
  let base = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=tr&q=${encodeURIComponent(text)}`;
  if (near) base += `&viewbox=${(near[0] - 0.35).toFixed(3)},${(near[1] + 0.35).toFixed(3)},${(near[0] + 0.35).toFixed(3)},${(near[1] - 0.35).toFixed(3)}`;
  // Önce Türkiye içinde ara, bulunamazsa (global=true ise) genel ara
  let r = await getJSON(base + '&countrycodes=tr', { ttl: 24 * 3600_000 });
  if (!r.length && global) r = await getJSON(base, { ttl: 24 * 3600_000 });
  if (!r.length) return null;
  // "Düzce", "Gümüşhane" gibi aramalarda ilk sonuç çoğu zaman il sınırı (boundary) olur ve
  // koordinatı ilin geometrik merkezidir (dağda bir nokta). Yerleşim (place) sonucu varsa onu seç.
  const PLACE = ['city', 'town', 'village', 'suburb', 'municipality', 'hamlet', 'neighbourhood', 'quarter'];
  const wide = (x) => ['province', 'state', 'region', 'country', 'county'].includes(x.addresstype);
  const pick = wide(r[0]) ? r.find((x) => PLACE.includes(x.addresstype)) || r[0] : r[0];
  return { name: pick.display_name, short: pick.name || text, c: [Number(pick.lon), Number(pick.lat)] };
}

/** Türkiye yol numaralandırmasından sınıf: O-4 otoyol, D100 devlet yolu, 33-53 il yolu; şehirde ada göre bulvar/cadde/sokak */
export function roadClass(ref = '', name = '') {
  const r = (ref || '').split(';')[0].trim().toUpperCase();
  if (/^O-?\s?\d/.test(r) || /otoyolu?\b/i.test(name)) return 'otoyol';
  if (/^D-?\s?\d/.test(r)) return 'devlet';
  if (/^\d{2}-\d{2}/.test(r)) return 'il';
  // Şehir içi: belediyeler önce bulvar/ana caddeleri tuzlar ve kürer, sokaklar çoğu zaman sona kalır
  if (/bulvar/i.test(name)) return 'bulvar';
  if (/cadde|yolu\b/i.test(name)) return 'cadde';
  if (/soka[kğ]/i.test(name)) return 'sokak';
  return 'diğer';
}

/** OSRM rota(ları). points: [[lon,lat],...] */
export async function osrmRoute(points, { alternatives = false } = {}) {
  const coords = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(';');
  const url =
    `https://router.project-osrm.org/route/v1/driving/${coords}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 3 : 'false'}`;
  let r;
  try {
    r = await getJSON(url);
  } catch (e) {
    if (e.permanent) { // OSRM 400 = NoRoute/NoSegment vb.
      let code = '';
      try { code = JSON.parse(e.body).code; } catch {}
      throw new HttpError(`Rota bulunamadı (${code || e.status})`, 422);
    }
    throw e;
  }
  if (r.code !== 'Ok') throw new HttpError(`Rota bulunamadı (${r.code})`, 422);
  return r.routes.map((rt) => ({
    distance: rt.distance,
    duration: rt.duration,
    coords: rt.geometry.coordinates,
    snap: (r.waypoints || []).map((w) => w.distance),
    // yol sınıfı aralıkları [d0, d1, sınıf, ad]: KGM kış bakım önceliği otoyol > devlet > il yolu
    classes: (() => {
      const out = [];
      let d = 0;
      for (const l of rt.legs) for (const st of l.steps) {
        out.push([d, d + st.distance, roadClass(st.ref, st.name), st.name || (st.ref || '').split(';')[0] || '']);
        d += st.distance;
      }
      return out;
    })(),
    maneuvers: rt.legs.flatMap((l) => l.steps.map((s) => ({ c: s.maneuver.location, type: s.maneuver.type, modifier: s.maneuver.modifier, name: s.name }))),
    // tüm kavşaklar (ışık/kavşakta durup kalkma noktası adayları); manevra olanlar ayrıca işaretli
    intersections: rt.legs.flatMap((l) => l.steps.flatMap((s) => s.intersections.map((it, k) => ({
      c: it.location, name: s.name || s.ref || '', turn: k === 0 && !['depart', 'arrive', 'new name', 'continue'].includes(s.maneuver.type) && !/straight/.test(s.maneuver.modifier || ''),
      n: (it.bearings || []).length,
    })))),
    // en uzun adımlara göre sıralı başlıca yollar (ör. O-4, D100)
    roads: (() => {
      const len = new Map();
      for (const l of rt.legs) for (const s of l.steps) {
        const k = s.ref ? s.ref.split(';')[0].trim() : s.name;
        if (k) len.set(k, (len.get(k) || 0) + s.distance);
      }
      return [...len].filter(([, d]) => d > 3000).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
    })(),
  }));
}

/** Yükseklikler (m). Önce yerel DEM karoları; olmazsa Open-Meteo (koordinat başına kota harcar). */
export async function elevations(points) {
  try {
    if (demSource) return await demSource(points);
  } catch (e) {
    console.warn('DEM karoları alınamadı, Open-Meteo yüksekliğe düşülüyor:', e.message);
  }
  const batches = [];
  for (let i = 0; i < points.length; i += 100) batches.push(points.slice(i, i + 100));
  const res = await pmap(
    batches,
    (b) =>
      getJSON(
        `https://api.open-meteo.com/v1/elevation?latitude=${b.map((p) => p[1].toFixed(5)).join(',')}` +
          `&longitude=${b.map((p) => p[0].toFixed(5)).join(',')}`,
        { ttl: 30 * 24 * 3600_000 }
      ),
    1
  );
  return res.flatMap((r) => r.elevation);
}

// <= 10 değişken: Open-Meteo konum başına 1 kota birimi sayar
const HOURLY = 'temperature_2m,precipitation,rain,snowfall,weather_code,wind_gusts_10m,visibility,dew_point_2m,snow_depth';
const GRID = 0.1; // ~10 km: model çözünürlüğü (ICON/ECMWF 7-11 km) zaten bu düzeyde
const FC_TTL = 30 * 60_000;
const fcCache = new Map(); // "lat,lon" -> {t, p: Promise<{elevation, hourly}>}

/**
 * Open-Meteo saatlik tahmin, çok noktalı. Noktalar 0,1° ızgaraya oturtulur ve rotalar arasında
 * paylaşılır (Open-Meteo konum başına 1 kota birimi sayar: 600/dk, 10.000/gün ücretsiz).
 * Her nokta için { elevation (tahminin ölçeklendiği yükseklik), hourly:{time[],...} } döner.
 */
export async function forecasts(points) {
  const keyOf = (p) => `${(Math.round(p[1] / GRID) * GRID).toFixed(2)},${(Math.round(p[0] / GRID) * GRID).toFixed(2)}`;
  const keys = points.map(keyOf);
  const now = Date.now();
  if (fcCache.size > 5000) for (const [k, v] of fcCache) if (now - v.t >= FC_TTL) fcCache.delete(k);
  const missing = [...new Set(keys)].filter((k) => !(fcCache.get(k) && now - fcCache.get(k).t < FC_TTL));
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    const req = getJSON(
      `https://api.open-meteo.com/v1/forecast?latitude=${batch.map((k) => k.split(',')[0]).join(',')}` +
        `&longitude=${batch.map((k) => k.split(',')[1]).join(',')}` +
        `&hourly=${HOURLY}&timezone=GMT&past_days=2&forecast_days=7`,
      { ttl: FC_TTL }
    ).then((r) => (Array.isArray(r) ? r : [r]));
    batch.forEach((k, j) => {
      const p = req.then((arr) => ({ elevation: arr[j].elevation, hourly: arr[j].hourly }));
      p.catch(() => fcCache.delete(k));
      fcCache.set(k, { t: now, p });
    });
  }
  return Promise.all(keys.map((k) => fcCache.get(k).p));
}

// Geometri yardımcıları: mesafe, yeniden örnekleme, yön (heading)
const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function haversine([lon1, lat1], [lon2, lat2]) {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function bearing([lon1, lat1], [lon2, lat2]) {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x =
    Math.cos(rad(lat1)) * Math.sin(rad(lat2)) -
    Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

export function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Kümülatif mesafeler (metre) */
export function cumulative(coords) {
  const out = [0];
  for (let i = 1; i < coords.length; i++) out.push(out[i - 1] + haversine(coords[i - 1], coords[i]));
  return out;
}

/** Çizgiyi sabit adımla yeniden örnekler. Dönen: [{c:[lon,lat], d:metre}] */
export function resample(coords, step) {
  const cum = cumulative(coords);
  const total = cum[cum.length - 1];
  const out = [];
  let j = 0;
  for (let d = 0; d <= total; d += step) {
    while (j < cum.length - 2 && cum[j + 1] < d) j++;
    const seg = cum[j + 1] - cum[j] || 1;
    const t = Math.min(1, Math.max(0, (d - cum[j]) / seg));
    const [a, b] = [coords[j], coords[j + 1]];
    out.push({ c: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], d });
  }
  if (out.length && out[out.length - 1].d < total) out.push({ c: coords[coords.length - 1], d: total });
  return out;
}

/** Bir noktayı verilen yön ve mesafede kaydırır */
export function offset([lon, lat], brng, dist) {
  const d = dist / R;
  const b = rad(brng);
  const la1 = rad(lat);
  const lo1 = rad(lon);
  const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(b));
  const lo2 =
    lo1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
  return [deg(lo2), deg(la2)];
}

/** Douglas-Peucker sadeleştirme (yaklaşık metre toleransı). Girdi/çıktı: [[lon,lat,...rest]] */
export function simplify(coords, tolM = 15) {
  if (coords.length < 3) return coords.slice();
  const k = 111_320;
  const cos = Math.cos(rad(coords[0][1]));
  const xy = coords.map((c) => [c[0] * k * cos, c[1] * k]);
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], [bx, by] = xy[b];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / L2));
      const ex = ax + t * dx - xy[i][0], ey = ay + t * dy - xy[i][1];
      const d = ex * ex + ey * ey;
      if (d > best) { best = d; bi = i; }
    }
    if (bi > 0 && best > tolM * tolM) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return coords.filter((_, i) => keep[i]);
}

/**
 * İki çizginin örtüşme oranı: a'nın (step m'de örneklenmiş) noktalarının kaçta kaçı b'ye tol m'den yakın.
 * Basit ızgara indeksi ile O(n).
 */
export function overlapRatio(a, b, step = 200, tol = 120) {
  const pa = resample(a, step), pb = resample(b, step / 2);
  const cell = 0.002; // ~200 m
  const grid = new Map();
  for (const p of pb) {
    const key = `${Math.floor(p.c[0] / cell)},${Math.floor(p.c[1] / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(p.c);
  }
  let hit = 0;
  for (const p of pa) {
    const gx = Math.floor(p.c[0] / cell), gy = Math.floor(p.c[1] / cell);
    let ok = false;
    for (let dx = -1; dx <= 1 && !ok; dx++) for (let dy = -1; dy <= 1 && !ok; dy++) {
      for (const q of grid.get(`${gx + dx},${gy + dy}`) || []) if (haversine(p.c, q) < tol) { ok = true; break; }
    }
    if (ok) hit++;
  }
  return pa.length ? hit / pa.length : 0;
}

/**
 * Aynı yolun iki kez (gidip geri) kullanıldığı toplam uzunluk (m). Via noktası çıkmaz
 * bir yola düştüğünde OSRM "git-dön" kolu üretir; bu tür adayları elemek için.
 */
export function doubledLength(coords, step = 50, tol = 20, minGap = 600) {
  const pts = resample(coords, step);
  const cell = 0.0005; // ~50 m
  const grid = new Map();
  pts.forEach((p, i) => {
    const key = `${Math.floor(p.c[0] / cell)},${Math.floor(p.c[1] / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(i);
  });
  let dbl = 0;
  for (const p of pts) {
    const gx = Math.floor(p.c[0] / cell), gy = Math.floor(p.c[1] / cell);
    let found = false;
    for (let dx = -1; dx <= 1 && !found; dx++) for (let dy = -1; dy <= 1 && !found; dy++) {
      for (const j of grid.get(`${gx + dx},${gy + dy}`) || []) {
        if (Math.abs(pts[j].d - p.d) > minGap && haversine(p.c, pts[j].c) < tol) { found = true; break; }
      }
    }
    if (found) dbl += step;
  }
  return dbl / 2; // her iki geçiş de sayıldı
}

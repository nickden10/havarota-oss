// Yol yükseklik profili temizleme.
// DEM (SRTM kökenli, ~30 m) yolun değil arazinin yüksekliğidir: tünelde dağın tepesini,
// viyadükte vadinin dibini, yarma/dolguda şevi okur. Bu da otoyolda %20-60 "sahte" eğim ve
// tünel üstünde sahte yüksek rakım (ör. Bolu Dağı tüneli ~1060 m) üretir; kar senaryosunda
// tünelli modern yol yanlışlıkla en riskli rota olur. OSRM public sunucusu tünel/köprü
// etiketini vermediği için yapıyı geometri + profil sezgisiyle buluyoruz:
//   1) 5 noktalı kayan medyan (kısa sıçramaları siler)
//   2) içinde |eğim| > %12 olan bölümler için, iki uçtaki "çapa" noktaları arasında
//      - düz hat eğimi <= %8,  - güzergâh kıvrımlılığı (yol/kuş uçuşu) <= 1.3,
//      - uzunluk <= 20 km (Zigana tüneli 14,5 km + yaklaşım yolları)
//   koşulunu sağlayan en kısa aralık aranır; bulunursa profil doğrusal enterpole edilir
//   (tünel/viyadük kabulü). Gerçek dağ yolları kıvrımlı olduğu için bu kontrolden geçmez.
//      - aralık noktalarının >= %8'i 'imkânsız' (>%12) eğimli (düzgün tepe aşımlarını eler),
//   3) Son olarak eğim %14 ile sınırlanır (alt/üst zarf); vadi yollarında DEM şev okur.
// Ürünleşmede bunun yerine OSM tunnel=* / bridge=* etiketleri kullanılmalı.
import { haversine } from './geo.js';

const SUSPECT_PCT = 12;
const MAX_LINE_PCT = 8;
const MAX_SINUOSITY = 1.2;
const MAX_VIADUCT_M = 5000; // en uzun köprü/viyadükler (1915 Çanakkale 4,6 km)
const MIN_SUSPECT_FRAC = 0.08; // aralıktaki >%12 eğimli nokta oranı alt sınırı
const MIN_EXCESS_M = 12; // iç profil uçların en az bu kadar üstüne/altına taşmalı
const MAX_SPAN_M = 20_000; // Zigana 14,5 km + yaklaşım
const MAX_ROAD_PCT = 14; // temizleme sonrası kalan sıçramalar bu eğimle sınırlanır

function median5(a) {
  return a.map((_, i) => {
    const w = a.slice(Math.max(0, i - 2), i + 3).sort((x, y) => x - y);
    return w[w.length >> 1];
  });
}

/**
 * pts: [{c:[lon,lat], d}], eşit adımlı; raw: yükseklikler (m)
 * Şehir modunda gerçek sokak eğimleri %12'yi aşabildiği için suspectPct/maxRoadPct yükseltilir.
 * Dönen: { E: temizlenmiş yükseklikler, structures: [{d0,d1,kind:'tünel'|'viyadük', maxDev}] }
 */
export function cleanProfile(pts, raw, step, { suspectPct = SUSPECT_PCT, maxRoadPct = MAX_ROAD_PCT } = {}) {
  const n = raw.length;
  const E = median5(raw);
  if (n < 5) return { E, structures: [] };
  const grade = (i) => {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    return b > a ? ((E[b] - E[a]) / (pts[b].d - pts[a].d)) * 100 : 0;
  };
  const maxW = Math.ceil(MAX_SPAN_M / step);
  // Şüpheli (>%12) noktaların önek toplamı: aday aralıkta yoğunluk şartı için (düzleştirmeden önceki profil)
  const sus = new Int32Array(n + 1);
  for (let k = 0; k < n; k++) sus[k + 1] = sus[k] + (k > 0 && k < n - 1 && Math.abs(grade(k)) > suspectPct ? 1 : 0);
  const structures = [];
  let i = 1, minA = 0, prev = null;
  while (i < n - 1) {
    if (Math.abs(grade(i)) <= suspectPct) { i++; continue; }
    // şüpheli küme: aralarında <=3 nokta boşluk olan dik noktalar
    let s = i, e = i;
    for (let k = i + 1; k < n - 1 && k <= e + 3; k++) if (Math.abs(grade(k)) > suspectPct) e = k;
    // Kümeyi kapsayan tüm (a,b) çiftleri içinde taşma/gerekli-taşma oranı en yüksek olanı seç.
    // En kısa aralığı seçmek, ucu DEM sırtına (dağ yamacına) düşürebiliyordu (Zigana).
    let found = null, bestScore = 1;
    for (let a = s - 1; a >= Math.max(minA, s - maxW); a--) {
      if (Math.abs(grade(a)) > MAX_LINE_PCT) continue;
      let hi = -Infinity, lo = Infinity;
      for (let k = a + 1; k <= e; k++) { hi = Math.max(hi, E[k]); lo = Math.min(lo, E[k]); }
      for (let b = e + 1; b < n; b++) {
        if (b > e + 1) { hi = Math.max(hi, E[b - 1]); lo = Math.min(lo, E[b - 1]); }
        const span = pts[b].d - pts[a].d;
        if (span > MAX_SPAN_M) break;
        if (Math.abs(grade(b)) > MAX_LINE_PCT) continue;
        if (Math.abs(E[b] - E[a]) / span > MAX_LINE_PCT / 100) continue;
        // monotonluk ihlali: tünelde iç kısım iki uçtan da yüksek, viyadükte iki uçtan da alçak.
        // Sadece içbükey/dışbükey bir iniş ya da çıkış (gerçek dağ yolu) bu testi geçemez.
        const need = Math.max(MIN_EXCESS_M, span * 0.02); // 2 km'de 40 m, 14 km'de 280 m
        const up = hi - Math.max(E[a], E[b]);
        const down = span <= MAX_VIADUCT_M ? Math.min(E[a], E[b]) - lo : 0;
        const score = Math.max(up, down) / need;
        if (score < bestScore) continue;
        // Tünel üstündeki dağ/viyadük altındaki vadi DEM'de dik yamaç bırakır; yalnız bir-iki gürültü
        // sıçraması olan geniş, düzgün bir tepe (gerçek yol aşımı) bu yoğunluk şartını geçemez.
        if (sus[b] - sus[a + 1] < Math.max(3, MIN_SUSPECT_FRAC * (b - a))) continue;
        if (span / Math.max(1, haversine(pts[a].c, pts[b].c)) > MAX_SINUOSITY) continue;
        bestScore = score; found = [a, b];
      }
    }
    if (!found) { i = e + 1; continue; }
    const [a, b] = found;
    let up = 0, down = 0;
    for (let k = a + 1; k < b; k++) {
      const lin = E[a] + ((E[b] - E[a]) * (pts[k].d - pts[a].d)) / (pts[b].d - pts[a].d);
      const dev = E[k] - lin;
      up = Math.max(up, dev); down = Math.min(down, dev);
      E[k] = lin;
    }
    const rec = { a, b, d0: pts[a].d, d1: pts[b].d, kind: up >= -down ? 'tünel' : 'viyadük', maxDev: Math.round(up >= -down ? up : -down) };
    // Önceki yapıyla örtüşüyorsa birleştir (ör. Zigana: ilk bulunan uç dağ yamacında kalabiliyor)
    if (prev && a <= prev.b && pts[b].d - prev.d0 <= MAX_SPAN_M * 1.3) {
      structures.pop();
      rec.a = Math.min(a, prev.a); rec.d0 = pts[rec.a].d;
      rec.maxDev = Math.max(rec.maxDev, prev.maxDev);
      if (prev.kind === 'tünel') rec.kind = 'tünel';
      for (let k = rec.a + 1; k < b; k++) E[k] = E[rec.a] + ((E[b] - E[rec.a]) * (pts[k].d - pts[rec.a].d)) / (pts[b].d - pts[rec.a].d);
    }
    structures.push(rec);
    prev = rec;
    i = b + 1;
    minA = rec.a; // sonraki arama önceki yapının başına kadar geri gidebilir
  }
  // Eğim sınırlı alt + üst zarf: kalan tekil sıçrama/çukurları MAX_ROAD_PCT eğimine indirger
  const g = (maxRoadPct / 100) * step;
  for (let k = 1; k < n; k++) E[k] = Math.min(E[k], E[k - 1] + g);
  for (let k = n - 2; k >= 0; k--) E[k] = Math.min(E[k], E[k + 1] + g);
  for (let k = 1; k < n; k++) E[k] = Math.max(E[k], E[k - 1] - g);
  for (let k = n - 2; k >= 0; k--) E[k] = Math.max(E[k], E[k + 1] - g);
  return { E, structures: structures.map(({ a, b, ...r }) => r) };
}

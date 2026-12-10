# HavaRota

**Kötü havada Ankara için yokuş ve trafik ışığı farkındalıklı rota danışmanı.**

HavaRota, canlı hava tahminine (kar, buz, yağmur, sis, rüzgâr) bakarak dik yokuşları, buzlanmaya açık
inişleri ve yokuş üzerindeki trafik ışıklarını/kavşakları hesaba katar; en hızlı rotayla karşılaştırıp
**daha düşük riskli** bir alternatif önerir. Navigasyonu kendisi yapmaz: seçilen rotayı ara noktalarla
birlikte **Google Maps**'e aktarır.

Canlı demo: **https://nickden10.github.io/havarota-demo/**

> **Uyarı:** HavaRota bir karar destek prototipidir. Önerdiği rota **"güvenli" değil, yalnızca
> modele göre "daha düşük riskli"** rotadır. Hava tahmini, yükseklik verisi ve yol ağı hatalı ya da
> eksik olabilir. Sürücünün kendi muhakemesinin, trafik işaretlerinin ve resmî uyarıların
> ([KGM yol durumu](https://www.kgm.gov.tr), [MGM](https://www.mgm.gov.tr)) yerine geçmez.
> Kullanım tamamen kendi sorumluluğunuzdadır.

## Çalıştırma

Gereksinim: **Node.js ≥ 20**. Hiçbir npm bağımlılığı yoktur (`npm install` gerekmez).

### Sunucusuz web sürümü (demo bu sürümdür)

```bash
node tools/build-web.mjs        # veya: npm run build
```

`lib/*.js` modüllerini ve `public/index.html` arayüzünü tek bir `web/index.html` dosyasında birleştirir,
ikon/manifest dosyalarını `public/`'ten `web/`'e kopyalar. `web/ankara-graph.bin.gz` depoda hazır gelir.
Ortaya çıkan `web/` klasörü herhangi bir statik sunucuyla yayımlanabilir, örneğin:

```bash
cd web && python3 -m http.server 8080   # http://localhost:8080
```

`web/index.html` bir build çıktısıdır ve git'e eklenmez; elle düzenlemeyin, değişiklikleri
`lib/` ve `public/index.html` üzerinde yapın.

### Sunuculu sürüm

```bash
node server.js                  # http://localhost:3000  (PORT=3917 node server.js ile değiştirilebilir)
```

`public/` klasörünü sunar ve `/api/plan`, `/api/conditions`, `/api/scenarios` uç noktalarını sağlar.
Bir HTTP proxy arkasındaysanız `NODE_USE_ENV_PROXY=1` gerekebilir.

## Ankara yol ağının yeniden üretilmesi

`web/ankara-graph.bin.gz` (≈1,4 MB; ~63 bin düğüm, ~91 bin kenar, ~3.500 trafik ışığı)
OpenStreetMap verisinden üretilir:

1. Ankara'yı kapsayan bir OSM PBF özütü indirin. Kullanılan kaynak, openstreetmap.fr'nin
   "Central Anatolia" özütüdür (https://download.openstreetmap.fr/extracts/asia/turkey/, ~116 MB).
   Geofabrik Türkiye özütü (https://download.geofabrik.de/europe/turkey.html) de çalışır, ancak daha
   büyüktür ve işlenmesi daha uzun sürer.
2. Dosyayı `.cache/osm/central_anatolia.osm.pbf` konumuna koyun ya da yolunu parametreyle verin:

   ```bash
   node tools/build-ankara-graph.mjs --pbf /yol/turkey-latest.osm.pbf
   ```

Betik bbox (39.80–40.05 K, 32.60–33.05 D) içindeki araç yollarını, ışık/stop düğümlerini ve dönüş
yasaklarını ayıklar; eğimler için AWS Terrain Tiles karolarını indirip `.cache/dem/` altında önbelleğe
alır (ilk çalıştırmada internet gerekir). Çıktı `web/ankara-graph.bin.gz` dosyasına yazılır. Üretilen
dosya ODbL 1.0 kapsamında bir türev veritabanıdır (bkz. [NOTICE.md](NOTICE.md)).

## Mimari

Node.js ESM, bağımlılıksız. Aynı `lib/` kodu hem tarayıcıda (sunucusuz sürüm) hem Node'da (sunucu) çalışır.

| Dosya | Görev |
|---|---|
| `public/index.html` | Arayüz kaynağı (mobil öncelikli, koyu/açık tema, alt panel, Leaflet + OSM karoları) |
| `lib/plan.js` | Planlama: aday rotalar (OSRM + sapma noktaları + yerel motor), analiz, en iyi rotanın seçimi, kalkış saati karşılaştırması, Google Maps bağlantısı |
| `lib/risk.js` | Risk motoru: hava → tehlike (`hazards()`), rota analizi (`analyzeRoute()`), otomatik yol durumu kartı (`roadConditions()`), deneme senaryoları, buz mantığı, gerekçe metinleri |
| `lib/profile.js` | Yükseklik profili, tünel/viyadük sezgiseli |
| `lib/providers.js` | Nominatim, Photon, OSRM ve Open-Meteo istemcileri (hız sınırı ve önbellek ile) |
| `lib/dem.js`, `lib/dem-web.js`, `lib/dem-node.js` | AWS Terrain Tiles karolarından yükseklik (tarayıcı / Node) |
| `lib/geo.js` | Coğrafi yardımcılar (mesafe, yön, sadeleştirme) |
| `lib/router-web.js` | Ankara yerel rota motoru: kenar tabanlı A*, Web Worker, tek yön, dönüş cezaları/yasakları; OSRM rotalarını grafa eşleme |
| `lib/plan-local.js` | Yerel motor ↔ planlama köprüsü: graf yükleme, yerel adaylar, temkin seviyeleri, Cache API önbelleği |
| `server.js` | İsteğe bağlı Node sunucusu (`public/` + JSON API) |
| `tools/build-web.mjs` | Sunucusuz tek dosya sürümünü (`web/index.html`) üretir |
| `tools/build-ankara-graph.mjs` | OSM PBF + DEM'den `web/ankara-graph.bin.gz` dosyasını üretir |
| `tools/osm-pbf.mjs` | Bağımlılıksız OSM PBF okuyucu |
| `tools/make-icons.cjs` | `public/icon.svg`'den PNG ikonları üretir (isteğe bağlı; Playwright gerektirir) |
| `web/ankara-graph.bin.gz` | Ankara yol ağı grafı (ODbL 1.0) |

Temel davranışlar:

- **Şehir modu** (rota < 40 km): ince yükseklik adımı, %8/%12 rampa eşikleri, yokuş/iniş ayrımı,
  yokuştaki kavşak ve ışıklara ceza.
- **Ankara bbox içinde** yerel motor OSRM'e ek aday rotalar üretir; tüm adayların eğim/ışık metrikleri
  graftan okunur.
- **Uzatma sınırı:** şehirde en hızlı rotanın en fazla 1,4 katı, şehirlerarasında 1,6 katı. Alternatif
  yalnızca risk belirgin biçimde düşükse önerilir; hava iyiyse en hızlı rota seçilir.
- **Temkin seviyesi** (Ayarlar): Normal / Dikkatli (varsayılan) / Çok dikkatli.
- Hava durumu canlı Open-Meteo tahmininden gelir; senaryolar yalnızca Ayarlar > "Deneme modu"ndadır.
  Saat dilimi Europe/Istanbul'a sabittir.

## Üçüncü taraf hizmetler: kullanım politikası uyarısı

Varsayılan yapılandırma ücretsiz, topluluk tarafından işletilen ya da bağışla ayakta duran hizmetleri
doğrudan tarayıcıdan çağırır: **OSRM demo sunucusu, Nominatim, Photon, Open-Meteo**, OSM karo sunucusu
ve AWS Terrain Tiles. Bu hizmetlerin ücretsiz katmanları **hafif ve ticari olmayan kullanım** içindir
(Open-Meteo'nun ücretsiz API'si ticari kullanıma kapalıdır). Uygulamayı daha geniş bir kitleye ya da
üretim ortamında sunacaksanız bu hizmetleri **kendiniz barındırın** (self-host) veya ticari bir
sağlayıcı kullanın ve her sağlayıcının kullanım koşullarına uyun. Ayrıntılar ve bağlantılar:
[NOTICE.md](NOTICE.md).

## Lisans

- **Kod:** [Functional Source License 1.1, Apache 2.0 Future License (FSL-1.1-ALv2)](LICENSE.md).
  Rakip ticari kullanım dışındaki her amaçla (kişisel/kurum içi kullanım, eğitim, araştırma vb.)
  kullanılabilir. Her sürüm, yayımlanmasından **iki yıl sonra** otomatik olarak **Apache-2.0**
  lisansına geçer.
- **Yol ağı verisi** (`web/ankara-graph.bin.gz`): © OpenStreetMap katkıda bulunanlar,
  **ODbL 1.0** — FSL kapsamında değildir.
- **Ad ve logo:** "HavaRota" adı ve ikon/logo dosyaları lisans kapsamı dışındadır; çatallar farklı
  ad ve logo kullanmalıdır. Bkz. [TRADEMARKS.md](TRADEMARKS.md).
- Diğer üçüncü taraf bileşenler ve atıflar: [NOTICE.md](NOTICE.md).

Katkı için [CONTRIBUTING.md](CONTRIBUTING.md), güvenlik bildirimleri için [SECURITY.md](SECURITY.md).

---

## English

**HavaRota** is a bad-weather route advisor for Ankara, Türkiye. Using a live weather forecast, it
accounts for steep climbs, icy descents and traffic lights or junctions on slopes, compares the options
with the fastest route and suggests a **lower-risk** alternative. It does not navigate by itself: the
chosen route is handed over to **Google Maps** with waypoints.

Live demo: https://nickden10.github.io/havarota-demo/

**Disclaimer:** HavaRota is a decision-support prototype. A suggested route is **not "safe"**, only
**lower-risk according to the model**; forecasts, elevation data and the road network may be wrong or
incomplete. It is not a substitute for the driver's own judgment, road signs or official warnings.

**Run** (Node.js ≥ 20, no dependencies):

```bash
node tools/build-web.mjs   # builds the serverless single-file app into web/ (web/index.html is not committed)
node server.js             # optional server on http://localhost:3000 (serves public/ + JSON API)
```

**Rebuild the Ankara graph:** download an OSM PBF extract covering Ankara (openstreetmap.fr
"Central Anatolia" or Geofabrik Turkey), then
`node tools/build-ankara-graph.mjs --pbf path/to/extract.osm.pbf` (downloads terrain tiles on first run).

**Third-party services:** the public OSRM demo server, Nominatim, Photon and Open-Meteo free tiers are
meant for light, non-commercial use. Self-host them (or use a commercial provider) for any production
deployment. See [NOTICE.md](NOTICE.md).

**License:** code under FSL-1.1-ALv2 (each version converts to Apache-2.0 two years after release);
the road graph is ODbL 1.0 (© OpenStreetMap contributors); the "HavaRota" name and logo/icons are not
licensed (see [TRADEMARKS.md](TRADEMARKS.md)). Issues are welcome; code pull requests cannot be merged
until a CLA is published (see [CONTRIBUTING.md](CONTRIBUTING.md)).

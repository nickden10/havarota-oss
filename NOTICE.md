# NOTICE — Üçüncü taraf bileşenler ve veri atıfları / Third-party notices

HavaRota kodu FSL-1.1-ALv2 ile lisanslanır (bkz. [LICENSE.md](LICENSE.md)). Aşağıdaki üçüncü taraf
kod, yazı tipi, veri ve hizmetler **kendi lisanslarına ve kullanım koşullarına** tabidir; FSL-1.1-ALv2
bunları kapsamaz. Ad ve logo için bkz. [TRADEMARKS.md](TRADEMARKS.md).

HavaRota's own code is licensed under FSL-1.1-ALv2. The third-party code, fonts, data and services
below remain under their own licenses and terms; FSL-1.1-ALv2 does not apply to them.

Legend:

- **Distributed data** — shipped as a file in this repository / on the deployed site.
- **Runtime-loaded code/font** — not bundled; the user's browser downloads it from a third-party CDN.
- **Service** — a remote API or tile server called at runtime; governed by the provider's usage policy.

---

## 1. Distributed data

### OpenStreetMap road network — `ankara-graph.bin.gz` (ODbL 1.0)

Built to `web/ankara-graph.bin.gz` (tracked in git; the `.cache/` source extracts are git-ignored) and also served by the public demo as `ankara-graph.bin.gz`.

- **Source:** © OpenStreetMap contributors — https://www.openstreetmap.org/copyright
- **Extract used:** "Central Anatolia" PBF extract published by openstreetmap.fr
  (https://download.openstreetmap.fr/), OSM data as of 2026-12-09.
- **License:** Open Database License (ODbL) 1.0 — https://opendatacommons.org/licenses/odbl/1-0/
- **Status:** `ankara-graph.bin.gz` is a **Derived Database** under ODbL 1.0. It is **not** licensed
  under FSL-1.1-ALv2 (nor under the Apache-2.0 future license). You may use, share and adapt it under
  the terms of ODbL 1.0, including keeping the attribution above and offering any adapted version
  under ODbL 1.0.
- **How it is produced:** `tools/build-ankara-graph.mjs` (with `tools/osm-pbf.mjs`) in this repository
  reads the PBF extract, keeps drivable roads, traffic-control nodes and turn
  restrictions inside the bounding box 39.80–40.05 N / 32.60–33.05 E, splits ways at junctions,
  adds per-edge length, gradient, curvature and road-class attributes, and writes a delta-encoded
  binary file compressed with gzip. Elevation-derived attributes (gradients, climb/descent) are
  computed from the terrain tiles listed in section 3 below.
- The ODbL-required attribution "© OpenStreetMap contributors" is shown in the map's attribution
  control and in the app's "Hakkında" (About) section, and is also stored in the graph metadata.

---

## 2. Runtime-loaded code and fonts (not bundled)

### Leaflet 1.9.4 (BSD-2-Clause)

Loaded from `https://unpkg.com/leaflet@1.9.4/` (with Subresource Integrity hashes). Its license notice
is reproduced here as required:

```
BSD 2-Clause License

Copyright (c) 2010-2023, Volodymyr Agafonkin
Copyright (c) 2010-2011, CloudMade
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Inter typeface (SIL Open Font License 1.1)

Loaded from Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`).
Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter).
Licensed under the SIL Open Font License, Version 1.1 — https://openfontlicense.org

### unpkg CDN — service

https://unpkg.com serves the Leaflet files above. Third-party CDN; no HavaRota data is sent beyond
the standard HTTP request.

---

## 3. Data used at runtime and in the build

### AWS Open Data "Terrain Tiles" (Mapzen / Tilezen Joerd) — service + data

- **Endpoint:** `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`
  (Terrarium encoding, zoom 12). Used by `lib/dem.js`, `lib/dem-web.js` (in the browser) and
  `lib/dem-node.js` (to build `ankara-graph.bin.gz`).
- **Registry:** https://registry.opendata.aws/terrain-tiles/
- **Required attribution** (from https://github.com/tilezen/joerd/blob/master/docs/attribution.md):

```
* ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and
  funded under National Science Foundation awards 1043681, 1559691, and 1542736;
* Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017;
* Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM)
  Österreich;
* Canada terrain data contains information licensed under the Open Government
  Licence – Canada;
* Europe terrain data produced using Copernicus data and information funded by the
  European Union - EU-DEM layers;
* Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration
* Mexico terrain data source: INEGI, Continental relief, 2016;
* New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New
  Zealand and the New Zealand Government (All rights reserved);
* Norway terrain data © Kartverket;
* United Kingdom terrain data © Environment Agency copyright and/or database right
  2015. All rights reserved;
* United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data
  courtesy of the U.S. Geological Survey.
```

For the Ankara / Türkiye area the relevant sources are SRTM and GMTED2010 (U.S. Geological Survey),
EU-DEM (Copernicus) and ETOPO1 (NOAA); the full list is kept above because the tiles mix sources
by zoom level and region.

### Open-Meteo — service (data under CC BY 4.0)

- **Endpoints:** `https://api.open-meteo.com/v1/forecast` (weather forecast) and
  `https://api.open-meteo.com/v1/elevation` (point elevation). Used by `lib/providers.js`.
- **Attribution:** Weather data by Open-Meteo.com — https://open-meteo.com/ — licensed under
  Creative Commons Attribution 4.0 International (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- **Terms:** https://open-meteo.com/en/terms — the free API is intended for non-commercial use;
  commercial use requires an Open-Meteo API subscription.

---

## 4. Services (remote APIs and tiles; usage policies apply)

These are called at runtime. Nothing from them is bundled. Each provider's policy governs usage
volume, identification and commercial use.

| Service | Used for | Code | Data license / attribution | Usage policy |
|---|---|---|---|---|
| OpenStreetMap standard tile server (`tile.openstreetmap.org`) | Base map tiles | `public/index.html` | © OpenStreetMap contributors, ODbL 1.0 (tiles: CC BY-SA 2.0) | https://operations.osmfoundation.org/policies/tiles/ |
| OSRM public demo server (`router.project-osrm.org`) | Long-distance route candidates | `lib/providers.js` | Routes derived from © OpenStreetMap contributors, ODbL 1.0 | https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server |
| Nominatim (`nominatim.openstreetmap.org`) | Address search (geocoding) | `lib/providers.js` | © OpenStreetMap contributors, ODbL 1.0 | https://operations.osmfoundation.org/policies/nominatim/ |
| Photon by komoot (`photon.komoot.io`) | Search-as-you-type suggestions | `lib/providers.js` | © OpenStreetMap contributors, ODbL 1.0 | https://photon.komoot.io/ (fair use; heavy use requires self-hosting) |
| Open-Meteo (`api.open-meteo.com`) | Weather forecast, point elevation | `lib/providers.js` | CC BY 4.0 (see section 3) | https://open-meteo.com/en/terms |
| AWS Terrain Tiles (`s3.amazonaws.com/elevation-tiles-prod`) | Elevation / gradients | `lib/dem*.js` | See section 3 | https://registry.opendata.aws/terrain-tiles/ |
| Google Fonts | Inter font files | `public/index.html` | SIL OFL 1.1 | https://developers.google.com/fonts/terms |
| unpkg | Leaflet files | `public/index.html` | BSD-2-Clause | https://unpkg.com |

The public OSM tile server, OSRM demo server, Nominatim and Photon are community-run or
donated infrastructure intended for light, non-heavy use. A production or commercial deployment
of HavaRota (or a fork) should run its own instances or use a commercial provider.

Outbound links only (no data or code used): Google Maps directions links (`lib/plan.js`),
KGM (`www.kgm.gov.tr`) and MGM (`www.mgm.gov.tr`).

---

## 5. Build-time tools in this repository (not distributed with the app)

- **Playwright** (Apache-2.0) — optionally used by `tools/make-icons.cjs` to rasterize
  `public/icon.svg` into the PNG icons; not vendored and not needed to run or build the app.
- **OSM PBF format** — `tools/osm-pbf.mjs` is an original dependency-free reader written for HavaRota
  following the public format description at https://wiki.openstreetmap.org/wiki/PBF_Format.

// Yerel (sunucusuz) Ankara rota motoru: ikili grafik çözücü + kenar tabanlı A* (ikili yığın).
// tools/build-ankara-graph.mjs'in ürettiği web/ankara-graph.bin.gz ile çalışır.
//
// routerCore() kendi kendine yeten bir fabrikadır (dış import/kapanış yok): Web Worker'a
// Function.prototype.toString ile kaynak olarak gönderilebilir; böylece tek dosyalık web/index.html
// paketinde de ayrı worker dosyası gerekmez. createRouter() Worker'ı dener, olmazsa ana iş parçacığında çalışır.
//
// Arama durumu = yay (yönlü kenar): dönüş cezaları, U dönüşü yasağı ve OSM dönüş yasakları (via düğüm)
// uygulanabilir. Maliyet = süre (s) + W * SEC_PER_RISK * risk; risk katsayıları (K) çağıran taraftan
// gelir (lib/plan-local.js, lib/risk.js hazards() ile). K = 0 iken en hızlı rota.

export function routerCore() {
  const SEC_PER_RISK = 90; // lib/plan.js MINUTES_PER_RISK = 1,5 dk ile aynı
  const HILL_PCT = 7; // risk.js HILL_JUNCTION_PCT
  // Yol sınıfı risk çarpanı (risk.js ROAD_MULT'un OSM sınıfına uyarlaması: ana arter düşük, sokak yüksek)
  const CLASS_MULT = { motorway: 0.6, motorway_link: 0.7, trunk: 0.7, trunk_link: 0.8, primary: 0.8, primary_link: 0.9, secondary: 0.9, secondary_link: 1, tertiary: 1, tertiary_link: 1.1, unclassified: 1.3, residential: 1.4, living_street: 1.6 };
  const SNAP_AVOID = { motorway: 120, motorway_link: 80, trunk: 40, trunk_link: 80 }; // başlangıç/varışı bu yollara oturtmaktan kaçın (m)
  const R = 6371000, D2R = Math.PI / 180;

  async function gunzip(buf) {
    const u8 = new Uint8Array(buf);
    if (!(u8[0] === 0x1f && u8[1] === 0x8b)) return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength); // sunucu zaten açmış
    if (typeof DecompressionStream === 'undefined') throw new Error('Tarayıcı gzip açmayı desteklemiyor (DecompressionStream)');
    const ds = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(ds).arrayBuffer();
  }

  function decode(ab) {
    const dv = new DataView(ab);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== 'HRG1') throw new Error('Geçersiz grafik dosyası');
    const metaLen = dv.getUint32(8, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 12, metaLen)));
    const T = { Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array };
    const S = {};
    let off = 12 + metaLen;
    for (const [name, type, n] of meta.sections) {
      off += (4 - (off % 4)) % 4;
      S[name] = new T[type](ab, off, n);
      off += n * T[type].BYTES_PER_ELEMENT;
    }
    const V = meta.V, E = meta.E;
    // düğümler (1e-6 derece, delta)
    const lon = new Float64Array(V), lat = new Float64Array(V);
    let x = 0, y = 0;
    for (let i = 0; i < V; i++) { x += S.vLon[i]; y += S.vLat[i]; lon[i] = x / 1e6; lat[i] = y / 1e6; }
    const lat0 = (meta.bbox.s + meta.bbox.n) / 2, kx = R * D2R * Math.cos(lat0 * D2R), ky = R * D2R;
    const vx = new Float64Array(V), vy = new Float64Array(V);
    for (let i = 0; i < V; i++) { vx[i] = lon[i] * kx; vy[i] = lat[i] * ky; }
    const eu = new Int32Array(E), ev = new Int32Array(E);
    let u = 0;
    for (let i = 0; i < E; i++) { u += S.eFromD[i]; eu[i] = u; ev[i] = u + S.eTo[i]; }
    const shapeOff = new Int32Array(E + 1);
    for (let i = 0; i < E; i++) shapeOff[i + 1] = shapeOff[i] + S.eShapeN[i];
    // yaylar: a = 2e (u->v), 2e+1 (v->u)
    const deg = new Uint16Array(V);
    const outCount = new Int32Array(V + 1);
    for (let e = 0; e < E; e++) {
      deg[eu[e]]++; if (ev[e] !== eu[e]) deg[ev[e]]++;
      if (S.eFlags[e] & 1) outCount[eu[e] + 1]++;
      if (S.eFlags[e] & 2) outCount[ev[e] + 1]++;
    }
    for (let i = 0; i < V; i++) outCount[i + 1] += outCount[i];
    const firstOut = outCount.slice();
    const outArc = new Int32Array(firstOut[V]);
    const fill = firstOut.slice(0, V);
    for (let e = 0; e < E; e++) {
      if (S.eFlags[e] & 1) outArc[fill[eu[e]]++] = 2 * e;
      if (S.eFlags[e] & 2) outArc[fill[ev[e]]++] = 2 * e + 1;
    }
    const banned = new Set();
    for (let i = 0; i < S.banned.length; i += 2) banned.add(S.banned[i] * 4194304 + S.banned[i + 1]);
    let maxKmh = 0;
    for (let e = 0; e < E; e++) maxKmh = Math.max(maxKmh, S.eKmh[e]);
    return { meta, S, V, E, lon, lat, vx, vy, kx, ky, eu, ev, shapeOff, deg, firstOut, outArc, banned, maxMs: maxKmh / 3.6, grid: null, names: meta.strings, classes: meta.classes };
  }

  /** Kenar geometrisi [[lon,lat],...] (u'dan v'ye) */
  function edgeCoords(G, e) {
    const out = [[G.lon[G.eu[e]], G.lat[G.eu[e]]]];
    let x = Math.round(G.lon[G.eu[e]] * 1e5), y = Math.round(G.lat[G.eu[e]] * 1e5);
    for (let k = G.shapeOff[e]; k < G.shapeOff[e + 1]; k++) {
      x += G.S.shape[2 * k]; y += G.S.shape[2 * k + 1];
      out.push([x / 1e5, y / 1e5]);
    }
    out.push([G.lon[G.ev[e]], G.lat[G.ev[e]]]);
    return out;
  }

  function buildGrid(G) {
    const cell = 0.0025;
    const { bbox } = G.meta;
    const W = Math.ceil((bbox.e - bbox.w + 0.02) / cell), H = Math.ceil((bbox.n - bbox.s + 0.02) / cell);
    const ox = bbox.w - 0.01, oy = bbox.s - 0.01;
    const buckets = new Map();
    for (let e = 0; e < G.E; e++) {
      const c = edgeCoords(G, e);
      const seen = new Set();
      for (let i = 0; i < c.length - 1; i++) {
        const x0 = Math.floor((Math.min(c[i][0], c[i + 1][0]) - ox) / cell), x1 = Math.floor((Math.max(c[i][0], c[i + 1][0]) - ox) / cell);
        const y0 = Math.floor((Math.min(c[i][1], c[i + 1][1]) - oy) / cell), y1 = Math.floor((Math.max(c[i][1], c[i + 1][1]) - oy) / cell);
        for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) {
          const k = gy * W + gx;
          if (seen.has(k)) continue;
          seen.add(k);
          let b = buckets.get(k);
          if (!b) buckets.set(k, (b = []));
          b.push(e);
        }
      }
    }
    G.grid = { cell, W, H, ox, oy, buckets };
  }

  /** Noktayı en yakın kenara oturt: {e, t (uzunluk oranı), d (m), p:[lon,lat]} */
  function snap(G, p, maxM = 400) {
    if (!G.grid) buildGrid(G);
    const { cell, W, ox, oy, buckets } = G.grid;
    const gx = Math.floor((p[0] - ox) / cell), gy = Math.floor((p[1] - oy) / cell);
    const px = p[0] * G.kx, py = p[1] * G.ky;
    let best = null;
    for (let r = 0; r <= 3; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        for (const e of buckets.get((gy + dy) * W + gx + dx) || []) {
          const c = edgeCoords(G, e);
          let acc = 0, total = 0;
          const segL = [];
          for (let i = 0; i < c.length - 1; i++) { const l = Math.hypot((c[i + 1][0] - c[i][0]) * G.kx, (c[i + 1][1] - c[i][1]) * G.ky); segL.push(l); total += l; }
          for (let i = 0; i < c.length - 1; i++) {
            const ax = c[i][0] * G.kx, ay = c[i][1] * G.ky, bx = c[i + 1][0] * G.kx, by = c[i + 1][1] * G.ky;
            const L2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1e-9;
            const tt = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / L2));
            const d = Math.hypot(ax + tt * (bx - ax) - px, ay + tt * (by - ay) - py);
            const eff = d + (SNAP_AVOID[G.classes[G.S.eCls[e]]] || 0);
            if (!best || eff < best.eff) best = { e, eff, d, t: total > 0 ? (acc + tt * segL[i]) / total : 0, p: [c[i][0] + tt * (c[i + 1][0] - c[i][0]), c[i][1] + tt * (c[i + 1][1] - c[i][1])] };
            acc += segL[i];
          }
        }
      }
      if (best && best.eff < r * cell * G.ky * 0.8) break; // daha uzak halkada daha yakını olamaz
    }
    if (!best || best.d > maxM) return null;
    return best;
  }

  // ---- maliyet --------------------------------------------------------------------------
  const arcDir = (a) => a & 1;
  /** Yayın ilerleme yönündeki istatistikleri */
  function arcInfo(G, a) {
    const e = a >> 1, S = G.S, fw = !(a & 1);
    return {
      e, fw, len: S.eLen[e], cls: G.classes[S.eCls[e]], kmh: S.eKmh[e], flags: S.eFlags[e],
      up8: fw ? S.eUp8[e] : S.eDn8[e], up12: fw ? S.eUp12[e] : S.eDn12[e],
      dn8: fw ? S.eDn8[e] : S.eUp8[e], dn12: fw ? S.eDn12[e] : S.eUp12[e],
      maxUp: (fw ? S.eMaxUp[e] : S.eMaxDn[e]) / 5, maxDn: (fw ? S.eMaxDn[e] : S.eMaxUp[e]) / 5,
      rise: (fw ? S.eRise[e] : S.eFall[e]) / 10, fall: (fw ? S.eFall[e] : S.eRise[e]) / 10,
      gArrive: fw ? S.eG1[e] / 4 : -S.eG0[e] / 4,
      sharp: S.eCurve[e] & 15, hairpin: S.eCurve[e] >> 4,
      head: fw ? G.ev[e] : G.eu[e], tail: fw ? G.eu[e] : G.ev[e],
      bIn: fw ? (S.eB1[e] * 360) / 256 : ((S.eB0[e] * 360) / 256 + 180) % 360, // varıştaki gidiş yönü
      bOut: fw ? (S.eB0[e] * 360) / 256 : ((S.eB1[e] * 360) / 256 + 180) % 360, // çıkıştaki gidiş yönü
    };
  }

  /** Sorgu başına yay maliyet tabloları: süre (s) ve risk puanı */
  function prepare(G, K) {
    const A = 2 * G.E;
    const time = new Float32Array(A), risk = new Float32Array(A), bOut = new Float32Array(A), bIn = new Float32Array(A), gArr = new Float32Array(A), mult = new Float32Array(A);
    const S = G.S;
    for (let a = 0; a < A; a++) {
      const e = a >> 1;
      const fw = !(a & 1);
      if (!(S.eFlags[e] & (fw ? 1 : 2))) { time[a] = Infinity; continue; }
      const len = S.eLen[e];
      time[a] = len / (S.eKmh[e] / 3.6);
      const cls = G.classes[S.eCls[e]];
      const tunnel = S.eFlags[e] & 4, bridge = S.eFlags[e] & 8;
      const m = tunnel ? 0 : CLASS_MULT[cls] ?? 1.2;
      mult[a] = m;
      const up = (fw ? S.eUp8[e] + S.eUp12[e] : S.eDn8[e] + S.eDn12[e]) / 1000;
      const dn = (fw ? S.eDn8[e] + S.eDn12[e] : S.eUp8[e] + S.eUp12[e]) / 1000;
      const sharp = S.eCurve[e] & 15, hp = S.eCurve[e] >> 4;
      risk[a] = m * (K.base * (len / 1000) + K.steepUp * up + K.steepDn * dn + K.curve * sharp + K.hairpin * hp) + (bridge ? K.bridge * (len / 1000) : 0);
      bOut[a] = fw ? (S.eB0[e] * 360) / 256 : ((S.eB1[e] * 360) / 256 + 180) % 360;
      bIn[a] = fw ? (S.eB1[e] * 360) / 256 : ((S.eB0[e] * 360) / 256 + 180) % 360;
      gArr[a] = fw ? S.eG1[e] / 4 : -S.eG0[e] / 4;
    }
    return { K, time, risk, bOut, bIn, gArr, mult };
  }

  const jFactor = (g) => Math.max(0, Math.min(2, (Math.abs(g) - 5) / 5)); // risk.js junctionFactor
  /** a -> b geçişi (a'nın varış düğümünde): {t: süre (s), r: risk} ya da null (yasak) */
  function transition(G, P, a, b, out) {
    const ea = a >> 1, eb = b >> 1;
    const h = arcDir(a) ? G.eu[ea] : G.ev[ea];
    if (ea === eb) { // aynı kenardan geri dönüş: yalnız çıkmaz sokakta
      if (G.deg[h] > 1) return false;
      out.t = 30; out.r = 0; out.turn = 180; return true;
    }
    if (G.banned.size && G.banned.has(a * 4194304 + b)) return false;
    let d = P.bOut[b] - P.bIn[a];
    d = ((d + 540) % 360) - 180; // + sağ, - sol
    const ad = Math.abs(d);
    const S = G.S;
    const round = S.eFlags[ea] & 16 && S.eFlags[eb] & 16;
    let t = 0;
    if (!round) {
      if (ad >= 150) t = 30; // U dönüşü (ayrık yolda göbekten dönüş)
      else if (d <= -35) t = 10; // sola dönüş (karşı akışı kesme)
      else if (d >= 35) t = 5;
    }
    const ctrl = S.vCtrl[h];
    const junction = G.deg[h] >= 3;
    if (ctrl === 1) t += 10; else if (ctrl === 2) t += 6; else if (ctrl === 3) t += 2; else if (junction) t += 1;
    let r = 0;
    const turning = ad >= 35 && !round;
    if (ctrl || junction) {
      const g = P.gArr[a];
      if (Math.abs(g) >= HILL_PCT) {
        const stopW = ctrl === 1 || ctrl === 2 ? 1 : ctrl === 3 ? 0.8 : turning ? 0.6 : 0.3;
        r = (g > 0 ? P.K.junctionUp : P.K.junctionDn) * jFactor(g) * (turning ? 1.5 : 1) * stopW * Math.max(0.6, P.mult[a]);
      }
    }
    if (ad >= 150 && !round) r += P.K.uturn;
    out.t = t; out.r = r; out.turn = d; return true;
  }

  // ---- ikili yığın ------------------------------------------------------------------------
  function Heap(cap = 1 << 16) {
    let k = new Float64Array(cap), v = new Int32Array(cap), n = 0;
    return {
      get size() { return n; },
      push(key, val) {
        if (n === k.length) { const k2 = new Float64Array(n * 2); k2.set(k); k = k2; const v2 = new Int32Array(n * 2); v2.set(v); v = v2; }
        let i = n++;
        while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
        k[i] = key; v[i] = val;
      },
      minKey() { return k[0]; },
      pop() {
        const top = v[0];
        const lk = k[--n], lv = v[n];
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= lk) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = lk; v[i] = lv;
        return top;
      },
    };
  }

  /**
   * Kenar tabanlı A*. W: risk ağırlığı (0 = en hızlı). Dönen: {arcs:[...], cost} ya da null.
   * src/dst: snap() sonuçları.
   */
  function search(G, P, src, dst, W) {
    const A = 2 * G.E;
    if (!G.dist || G.dist.length !== A) { G.dist = new Float64Array(A); G.pred = new Int32Array(A); G.stamp = new Int32Array(A); G.done = new Int32Array(A); G.qid = 0; }
    const { dist, pred, stamp, done } = G;
    const q = ++G.qid;
    const c = (a) => P.time[a] + W * SEC_PER_RISK * P.risk[a];
    const tx = dst.p[0] * G.kx, ty = dst.p[1] * G.ky;
    const hv = (v) => Math.hypot(G.vx[v] - tx, G.vy[v] - ty) / G.maxMs;
    const heap = Heap();
    const tr = { t: 0, r: 0, turn: 0 };
    let best = Infinity, bestLast = -1, bestTail = 0;
    // aynı kenar üzerinde doğrudan
    if (src.e === dst.e) {
      if (dst.t >= src.t && isFinite(P.time[2 * src.e])) { best = (dst.t - src.t) * c(2 * src.e); bestLast = 2 * src.e; bestTail = -1; }
      if (dst.t < src.t && isFinite(P.time[2 * src.e + 1]) && (src.t - dst.t) * c(2 * src.e + 1) < best) { best = (src.t - dst.t) * c(2 * src.e + 1); bestLast = 2 * src.e + 1; bestTail = -1; }
    }
    for (const [a, frac] of [[2 * src.e, 1 - src.t], [2 * src.e + 1, src.t]]) {
      if (!isFinite(P.time[a])) continue;
      dist[a] = frac * c(a); pred[a] = -1; stamp[a] = q;
      const h = arcDir(a) ? G.eu[a >> 1] : G.ev[a >> 1];
      heap.push(dist[a] + hv(h), a);
    }
    const tgt = [[2 * dst.e, dst.t], [2 * dst.e + 1, 1 - dst.t]];
    let settled = 0;
    while (heap.size) {
      if (heap.minKey() >= best) break;
      const a = heap.pop();
      if (done[a] === q) continue;
      done[a] = q; settled++;
      const da = dist[a];
      const h = arcDir(a) ? G.eu[a >> 1] : G.ev[a >> 1];
      // varış kenarına giriş
      for (const [b, frac] of tgt) {
        if (!isFinite(P.time[b])) continue;
        const tail = arcDir(b) ? G.ev[b >> 1] : G.eu[b >> 1];
        if (tail !== h || !transition(G, P, a, b, tr)) continue;
        const tot = da + tr.t + W * SEC_PER_RISK * tr.r + frac * c(b);
        if (tot < best) { best = tot; bestLast = b; bestTail = a; }
      }
      for (let i = G.firstOut[h]; i < G.firstOut[h + 1]; i++) {
        const b = G.outArc[i];
        if (done[b] === q) continue;
        if (!transition(G, P, a, b, tr)) continue;
        const nd = da + tr.t + W * SEC_PER_RISK * tr.r + c(b);
        if (stamp[b] !== q || nd < dist[b]) {
          dist[b] = nd; pred[b] = a; stamp[b] = q;
          const hb = arcDir(b) ? G.eu[b >> 1] : G.ev[b >> 1];
          heap.push(nd + hv(hb), b);
        }
      }
    }
    if (bestLast < 0) return null;
    const arcs = [bestLast];
    if (bestTail >= 0) { let x = bestTail; while (x !== -1) { arcs.push(x); x = pred[x]; } }
    arcs.reverse();
    return { arcs, cost: best, settled };
  }

  /** Yol: rota nesnesi (geometri, süre, istatistik, kavşaklar, adımlar) */
  function describe(G, P, path, src, dst) {
    const { arcs } = path;
    const S = G.S;
    const coords = [];
    const steps = []; // [d0, d1, cls, name, ref]
    const nodes = []; // geçilen düğümler
    const st = { time: 0, risk: 0, steepUp: 0, steepDn: 0, veryUp: 0, veryDn: 0, rise: 0, fall: 0, hillStops: 0, hillJunctions: 0, signals: 0, turnsL: 0, turnsR: 0, sharp: 0, residentialM: 0, arterialM: 0, maxUp: 0, maxDn: 0 };
    let d = 0;
    const tr = { t: 0, r: 0, turn: 0 };
    const gSegs = [], gJunctions = [];
    const same = arcs.length === 1 && src.e === dst.e;
    for (let i = 0; i < arcs.length; i++) {
      const a = arcs[i], e = a >> 1, fw = !(a & 1);
      // kenarın kullanılan kesri [f0, f1] (ileri yönde, uzunluk oranı)
      let f0 = 0, f1 = 1;
      if (i === 0) { if (fw) f0 = src.t; else f1 = src.t; }
      if (i === arcs.length - 1) { if (fw) f1 = same ? dst.t : dst.t; else f0 = dst.t; }
      if (same && fw) { f0 = src.t; f1 = dst.t; }
      if (same && !fw) { f0 = dst.t; f1 = src.t; }
      const frac = Math.max(0, f1 - f0);
      let g = edgeCoords(G, e);
      g = cut(g, f0, f1);
      if (!fw) g.reverse();
      for (const p of g) { const l = coords[coords.length - 1]; if (!l || l[0] !== p[0] || l[1] !== p[1]) coords.push(p); }
      const info = arcInfo(G, a);
      const len = info.len * frac;
      st.time += P.time[a] * frac; st.risk += P.risk[a] * frac;
      st.steepUp += info.up8 * frac; st.steepDn += info.dn8 * frac; st.veryUp += info.up12 * frac; st.veryDn += info.dn12 * frac;
      st.rise += info.rise * frac; st.fall += info.fall * frac; st.sharp += (info.sharp + info.hairpin) * frac;
      if (info.up8 * frac > 1) st.maxUp = Math.max(st.maxUp, info.maxUp);
      if (info.dn8 * frac > 1) st.maxDn = Math.max(st.maxDn, info.maxDn);
      if (/residential|living|unclassified/.test(info.cls)) st.residentialM += len;
      if (/motorway|trunk|primary/.test(info.cls)) st.arterialM += len;
      steps.push([d, d + len, info.cls, G.names[S.eName[e]] || '', G.names[S.eRef[e]] || '']);
      if (len > 0) gSegs.push(segStat(G, a, frac, d, d + len));
      d += len;
      if (i < arcs.length - 1) {
        const b = arcs[i + 1];
        transition(G, P, a, b, tr);
        st.time += tr.t; st.risk += tr.r;
        const h = info.head;
        const jn = junctionAt(G, a, b, d);
        if (jn) gJunctions.push(jn);
        const ctrl = S.vCtrl[h];
        const turning = Math.abs(tr.turn) >= 35 && !(S.eFlags[e] & 16 && S.eFlags[b >> 1] & 16);
        if (ctrl === 1) st.signals++;
        if ((ctrl || G.deg[h] >= 3) && Math.abs(P.gArr[a]) >= HILL_PCT) { st.hillJunctions++; if (ctrl === 1 || ctrl === 2) st.hillStops++; }
        if (turning && G.deg[h] >= 3) { if (tr.turn < 0) st.turnsL++; else st.turnsR++; }
        nodes.push({ c: [G.lon[h], G.lat[h]], d, ctrl, deg: G.deg[h], turn: Math.round(tr.turn), turning: turning && G.deg[h] >= 3, grade: P.gArr[a], name: G.names[S.eName[b >> 1]] || G.names[S.eRef[b >> 1]] || '', round: !!(S.eFlags[b >> 1] & 16), roundIn: !(S.eFlags[e] & 16) && !!(S.eFlags[b >> 1] & 16) });
      }
    }
    const segs = gSegs.map(({ a, ...x }) => x);
    return { coords, distance: d, steps, nodes, stats: st, graph: { segs, junctions: gJunctions, cover: coverOf(segs), matchedM: d, totalM: d } };
  }

  /** Çoklu çizgiyi uzunluk oranına göre [f0, f1] aralığına kırp */
  function cut(c, f0, f1) {
    if (f0 <= 0 && f1 >= 1) return c;
    const L = [0];
    for (let i = 1; i < c.length; i++) L.push(L[i - 1] + Math.hypot(c[i][0] - c[i - 1][0], (c[i][1] - c[i - 1][1]) * 1.3));
    const tot = L[L.length - 1] || 1;
    const at = (f) => {
      const d = f * tot;
      let i = 0;
      while (i < L.length - 2 && L[i + 1] < d) i++;
      const t = Math.max(0, Math.min(1, (d - L[i]) / (L[i + 1] - L[i] || 1)));
      return [i, [c[i][0] + (c[i + 1][0] - c[i][0]) * t, c[i][1] + (c[i + 1][1] - c[i][1]) * t]];
    };
    const [i0, p0] = at(f0), [i1, p1] = at(f1);
    return [p0, ...c.slice(i0 + 1, i1 + 1), p1];
  }

  const sameArcs = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);

  /**
   * a, b: [lon,lat]. opts: { K (risk katsayıları), levels:[{key,label,w}], maxRatio (en hızlıya göre süre sınırı) }
   * Dönen: { fastest, levels:[{key,label,w,wUsed,same,route}], ms, snap }
   */
  function routeLevels(G, a, b, { K, levels = [], maxRatio = 1.4 } = {}) {
    const t0 = Date.now();
    const src = snap(G, a), dst = snap(G, b);
    if (!src || !dst) return { error: !src ? 'Başlangıç noktası yerel yol ağına oturtulamadı' : 'Varış noktası yerel yol ağına oturtulamadı' };
    const P = prepare(G, K);
    const fp = search(G, P, src, dst, 0);
    if (!fp) return { error: 'Yerel ağda rota bulunamadı' };
    const fastest = describe(G, P, fp, src, dst);
    const out = [];
    let settled = fp.settled;
    // Seviyeler artan ağırlıkla; süre sınırını aşan seviyede ağırlık, önceki kabul edilen ağırlık ile
    // istenen arasında ikiye bölmeyle aranır (üst seviye hiçbir zaman alttakinden daha az temkinli olmaz).
    let prev = { w: 0, path: fp, res: fastest };
    const limit = fastest.stats.time * maxRatio;
    const tryW = (w) => {
      const p = search(G, P, src, dst, w);
      if (!p) return null;
      settled += p.settled;
      const r = describe(G, P, p, src, dst);
      return r.stats.time <= limit ? { w, path: p, res: r } : null;
    };
    for (const lv of [...levels].sort((x, y) => x.w - y.w)) {
      let acc = lv.w > prev.w ? tryW(lv.w) : null;
      if (!acc && lv.w > prev.w) {
        let lo = prev.w, hi = lv.w;
        for (let k = 0; k < 4; k++) {
          const mid = (lo + hi) / 2;
          const r = tryW(mid);
          if (r) { acc = r; lo = mid; } else hi = mid;
        }
      }
      if (!acc) acc = prev;
      prev = acc;
      let { w, path, res } = acc;
      const same = sameArcs(path.arcs, fp.arcs) ? 'fastest' : out.find((o) => sameArcs(o.arcs, path.arcs))?.key || null;
      out.push({ key: lv.key, label: lv.label, w: lv.w, wUsed: w, same, arcs: path.arcs, route: res });
    }
    return { fastest: { arcs: fp.arcs, route: fastest }, levels: out.map(({ arcs, ...r }) => r), ms: Date.now() - t0, settled, snap: [src.d, dst.d] };
  }

  // ---- grafik metrikleri (lib/risk.js tek doğruluk kaynağı) ------------------------------------
  // Hem yerel rotalar (describe) hem OSRM rotaları (matchRoute) için aynı yardımcılarla üretilir:
  //   segs:      [{d0, d1, up8, up12, dn8, dn12 (seyir yönünde metre), maxUp, maxDn, tunnel, bridge, cls, name}]
  //   junctions: [{d, c, ctrl (1 ışık, 2 stop, 3 yol ver), deg, grade (varış eğimi, %), turn (°), turning, name}]
  //   cover:     [[d0, d1], ...] grafiğe oturan kesimler (rota başından metre)
  function segStat(G, a, frac, d0, d1) {
    const i = arcInfo(G, a), e = a >> 1;
    return {
      d0, d1, a,
      up8: i.up8 * frac, up12: i.up12 * frac, dn8: i.dn8 * frac, dn12: i.dn12 * frac,
      maxUp: i.up8 * frac > 1 ? i.maxUp : 0, maxDn: i.dn8 * frac > 1 ? i.maxDn : 0,
      tunnel: !!(i.flags & 4), bridge: !!(i.flags & 8), cls: i.cls, name: G.names[G.S.eName[e]] || G.names[G.S.eRef[e]] || '',
    };
  }
  function junctionAt(G, a, b, d) {
    const ea = a >> 1, eb = b >> 1, S = G.S;
    const h = arcDir(a) ? G.eu[ea] : G.ev[ea];
    const bIn = arcDir(a) ? ((S.eB0[ea] * 360) / 256 + 180) % 360 : (S.eB1[ea] * 360) / 256;
    const bOut = arcDir(b) ? ((S.eB1[eb] * 360) / 256 + 180) % 360 : (S.eB0[eb] * 360) / 256;
    let t = bOut - bIn; t = ((t + 540) % 360) - 180;
    const round = S.eFlags[ea] & 16 && S.eFlags[eb] & 16;
    const ctrl = S.vCtrl[h], deg = G.deg[h];
    if (!ctrl && deg < 3) return null; // ara düğüm (kavşak değil)
    const grade = arcDir(a) ? -S.eG0[ea] / 4 : S.eG1[ea] / 4;
    return { d, c: [G.lon[h], G.lat[h]], ctrl, deg, grade, turn: Math.round(t), turning: Math.abs(t) >= 35 && !round && deg >= 3, name: G.names[S.eName[eb]] || G.names[S.eRef[eb]] || '' };
  }
  function coverOf(segs) {
    const out = [];
    for (const s of segs) {
      const l = out[out.length - 1];
      if (l && s.d0 - l[1] < 1) l[1] = Math.max(l[1], s.d1); else out.push([s.d0, s.d1]);
    }
    return out;
  }

  /** Eşleme için ince segment ızgarası (40 m hücre, metre izdüşümü) */
  function buildSegIndex(G) {
    const cell = 40, buckets = new Map();
    const segs = [];
    const eLenP = new Float64Array(G.E);
    for (let e = 0; e < G.E; e++) {
      const c = edgeCoords(G, e);
      let acc = 0;
      for (let k = 0; k < c.length - 1; k++) {
        const ax = c[k][0] * G.kx, ay = c[k][1] * G.ky, bx = c[k + 1][0] * G.kx, by = c[k + 1][1] * G.ky;
        const L = Math.hypot(bx - ax, by - ay);
        const id = segs.length;
        segs.push([e, ax, ay, bx, by, acc, L]);
        acc += L;
        const x0 = Math.floor(Math.min(ax, bx) / cell), x1 = Math.floor(Math.max(ax, bx) / cell);
        const y0 = Math.floor(Math.min(ay, by) / cell), y1 = Math.floor(Math.max(ay, by) / cell);
        for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) {
          const key = gx * 100003 + gy;
          let b = buckets.get(key);
          if (!b) buckets.set(key, (b = []));
          b.push(id);
        }
      }
      eLenP[e] = acc;
    }
    G.segIdx = { cell, buckets, segs, eLenP };
  }

  const hav = (p, q) => {
    const dLat = (q[1] - p[1]) * D2R, dLon = (q[0] - p[0]) * D2R;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(p[1] * D2R) * Math.cos(q[1] * D2R) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  };
  const angDiff = (x, y) => { const d = Math.abs(x - y) % 360; return d > 180 ? 360 - d : d; };

  /**
   * Map-matching: rota koordinatlarını (ör. OSRM) grafiğin yaylarına oturtur (HMM benzeri Viterbi).
   * Örnek adımı 12 m; aday = 25 m içindeki, yönü (±50°) ve tek yön kuralı uyan yaylar; geçiş = aynı yayda ilerleme
   * ya da en fazla 5 yaylık bağlantı (kısa kavşak kolları). Bağlanamayan kısımlar eşlenmemiş kalır (cover dışında).
   * Dönen: { segs, junctions, cover, matchedM, totalM }
   */
  function matchRoute(G, coords, { step = 12, radius = 25 } = {}) {
    if (!G.segIdx) buildSegIndex(G);
    const { cell, buckets, segs, eLenP } = G.segIdx;
    const S = G.S;
    // 1) yeniden örnekleme (haversine; lib/geo.js resample ile aynı mesafe ölçüsü)
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i]));
    const total = cum[cum.length - 1];
    const pts = [];
    let j = 0;
    const at = (d) => {
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const L = cum[j + 1] - cum[j] || 1, t = Math.max(0, Math.min(1, (d - cum[j]) / L));
      return [coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t, coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t];
    };
    for (let d = 0; d < total; d += step) pts.push({ d, c: at(d) });
    pts.push({ d: total, c: coords[coords.length - 1] });
    for (let i = 0; i < pts.length; i++) {
      const p = pts[Math.max(0, i - 1)].c, q = pts[Math.min(pts.length - 1, i + 1)].c;
      const dx = (q[0] - p[0]) * G.kx, dy = (q[1] - p[1]) * G.ky;
      pts[i].h = (Math.atan2(dx, dy) / D2R + 360) % 360;
    }
    // 2) adaylar
    const arcLen = (a) => S.eLen[a >> 1];
    for (const p of pts) {
      const px = p.c[0] * G.kx, py = p.c[1] * G.ky;
      const gx = Math.floor(px / cell), gy = Math.floor(py / cell);
      const best = new Map(); // yay -> aday
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const id of buckets.get((gx + dx) * 100003 + gy + dy) || []) {
          const [e, ax, ay, bx, by, acc, L] = segs[id];
          const L2 = L * L || 1e-9;
          const tt = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / L2));
          const dist = Math.hypot(ax + tt * (bx - ax) - px, ay + tt * (by - ay) - py);
          if (dist > radius) continue;
          const sb = (Math.atan2(bx - ax, by - ay) / D2R + 360) % 360;
          const tf = eLenP[e] > 0 ? (acc + tt * L) / eLenP[e] : 0;
          for (const fw of [true, false]) {
            if (!(S.eFlags[e] & (fw ? 1 : 2))) continue;
            const ang = angDiff(p.h, fw ? sb : sb + 180);
            if (ang > 50 && L > 3) continue;
            const a = fw ? 2 * e : 2 * e + 1;
            const em = (dist * dist) / 60 + ang / 25;
            const prev = best.get(a);
            if (!prev || em < prev.em) best.set(a, { a, t: fw ? tf : 1 - tf, em });
          }
        }
      }
      p.cands = [...best.values()].sort((x, y) => x.em - y.em).slice(0, 8);
    }
    // 3) Viterbi
    const reach = (a, budget) => { // a'nın varış düğümünden erişilen yaylar: yay -> {dist (yay başına), path}
      const out = new Map();
      const h0 = arcDir(a) ? G.eu[a >> 1] : G.ev[a >> 1];
      let frontier = [{ h: h0, dist: 0, path: [] }];
      for (let depth = 0; depth < 6 && frontier.length; depth++) {
        const next = [];
        for (const f of frontier) {
          for (let i = G.firstOut[f.h]; i < G.firstOut[f.h + 1]; i++) {
            const b = G.outArc[i];
            if (out.has(b) && out.get(b).dist <= f.dist) continue;
            out.set(b, { dist: f.dist, path: f.path });
            const nd = f.dist + arcLen(b);
            if (nd <= budget && depth < 5) next.push({ h: arcDir(b) ? G.eu[b >> 1] : G.ev[b >> 1], dist: nd, path: [...f.path, b] });
          }
        }
        frontier = next;
      }
      return out;
    };
    let prev = null;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      for (const c of p.cands) { c.cost = Infinity; c.from = -1; c.via = null; }
      if (prev && prev.cands.length) {
        const dd = p.d - prev.d;
        prev.cands.forEach((pc, k) => {
          if (!isFinite(pc.cost)) return;
          const lenA = arcLen(pc.a);
          let R2 = null;
          for (const c of p.cands) {
            let g = null, via = null;
            if (c.a === pc.a && c.t >= pc.t - 0.02) g = (c.t - pc.t) * lenA;
            else {
              R2 ??= reach(pc.a, dd + 40);
              const r = R2.get(c.a);
              if (r) { g = (1 - pc.t) * lenA + r.dist + c.t * arcLen(c.a); via = r.path; }
            }
            if (g == null) continue;
            const cost = pc.cost + c.em + Math.abs(g - dd) / 3 + (via ? via.length * 0.5 : 0);
            if (cost < c.cost) { c.cost = cost; c.from = k; c.via = via; }
          }
        });
      }
      if (!p.cands.some((c) => isFinite(c.cost))) { // kopukluk: yeni koşu başlat
        p.brk = true;
        for (const c of p.cands) { c.cost = c.em; c.from = -1; c.via = null; }
      }
      prev = p;
    }
    // 4) geri izleme
    const chosen = new Array(pts.length).fill(null);
    let k = -1;
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      if (k < 0 || !p.cands[k]) {
        k = -1;
        let bc = Infinity;
        p.cands.forEach((c, n) => { if (c.cost < bc) { bc = c.cost; k = n; } });
        if (k < 0) continue;
      }
      chosen[i] = p.cands[k];
      k = p.cands[k].from;
    }
    // 5) segmentler ve kavşaklar
    const outSegs = [], junctions = [];
    let cur = null; // {a, f0 (yay oranı), d0}
    const close = (f1, d1) => { if (cur && d1 > cur.d0) { const fr = Math.max(0, f1 - cur.f0); outSegs.push(segStat(G, cur.a, fr, cur.d0, d1)); } cur = null; };
    for (let i = 0; i < pts.length; i++) {
      const c = chosen[i], p = pts[i];
      if (!c) { if (cur) close(chosen[i - 1].t, pts[i - 1].d); continue; }
      const linked = cur && i > 0 && chosen[i - 1] && !p.brk && c.from >= 0;
      if (!linked) { if (cur) close(chosen[i - 1]?.t ?? cur.f0, pts[i - 1].d); cur = { a: c.a, f0: c.t, d0: p.d }; continue; }
      if (c.a === cur.a && !c.via) continue;
      // yay değişti: pc.a -> via... -> c.a
      const pc = chosen[i - 1];
      const chain = [pc.a, ...(c.via || []), c.a];
      const lens = [(1 - pc.t) * arcLen(pc.a), ...(c.via || []).map(arcLen)];
      const tot = lens.reduce((x, y) => x + y, 0) + c.t * arcLen(c.a);
      const span = p.d - pts[i - 1].d;
      const scale = tot > 0 ? span / tot : 0;
      let d = pts[i - 1].d;
      for (let n = 0; n < chain.length - 1; n++) {
        d += lens[n] * scale;
        close(1, d);
        const jn = junctionAt(G, chain[n], chain[n + 1], d);
        if (jn) junctions.push(jn);
        cur = { a: chain[n + 1], f0: 0, d0: d };
      }
    }
    if (cur) close(chosen[pts.length - 1]?.t ?? 1, total);
    const cover = coverOf(outSegs);
    return { segs: outSegs.map(({ a, ...s }) => s), junctions, cover, matchedM: cover.reduce((x, [a, b]) => x + b - a, 0), totalM: total };
  }

  function info(G) { return { V: G.V, E: G.E, bbox: G.meta.bbox, built: G.meta.built, attribution: G.meta.attribution, osm: G.meta.osm }; }

  return { gunzip, decode, snap, routeLevels, matchRoute, edgeCoords, info, SEC_PER_RISK, CLASS_MULT };
}

/**
 * Yönlendirici: mümkünse Web Worker'da (ana iş parçacığı kilitlenmez), değilse aynı iş parçacığında.
 * load(arrayBuffer gzip|ham) -> Promise<info>; route(a, b, opts) -> Promise<routeLevels sonucu>
 */
export function createRouter({ useWorker = true } = {}) {
  const core = routerCore();
  let G = null, worker = null, seq = 0;
  const pending = new Map();
  if (useWorker && typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
    try {
      const src = `const core = (${routerCore.toString()})();
let G = null;
self.onmessage = async (ev) => {
  const { id, cmd, buf, args } = ev.data;
  try {
    let res;
    if (cmd === 'load') { G = core.decode(await core.gunzip(buf)); res = core.info(G); }
    else if (cmd === 'route') res = core.routeLevels(G, ...args);
    else if (cmd === 'match') res = args[0].map((c) => (c ? core.matchRoute(G, c) : null));
    self.postMessage({ id, res });
  } catch (e) { self.postMessage({ id, err: String((e && e.message) || e) }); }
};`;
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = (ev) => { const p = pending.get(ev.data.id); if (!p) return; pending.delete(ev.data.id); ev.data.err ? p.reject(new Error(ev.data.err)) : p.resolve(ev.data.res); };
      worker.onerror = (ev) => { for (const p of pending.values()) p.reject(new Error(ev.message || 'worker hatası')); pending.clear(); worker = null; };
    } catch { worker = null; }
  }
  const call = (cmd, payload) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); worker.postMessage({ id, cmd, ...payload }); });
  let buffer = null;
  return {
    get inWorker() { return !!worker; },
    async load(buf) {
      buffer = buf;
      if (worker) {
        try { return await call('load', { buf }); } catch (e) { console.warn('Rota worker kullanılamadı, ana iş parçacığında devam:', e.message); worker?.terminate(); worker = null; }
      }
      G = core.decode(await core.gunzip(buffer));
      return core.info(G);
    },
    async route(a, b, opts) {
      if (worker) {
        try { return await call('route', { args: [a, b, opts] }); } catch (e) {
          console.warn('Rota worker hatası, ana iş parçacığında deneniyor:', e.message);
          worker?.terminate(); worker = null;
        }
      }
      if (!G) G = core.decode(await core.gunzip(buffer));
      return core.routeLevels(G, a, b, opts);
    },
    /** Rota koordinat listelerini grafiğe eşle (map-matching). coordsList: [[[lon,lat],...], ...] -> [{segs, junctions, cover, ...}] */
    async match(coordsList) {
      if (worker) {
        try { return await call('match', { args: [coordsList] }); } catch (e) {
          console.warn('Rota worker hatası (eşleme), ana iş parçacığında deneniyor:', e.message);
          worker?.terminate(); worker = null;
        }
      }
      if (!G) G = core.decode(await core.gunzip(buffer));
      return coordsList.map((c) => (c ? core.matchRoute(G, c) : null));
    },
    terminate() { worker?.terminate(); worker = null; },
  };
}

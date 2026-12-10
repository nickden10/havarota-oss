// Bağımlılıksız, akışlı OSM PBF okuyucu (yalnız Node; node:zlib). Yalnızca rota grafiği çıkarmak için
// gereken alt küme: DenseNodes/Node (id, konum, etiket), Way (id, etiket, düğüm listesi),
// Relation (id, etiket, üyeler). Biçim: https://wiki.openstreetmap.org/wiki/PBF_Format
import fs from 'node:fs';
import zlib from 'node:zlib';

/** Protobuf okuyucu: 64 bit tamsayılar Number (2^53'e kadar kesin; OSM id'leri için yeterli) */
class Pb {
  constructor(buf, start = 0, end = buf.length) { this.b = buf; this.p = start; this.e = end; }
  more() { return this.p < this.e; }
  varint() {
    const b = this.b;
    let x = b[this.p++];
    if (x < 0x80) return x;
    x &= 0x7f;
    let mul = 128;
    for (;;) {
      const c = b[this.p++];
      x += (c & 0x7f) * mul;
      if (c < 0x80) return x;
      mul *= 128;
    }
  }
  svarint() { const n = this.varint(); return n % 2 ? -(n + 1) / 2 : n / 2; }
  key() { const k = this.varint(); return [Math.floor(k / 8), k & 7]; }
  bytes() { const n = this.varint(); const s = this.p; this.p += n; return [s, this.p]; }
  skip(wt) {
    if (wt === 0) this.varint();
    else if (wt === 1) this.p += 8;
    else if (wt === 2) { const n = this.varint(); this.p += n; }
    else if (wt === 5) this.p += 4;
    else throw new Error('protobuf: bilinmeyen tel tipi ' + wt);
  }
  packed(signedDelta = false) {
    const [s, e] = this.bytes();
    const out = [];
    const save = this.p;
    this.p = s;
    let acc = 0;
    while (this.p < e) {
      if (signedDelta) { acc += this.svarint(); out.push(acc); } else out.push(this.varint());
    }
    this.p = save;
    return out;
  }
}

function blobData(buf) {
  const pb = new Pb(buf);
  let raw = null, z = null;
  while (pb.more()) {
    const [f, wt] = pb.key();
    if (f === 1 && wt === 2) { const [s, e] = pb.bytes(); raw = buf.subarray(s, e); }
    else if (f === 3 && wt === 2) { const [s, e] = pb.bytes(); z = buf.subarray(s, e); }
    else pb.skip(wt);
  }
  if (raw) return raw;
  if (z) return zlib.inflateSync(z);
  throw new Error('PBF: desteklenmeyen sıkıştırma (yalnız raw/zlib)');
}

function parseBlock(buf, h) {
  const pb = new Pb(buf);
  const strings = [];
  const groups = [];
  let gran = 100, latOff = 0, lonOff = 0;
  while (pb.more()) {
    const [f, wt] = pb.key();
    if (f === 1 && wt === 2) {
      const [s, e] = pb.bytes();
      const st = new Pb(buf, s, e);
      while (st.more()) { const [ff, w2] = st.key(); if (ff === 1) { const [a, b] = st.bytes(); strings.push(buf.toString('utf8', a, b)); } else st.skip(w2); }
    } else if (f === 2 && wt === 2) groups.push(pb.bytes());
    else if (f === 17) gran = pb.varint();
    else if (f === 19) latOff = pb.varint();
    else if (f === 20) lonOff = pb.varint();
    else pb.skip(wt);
  }
  const deg = (v, off) => (off + gran * v) * 1e-9;
  const tagsOf = (keys, vals) => { const t = {}; for (let i = 0; i < keys.length; i++) t[strings[keys[i]]] = strings[vals[i]]; return t; };
  for (const [gs, ge] of groups) {
    const g = new Pb(buf, gs, ge);
    while (g.more()) {
      const [f, wt] = g.key();
      if (f === 2 && wt === 2 && h.node) { // DenseNodes
        const [s, e] = g.bytes();
        const d = new Pb(buf, s, e);
        let ids = [], lats = [], lons = [], kv = [];
        while (d.more()) {
          const [ff, w2] = d.key();
          if (ff === 1) ids = d.packed(true);
          else if (ff === 8) lats = d.packed(true);
          else if (ff === 9) lons = d.packed(true);
          else if (ff === 10) kv = d.packed(false);
          else d.skip(w2);
        }
        let k = 0;
        for (let i = 0; i < ids.length; i++) {
          let tags = null;
          if (kv.length) {
            while (kv[k] !== 0) { (tags ??= {})[strings[kv[k]]] = strings[kv[k + 1]]; k += 2; }
            k++;
          }
          h.node(ids[i], deg(lats[i], latOff), deg(lons[i], lonOff), tags);
        }
      } else if (f === 1 && wt === 2 && h.node) { // tekil Node
        const [s, e] = g.bytes();
        const n = new Pb(buf, s, e);
        let id = 0, lat = 0, lon = 0, keys = [], vals = [];
        while (n.more()) {
          const [ff, w2] = n.key();
          if (ff === 1) id = n.svarint(); else if (ff === 2) keys = n.packed(); else if (ff === 3) vals = n.packed();
          else if (ff === 8) lat = n.svarint(); else if (ff === 9) lon = n.svarint(); else n.skip(w2);
        }
        h.node(id, deg(lat, latOff), deg(lon, lonOff), keys.length ? tagsOf(keys, vals) : null);
      } else if (f === 3 && wt === 2 && h.way) {
        const [s, e] = g.bytes();
        const w = new Pb(buf, s, e);
        let id = 0, keys = [], vals = [], refs = [];
        while (w.more()) {
          const [ff, w2] = w.key();
          if (ff === 1) id = w.varint(); else if (ff === 2) keys = w.packed(); else if (ff === 3) vals = w.packed();
          else if (ff === 8) refs = w.packed(true); else w.skip(w2);
        }
        h.way(id, tagsOf(keys, vals), refs);
      } else if (f === 4 && wt === 2 && h.relation) {
        const [s, e] = g.bytes();
        const r = new Pb(buf, s, e);
        let id = 0, keys = [], vals = [], roles = [], mem = [], types = [];
        while (r.more()) {
          const [ff, w2] = r.key();
          if (ff === 1) id = r.varint(); else if (ff === 2) keys = r.packed(); else if (ff === 3) vals = r.packed();
          else if (ff === 8) roles = r.packed(); else if (ff === 9) mem = r.packed(true); else if (ff === 10) types = r.packed();
          else r.skip(w2);
        }
        h.relation(id, tagsOf(keys, vals), mem.map((ref, i) => ({ type: ['node', 'way', 'relation'][types[i]], ref, role: strings[roles[i]] })));
      } else g.skip(wt);
    }
  }
}

/** Dosyayı baştan sona okur; handlers: { node(id,lat,lon,tags|null), way(id,tags,refs), relation(id,tags,members) } */
export function readPbf(file, handlers) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const lenBuf = Buffer.alloc(4);
  let pos = 0;
  try {
    while (pos < size) {
      fs.readSync(fd, lenBuf, 0, 4, pos); pos += 4;
      const hl = lenBuf.readUInt32BE(0);
      const hb = Buffer.alloc(hl); fs.readSync(fd, hb, 0, hl, pos); pos += hl;
      const hp = new Pb(hb);
      let type = '', dsize = 0;
      while (hp.more()) {
        const [f, wt] = hp.key();
        if (f === 1) { const [s, e] = hp.bytes(); type = hb.toString('utf8', s, e); } else if (f === 3) dsize = hp.varint(); else hp.skip(wt);
      }
      const db = Buffer.alloc(dsize); fs.readSync(fd, db, 0, dsize, pos); pos += dsize;
      if (type === 'OSMData') parseBlock(blobData(db), handlers);
      handlers.progress?.(pos, size);
    }
  } finally { fs.closeSync(fd); }
}

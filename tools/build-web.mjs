// Sunucusuz tek dosya sürümü üretir: web/index.html
// lib/ altındaki ortak modülleri (geo, profile, dem, dem-web, providers, risk, router-web, plan-local, plan) bağımlılıksız küçük bir
// paketleyiciyle tek <script> içine gömer ve public/index.html arayüzünü yeniden kullanır.
// Çalıştırma: node tools/build-web.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = ['geo', 'profile', 'dem', 'dem-web', 'providers', 'risk', 'router-web', 'plan-local', 'plan'];
const ASSETS = ['manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'favicon.svg', 'favicon-32.png', 'favicon-16.png'];
const id = (n) => '__m_' + n.replace(/\W/g, '_');

let bundle = '';
for (const name of ORDER) {
  let src = fs.readFileSync(path.join(ROOT, 'lib', name + '.js'), 'utf8');
  const exportsList = [];
  src = src.replace(/^import\s*\{([^}]+)\}\s*from\s*'\.\/([\w-]+)\.js';\s*$/gm, (_, names, dep) => {
    if (!ORDER.includes(dep)) throw new Error(`${name}: bilinmeyen bağımlılık ${dep}`);
    return `const {${names}} = ${id(dep)};`;
  });
  if (/^import\s/m.test(src)) throw new Error(`${name}: desteklenmeyen import`);
  src = src.replace(/^export\s+(async\s+function|function|const|let|class)\s+([\w$]+)/gm, (_, kw, n) => { exportsList.push(n); return `${kw} ${n}`; });
  if (/^export\s/m.test(src)) throw new Error(`${name}: desteklenmeyen export`);
  bundle += `\n// ---- lib/${name}.js ----\nconst ${id(name)} = (() => {\n${src}\nreturn { ${exportsList.join(', ')} };\n})();\n`;
}
bundle += `
// ---- tarayıcı bağlantısı ----
${id('providers')}.setDemSource(${id('dem-web')}.demElevations);
${id('plan')}.setLocalCandidates(${id('plan-local')}.localCandidates);
${id('plan')}.setGraphMetrics(${id('plan-local')}.graphMetrics);
window.HavaRotaLocal = {
  plan: (opts) => ${id('plan')}.plan(opts),
  conditions: (near, opts) => ${id('risk')}.roadConditions(near, opts),
  suggest: (q, opts) => ${id('providers')}.suggest(q, opts),
  ankara: { load: (o) => ${id('plan-local')}.loadAnkaraGraph(o), configure: (o) => ${id('plan-local')}.configureLocalGraph(o), candidates: (a, b, o) => ${id('plan-local')}.localCandidates(a, b, o), info: () => ${id('plan-local')}.localGraphInfo(), levels: ${id('plan-local')}.LOCAL_LEVELS, inBbox: (p) => ${id('plan-local')}.inAnkara(p) },
  scenarios: () => ({ live: 'Canlı tahmin', ...Object.fromEntries(Object.entries(${id('risk')}.SCENARIOS).map(([k, v]) => [k, v.label])) }),
};
`;

let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const marker = '<script>\nconst $ = ';
if (!html.includes(marker)) throw new Error('arayüz işaretçisi bulunamadı');
html = html.replace(marker, `<script>\n"use strict";${bundle.replace(/<\/script/gi, '<\\/script')}\n</script>\n${marker}`);
html = html.replace('<!doctype html>', `<!doctype html>\n<!-- OTOMATİK ÜRETİLDİ: node tools/build-web.mjs — düzenlemeyi lib/ ve public/index.html üzerinde yapın. ${new Date().toISOString().slice(0, 10)} -->`);
fs.mkdirSync(path.join(ROOT, 'web'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'web', 'index.html'), html);
// Ana ekrana ekleme dosyaları (manifest + ikonlar) public/ ile aynı
for (const f of ASSETS) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(ROOT, 'web', f));
// Ankara yol ağı (tools/build-ankara-graph.mjs çıktısı) web/ altında durmalı; arayüz onu ankara-graph.bin.gz olarak indirir
if (!fs.existsSync(path.join(ROOT, 'web', 'ankara-graph.bin.gz'))) console.warn('UYARI: web/ankara-graph.bin.gz yok — node tools/build-ankara-graph.mjs çalıştırın (yerel motor devre dışı kalır).');
console.log(`web/index.html yazıldı (${(html.length / 1024).toFixed(0)} KB)`);

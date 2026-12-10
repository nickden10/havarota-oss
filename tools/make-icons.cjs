// public/icon.svg -> PNG ikonlar (Playwright ile rasterleştirir). Çalıştırma: node tools/make-icons.cjs
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..');
(async () => {
  const svg = fs.readFileSync(path.join(ROOT, 'public', 'icon.svg'), 'utf8');
  const b = await chromium.launch();
  const p = await b.newPage();
  for (const [name, size, pad] of [['icon-180.png', 180, 0], ['icon-192.png', 192, 0], ['icon-512.png', 512, 0], ['icon-maskable-512.png', 512, 0.1]]) {
    await p.setViewportSize({ width: size, height: size });
    const inner = Math.round(size * (1 - 2 * pad));
    await p.setContent(`<body style="margin:0;background:#0b1017;display:grid;place-items:center;height:${size}px">
      <div style="width:${inner}px;height:${inner}px">${svg.replace('<svg ', `<svg width="${inner}" height="${inner}" `)}</div></body>`);
    await p.screenshot({ path: path.join(ROOT, 'public', name), omitBackground: false });
    console.log(name);
  }
  await b.close();
})();

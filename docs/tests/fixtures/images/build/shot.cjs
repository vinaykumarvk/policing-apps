// Screenshot local synthetic HTML pages to PNG (JavaScript disabled, no network). usage: node shot.cjs <in.html> <out.png> <w> <h> ...
const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch();
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 4) {
    const ctx = await b.newContext({ javaScriptEnabled: false, offline: true, viewport: { width: +a[i + 2], height: +a[i + 3] } });
    const p = await ctx.newPage();
    await p.goto("file://" + a[i]);
    await p.screenshot({ path: a[i + 1], fullPage: false });
    await ctx.close();
    console.log("wrote", a[i + 1]);
  }
  await b.close();
})();

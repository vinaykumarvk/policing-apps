// Render local sanitised HTML files to PDF with Playwright Chromium (JavaScript disabled, no network).
// usage: node html2pdf.cjs <in.html> <out.pdf> [<in.html> <out.pdf> ...]
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ javaScriptEnabled: false, offline: true });
  const page = await ctx.newPage();
  await page.route("**/*", (r) => (r.request().url().startsWith("file://") ? r.continue() : r.abort()));
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) {
    await page.goto("file://" + a[i], { waitUntil: "load" });
    await page.pdf({ path: a[i + 1], format: "A4", margin: { top: "1.5cm", bottom: "1.5cm", left: "0.5cm", right: "0.5cm" }, displayHeaderFooter: true,
      headerTemplate: "<span></span>", footerTemplate: "<div style='font-size:8pt;width:100%;text-align:center'>Page <span class='pageNumber'></span> of <span class='totalPages'></span></div>" });
    console.log("wrote", a[i + 1]);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });

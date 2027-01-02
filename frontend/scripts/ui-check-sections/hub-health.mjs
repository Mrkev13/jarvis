// Zdraví Hubu (/system-health): přehled záloh a obnovy, plánovače, chyb a DB; desktop i mobil, i stav s chybou.
export default async function hubHealthSection({ open, check, eventually, OUT, MOCK }) {
  for (const width of [1366, 390]) {
    const { ctx, page, errors } = await open("/system-health", { width, height: width < 500 ? 844 : 900 });
    check(`zdraví hubu ${width}: nadpis`, await page.getByRole("heading", { level: 1, name: "Zdraví Hubu" }).isVisible());
    check(`zdraví hubu ${width}: načteno`, await eventually(async () => (await page.locator("[data-hub-health]").count()) === 1, 8000));
    for (const s of ["backup", "scheduler", "errors", "database"]) {
      check(`zdraví hubu ${width}: sekce ${s}`, await page.locator(`[data-hub-section="${s}"]`).isVisible());
    }
    check(`zdraví hubu ${width}: obnova neevidovaná`,
      (await page.locator('[data-hub-row="backup:restore"]').innerText()).includes("Hub ji neeviduje"));
    check(`zdraví hubu ${width}: velikost DB`, /MB/.test(await page.locator('[data-hub-row="db:size"]').innerText()));
    check(`zdraví hubu ${width}: úlohy plánovače`, (await page.locator('[data-hub-row^="job:"]').count()) === 5);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`zdraví hubu ${width}: bez vodorovného posuvu`, overflow <= 1, `přesah ${overflow}px`);
    await page.screenshot({ path: `${OUT}system-health-${width}.png`, fullPage: true });
    check(`zdraví hubu ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/hub-health?state=critical`);
  try {
    const { ctx, page } = await open("/system-health", { width: 1366 });
    check("zdraví hubu: stav s chybou", await eventually(async () =>
      (await page.locator('[data-hub-health="critical"]').count()) === 1, 8000));
    check("zdraví hubu: počet chyb", (await page.locator('[data-hub-section="errors"]').innerText()).includes("2 aktivní chyby"));
    await page.screenshot({ path: `${OUT}system-health-critical-1366.png`, fullPage: true });
    await ctx.close();
  } finally {
    await fetch(`${MOCK}/__mock/hub-health?state=ok`);
  }
}

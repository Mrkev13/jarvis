// Offline režim Dnes / Inbox: výpadek API (požadavky na mock se zahodí jako bez sítě) → snímek ze zařízení,
// zápisy Inboxu do fronty, po návratu spojení se odešlou právě jednou.
export default async function pwaOfflineSection({ open, check, eventually, OUT, MOCK }) {
  const cut = (page) => page.route(`${MOCK}/**`, (r) => r.abort("internetdisconnected"));
  // Dnes
  for (const width of [1366, 390]) {
    const { ctx, page, errors } = await open("/today", { width, height: width < 500 ? 844 : 900 });
    await page.locator("#today-next-title").waitFor({ timeout: 8000 }).catch(() => undefined);
    await cut(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    const banner = page.locator("[data-offline-banner]");
    check(`offline dnes ${width}: pruh se snímkem`, await eventually(async () => (await banner.count()) === 1, 8000));
    check(`offline dnes ${width}: text pruhu`, /Offline – data z \d{2}:\d{2}/.test(await banner.innerText().catch(() => "")));
    const stored = await page.evaluate(() => localStorage.getItem("standa-hub:offline:snap:today") || "");
    check(`offline dnes ${width}: snímek bez částek a Financí`, stored.length > 0 && !/Kč|CZK|EUR|"area":"finance"/.test(stored));
    check(`offline dnes ${width}: data ze snímku`, await page.locator("#today-next-title").isVisible());
    await page.screenshot({ path: `${OUT}offline-today-${width}.png`, fullPage: true });
    if (width === 1366) {
      // regrese: otevřená stránka, výpadek, „Obnovit“ selže nad načtenými daty → pruh i bez reloadu stránky
      await page.unroute(`${MOCK}/**`);
      await page.reload({ waitUntil: "networkidle" });
      await page.locator("#today-next-title").waitFor({ timeout: 8000 }).catch(() => undefined);
      check("offline dnes: online bez pruhu", (await banner.count()) === 0);
      await cut(page);
      await page.getByRole("button", { name: "Obnovit", exact: true }).first().click();
      check("offline dnes: selhané obnovení ukáže pruh", await eventually(async () => (await banner.count()) === 1, 8000));
    }
    check(`offline dnes ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  // Inbox: zachycení a vyřízení offline → fronta → po připojení odesláno jednou
  await fetch(`${MOCK}/__mock/inbox/reset`);
  try {
    const { ctx, page, errors } = await open("/inbox", { width: 390, height: 844 });
    await page.getByTestId("inbox-text").first().waitFor({ timeout: 8000 });
    await cut(page);
    // regrese: přepnutí na Archiv při výpadku neukáže (ani neuloží) nezpracované položky pod Archivem
    await page.getByRole("tab", { name: /Archiv/ }).click();
    await page.waitForTimeout(600);
    check("offline inbox: archiv bez snímku neukáže cizí pohled",
      !(await page.getByTestId("inbox-text").allInnerTexts()).includes("Podívat se na nový rozvrh"));
    check("offline inbox: archiv nemá chybný snímek",
      (await page.evaluate(() => localStorage.getItem("standa-hub:offline:snap:inbox:archived"))) === null);
    await page.getByRole("tab", { name: /Nezpracované/ }).click();
    check("offline inbox: nezpracované ze snímku s časem", await eventually(async () =>
      /Offline – data z \d{2}:\d{2}/.test(await page.locator("[data-offline-banner]").innerText().catch(() => "")), 5000));
    await page.getByTestId("inbox-text").first().waitFor({ timeout: 5000 });
    await page.getByTestId("inbox-input").fill("Nápad bez signálu");
    await page.getByTestId("inbox-save").click();
    const queue = page.locator("[data-offline-queue]");
    check("offline inbox: zachycení ve frontě", await eventually(async () => (await queue.count()) === 1, 5000));
    await page.getByRole("button", { name: "Vyřízeno: Podívat se na nový rozvrh" }).click();
    check("offline inbox: fronta má 2 změny", await eventually(async () => (await queue.locator("li").count()) === 2, 5000));
    check("offline inbox: pruh čekajících", (await page.locator("[data-offline-banner]").innerText()).includes("Čeká na odeslání: 2"));
    check("offline inbox: textové pole vyprázdněné", (await page.getByTestId("inbox-input").inputValue()) === "");
    await page.screenshot({ path: `${OUT}offline-inbox-queued-390.png`, fullPage: true });
    // druhé odeslání ze stejné fronty (jiná záložka / reload) nesmí nic zdvojit
    await page.unroute(`${MOCK}/**`);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    check("offline inbox: fronta odeslaná", await eventually(async () => (await queue.count()) === 0, 8000));
    check("offline inbox: nová položka v Inboxu", await eventually(async () =>
      (await page.getByTestId("inbox-text").allInnerTexts()).includes("Nápad bez signálu"), 5000));
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForTimeout(500);
    const stats = await (await fetch(`${MOCK}/__mock/inbox/stats`)).json();
    check("offline inbox: zachycení odesláno právě jednou", stats.posts === 1 && stats.items === 2, JSON.stringify(stats));
    check("offline inbox: vyřízená položka zmizela z nezpracovaných",
      !(await page.getByTestId("inbox-text").allInnerTexts()).includes("Podívat se na nový rozvrh"));
    await page.screenshot({ path: `${OUT}offline-inbox-synced-390.png`, fullPage: true });
    check("offline inbox: bez chyb JS", errors.length === 0, errors.join("; "));
    // odhlášení / vypršené přihlášení: stránka přihlášení smaže snímky i frontu ze zařízení
    check("offline: před odhlášením snímek existuje", await page.evaluate(() =>
      Object.keys(localStorage).some((k) => k.startsWith("standa-hub:offline:"))));
    await ctx.addCookies([{ name: "standa_hub_session", value: "expired", domain: "127.0.0.1", path: "/" }]);
    await page.goto(`${page.url().split("/inbox")[0]}/login`, { waitUntil: "networkidle" });
    check("offline: odhlášení smaže snímky i frontu", await eventually(async () => !(await page.evaluate(() =>
      Object.keys(localStorage).some((k) => k.startsWith("standa-hub:offline:")))), 5000));
    await ctx.close();
  } finally {
    await fetch(`${MOCK}/__mock/inbox/reset`);
  }
}

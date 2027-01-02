// MRK-255: rozpočty kategorií na /finance – nastavení, úprava a zrušení limitu, stav přes / v limitu, upozornění jen
// ve Finance UI, limit platí i další měsíc, validace částky, mobil bez přetečení. Mock: mock-api-routes/mrk-255-….
export default async function financeBudgetsSection({ open, check, eventually, OUT, MOCK }) {
  for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobil", { width: 390, height: 844 }]]) {
    await fetch(`${MOCK}/__mock/finance-budgets/reset`);
    const { ctx, page, errors } = await open("/finance", viewport);
    check(`rozpočty ${label}: sekce`, await eventually(() => page.getByRole("heading", { name: "Rozpočty · Říjen 2026" }).isVisible(), 6000));
    check(`rozpočty ${label}: prázdný stav`, await page.getByText("Pro tenhle měsíc nemáš nastavený žádný limit.").isVisible());
    const form = page.getByRole("form", { name: "Nastavit rozpočet" });
    await form.getByLabel("Výdajová oblast").selectOption({ label: "Potraviny" });
    await form.getByLabel(/Měsíční limit/).fill("1");
    await form.getByRole("button", { name: "Uložit limit" }).click();
    const cards = page.getByRole("list", { name: "Rozpočty kategorií" }).locator(":scope > li");
    check(`rozpočty ${label}: limit uložen, přes limit + upozornění`, await eventually(async () => (await cards.count()) === 1
      && await cards.first().getByText("Přes limit").isVisible()
      && await page.getByRole("status").filter({ hasText: "přes limit: 1" }).isVisible(), 4000));
    check(`rozpočty ${label}: jiná měna a bez limitu`, await page.getByText("Výdaje v jiné měně se do rozpočtů v Kč nepočítají: 1.").isVisible()
      && await page.getByText(/Bez limitu: Doprava/).isVisible());
    await cards.first().getByRole("button", { name: "Upravit" }).click();
    await form.getByLabel(/Měsíční limit/).fill("1 000 000");
    await form.getByRole("button", { name: "Uložit limit" }).click();
    check(`rozpočty ${label}: úprava limitu → v limitu`, await eventually(async () => await cards.first().getByText("V limitu").isVisible()
      && await cards.first().getByText(/^Zbývá /).isVisible(), 4000));
    await form.getByLabel("Výdajová oblast").selectOption({ label: "Doprava" });
    await form.getByLabel(/Měsíční limit/).fill("abc");
    await form.getByRole("button", { name: "Uložit limit" }).click();
    check(`rozpočty ${label}: validace částky`, await eventually(() => page.getByText("Zadej kladnou částku", { exact: false }).isVisible(), 2000));
    await page.getByRole("button", { name: "Rozpočty o měsíc dopředu" }).click();
    check(`rozpočty ${label}: limit platí i další měsíc`, await eventually(async () => await page.getByRole("heading", { name: "Rozpočty · Listopad 2026" }).isVisible()
      && (await cards.count()) === 1, 4000));
    await page.getByRole("button", { name: "Rozpočty o měsíc zpět" }).click();
    await eventually(() => page.getByRole("heading", { name: "Rozpočty · Říjen 2026" }).isVisible(), 4000);
    check(`rozpočty ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.getByRole("heading", { name: "Rozpočty · Říjen 2026" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}finance-budgets-${label === "desktop" ? "desktop" : "mobile"}.png` });
    await cards.first().getByRole("button", { name: /Zrušit od/ }).click();
    check(`rozpočty ${label}: zrušení limitu`, await eventually(() => page.getByText("Pro tenhle měsíc nemáš nastavený žádný limit.").isVisible(), 4000));
    check(`rozpočty ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/finance-budgets/reset`);
}

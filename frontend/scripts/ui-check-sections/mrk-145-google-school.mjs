// MRK-145: karta „Zápis do Google Kalendáře“ → sekce Školní termíny v Googlu (zapnutí přes potvrzení), desktop i mobil.
export default async function ({ open, check, OUT, MOCK }) {
  for (const width of [1366, 390]) {
    await fetch(`${MOCK}/__mock/145/on`);
    const { ctx, page } = await open("/calendar", { width });
    const section = page.locator("[data-google-school]");
    await section.waitFor({ timeout: 10000 }).catch(() => {});
    check(`google termíny ${width}: sekce viditelná`, await section.isVisible());
    check(`google termíny ${width}: vypnuto`, (await page.getByTestId("google-school-state").textContent()) === "vypnuto");
    await section.getByRole("button", { name: "Zapisovat školní termíny do Googlu" }).click();
    const dialog = page.getByRole("dialog");
    check(`google termíny ${width}: potvrzení bez obsahu zadání`, (await dialog.textContent()).includes("bez obsahu zadání"));
    await dialog.getByRole("button", { name: "Zapnout" }).click();
    await page.getByTestId("google-school-state").filter({ hasText: "zapnuto" }).waitFor({ timeout: 10000 }).catch(() => {});
    check(`google termíny ${width}: zapnuto`, (await page.getByTestId("google-school-state").textContent()) === "zapnuto");
    check(`google termíny ${width}: počet v Googlu`, (await section.textContent()).includes("V Googlu 3 události školních termínů"));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    check(`google termíny ${width}: bez vodorovného přetečení`, !overflow);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}mrk-145-google-school-${width}.png`, fullPage: true });
    await ctx.close();
    await fetch(`${MOCK}/__mock/145/reset`);
  }
}

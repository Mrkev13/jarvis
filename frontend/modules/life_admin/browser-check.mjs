// MRK-34: prohlížečová kontrola Předplatného a dokladů proti SKUTEČNÉMU backendu (ne mock) – založení předplatného
// a dokladu, „Zaplaceno" posune platbu, archivace a obnovení, akce z Dnes, vyhledávání, mobil.
//
// Předpoklady (čerstvá scratch DB, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/la.db AUTH_PIN_HASH= SCHEDULER_ENABLED=false \
//     REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/life_admin/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stubLongRequests } from "../../scripts/network-stubs.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const BASE = process.env.UI_BASE_URL || "http://127.0.0.1:3000";
const API = process.env.API_URL || "http://127.0.0.1:8000";
const OUT = fileURLToPath(new URL("../../scripts/.ui-check/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " – " + detail : ""}`); };
async function open(path, width = 1366) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", hasTouch: width < 500 });
  await stubLongRequests(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  return { ctx, page, errors };
}
const api = async (p) => (await fetch(API + p)).json();
const isoIn = (days) => {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Prague" }));
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// 1) /life-admin: předplatné na dnes + za 2 měsíce, doklad brzy končící; Zaplaceno; archivace a obnovení
{
  const { ctx, page, errors } = await open("/life-admin");
  check("life-admin: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Předplatné a doklady");
  const subForm = page.locator("form").first();
  const addSub = async (name, amount, date, interval = "monthly") => {
    await subForm.getByLabel("Název").fill(name);
    await subForm.getByLabel("Interval").selectOption(interval);
    await subForm.getByLabel("Částka").fill(amount);
    await subForm.getByLabel("Další platba").fill(date);
    await subForm.getByRole("button", { name: "Přidat předplatné" }).click();
    await page.getByTestId("subscription-name").getByText(name, { exact: true }).waitFor({ timeout: 5000 });
  };
  await addSub("Spotify", "199", isoIn(0));
  await addSub("Doména", "350,50", isoIn(60), "yearly"); // 350,50 / 12 = 29,21 → 199 + 29,21
  const docForm = page.locator("form").nth(1);
  await docForm.getByLabel("Název").fill("Občanka");
  await docForm.getByLabel("Druh").selectOption("id_card");
  await docForm.getByLabel("Platí do").fill(isoIn(20));
  await docForm.getByRole("button", { name: "Přidat doklad" }).click();
  await page.getByTestId("document-name").getByText("Občanka").waitFor({ timeout: 5000 });
  check("life-admin: doklad do 30 dní = brzy končí", (await page.getByTestId("document-state").innerText()) === "brzy končí");
  check("life-admin: měsíční součet v nadpisu", /měsíčně cca 228,21\sKč/.test(await page.locator("#life-subscriptions").innerText()),
    await page.locator("#life-subscriptions").innerText());
  check("life-admin: Zaplaceno jen u platby na řadě", (await page.getByRole("button", { name: "Zaplaceno: Doména" }).count()) === 0);
  await page.screenshot({ path: OUT + "life-admin-page.png", fullPage: true });
  await page.getByRole("button", { name: "Zaplaceno: Spotify" }).click();
  await page.getByRole("button", { name: "Zaplaceno: Spotify" }).waitFor({ state: "detached", timeout: 5000 });
  const spotify = (await api("/life-admin")).subscriptions.find((s) => s.name === "Spotify");
  check("life-admin: Zaplaceno posunulo platbu o měsíc", spotify.days_until >= 28, String(spotify.days_until));
  await page.getByRole("button", { name: "Archivovat předplatné: Doména" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByRole("button", { name: "Obnovit předplatné: Doména" }).waitFor({ timeout: 5000 });
  check("life-admin: archivované jde obnovit", true);
  await page.getByRole("button", { name: "Obnovit předplatné: Doména" }).click();
  await page.getByRole("button", { name: "Archivovat předplatné: Doména" }).waitFor({ timeout: 5000 });
  check("life-admin: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 2) Dnes: nové předplatné na dnes má tlačítko Zaplaceno přes manifest modulu
{
  await fetch(API + "/life-admin/subscriptions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Netflix", amount_minor: 28900, next_charge: isoIn(0) }) });
  const { ctx, page, errors } = await open("/today");
  const btn = page.getByRole("button", { name: /Zaplaceno/ }).first();
  await btn.waitFor({ timeout: 8000 }).catch(() => undefined);
  check("today: platba dnes s akcí Zaplaceno", (await btn.count()) === 1);
  await page.screenshot({ path: OUT + "life-admin-today.png", fullPage: true });
  if (await btn.count()) {
    await btn.click();
    await btn.waitFor({ state: "detached", timeout: 5000 }).catch(() => undefined);
    const netflix = (await api("/life-admin")).subscriptions.find((s) => s.name === "Netflix");
    check("today: Zaplaceno z Dnes posunulo platbu", netflix.days_until > 0, String(netflix.days_until));
  }
  check("today: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3) hledání: doklad a předplatné, proklik zvýrazní řádek
{
  const hits = await api("/search?q=obcanka");
  check("hledání: doklad nalezen", hits.results.some((r) => r.type === "life_document"), JSON.stringify(hits.results.map((r) => r.type)));
  const { ctx, page } = await open(hits.results[0].href);
  const row = page.locator('[data-search-target^="document-"]').first();
  check("hledání: odkaz vede na řádek dokladu", (await row.count()) === 1);
  await ctx.close();
}

// 4) mobil 390 px: bez vodorovného přetečení
{
  const { ctx, page, errors } = await open("/life-admin", 390);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného přetečení", overflow <= 1, String(overflow));
  check("mobil: bez chyb JS", errors.length === 0, errors.join(" | "));
  await page.screenshot({ path: OUT + "life-admin-mobile.png", fullPage: true });
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

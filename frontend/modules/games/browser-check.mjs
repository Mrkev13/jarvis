// MRK-254: prohlížečová kontrola Her proti SKUTEČNÉMU backendu (ne mock) – založení hry, spojení s aplikací PC a čas
// z jeho záznamů, filtr a řazení, dohrání, archivace a obnovení, mobil.
//
// Předpoklady (čerstvá scratch DB se spárovaným PC a jedním intervalem aplikace „cs2“, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/games.db AUTH_PIN_HASH= SCHEDULER_ENABLED=false \
//     REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   (seed: devices + device_app_sessions – viz GAMES_SEED níže, nebo spáruj skutečného agenta)
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/games/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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

{
  const { ctx, page, errors } = await open("/games");
  check("games: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Hry");
  const form = page.locator('section[aria-labelledby="game-form"] form'); // nadpis se mění (Nová hra / Upravit hru)
  const add = async (name, platform, status, extra = async () => undefined) => {
    await form.getByLabel("Název").fill(name);
    await form.getByLabel("Platforma").fill(platform);
    await form.getByLabel("Stav hry").selectOption(status);
    await extra();
    await form.getByRole("button", { name: "Přidat hru" }).click();
    await page.getByTestId("game-name").getByText(name, { exact: true }).waitFor({ timeout: 5000 });
  };
  await add("Counter-Strike 2", "PC", "playing", () => form.getByLabel("Aplikace na PC").selectOption("cs2"));
  await add("Zelda", "Switch", "wishlist", () => form.getByLabel("Hodnocení").selectOption("10"));
  const cs = page.locator('[data-search-target^="game-"]').filter({ hasText: "Counter-Strike 2" });
  check("čas z PC: agregace ze záznamů agenta", (await cs.getByTestId("game-meta").innerText()).includes("na PC 1 h 30 min"),
    await cs.getByTestId("game-meta").innerText());
  check("rozehrané nahoře", (await page.getByTestId("game-name").allInnerTexts())[0] === "Counter-Strike 2");
  await page.getByTestId("games-sort").selectOption("rating");
  await page.waitForFunction(() => document.querySelector('[data-testid="game-name"]')?.textContent === "Zelda");
  check("řazení podle hodnocení", true);
  await page.getByRole("search").getByLabel("Platforma").selectOption("Switch");
  await page.getByTestId("game-name").getByText("Counter-Strike 2").waitFor({ state: "detached", timeout: 5000 });
  check("filtr podle platformy", (await page.getByTestId("game-name").allInnerTexts()).join() === "Zelda");
  await page.getByRole("button", { name: "Zrušit filtr" }).click();
  await page.getByTestId("game-name").getByText("Counter-Strike 2").waitFor({ timeout: 5000 });

  // dohrání přes úpravu
  await page.getByRole("button", { name: "Upravit hru: Zelda" }).click();
  await form.getByLabel("Stav hry").selectOption("finished");
  await form.getByRole("button", { name: "Uložit změny" }).click();
  await page.locator('[data-search-target^="game-"]').filter({ hasText: "Zelda" }).getByText("dohráno", { exact: true }).waitFor({ timeout: 5000 });
  const zelda = (await api("/games")).games.find((g) => g.name === "Zelda");
  check("dohráno: doplněný den dohrání", Boolean(zelda.finished_on), String(zelda.finished_on));
  await page.screenshot({ path: OUT + "games-page-desktop.png", fullPage: true });

  // archivace a obnovení
  await page.getByRole("button", { name: "Archivovat hru: Zelda" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByRole("button", { name: "Archivovat hru: Zelda" }).waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("tab", { name: /Archiv/ }).click();
  await page.getByRole("button", { name: "Obnovit hru: Zelda" }).click();
  await page.getByRole("button", { name: "Obnovit hru: Zelda" }).waitFor({ state: "detached", timeout: 5000 });
  const counts = (await api("/games")).counts;
  check("počty po akcích", counts.active === 2 && counts.archived === 0, JSON.stringify(counts));
  check("games: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

{
  const { ctx, page, errors } = await open("/games", 390);
  await page.getByTestId("game-name").first().waitFor({ timeout: 5000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného přetečení", overflow <= 1, String(overflow));
  check("mobil: bez chyb JS", errors.length === 0, errors.join(" | "));
  await page.screenshot({ path: OUT + "games-page-mobile.png", fullPage: true });
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

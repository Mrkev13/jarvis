// MRK-238: prohlížečová kontrola Kartiček proti SKUTEČNÉMU backendu (ne mock) – sada, kartičky, procvičování
// (odpověď → hodnocení → další termín), přehled témat, akce z Dnes, vyhledávání, archivace, mobil.
//
// Předpoklady (čerstvá scratch DB, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/fc.db AUTH_PIN_HASH= SCHEDULER_ENABLED=false \
//     REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/flashcards/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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

// 1) založení sady a dvou kartiček přes UI
{
  const { ctx, page, errors } = await open("/flashcards");
  await page.getByRole("textbox", { name: "Název" }).fill("Lineární algebra");
  await page.getByRole("button", { name: "Založit sadu" }).click();
  await page.getByTestId("deck-name").filter({ hasText: "Lineární algebra" }).click();
  await page.getByTestId("deck-title").waitFor();
  for (const [q, a, t] of [["Co je determinant?", "Číslo přiřazené čtvercové matici", "Determinanty"], ["Hodnost matice?", "Počet LN řádků", "Hodnost"]]) {
    await page.getByRole("textbox", { name: "Otázka" }).fill(q);
    await page.getByRole("textbox", { name: "Odpověď" }).fill(a);
    await page.getByRole("textbox", { name: /^Téma/ }).fill(t);
    await page.getByRole("button", { name: "Přidat kartičku" }).click();
    await page.getByTestId("card-front").filter({ hasText: q }).waitFor();
  }
  check("sada a 2 kartičky přes UI", (await page.getByTestId("card-front").count()) === 2);
  check("přehled témat", (await page.locator("[data-flash-topics] li").count()) === 2);
  await page.screenshot({ path: OUT + "flashcards-deck-desktop.png", fullPage: true });
  check("bez chyb stránky (sada)", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

const deck = (await api("/flashcards")).decks[0];

// 2) Dnes → Opakovat → procvičování: Vím (další termín) a Nevím (vrátí se na konec)
{
  const { ctx, page, errors } = await open("/today");
  const link = page.getByRole("link", { name: /Opakovat: Lineární algebra/ }).first();
  check("Dnes ukazuje sadu k opakování", await link.isVisible());
  await link.click();
  await page.locator("[data-flash-study]").waitFor();
  const first = await page.getByTestId("study-front").innerText();
  await page.getByRole("button", { name: "Ukázat odpověď" }).click();
  await page.getByRole("button", { name: /^Vím/ }).click();
  await page.getByTestId("study-front").filter({ hasNotText: first }).waitFor();
  await page.getByRole("button", { name: "Ukázat odpověď" }).click();
  check("odpověď se ukáže", await page.getByTestId("study-back").isVisible());
  await page.screenshot({ path: OUT + "flashcards-study-desktop.png" });
  await page.getByRole("button", { name: /^Nevím/ }).click();
  await page.getByText(/Zbývá 1 kartička · hotovo 2/).waitFor();
  check("Nevím vrátí kartičku do relace", true);
  const detail = await api(`/flashcards/decks/${deck.id}`);
  const byFront = Object.fromEntries(detail.cards.map((c) => [c.front, c]));
  check("Vím → další opakování zítra", byFront[first].interval_days === 1 && byFront[first].days_until === 1);
  check("bez chyb stránky (procvičování)", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3) vyhledávání, mobil, archivace sady
{
  const hits = await api("/search?q=determinant");
  check("vyhledávání najde kartičku", (hits.results || []).some((r) => r.type === "flashcard"));
  const hit = (hits.results || []).find((r) => r.type === "flashcard");
  const cardId = String(hit.entity_id ?? hit.id).split(":").pop();
  const { ctx, page, errors } = await open(`/flashcards?card=${cardId}`, 390);
  await page.getByTestId("deck-title").waitFor();
  check("odkaz na kartičku otevře její sadu", true);
  await page.getByRole("button", { name: "← Všechny sady" }).click();
  await page.getByRole("button", { name: "Archivovat sadu: Lineární algebra" }).waitFor();
  check("z odkazu na kartičku zpět na seznam sad (review #281)", (await page.getByTestId("deck-title").count()) === 0);
  await page.goto(BASE + `/flashcards?deck=${deck.id}`, { waitUntil: "networkidle" });
  await page.getByTestId("deck-title").waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check("mobil 390 px bez vodorovného posunu", !overflow);
  await page.screenshot({ path: OUT + "flashcards-deck-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "← Všechny sady" }).click();
  await page.getByRole("button", { name: "Archivovat sadu: Lineární algebra" }).click();
  await page.getByRole("button", { name: "Archivovat", exact: true }).click();
  await page.getByRole("button", { name: "Obnovit sadu: Lineární algebra" }).waitFor();
  check("archivace sady (obnovitelná)", true);
  check("bez chyb stránky (mobil)", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} kontrol OK`);
process.exit(failed ? 1 : 0);

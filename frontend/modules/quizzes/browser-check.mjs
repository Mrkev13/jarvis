// MRK-239: prohlížečová kontrola Testů proti SKUTEČNÉMU backendu (ne mock) – otázky (otevřená + výběr), test
// (výběr možnosti, odhalení vzorové odpovědi, sebehodnocení), vyhodnocení, slabá témata, oprava otázky nezmění
// historický výsledek, archivace, mobil.
//
// Předpoklady (čerstvá scratch DB, žádný Groq) jako modules/flashcards/browser-check.mjs; spuštění:
//   node modules/quizzes/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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

try {
  const { ctx, page, errors } = await open("/quizzes");
  const form = page.locator('section[aria-labelledby="quiz-form"] form');
  // otázka s výběrem
  await form.getByLabel("Typ").selectOption("choice");
  await form.getByRole("textbox", { name: "Otázka" }).fill("Kolik je det [[1,2],[3,4]]?");
  await form.getByRole("textbox", { name: "Možnosti" }).fill("-2\n2\n10");
  await form.getByLabel("Správná možnost").selectOption("0");
  await form.getByRole("textbox", { name: "Téma" }).fill("Determinanty");
  await form.getByRole("button", { name: "Přidat otázku" }).click();
  await page.getByTestId("question-prompt").filter({ hasText: "det [[1,2]" }).waitFor();
  // otevřená otázka
  await form.getByLabel("Typ").selectOption("open");
  await form.getByRole("textbox", { name: "Otázka" }).fill("Definuj hodnost matice.");
  await form.getByRole("textbox", { name: "Vzorová odpověď" }).fill("Maximální počet lineárně nezávislých řádků");
  await form.getByRole("textbox", { name: "Téma" }).fill("Hodnost");
  await form.getByRole("button", { name: "Přidat otázku" }).click();
  await page.getByTestId("question-prompt").filter({ hasText: "hodnost" }).waitFor();
  check("dvě otázky přidány", (await page.getByTestId("question-prompt").count()) === 2);

  await page.getByRole("button", { name: "Spustit test" }).click();
  await page.locator("[data-quiz-run]").waitFor();
  check("test běží (URL ?attempt=)", /attempt=\d+/.test(page.url()));
  for (let i = 0; i < 2; i++) {
    const prompt = await page.getByTestId("quiz-prompt").innerText();
    if (prompt.includes("det")) {
      await page.getByRole("radio", { name: "2", exact: true }).check();   // špatně
    } else {
      await page.getByRole("textbox", { name: "Tvoje odpověď" }).fill("počet řádků");
      await page.getByRole("button", { name: "Ukázat vzorovou odpověď" }).click();
      check("vzorová odpověď po odhalení", (await page.getByTestId("quiz-answer").innerText()).includes("nezávislých"));
      await page.getByRole("button", { name: "Správně" }).click();
    }
    if (i === 0) await page.getByRole("button", { name: "Další" }).click();
  }
  await page.getByRole("button", { name: /^Vyhodnotit/ }).click();
  await page.locator("[data-quiz-result]").waitFor();
  check("skóre spočítané kódem 1/2 · 50 %", (await page.getByTestId("quiz-score").innerText()) === "1/2 · 50 %");
  await page.screenshot({ path: OUT + "quizzes-result-desktop.png", fullPage: true });

  await page.getByRole("button", { name: "← Zpět na testy" }).click();
  await page.locator("[data-quiz-start]").waitFor();
  const weak = await page.getByRole("button", { name: "Procvičit téma: Determinanty" }).count();
  check("slabé téma Determinanty s tlačítkem Procvičit", weak === 1);
  // oprava otázky nezmění historii
  await page.getByRole("button", { name: /^Upravit otázku: Kolik je det/ }).click();
  await form.getByRole("textbox", { name: "Otázka" }).fill("OPRAVENÁ otázka");
  await page.getByRole("button", { name: "Uložit změny" }).click();
  await page.getByTestId("question-prompt").filter({ hasText: "OPRAVENÁ" }).waitFor();
  const attempts = await (await fetch(`${API}/quizzes`)).json();
  const detail = await (await fetch(`${API}/quizzes/attempts/${attempts.attempts[0].id}`)).json();
  check("historický test drží původní text", detail.items.some((i) => i.prompt.startsWith("Kolik je det")) && detail.score_pct === 50);
  await page.screenshot({ path: OUT + "quizzes-overview-desktop.png", fullPage: true });
  check("bez chyb JS (desktop)", errors.length === 0, errors.join(" | "));
  await ctx.close();

  const m = await open("/quizzes", 390);
  const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check("mobil 390 px bez vodorovného posunu", !overflow);
  await m.page.getByRole("button", { name: "Spustit test" }).click();
  await m.page.locator("[data-quiz-run]").waitFor();
  check("mobil: test bez přetečení", !(await m.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
  await m.page.screenshot({ path: OUT + "quizzes-run-mobile.png", fullPage: true });
  check("bez chyb JS (mobil)", m.errors.length === 0, m.errors.join(" | "));
  await m.ctx.close();
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} kontrol OK`);
process.exit(failed ? 1 : 0);

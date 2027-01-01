// MRK-253: prohlížečová kontrola Vzdělávání proti SKUTEČNÉMU backendu (ne mock) – založení kurzu, změna stavu,
// milník s dokladem, zápis času, dokončení, archivace a obnovení, odkaz z hledání, mobil. Screenshoty do .ui-check/.
//
// Předpoklady (čerstvá scratch DB, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/learning.db AUTH_PIN_HASH= SCHEDULER_ENABLED=false \
//     REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/learning/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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

// 1) /learning: založit kurz a certifikaci, začít, milník s dokladem, čas, dokončit
{
  const { ctx, page, errors } = await open("/learning");
  check("learning: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Vzdělávání");
  const form = page.locator("form").first();
  const add = async (title, kind, provider) => {
    await form.getByLabel("Název").fill(title);
    await form.getByLabel("Druh").selectOption(kind);
    await form.getByLabel("Poskytovatel").fill(provider);
    await form.getByRole("button", { name: "Přidat" }).click();
    await page.getByTestId("learning-title").getByText(title, { exact: true }).waitFor({ timeout: 5000 });
  };
  await add("CCNA 1 – Introduction to Networks", "certification", "Cisco NetAcad");
  await add("Python pro analýzu dat", "course", "Coursera");
  check("learning: dvě položky v plánu", (await page.getByTestId("learning-status").allInnerTexts()).every((t) => t === "v plánu"));

  await page.getByRole("button", { name: "Začít / pokračovat: CCNA 1 – Introduction to Networks" }).click();
  await page.getByTestId("learning-status").getByText("probíhá").waitFor({ timeout: 5000 });
  await page.getByRole("button", { name: "Detail: CCNA 1 – Introduction to Networks" }).click();
  const detail = page.getByTestId("learning-detail");
  for (const [title, url] of [["Moduly 1–3", ""], ["Packet Tracer labky", ""], ["Závěrečný test", "https://www.netacad.com/"]]) {
    await detail.getByLabel("Nový milník").fill(title);
    await detail.getByLabel("Doklad").fill(url);
    await detail.getByRole("button", { name: "Přidat milník" }).click();
    await detail.getByText(title, { exact: true }).waitFor({ timeout: 5000 });
  }
  await detail.getByRole("button", { name: "Splněno: Moduly 1–3" }).click();
  await detail.getByRole("button", { name: "Vrátit: Moduly 1–3" }).waitFor({ timeout: 5000 });
  await detail.getByLabel("Kolik").fill("1:30");
  await detail.getByRole("button", { name: "Zapsat čas" }).click();
  await detail.getByText(/Čas · celkem 1 h 30 min/).waitFor({ timeout: 5000 });
  const meta = await page.getByTestId("learning-meta").first().innerText();
  check("learning: postup z milníků a čas v řádku", /milníky 1\/3 \(33 %\) · 1 h 30 min/.test(meta), meta);
  check("learning: progressbar 33 %", (await page.getByRole("progressbar").first().getAttribute("aria-valuenow")) === "33");
  await page.screenshot({ path: OUT + "learning-desktop-1366.png", fullPage: true });

  await page.getByRole("button", { name: "Dokončeno: CCNA 1 – Introduction to Networks" }).click();
  await page.getByTestId("learning-status").getByText("dokončeno").waitFor({ timeout: 5000 });
  const body = await api("/learning");
  const ccna = body.items.find((i) => i.title.startsWith("CCNA"));
  check("learning: dokončeno má den dokončení", Boolean(ccna?.completed_on) && ccna.status === "completed");
  check("learning: souhrn „Dokončeno letos“ = 1", body.summary.completed_this_year === 1);

  // archivace a obnovení
  await page.getByRole("button", { name: "Další akce: Python pro analýzu dat" }).click();
  await page.getByRole("menuitem", { name: "Archivovat: Python pro analýzu dat" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByRole("button", { name: "Obnovit: Python pro analýzu dat" }).click();
  await page.getByRole("button", { name: "Další akce: Python pro analýzu dat" }).waitFor({ timeout: 5000 });
  check("learning: archivace a obnovení", (await api("/learning")).archived.length === 0);
  check("learning: bez chyb stránky", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 2) odkaz z hledání otevře detail; mobil 390 px bez vodorovného posunu
{
  const id = (await api("/learning")).items.find((i) => i.title.startsWith("CCNA")).id;
  const hits = await api("/search?q=netacad");
  check("hledání: poskytovatel najde položku", hits.results?.some((r) => r.href === `/learning?item=${id}`), JSON.stringify(hits.results?.map((r) => r.href)));
  const { ctx, page, errors } = await open(`/learning?item=${id}`, 390);
  await page.getByTestId("learning-detail").waitFor({ timeout: 5000 });
  check("mobil: detail z odkazu otevřený", await page.getByTestId("learning-detail").isVisible());
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("mobil: bez vodorovného posunu", overflow <= 1, `přetečení ${overflow} px`);
  await page.screenshot({ path: OUT + "learning-mobile-390.png", fullPage: true });
  check("mobil: bez chyb stránky", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `✗ ${failed} kontrol selhalo` : `✓ všech ${results.length} kontrol prošlo`);
process.exit(failed ? 1 : 0);

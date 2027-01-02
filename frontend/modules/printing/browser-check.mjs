// MRK-252: prohlížečová kontrola 3D tisku proti SKUTEČNÉMU backendu (ne mock) – zapnutí modulu, založení modelu,
// filtr, detail s historií pokusů, nahrání a odebrání souboru, archivace a obnovení, mobil.
//
// Předpoklady (čerstvá scratch DB, scratch MEDIA_DIR, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/printing.db MEDIA_DIR=/tmp/printing-media AUTH_PIN_HASH= \
//     SCHEDULER_ENABLED=false REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/printing/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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
const call = (method, p, body) => fetch(API + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
// binární STL se 2 trojúhelníky (80 B hlavička + počet + 2 × 50 B)
const stl = () => { const b = Buffer.alloc(84 + 100); b.write("browser-check", 0); b.writeUInt32LE(2, 80); return b; };

// 0) výchozí vypnutý modul: API 404, po zapnutí funguje
check("modul: výchozí vypnutý", (await call("GET", "/printing/models")).status === 404);
check("modul: zapnutí", (await call("PUT", "/modules/printing", { enabled: true })).status === 200);

// 1) /printing: založení, filtr, detail s pokusy, soubor, archivace
{
  const { ctx, page, errors } = await open("/printing");
  check("printing: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "3D tisk");
  const form = page.getByRole("region", { name: "Nový model" }).locator("form");
  const add = async (name, material, status = "idea") => {
    await form.getByLabel("Název").fill(name);
    await form.getByLabel("Materiál").fill(material);
    await form.getByLabel("Stav modelu").selectOption(status);
    await form.getByRole("button", { name: "Přidat model" }).click();
    await page.getByTestId("model-name").getByText(name, { exact: true }).waitFor({ timeout: 5000 });
  };
  await add("Držák na sluchátka", "PLA", "ready");
  await add("Krabička na SD karty", "PETG");
  check("printing: dva modely", (await page.getByTestId("model-name").count()) === 2);
  await page.getByRole("search").getByLabel("Materiál").selectOption("PETG");
  await page.getByTestId("model-name").getByText("Držák na sluchátka").waitFor({ state: "detached", timeout: 5000 });
  check("printing: filtr podle materiálu", (await page.getByTestId("model-name").allInnerTexts()).join() === "Krabička na SD karty");
  await page.getByRole("button", { name: "Zrušit filtr" }).click();
  await page.getByTestId("model-name").getByText("Držák na sluchátka").waitFor({ timeout: 5000 });

  // detail: pokus nepovedený + povedený → souhrn a stav modelu „vytištěno"
  await page.getByRole("button", { name: "Detail modelu: Držák na sluchátka" }).click();
  const detail = page.getByTestId("model-detail");
  await detail.waitFor({ timeout: 5000 });
  const attempt = async (status, actual, note) => {
    await detail.getByLabel("Stav pokusu").selectOption(status);
    await detail.getByLabel("Skutečná doba").fill(actual);
    await detail.getByLabel("Výsledek").fill(note);
    await detail.getByRole("button", { name: "Zapsat pokus" }).click();
    await detail.getByTestId("attempt-meta").getByText(note).waitFor({ timeout: 5000 });
  };
  await attempt("failed", "40", "odlepil se od podložky");
  await attempt("success", "1:30", "hladký povrch");
  const summary = await detail.getByTestId("model-summary").innerText();
  check("detail: souhrn pokusů", /Pokusy\s*2/.test(summary) && /50 %/.test(summary) && /2 h 10 min/.test(summary), summary.replace(/\s+/g, " "));
  await page.locator('[data-search-target="model-1"]').getByText("vytištěno").waitFor({ timeout: 5000 });
  check("detail: úspěch → model vytištěno", true);

  // soubor: nahrát, odkaz ke stažení, odebrat
  await detail.getByLabel("Vybrat soubor modelu").setInputFiles({ name: "drzak.stl", mimeType: "model/stl", buffer: stl() });
  await detail.getByTestId("model-file").waitFor({ timeout: 5000 });
  check("soubor: nahraný", (await detail.getByTestId("model-file").innerText()).includes("drzak.stl"));
  const dl = await fetch(API + "/printing/models/1/file");
  check("soubor: stažení jako příloha", dl.status === 200 && (dl.headers.get("content-disposition") || "").includes("attachment"));
  await detail.getByLabel("Vybrat soubor modelu").setInputFiles({ name: "virus.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") });
  check("soubor: nepovolený typ odmítnut", await detail.getByText("Nahraj model STL, 3MF nebo OBJ.").isVisible());
  await page.screenshot({ path: OUT + "printing-page-desktop.png", fullPage: true });
  await detail.getByRole("button", { name: "Odebrat soubor" }).click();
  await detail.getByText("Bez souboru.").waitFor({ timeout: 5000 });
  check("soubor: odebraný", true);

  // archivace a obnovení
  await page.getByRole("button", { name: "Archivovat model: Krabička na SD karty" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByRole("button", { name: "Archivovat model: Krabička na SD karty" }).waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("tab", { name: /Archiv/ }).click();
  await page.getByRole("button", { name: "Obnovit model: Krabička na SD karty" }).click();
  await page.getByRole("button", { name: "Obnovit model: Krabička na SD karty" }).waitFor({ state: "detached", timeout: 5000 });
  const counts = (await (await call("GET", "/printing/models")).json()).counts;
  check("printing: počty po akcích", counts.active === 2 && counts.archived === 0, JSON.stringify(counts));
  check("printing: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 2) cílový odkaz z hledání otevře detail
{
  const { ctx, page, errors } = await open("/printing?model=1");
  await page.getByTestId("model-detail").waitFor({ timeout: 5000 });
  check("odkaz ?model=: detail otevřený", (await page.getByTestId("model-detail").locator("h2").first().innerText()).includes("Držák"));
  check("odkaz ?model=: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3) mobil 390 px: bez vodorovného přetečení
{
  const { ctx, page, errors } = await open("/printing?model=1", 390);
  await page.getByTestId("model-detail").waitFor({ timeout: 5000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného přetečení", overflow <= 1, String(overflow));
  check("mobil: bez chyb JS", errors.length === 0, errors.join(" | "));
  await page.screenshot({ path: OUT + "printing-page-mobile.png", fullPage: true });
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

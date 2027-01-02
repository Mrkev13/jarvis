// MRK-233: prohlížečová kontrola Úkolů proti SKUTEČNÉMU backendu (ne mock) – založení úkolu, pohledy Dnes /
// Nadcházející / Hotovo / Archiv, hotovo a znovu otevřít, archivace a obnovení, akce z Dnes bez duplicity
// s připomínkou, vyhledávání, mobil.
//
// Předpoklady (čerstvá scratch DB, žádný Groq):
//   cd backend && DATABASE_URL=sqlite+pysqlite:////tmp/tasks.db AUTH_PIN_HASH= SCHEDULER_ENABLED=false \
//     REMINDERS_CHECK_ENABLED=false DAILY_BRIEFING_ENABLED=false WEEKLY_REVIEW_ENABLED=false \
//     GROQ_API_KEY=offline GROQ_BASE_URL=http://127.0.0.1:9/v1 alembic upgrade head && uvicorn main:app --port 8000
//   cd frontend && npm run build && npx next start -p 3000 -H 127.0.0.1
// Spuštění: node modules/tasks/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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
const post = (p, body) => fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const isoIn = (days) => {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Prague" }));
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// 1) /tasks: založení, pohledy, hotovo / znovu otevřít, archivace a obnovení
{
  const { ctx, page, errors } = await open("/tasks");
  check("tasks: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Úkoly");
  const form = page.locator("form").first();
  const add = async (title, due, priority = "normal") => {
    await form.getByLabel("Název").fill(title);
    await form.getByLabel("Termín").fill(due);
    await form.getByLabel("Priorita").selectOption(priority);
    await form.getByRole("button", { name: "Přidat úkol" }).click();
  };
  await add("Zavolat pojišťovně", isoIn(0), "high");
  await page.getByTestId("task-title").getByText("Zavolat pojišťovně", { exact: true }).waitFor({ timeout: 5000 });
  await add("Odeslat formulář", isoIn(-2));
  await add("Koupit dárek", isoIn(5));
  await page.getByTestId("task-title").getByText("Odeslat formulář").waitFor({ timeout: 5000 });
  const titles = await page.getByTestId("task-title").allInnerTexts();
  check("tasks: Dnes = po termínu nahoře, budoucí ne", titles.join("|") === "Odeslat formulář|Zavolat pojišťovně", titles.join("|"));
  check("tasks: po termínu má štítek", (await page.getByText("po termínu", { exact: true }).count()) >= 1);
  await page.screenshot({ path: OUT + "tasks-page-desktop.png", fullPage: true });
  await page.getByRole("tab", { name: /Nadcházející/ }).click();
  await page.getByTestId("task-title").getByText("Koupit dárek").waitFor({ timeout: 5000 });
  check("tasks: Nadcházející ukazuje budoucí", (await page.getByTestId("task-title").count()) === 1);
  await page.getByRole("tab", { name: /Dnes/ }).click();
  await page.getByRole("button", { name: "Hotovo: Zavolat pojišťovně" }).click();
  await page.getByRole("button", { name: "Hotovo: Zavolat pojišťovně" }).waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("tab", { name: /Hotovo/ }).click();
  await page.getByRole("button", { name: "Znovu otevřít: Zavolat pojišťovně" }).waitFor({ timeout: 5000 });
  check("tasks: hotový úkol je v Hotovo", true);
  await page.getByRole("button", { name: "Znovu otevřít: Zavolat pojišťovně" }).click();
  await page.getByRole("button", { name: "Znovu otevřít: Zavolat pojišťovně" }).waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("tab", { name: /Dnes/ }).click();
  await page.getByRole("button", { name: "Archivovat úkol: Odeslat formulář" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByRole("button", { name: "Archivovat úkol: Odeslat formulář" }).waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("tab", { name: /Archiv/ }).click();
  await page.getByRole("button", { name: "Obnovit úkol: Odeslat formulář" }).click();
  await page.getByRole("button", { name: "Obnovit úkol: Odeslat formulář" }).waitFor({ state: "detached", timeout: 5000 });
  const counts = (await api("/tasks")).counts;
  check("tasks: počty po akcích", JSON.stringify(counts) === JSON.stringify({ today: 2, upcoming: 1, done: 0, archived: 0 }), JSON.stringify(counts));
  // úprava ze stránky
  await page.getByRole("tab", { name: /Dnes/ }).click();
  await page.getByRole("button", { name: "Upravit úkol: Zavolat pojišťovně" }).click();
  await form.getByLabel("Název").fill("Zavolat pojišťovně kvůli autu");
  await form.getByRole("button", { name: "Uložit změny" }).click();
  await page.getByTestId("task-title").getByText("Zavolat pojišťovně kvůli autu").waitFor({ timeout: 5000 });
  check("tasks: úprava uložena", true);
  check("tasks: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 2) Dnes: úkol s termínem má Hotovo z manifestu; úkol s připomínkou jen jednou (jako připomínka)
{
  await post("/tasks", { title: "Vyzvednout balík", due_on: isoIn(0), remind_at_local: `${isoIn(1)}T09:00` });
  const { ctx, page, errors } = await open("/today");
  const body = await page.locator("main").innerText();
  check("today: úkol s termínem dnes je v Dnes", body.includes("Zavolat pojišťovně kvůli autu"));
  // Duplicita = úkol i jeho připomínka jako dvě položky Dnes. Text stránky se počítat nedá: večer Dnes ukazuje
  // tutéž připomínku ještě v náhledu zítřka (jedna položka, dvě místa).
  const today = await api("/today");
  const ids = new Set(["timeline", "attention", "priorities", "upcoming"].flatMap((k) => today[k] ?? [])
    .filter((i) => /Vyzvednout balík/.test(i.title ?? "")).map((i) => i.id));
  check("today: úkol s připomínkou je jen jednou (jako připomínka)", ids.size === 1 && [...ids][0].startsWith("reminder:"), [...ids].join("|"));
  check("today: připomínka úkolu je na stránce", body.includes("Vyzvednout balík"));
  const btn = page.getByRole("button", { name: "Hotovo: Zavolat pojišťovně kvůli autu" });
  check("today: akce Hotovo", (await btn.count()) === 1);
  await page.screenshot({ path: OUT + "tasks-today.png", fullPage: true });
  if (await btn.count()) {
    await btn.click();
    await btn.waitFor({ state: "detached", timeout: 5000 }).catch(() => undefined);
    const done = (await api("/tasks?view=done")).tasks.map((t) => t.title);
    check("today: Hotovo z Dnes splnilo úkol", done.includes("Zavolat pojišťovně kvůli autu"), done.join("|"));
  }
  check("today: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3) hledání: odkaz vede na řádek úkolu
{
  const hits = await api("/search?q=formular");
  check("hledání: úkol nalezen", hits.results.some((r) => r.type === "personal_task"), JSON.stringify(hits.results.map((r) => r.type)));
  const { ctx, page } = await open(hits.results[0].href);
  check("hledání: odkaz vede na řádek úkolu", (await page.locator('[data-search-target^="task-"]').count()) >= 1);
  await ctx.close();
}

// 3b) regrese (review #274): přímý odkaz na úkol mimo Dnes otevře jeho záložku (Nadcházející)
{
  const future = (await api("/tasks?view=upcoming")).tasks[0];
  const { ctx, page, errors } = await open(`/tasks?task=${future.id}`);
  await page.locator(`[data-search-target="task-${future.id}"]`).waitFor({ timeout: 5000 }).catch(() => undefined);
  check("odkaz: budoucí úkol je v DOM", (await page.locator(`[data-search-target="task-${future.id}"]`).count()) === 1, future.title);
  check("odkaz: aktivní záložka Nadcházející", (await page.getByRole("tab", { selected: true }).innerText()).includes("Nadcházející"));
  check("odkaz: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3c) MRK-268: hromadné dokončení (jeden úkol se mezitím změnil → hlášen po položce) a hromadná archivace s potvrzením
{
  const titles = ["Hromadně A", "Hromadně B", "Hromadně C"];
  for (const title of titles) await post("/tasks", { title });
  const { ctx, page, errors } = await open("/tasks");
  const row = (title) => page.locator('[data-search-target^="task-"]').filter({ hasText: title });
  for (const title of titles) await row(title).getByTestId("task-select").check();
  check("hromadně: počet vybraných", (await page.getByTestId("tasks-selected-count").innerText()).includes("Vybráno 3"));
  // úkol C se mezitím změní jinde → jeho verze ve výběru je stará
  const c = (await api("/tasks?view=today")).tasks.find((t) => t.title === "Hromadně C");
  await fetch(`${API}/tasks/${c.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Hromadně C", note: "změna jinde", priority: "normal" }) });
  await page.getByRole("button", { name: /Dokončit vybrané/ }).click();
  const report = page.getByTestId("tasks-bulk-report");
  await report.waitFor({ timeout: 5000 });
  const text = await report.innerText();
  check("hromadně: souhrn po položkách", text.includes("Dokončeno 2 úkoly") && text.includes("1 se nepovedl"), text);
  check("hromadně: u chyby název úkolu a důvod", text.includes("Hromadně C: Úkol se mezitím změnil"), text);
  const done = (await api("/tasks?view=done")).tasks.map((t) => t.title);
  check("hromadně: A a B hotové, C ne", done.includes("Hromadně A") && done.includes("Hromadně B") && !done.includes("Hromadně C"));
  // C zůstal vybraný (po načtení má novou verzi) → archivace přes potvrzení s počtem
  await row("Hromadně C").waitFor();
  check("hromadně: nepovedený zůstal vybraný", await row("Hromadně C").getByTestId("task-select").isChecked());
  await page.getByRole("button", { name: "Archivovat vybrané" }).click();
  const dialog = page.getByRole("dialog");
  check("hromadně: potvrzení archivace s počtem", (await dialog.innerText()).includes("Archivovat 1 úkol?"));
  await page.screenshot({ path: OUT + "tasks-bulk-desktop.png", fullPage: true });
  await dialog.getByRole("button", { name: "Archivovat" }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tasks-bulk-report"]')?.textContent?.includes("Archivováno"));
  const archived = (await api("/tasks?view=archived")).tasks.map((t) => t.title);
  check("hromadně: C archivovaný", archived.includes("Hromadně C"));
  check("hromadně: bez chyb JS", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 3d) MRK-263: řazení podle naléhavosti s vysvětlením (stejné na PC i mobilu)
for (const width of [1366, 390]) {
  await post("/tasks", { title: `Vysoká bez termínu ${width}`, priority: "high" });
  await post("/tasks", { title: `Obyčejný bez termínu ${width}` });
  const { ctx, page, errors } = await open("/tasks", width);
  await page.getByTestId("tasks-sort").selectOption("urgency");
  await page.getByTestId("task-urgency").first().waitFor({ timeout: 5000 });
  const titles = await page.getByTestId("task-title").allInnerTexts();
  const labels = await page.getByTestId("task-urgency").allInnerTexts();
  const apiOrder = (await api("/tasks?view=today&sort=urgency")).tasks.map((t) => t.title);
  check(`naléhavost (${width}): pořadí = backend`, titles.join("|") === apiOrder.join("|"), titles.join("|"));
  check(`naléhavost (${width}): po termínu první, bez termínu poslední`,
    labels[0] === "po termínu" && labels[labels.length - 1] === "bez termínu", labels.join("|"));
  check(`naléhavost (${width}): vysoká priorita před obyčejným`,
    titles.indexOf(`Vysoká bez termínu ${width}`) < titles.indexOf(`Obyčejný bez termínu ${width}`));
  await page.getByRole("tab", { name: /Hotovo/ }).click();
  check(`naléhavost (${width}): Hotovo bez přepínače řazení`, (await page.getByTestId("tasks-sort").count()) === 0);
  if (width === 390) {
    await page.getByRole("tab", { name: /Dnes/ }).click();
    await page.getByTestId("task-urgency").first().waitFor({ timeout: 5000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("naléhavost (390): bez vodorovného přetečení", overflow <= 1, String(overflow));
    await page.screenshot({ path: OUT + "tasks-urgency-mobile.png", fullPage: true });
  } else {
    await page.getByRole("tab", { name: /Dnes/ }).click();
    await page.getByTestId("task-urgency").first().waitFor({ timeout: 5000 });
    await page.screenshot({ path: OUT + "tasks-urgency-desktop.png", fullPage: true });
  }
  check(`naléhavost (${width}): bez chyb JS`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// 4) mobil 390 px: bez vodorovného přetečení (i s vybraným úkolem a lištou hromadných akcí)
{
  const { ctx, page, errors } = await open("/tasks", 390);
  const first = page.getByTestId("task-select").first();
  if (await first.count()) await first.check();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného přetečení", overflow <= 1, String(overflow));
  check("mobil: bez chyb JS", errors.length === 0, errors.join(" | "));
  await page.screenshot({ path: OUT + "tasks-page-mobile.png", fullPage: true });
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

// MRK-234: prohlížečová kontrola projektů proti SKUTEČNÉMU backendu – založení, milník, navázání úkolu, postup
// po dokončení úkolu (přepočet), dokončení milníku, archivace bez dopadu na úkol, cílový odkaz, mobil.
// Předpoklady: stejné jako modules/tasks/browser-check.mjs. Spuštění: node modules/projects/browser-check.mjs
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

const task = (await (await post("/tasks", { title: "Lékařská prohlídka" })).json()).task;
await post("/tasks", { title: "Foto na průkaz" });

{
  const { ctx, page, errors } = await open("/projects");
  check("projects: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Projekty");
  const form = page.locator("form").last();
  await form.getByLabel("Název").fill("Řidičák");
  await form.getByRole("button", { name: "Založit projekt" }).click();
  await page.getByTestId("project-title").getByText("Řidičák").waitFor({ timeout: 5000 });
  await page.getByLabel("Nový milník – Řidičák").fill("Přihláška do autoškoly");
  await page.getByRole("button", { name: "Přidat", exact: true }).click();
  await page.getByText("Přihláška do autoškoly", { exact: true }).waitFor({ timeout: 5000 });
  await page.getByLabel("Navázat úkol – Řidičák").selectOption({ label: "Lékařská prohlídka" });
  await page.getByRole("link", { name: "Lékařská prohlídka" }).waitFor({ timeout: 5000 });
  check("projects: postup 0 z 2", (await page.getByTestId("project-progress").innerText()) === "0 z 2 hotovo (0 %)");
  check("projects: další krok = milník", (await page.getByTestId("project-step").innerText()) === "Další krok: Přihláška do autoškoly");
  await page.screenshot({ path: OUT + "projects-page-desktop.png", fullPage: true });

  await post(`/tasks/${task.id}/complete`, {});
  await page.reload({ waitUntil: "networkidle" });
  check("projects: dokončení úkolu přepočítá postup", (await page.getByTestId("project-progress").innerText()) === "1 z 2 hotovo (50 %)");
  await page.getByRole("button", { name: "Splnit milník: Přihláška do autoškoly" }).click();
  await page.getByText("2 z 2 hotovo (100 %)").waitFor({ timeout: 5000 });
  check("projects: milník splněn, 100 %", true);
  await page.getByRole("button", { name: "Archivovat projekt: Řidičák" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByText(/Žádný aktivní projekt/).waitFor({ timeout: 5000 });
  const t = (await api(`/tasks/${task.id}`)).task;
  check("projects: archivace nezměnila úkol", t && !t.archived && t.status === "done");
  check("projects: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

{
  const p = (await api("/projects?view=archived")).projects[0];
  const { ctx, page } = await open(`/projects?project=${p.id}`);
  await page.locator(`[data-search-target="project-${p.id}"]`).waitFor({ timeout: 5000 }).catch(() => undefined);
  check("odkaz: archivovaný projekt otevře Archiv", (await page.getByRole("tab", { selected: true }).innerText()).includes("Archiv"));
  await ctx.close();
}

{
  await post("/projects", { title: "Vlastní web s dlouhým názvem, který se musí zalomit i na telefonu" });
  const { ctx, page, errors } = await open("/projects", 390);
  await page.getByTestId("project-title").first().waitFor({ timeout: 5000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného posunu", overflow <= 1, `přesah ${overflow}px`);
  await page.screenshot({ path: OUT + "projects-page-mobile.png", fullPage: true });
  check("mobil: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} kontrol prošlo`);
process.exit(failed ? 1 : 0);

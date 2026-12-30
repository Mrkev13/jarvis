// MRK-237: prohlížečová kontrola propojení proti SKUTEČNÉMU backendu – přidání z projektu, obousměrnost (úkol),
// označení archivovaného, odebrání. Předpoklady jako modules/tasks/browser-check.mjs.
// Spuštění: node components/record-links/browser-check.mjs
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
const post = (p, body) => fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function open(path, width = 1366) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", hasTouch: width < 500 });
  await stubLongRequests(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  return { ctx, page, errors };
}

const task = (await (await post("/tasks", { title: "Lékařská prohlídka" })).json()).task;
await post("/projects", { title: "Řidičák" });

{
  const { ctx, page, errors } = await open("/projects");
  await page.getByRole("button", { name: "Propojit se záznamem: Řidičák" }).click();
  await page.getByLabel("Typ záznamu – Řidičák").selectOption("personal_task");
  await page.getByLabel("Hledat záznam – Řidičák").fill("prohl");
  await page.getByLabel("Záznam k propojení – Řidičák").locator("option", { hasText: "Lékařská prohlídka" }).waitFor({ state: "attached", timeout: 5000 });
  await page.getByLabel("Záznam k propojení – Řidičák").selectOption({ label: "Lékařská prohlídka" });
  await page.getByTestId("record-link").first().waitFor({ timeout: 5000 });
  check("projekt: propojení přidáno", (await page.getByTestId("record-link").innerText()).includes("Lékařská prohlídka"));
  await page.screenshot({ path: OUT + "record-links-project-desktop.png", fullPage: true });
  check("projekt: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

{
  await post(`/tasks/${task.id}/archive`, {});
  const { ctx, page, errors } = await open("/tasks?task=" + task.id, 390);
  await page.getByRole("button", { name: "Propojení úkolu: Lékařská prohlídka" }).click().catch(() => undefined);
  const restore = page.getByRole("button", { name: "Obnovit úkol: Lékařská prohlídka" });
  check("úkol: archivovaný v Archivu", await restore.isVisible());
  await ctx.close();
  const back = await (await fetch(`${API}/links?type=personal_task&id=${task.id}`)).json();
  check("úkol: obousměrně vidí projekt", back.links.length === 1 && back.links[0].type === "personal_project");
  const fromProject = await (await fetch(`${API}/links?type=personal_project&id=${back.links[0].id}`)).json();
  check("projekt: archivovaný úkol označený", fromProject.links[0]?.state === "archivovaný");
  check("mobil: bez chyb stránky", errors.length === 0, errors.join("; "));
}

{
  await post(`/tasks/${task.id}/restore`, {});
  const { ctx, page } = await open("/tasks", 390);
  await page.getByRole("button", { name: "Propojení úkolu: Lékařská prohlídka" }).click();
  await page.getByTestId("record-link").first().waitFor({ timeout: 5000 });
  check("úkol: rozbalené propojení ukazuje projekt", (await page.getByTestId("record-link").innerText()).includes("Řidičák"));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného posunu", overflow <= 1, `přesah ${overflow}px`);
  await page.screenshot({ path: OUT + "record-links-task-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Odebrat propojení: Řidičák" }).click();
  await page.getByText("Nic propojeného.").waitFor({ timeout: 5000 });
  check("úkol: propojení odebráno", true);
  await ctx.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} kontrol prošlo`);
process.exit(failed ? 1 : 0);

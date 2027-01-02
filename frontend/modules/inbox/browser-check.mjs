// MRK-235: prohlížečová kontrola Inboxu proti SKUTEČNÉMU backendu (ne mock) – uložení na stránce, převod na úkol
// (atomicky, odkaz na výsledek, druhý pokus 409), vyřízeno / archivace / vrácení, „Do Inboxu" z Rychlého přidání
// (idempotentní), návrh zařazení, vyhledávání, mobil.
//
// Předpoklady (čerstvá scratch DB, žádný Groq): stejné jako modules/tasks/browser-check.mjs.
// Spuštění: node modules/inbox/browser-check.mjs (PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako ui-check).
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

// 1) /inbox: uložení, návrh, převod na úkol, vyřízeno, archivace a vrácení
{
  const { ctx, page, errors } = await open("/inbox");
  check("inbox: stránka, jeden h1", (await page.locator("h1").allTextContents()).join() === "Inbox");
  const save = async (text) => {
    await page.getByTestId("inbox-input").fill(text);
    await page.getByTestId("inbox-save").click();
    await page.getByTestId("inbox-text").getByText(text.split("\n")[0]).first().waitFor({ timeout: 5000 });
  };
  await save("Koupit nový monitor\nhttps://example.com/monitor");
  await save("oběd 189 Kč");
  await save("Nápad: víkend na horách");
  const texts = await page.getByTestId("inbox-text").allInnerTexts();
  check("inbox: nejstarší nahoře", texts[0].startsWith("Koupit nový monitor") && texts.length === 3, texts.join("|"));
  check("inbox: návrh úkolu", (await page.getByText("Návrh: Úkol").count()) === 2);
  check("inbox: návrh Rychlého přidání u výdaje", (await page.getByRole("button", { name: /Zařadit přes Rychlé přidání: oběd/ }).count()) === 1);
  check("inbox: odkaz z textu", (await page.getByRole("link", { name: "odkaz" }).count()) === 1);
  await page.screenshot({ path: OUT + "inbox-page-desktop.png", fullPage: true });

  await page.getByRole("button", { name: /^Převést: Koupit nový monitor/ }).click();
  const form = page.getByTestId("inbox-convert");
  check("inbox: převod předvyplněný z návrhu", (await form.getByLabel("Název").inputValue()) === "Koupit nový monitor");
  await page.screenshot({ path: OUT + "inbox-convert-desktop.png", fullPage: true });
  await form.getByRole("button", { name: "Převést na úkol" }).click();
  await page.getByTestId("inbox-text").getByText("Koupit nový monitor").waitFor({ state: "detached", timeout: 5000 });
  const tasks = await api("/tasks?view=today");
  const task = tasks.tasks.find((t) => t.title === "Koupit nový monitor");
  check("inbox: úkol vznikl s celým textem v poznámce", Boolean(task) && task.note.includes("https://example.com/monitor"));
  const processed = await api("/inbox?view=processed");
  const src = processed.items[0];
  const again = await fetch(`${API}/inbox/${src.id}/convert`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: "personal_task" }) });
  check("inbox: druhý převod 409, bez duplicity", again.status === 409 && (await api("/tasks?view=today")).tasks.filter((t) => t.title === "Koupit nový monitor").length === 1);

  await page.getByRole("button", { name: /^Vyřízeno: oběd/ }).click();
  await page.getByTestId("inbox-text").getByText("oběd 189 Kč").waitFor({ state: "detached", timeout: 5000 });
  await page.getByRole("button", { name: /^Archivovat: Nápad/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archivovat" }).click();
  await page.getByText(/Inbox je prázdný/).waitFor({ timeout: 5000 });
  check("inbox: prázdný stav", true);

  await page.getByRole("tab", { name: /Zpracované/ }).click();
  await page.getByTestId("inbox-meta").first().waitFor({ timeout: 5000 });
  const metas = await page.getByTestId("inbox-meta").allInnerTexts();
  check("inbox: zpracované s odkazem na úkol i ručně vyřízené", metas.some((m) => m.includes("→ Úkol: Koupit nový monitor")) && metas.some((m) => m.includes("vyřízeno ručně")), metas.join(" | "));
  check("inbox: odkaz Otevřít vede na úkol", (await page.getByRole("link", { name: "Otevřít", exact: true }).getAttribute("href")) === `/tasks?task=${task?.id}`);
  await page.screenshot({ path: OUT + "inbox-processed-desktop.png", fullPage: true });
  await page.getByRole("tab", { name: /Archiv/ }).click();
  await page.getByRole("button", { name: /^Vrátit do Inboxu: Nápad/ }).click();
  await page.getByText("Archiv je prázdný.").waitFor({ timeout: 5000 });
  check("inbox: vrácení z archivu", (await api("/inbox")).counts.new === 1);
  check("inbox: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 2) Rychlé přidání → Do Inboxu (text, kterému rozbor nerozumí), dvojklik nezaloží duplicitu
{
  const { ctx, page, errors } = await open("/today");
  await page.keyboard.press("Control+Shift+K");
  const dialog = page.getByTestId("quick-add");
  await dialog.waitFor();
  await page.getByLabel("Co chceš přidat?").fill("přečíst článek o kompostu");
  await page.getByTestId("quick-add-unknown").waitFor({ timeout: 5000 });
  check("quick add: u nerozpoznaného textu nabídne Inbox", (await page.getByText(/Můžeš to uložit do Inboxu/).count()) === 1);
  await page.screenshot({ path: OUT + "inbox-quick-add-desktop.png" });
  await page.getByTestId("quick-add-inbox").dblclick();
  await page.getByTestId("quick-add-inboxed").waitFor({ timeout: 5000 });
  const items = (await api("/inbox")).items.filter((i) => i.text === "přečíst článek o kompostu");
  check("quick add: uloženo jednou se zdrojem quick_add", items.length === 1 && items[0].source === "quick_add", JSON.stringify(items.map((i) => i.source)));
  check("quick add: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 3) Hledání najde položku Inboxu
{
  const search = await api("/search?q=kompost");
  check("search: položka Inboxu s odkazem", (search.results ?? []).some((r) => r.type === "inbox_item" && r.href.startsWith("/inbox?item=")));
}

// 4) Mobil 390 px: bez vodorovného posunu, převod jde otevřít
{
  const { ctx, page, errors } = await open("/inbox", 390);
  await page.getByTestId("inbox-text").first().waitFor({ timeout: 5000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("mobil: bez vodorovného posunu", overflow <= 1, `přesah ${overflow}px`);
  await page.getByRole("button", { name: /^Převést:/ }).first().click();
  await page.getByTestId("inbox-convert").waitFor({ timeout: 5000 });
  await page.screenshot({ path: OUT + "inbox-page-mobile.png", fullPage: true });
  check("mobil: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 5) MRK-236: sdílení (Web Share Target GET) – náhled, uložení právě jednou i po obnovení, nebezpečný odkaz, fallback
{
  const q = "?title=" + encodeURIComponent("Recept na chleba") + "&text=" + encodeURIComponent("Vyzkoušet o víkendu")
    + "&url=" + encodeURIComponent("https://example.com/chleba");
  const { ctx, page, errors } = await open("/inbox/share" + q, 390);
  const text = await page.getByTestId("share-text").inputValue();
  check("share: náhled skládá název, text a odkaz", text === "Recept na chleba\nVyzkoušet o víkendu\nhttps://example.com/chleba", JSON.stringify(text));
  check("share: nic se neuložilo samo", (await api("/inbox")).items.every((i) => !i.text.includes("Recept na chleba")));
  await page.screenshot({ path: OUT + "inbox-share-mobile.png", fullPage: true });
  await page.getByTestId("share-save").dblclick();
  await page.getByTestId("share-saved").waitFor({ timeout: 5000 });
  await page.reload({ waitUntil: "networkidle" });
  check("share: po obnovení stránky ukáže Uloženo", (await page.getByTestId("share-saved").count()) === 1);
  const saved = (await api("/inbox")).items.filter((i) => i.text.includes("Recept na chleba"));
  check("share: uloženo právě jednou se zdrojem share", saved.length === 1 && saved[0].source === "share" && saved[0].url === "https://example.com/chleba", JSON.stringify(saved.map((i) => i.source)));
  check("share: bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/inbox/share?text=klikni&url=" + encodeURIComponent("javascript:alert(1)"), 390);
  check("share: javascript: odkaz zahozen s varováním", (await page.getByText(/nemá adresu http\(s\)/).count()) === 1
    && (await page.getByTestId("share-url").count()) === 0);
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/inbox/share", 1366);
  check("share: bez parametrů ruční alternativa", (await page.getByTestId("share-fallback").count()) === 1);
  check("share: prázdné nejde uložit", await page.getByTestId("share-save").isDisabled());
  await page.getByTestId("share-text").fill("Ručně vložená poznámka");
  await page.getByTestId("share-save").click();
  await page.getByTestId("share-saved").waitFor({ timeout: 5000 });
  check("share: ruční vložení uloženo", (await api("/inbox")).items.some((i) => i.text === "Ručně vložená poznámka" && i.source === "share"));
  await page.screenshot({ path: OUT + "inbox-share-desktop.png", fullPage: true });
  check("share: ruční bez chyb stránky", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// Codex P2 (#284): odkaz z hledání / Změn na zpracovanou a archivovanou položku otevře správný pohled
{
  const jpost = (p, body) => fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const done = (await (await jpost("/inbox", { text: "Odkaz na zpracovanou položku", client_key: "check-link-done-1" })).json()).item;
  await jpost(`/inbox/${done.id}/done`, {});
  const arch = (await (await jpost("/inbox", { text: "Odkaz na archivovanou položku", client_key: "check-link-arch-1" })).json()).item;
  await jpost(`/inbox/${arch.id}/archive`, {});
  for (const [it, tab] of [[done, "Zpracované"], [arch, "Archiv"]]) {
    const { ctx, page } = await open(`/inbox?item=${it.id}`);
    const row = page.locator(`[data-search-target="item-${it.id}"]`);
    await row.waitFor({ timeout: 5000 }).catch(() => undefined);
    check(`odkaz ?item=: ${tab} – řádek načtený`, await row.count() === 1);
    check(`odkaz ?item=: aktivní záložka ${tab}`, (await page.getByRole("tab", { selected: true }).innerText()).includes(tab));
    await ctx.close();
  }
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} kontrol prošlo`);
process.exit(failed ? 1 : 0);

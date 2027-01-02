// MRK-274: automatická kontrola přístupnosti kritických stránek (Dnes, Úkoly, Škola, Nastavení) proti mock API.
//
// Pro každou stránku a šířku (1366 / 390 px):
//   1. axe-core (WCAG 2.0/2.1 A+AA): kontrast, názvy vstupů a tlačítek, role, ARIA … → nálezy `serious` a `critical`
//      selžou, `minor` / `moderate` jdou jen do reportu (nejdřív report, pak přísnější limity);
//   2. klávesnice: prvních FOCUS_STEPS zastávek tabulátoru – každá má viditelný fokus (outline nebo ring) a je vidět;
//   3. dialog (Rychlé přidání z hlavičky): otevře se klávesou, fokus je uvnitř, Tab z dialogu neuteče, Esc zavře
//      a fokus se vrátí na spouštěcí tlačítko;
//   4. reduced motion: s `prefers-reduced-motion: reduce` neběží žádná nekonečná animace.
// Report: scripts/.ui-check/a11y-report.json (CI ho nahraje s ostatními artefakty ui-check-screenshots).
// Spuštění: scripts/ui-check-run.sh a11y (nebo node scripts/a11y-check.mjs proti běžící appce + mocku).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { stubLongRequests } from "./network-stubs.mjs";

const BASE = process.env.UI_CHECK_BASE || "http://127.0.0.1:3000";
const OUT = fileURLToPath(new URL("./.ui-check/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});

const PAGES = [
  ["/today", "Dnes"],
  ["/tasks", "Úkoly"],
  ["/school", "Škola"],
  ["/settings", "Nastavení"],
];
const VIEWPORTS = [["desktop", 1366, 900], ["mobil", 390, 844]];
const FAILING_IMPACTS = new Set(["serious", "critical"]);
const FOCUS_STEPS = 12;

const results = [];
const report = { generated_by: "frontend/scripts/a11y-check.mjs", axe_version: null, pages: [] };
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` – ${detail}` : ""}`);
}

async function open(path, { width, height, reducedMotion = "no-preference" }) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: "dark", reducedMotion, hasTouch: width < 500 });
  await stubLongRequests(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  return { ctx, page, errors };
}

async function runAxe(page) {
  await page.addScriptTag({ content: AXE_SOURCE });
  return page.evaluate(async () => {
    const res = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      resultTypes: ["violations"],
    });
    return {
      version: window.axe.version,
      violations: res.violations.map((v) => ({
        id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length,
        targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
      })),
    };
  });
}

/** Viditelný fokus: nakreslený outline (styl ≠ none, šířka > 0, barva není průhledná) nebo vrstva box-shadow
 * s neprůhlednou barvou a nenulovou velikostí (ring). Průhledné výchozí vrstvy Tailwindu (`0 0 #0000`) se nepočítají. */
async function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const s = getComputedStyle(el);
    const transparent = (c) => /transparent|rgba\([^)]*,\s*0\)|\/\s*0\)/.test(c);
    const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 && !transparent(s.outlineColor);
    const layers = s.boxShadow === "none" ? [] : s.boxShadow.split(/,(?![^(]*\))/);
    const ring = layers.some((layer) => !transparent(layer) && /(^|\s)[1-9][\d.]*px/.test(layer.replace(/\([^)]*\)/g, "")));
    const r = el.getBoundingClientRect();
    const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || el.getAttribute("type")
      || el.tagName).trim().slice(0, 40);
    return { tag: el.tagName.toLowerCase(), label, visible: outline || ring, inView: r.width > 0 && r.height > 0
      && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth };
  });
}

for (const [path, name] of PAGES) {
  for (const [label, width, height] of VIEWPORTS) {
    const { ctx, page, errors } = await open(path, { width, height });
    // 1) axe
    const axe = await runAxe(page);
    report.axe_version = axe.version;
    const failing = axe.violations.filter((v) => FAILING_IMPACTS.has(v.impact));
    report.pages.push({ path, name, viewport: label, violations: axe.violations });
    check(`a11y ${name} ${label}: žádné závažné nálezy axe`, failing.length === 0,
      failing.map((v) => `${v.id} (${v.impact}, ${v.nodes}×: ${v.targets[0]})`).join("; "));
    // 2) klávesnice: viditelný fokus
    await page.mouse.click(1, 1);
    const stops = [];
    for (let i = 0; i < FOCUS_STEPS; i++) {
      await page.keyboard.press("Tab");
      await page.waitForTimeout(150); // přechod barvy ringu
      const st = await focusState(page);
      if (st) stops.push(st);
    }
    const hidden = stops.filter((s) => !s.visible || !s.inView);
    check(`a11y ${name} ${label}: viditelný fokus klávesnice`, stops.length >= Math.min(5, FOCUS_STEPS) && hidden.length === 0,
      hidden.length ? hidden.map((s) => `${s.tag} „${s.label}"${s.inView ? "" : " mimo obraz"}`).join("; ") : `${stops.length} zastávek`);
    check(`a11y ${name} ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// 3) dialog: Rychlé přidání (hlavička) – fokus uvnitř, past na Tab, Esc vrátí fokus na spouštěč
for (const [label, width, height] of VIEWPORTS) {
  const { ctx, page } = await open("/today", { width, height });
  const trigger = page.locator("header").getByRole("button", { name: /Rychlé přidání|Přidat/ }).first();
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const opened = await dialog.waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check(`a11y dialog ${label}: otevře se klávesou`, opened);
  if (opened) {
    const inside = async () => page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]")));
    let focused = false;
    for (let i = 0; i < 30 && !focused; i++) { // fokus se přesouvá po otevření (animace), max. 1,5 s
      focused = await inside();
      if (!focused) await page.waitForTimeout(50);
    }
    check(`a11y dialog ${label}: fokus je v dialogu`, focused);
    let escaped = false;
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press("Tab");
      if (!(await inside())) { escaped = true; break; }
    }
    check(`a11y dialog ${label}: Tab z dialogu neuteče`, !escaped);
    check(`a11y dialog ${label}: má název`, Boolean(await dialog.getAttribute("aria-labelledby") || await dialog.getAttribute("aria-label")));
    await page.keyboard.press("Escape");
    const closed = await dialog.waitFor({ state: "detached", timeout: 3000 }).then(() => true).catch(() => false);
    check(`a11y dialog ${label}: Esc zavře`, closed);
    check(`a11y dialog ${label}: fokus zpět na spouštěč`, await trigger.evaluate((el) => el === document.activeElement));
  }
  await ctx.close();
}

// 4) reduced motion: žádná nekonečná animace
for (const [path, name] of PAGES) {
  const { ctx, page } = await open(path, { width: 1366, height: 900, reducedMotion: "reduce" });
  const running = await page.evaluate(() => document.getAnimations()
    .filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity)
    .map((a) => (a.effect?.target?.className?.toString?.() || a.effect?.target?.tagName || "?").slice(0, 60)));
  check(`a11y ${name}: reduced motion bez nekonečných animací`, running.length === 0, running.slice(0, 3).join("; "));
  await ctx.close();
}

writeFileSync(`${OUT}a11y-report.json`, JSON.stringify(report, null, 2));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} kontrol přístupnosti prošlo. Report: ${OUT}a11y-report.json`);
process.exit(failed.length ? 1 : 0);

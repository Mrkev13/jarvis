// Vizuální a přístupnostní kontrola migrovaných stránek (Roadmap 4A–4H, Game Enrichment A–C).
//
// Nejjednodušší spuštění (MRK-95): scripts/ui-check-run.sh ui  – build, servery, kontrola i úklid najednou.
// Ručně: `npm run build`, pak v jiných terminálech
//   node scripts/mock-api.mjs            (fixtures, žádný Groq)
//   npx next start -p 3000 -H 127.0.0.1
// Spuštění: node scripts/ui-check.mjs   (Playwright: PLAYWRIGHT_MODULE=/cesta/k/playwright/index.mjs,
//           jinak `import("playwright")`; prohlížeč: PLAYWRIGHT_CHROMIUM=/cesta/k/chromium volitelně)
// Výstup: screenshoty do scripts/.ui-check/ (gitignore) a seznam kontrol; exit 1 při selhání.
import { mkdirSync, readFileSync } from "node:fs";
import { stubPng } from "./stub-png.mjs";
import { stubLongRequests } from "./network-stubs.mjs";
import { fileURLToPath } from "node:url";
// MRK-21: počet stránek navigace z registru (nový modul ui-check neupravuje); mock /modules = výchozí stav manifestu
const { NAV_PAGES } = await import("../lib/navigation.ts");
const { MODULES: MANIFEST_MODULES } = await import("../lib/modules.ts");
// MRK-252: modul vypnutý z výroby (3D tisk) v navigaci mocku není
const DEFAULT_NAV_COUNT = NAV_PAGES.filter((p) => !p.module || MANIFEST_MODULES.find((m) => m.id === p.module)?.defaultEnabled).length;

const BASE = process.env.UI_BASE_URL || "http://127.0.0.1:3000";
const OUT = fileURLToPath(new URL("./.ui-check/", import.meta.url));  // .pathname dává na Windows /C:/…
mkdirSync(OUT, { recursive: true });

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});

const results = [];
/** Podmínka, která má platit „brzy" (překreslení, přesun fokusu): zkouší ji do `ms`, pak vrátí poslední výsledek.
 * Pomalejší CI runner jinak hlásí falešné selhání u stavu, který se jen ještě nestihl vykreslit (MRK-95). */
async function eventually(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return Boolean(await fn());
}
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` – ${detail}` : ""}`);
}

async function open(path, { width = 1440, height = 1000, scheme = "dark", reducedMotion = "no-preference", delayPath, setup } = {}) {
  // Mobilní šířka = dotykové zařízení (pointer: coarse → větší tlačítka, viz Button).
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, reducedMotion, hasTouch: width < 500 });
  await stubLongRequests(ctx); // SSE stream a 404 manifestu by jinak nikdy nedovolily „networkidle"
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (setup) await setup(page);
  if (delayPath) {
    await page.route(`**${delayPath}`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
  }
  await page.goto(BASE + path, { waitUntil: delayPath ? "domcontentloaded" : "networkidle" });
  if (!delayPath) await page.waitForTimeout(700);
  return { ctx, page, errors };
}

const PAGES = [
  ["/", "dashboard"],
  ["/reminders", "reminders"],
  ["/review", "weekly-review"],
  // Roadmap 4B
  ["/planner", "planner"],
  ["/school", "school"],
  ["/work", "work"],
  ["/finance", "finance"],
  ["/goals", "goals"],
  ["/activity", "activity"],
  // MRK-28
  ["/changes", "changes"],
  ["/memory", "memory"],
  ["/wot", "wot"],
  ["/mff", "mff"],
  // Game Enrichment C
  ["/wot/replays", "wot-replays"],
  // Roadmap 4C
  ["/ai", "ai"],
  // Roadmap 4G
  ["/today", "today"],
];
const ONLY = process.env.UI_CHECK_PAGES ? process.env.UI_CHECK_PAGES.split(",") : null;
const WIDTHS = [
  [1920, "wide"],
  [1366, "laptop"],
  [820, "tablet"],
  [390, "mobile"],
];

// 1) Rozložení: šířky, jeden <h1>, žádné horizontální přetečení, žádné chyby JS, jeden zvonek.
for (const [path, name] of PAGES.filter(([, n]) => !ONLY || ONLY.includes(n))) {
  for (const [width, label] of WIDTHS) {
    const { ctx, page, errors } = await open(path, { width });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`${name} @${label}: bez horizontálního přetečení`, overflow <= 0, `${overflow}px`);
    const h1 = await page.locator("h1").count();
    check(`${name} @${label}: právě jeden h1`, h1 === 1, String(h1));
    const bells = await page.locator('button[aria-label^="Notifikace"]').count();
    check(`${name} @${label}: jeden zvonek notifikací`, bells === 1, String(bells));
    check(`${name} @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    // Dotykové cíle: myš ≥ 36 px, dotyk ≥ 40 px na výšku (vč. rozšířené plochy ::after).
    const minTarget = width < 500 ? 40 : 36;
    const small = await page.evaluate((min) => {
      const out = [];
      for (const el of document.querySelectorAll("main a[href], main button")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
        if (el.closest("p, li p") && el.tagName === "A" && !el.className.includes("after:")) continue; // odkaz ve větě
        const after = getComputedStyle(el, "::after");
        const extra = after.content !== "none" && after.position === "absolute" ? -2 * parseFloat(after.top || "0") : 0;
        if (r.height + Math.max(0, extra) < min) out.push(`${el.tagName.toLowerCase()}:${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}(${Math.round(r.height)})`);
      }
      return out;
    }, minTarget);
    check(`${name} @${label}: dotykové cíle ≥ ${minTarget} px`, small.length === 0, small.slice(0, 6).join(", "));
    if (["wide", "mobile"].includes(label) || name !== "dashboard") {
      await page.screenshot({ path: `${OUT}${name}-${label}.png`, fullPage: true });
    }
    await ctx.close();
  }
}

// MRK-10 – Jarvis v denním briefingu: lokální asset, deterministický stav a dekorativní a11y režim.
{
  const { ctx, page, errors } = await open("/", { width: 1366, height: 900 });
  const avatar = page.locator('[aria-labelledby="briefing-title"] [data-testid="jarvis-avatar"]');
  check("jarvis briefing: avatar je viditelný", (await avatar.count()) === 1 && await avatar.isVisible());
  check("jarvis briefing: výchozí stav idle", (await avatar.getAttribute("data-jarvis-state")) === "idle");
  check("jarvis briefing: lokální asset a velikost sm", (await avatar.getAttribute("data-jarvis-asset")) === "asset" && (await avatar.getAttribute("data-jarvis-size")) === "sm");
  check("jarvis briefing: dekorativní instance je skrytá čtečkám", (await avatar.getAttribute("aria-hidden")) === "true");
  check("jarvis briefing: bez chyb JS", errors.length === 0, errors.join("; "));
  await page.screenshot({ path: `${OUT}jarvis-briefing.png` });
  await ctx.close();
}

// 2) Motiv systému: aplikace zůstává tmavá i při světlém motivu OS.
for (const scheme of ["light", "dark"]) {
  const { ctx, page } = await open("/", { scheme });
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check(`dashboard (${scheme} OS): tmavé pozadí`, /rgb\(5, 9, 17\)|lab\(/.test(bg) && !bg.includes("255, 255, 255"), bg);
  await page.screenshot({ path: `${OUT}dashboard-${scheme}-os.png` });
  await ctx.close();
}

// 3) Načítání: skeleton/role=status, žádný prázdný stav před daty.
{
  const { ctx, page } = await open("/", { delayPath: "/dashboard" });
  await page.waitForTimeout(400);
  const statuses = await page.locator('[role="status"]').count();
  const prematureEmpty = await page.getByText("Žádné blížící se termíny.").count();
  check("dashboard: při načítání skeleton (role=status)", statuses > 0, String(statuses));
  check("dashboard: žádný prázdný stav před načtením", prematureEmpty === 0);
  await ctx.close();
}

// 4) ConfirmDialog: role/aria, výchozí fokus, past na fokus, Escape, busy stav bez dvojího odeslání.
{
  const { ctx, page } = await open("/reminders");
  // MRK-123: Zrušit je v nabídce ⋯ (Další akce)
  const cancelFirst = async () => {
    await page.getByRole("button", { name: /^Další akce: / }).first().click();
    await page.getByRole("menuitem", { name: /^Zrušit připomínku: / }).click();
  };
  await cancelFirst();
  const dialog = page.getByRole("dialog");
  check("dialog: role=dialog + aria-modal", (await dialog.count()) === 1 && (await dialog.getAttribute("aria-modal")) === "true");
  check("dialog: má popisek (aria-labelledby)", Boolean(await dialog.getAttribute("aria-labelledby")));
  await page.waitForTimeout(50);
  const focused = await page.evaluate(() => document.activeElement?.textContent?.trim());
  check("dialog: destruktivní akce → fokus na „Ponechat“", focused === "Ponechat", String(focused));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  check("dialog: Tab zůstává v dialogu", inside);
  await page.keyboard.press("Escape");
  check("dialog: Escape zavře", (await dialog.count()) === 0);
  await cancelFirst();
  const confirm = page.getByRole("button", { name: "Zrušit připomínku", exact: true });
  await confirm.click();
  await page.waitForTimeout(100);
  const busyBtn = page.locator('[role="dialog"] button[aria-busy="true"]');
  check("dialog: busy stav po potvrzení", (await busyBtn.count()) === 1);
  check("dialog: potvrzení je během busy zakázané", await busyBtn.isDisabled());
  await page.keyboard.press("Escape");
  check("dialog: Escape během busy nezavře", (await dialog.count()) === 1);
  await page.screenshot({ path: `${OUT}reminders-dialog-busy.png` });
  await page.waitForTimeout(1500);
  check("dialog: po dokončení se zavře", (await dialog.count()) === 0);
  await ctx.close();
}

// 5) Omezený pohyb: žádné vstupní animace, skeleton bez pulzu, HUD puls statický.
{
  const { ctx, page } = await open("/reminders", { reducedMotion: "reduce" });
  const anims = await page.evaluate(() => {
    const card = document.querySelector(".motion-card");
    const live = document.querySelector(".status-pulse-live");
    return {
      card: card ? getComputedStyle(card).animationName : "none",
      pulse: live ? getComputedStyle(live, "::after").animationName : "none",
    };
  });
  check("reduced motion: karty bez animace", anims.card === "none", anims.card);
  check("reduced motion: HUD puls bez animace", anims.pulse === "none", anims.pulse);
  await ctx.close();
}

// 5b) Roadmap 6A – sémantický pohyb: progress přes transform (bez layoutu), reduced motion = okamžitá změna.
for (const motion of ["no-preference", "reduce"]) {
  const { ctx, page, errors } = await open("/goals", { reducedMotion: motion });
  await page.waitForTimeout(900);
  const bars = await page.evaluate(() =>
    [...document.querySelectorAll('[role="progressbar"]')].map((bar) => {
      const fill = bar.querySelector(".motion-progress-fill");
      if (!fill) return { ok: false };
      const cs = getComputedStyle(fill);
      const m = new DOMMatrix(cs.transform);
      const track = bar.getBoundingClientRect().width;
      const shown = track ? (100 * (track + m.m41)) / track : 0;
      return {
        ok: true,
        fullWidth: Math.abs(fill.getBoundingClientRect().width - track) <= 1 || Math.abs(fill.offsetWidth - bar.clientWidth) <= 1,
        delta: Math.abs(shown - Number(bar.getAttribute("aria-valuenow"))),
        transition: `${cs.transitionProperty} ${cs.transitionDuration}`,
      };
    }),
  );
  const label = motion === "reduce" ? "goals reduced motion" : "goals";
  check(`${label}: progress bary používají motion-progress-fill`, bars.length > 0 && bars.every((b) => b.ok), String(bars.length));
  check(`${label}: výplň odpovídá aria-valuenow (±1 %)`, bars.every((b) => b.delta <= 1), bars.map((b) => b.delta?.toFixed(1)).join(","));
  check(
    `${label}: ${motion === "reduce" ? "bez přechodu" : "přechod jen transformací"}`,
    bars.every((b) => (motion === "reduce" ? /\b0s\b/.test(b.transition) : /^transform \d/.test(b.transition))),
    bars[0]?.transition,
  );
  check(`${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 5c) Roadmap 6A – motion primitiva na vývojové ukázce /dev/motion (jen s MOTION_PREVIEW=1 na serveru).
{
  const probe = await fetch(`${BASE}/dev/motion`, { redirect: "manual" }).catch(() => null);
  if (!probe || probe.status === 404) {
    console.log("· /dev/motion není zapnutá (MOTION_PREVIEW=1) – kontroly primitiv přeskočeny");
  } else {
    for (const motion of ["no-preference", "reduce"]) {
      const tag = motion === "reduce" ? "motion primitiva (reduced)" : "motion primitiva";
      const { ctx, page, errors } = await open("/dev/motion", { reducedMotion: motion });
      const btn = (name) => page.getByRole("button", { name, exact: true });
      const pseudoAnim = (sel, pseudo) =>
        page.evaluate(([s, p]) => {
          const el = document.querySelector(s);
          return el ? getComputedStyle(el, p).animationName : "missing";
        }, [sel, pseudo]);

      // Completion: 40 → 100 %
      await btn("+30 %").click();
      await btn("+30 %").click();
      await page.waitForTimeout(80);
      const done = page.locator('[data-complete="true"]').first();
      check(`${tag}: dokončení – štítek viditelný`, await done.getByText("Splněno").isVisible());
      check(`${tag}: dokončení – role=status zpráva`, (await done.locator('[role="status"]').innerText()).includes("Ukázkový cíl splněn"));
      const glow = await pseudoAnim('[data-complete="true"]', "::after");
      check(`${tag}: dokončení – záře ${motion === "reduce" ? "vypnutá" : "běží"}`, motion === "reduce" ? glow === "none" : glow === "motion-glow-once", glow);
      await page.waitForTimeout(1400);
      const running = await page.evaluate(() => document.querySelector('[data-complete="true"]').getAnimations({ subtree: true }).filter((a) => a.playState === "running").length);
      check(`${tag}: oslava doběhne do 1,5 s`, running === 0, String(running));

      // Streak: +1 den → krátké rozhoření; popisek nese počet
      await btn("+1 den").click();
      await page.waitForTimeout(60);
      const flame = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="preview-streak"] [role="img"]:last-child');
        const icon = el?.querySelector(".motion-flame");
        return { label: el?.getAttribute("aria-label"), anim: icon ? getComputedStyle(icon).animationName : "missing", hidden: icon?.getAttribute("aria-hidden") };
      });
      check(`${tag}: streak – popisek „Streak 6 dní"`, flame.label === "Streak 6 dní", flame.label);
      check(`${tag}: streak – ikona aria-hidden`, flame.hidden === "true");
      check(
        `${tag}: streak – ${motion === "reduce" ? "statický plamen" : "rozhoření při nárůstu"}`,
        motion === "reduce" ? flame.anim === "none" : flame.anim.startsWith("motion-flame-burst"),
        flame.anim,
      );

      // Milník: trvalý obrys i bez pohybu, záře jen s pohybem
      await btn("Přepnout milník").click();
      await page.waitForTimeout(60);
      const ring = await page.evaluate(() => {
        const el = document.querySelector('[data-milestone="true"]');
        return el ? getComputedStyle(el, "::before").boxShadow : "missing";
      });
      check(`${tag}: milník – trvalý obrys`, ring !== "none" && ring !== "missing", ring);
      const mGlow = await pseudoAnim('[data-milestone="true"]', "::after");
      check(`${tag}: milník – záře ${motion === "reduce" ? "vypnutá" : "jednou"}`, motion === "reduce" ? mGlow === "none" : mGlow === "motion-glow-once", mGlow);

      // Chyba: krátký obrys, žádné třesení (transform zůstává none)
      await btn("Chyba").click();
      const err = await page.evaluate(async () => {
        const el = document.querySelector('[role="alert"].motion-error');
        const samples = [];
        for (let i = 0; i < 5; i += 1) {
          samples.push(el ? getComputedStyle(el).transform : "missing");
          await new Promise((r) => setTimeout(r, 60));
        }
        return { samples, anim: el ? getComputedStyle(el).animationName : "missing" };
      });
      check(`${tag}: chyba – bez posunu textu`, err.samples.every((t) => t === "none"), err.samples.join(","));
      check(`${tag}: chyba – ${motion === "reduce" ? "bez animace" : "krátký obrys"}`, motion === "reduce" ? err.anim === "none" : err.anim === "motion-ring-error", err.anim);

      // Animace neblokují: tlačítka jsou klikací hned, fokus se nikam nepřesouvá
      check(`${tag}: fokus zůstává na ovládání`, await page.evaluate(() => document.activeElement?.tagName === "BUTTON"));
      check(`${tag}: bez chyb JS`, errors.length === 0, errors.join("; "));
      await page.screenshot({ path: `${OUT}motion-preview-${motion}.png`, fullPage: true });
      await ctx.close();
    }
  }
}

// 6) Klávesnice: viditelný fokus na první položce navigace.
{
  const { ctx, page } = await open("/review");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Tab");
  const ring = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "";
    const cs = getComputedStyle(el);
    return `${cs.boxShadow} | ${cs.outlineStyle}`;
  });
  check("klávesnice: viditelný fokus", ring !== "" && (!ring.startsWith("none") || !ring.endsWith("none")), ring);
  await ctx.close();
}

// 7) Login: samostatný rám – bez navigace, bez zvonku, bez dotazů na notifikace, PIN s popiskem.
{
  const requests = [];
  const { ctx, page, errors } = await open("/login", {
    setup: async (p) => {
      p.on("request", (r) => requests.push(new URL(r.url()).pathname));
      await p.route("**/auth/session/validate", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ valid: false, auth_disabled: false }) }),
      );
    },
  });
  check("login: bez zvonku notifikací", (await page.locator('button[aria-label^="Notifikace"]').count()) === 0);
  check("login: bez navigace aplikace", (await page.locator("nav").count()) === 0);
  check("login: žádné dotazy na /notifications", !requests.some((r) => r.startsWith("/notifications")), requests.join(","));
  const pin = page.getByLabel("PIN", { exact: true });
  check("login: pole PIN má přístupný popisek", (await pin.count()) === 1);
  check("login: fokus v poli PIN", await pin.evaluate((el) => el === document.activeElement));
  check("login: právě jeden h1", (await page.locator("h1").count()) === 1);
  check("login: bez chyb JS", errors.length === 0, errors.join("; "));
  await page.screenshot({ path: `${OUT}login-wide.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${OUT}login-mobile.png` });
  await ctx.close();
}

// 5d) MRK-124: animace, které jsou vidět – vstup stránky, skeleton s leskem, čísla dashboardu naběhnou, klikací řádky
// se při hoveru zvednou; vše bez pohybu při omezeném pohybu.
for (const reducedMotion of ["no-preference", "reduce"]) {
  const reduced = reducedMotion === "reduce";
  const tag = reduced ? "reduce" : "plný pohyb";
  const { ctx, page, errors } = await open("/", { width: 1366, height: 900, reducedMotion, delayPath: "/dashboard" });
  const sk = await page.evaluate(() => {
    const el = document.querySelector(".motion-skeleton");
    return el ? getComputedStyle(el, "::after").animationName : null;
  });
  check(`animace ${tag}: skeleton ${reduced ? "bez lesku" : "s leskem"}`, sk !== null && (reduced ? sk === "none" : sk === "motion-skeleton-sweep"), String(sk));
  const pageAnim = await page.evaluate(() => getComputedStyle(document.querySelector(".motion-page")).animationName);
  check(`animace ${tag}: vstup stránky`, reduced ? pageAnim === "none" : pageAnim === "motion-page-enter", pageAnim);
  // KPI: hned po načtení dat je číslo pod cílem (naběhá), po chvíli cíl; při reduce rovnou cíl
  const tile = page.locator("div.rounded-\\[var\\(--radius-control\\)\\]").filter({ hasText: /Odpracováno · měsíc/i }).last();
  await tile.waitFor({ timeout: 5000 }).catch(() => undefined);
  const read = () => tile.locator("span.tabular-nums span.tabular-nums").first().innerText().then((t) => Number(t.replace(/\s/g, "").replace(",", ".")));
  const early = await read().catch(() => NaN);
  await page.waitForTimeout(900);
  const final = await read().catch(() => NaN);
  check(`animace ${tag}: KPI ${reduced ? "hned cílová hodnota" : "naběhne na cíl"}`, final > 0 && (reduced ? early === final : early <= final), JSON.stringify({ early, final }));
  const lift = await page.evaluate(() => {
    const li = document.querySelector('[aria-labelledby="burning-title"] li.motion-hover-lift');
    return Boolean(li);
  });
  check(`animace ${tag}: klikací řádky dashboardu mají hover`, lift);
  check(`animace ${tag}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 8) Mobilní menu: dialog, fokus dovnitř, Escape zavře a vrátí fokus, po navigaci fokus na obsah.
{
  const { ctx, page } = await open("/planner", { width: 390, height: 844 });
  const opener = page.getByRole("button", { name: "Otevřít menu" });
  await opener.click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  check("menu: role=dialog s popiskem", (await menu.count()) === 1);
  check("menu: aria-expanded na tlačítku", (await opener.getAttribute("aria-expanded")) === "true");
  await page.waitForTimeout(80);
  const inMenu = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  check("menu: fokus uvnitř menu", inMenu);
  const current = await page.evaluate(() => document.activeElement?.getAttribute("aria-current"));
  check("menu: fokus na aktuální stránce", current === "page", String(current));
  for (let i = 0; i < 25; i += 1) await page.keyboard.press("Tab");
  check("menu: Tab zůstává v menu", await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))));
  await page.screenshot({ path: `${OUT}menu-mobile.png` });
  await page.keyboard.press("Escape");
  check("menu: Escape zavře", (await menu.count()) === 0);
  await page.waitForTimeout(50);
  check("menu: fokus zpět na tlačítko", await opener.evaluate((el) => el === document.activeElement));
  await opener.click();
  await menu.getByRole("link", { name: "Finance" }).click();
  await page.waitForURL("**/finance");
  await page.waitForTimeout(300);
  check("menu: po navigaci zavřené", (await page.getByRole("dialog").count()) === 0);
  const focusId = await page.evaluate(() => document.activeElement?.id);
  check("menu: po navigaci fokus na hlavní obsah", focusId === "main-content", String(focusId));
  await ctx.close();
}

// 8b) MRK-79 / MRK-122: zúžená navigace – hlavní položky, rozbalitelná skupina „Další“, dole Nastavení (desktop i
// mobil). Co se změnilo, Aktivita a Paměť nejsou v liště (karta v Nastavení, Ctrl+K). Desktop lišta zůstává při scrollu.
{
  const groupOpen = (page, scope, id) => page.locator(`${scope} [data-nav-group="${id}"]`).evaluate((d) => d.open);
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  await page.getByRole("button", { name: "Otevřít menu" }).click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  await menu.waitFor();
  const mainCount = await menu.locator('nav[aria-label="Hlavní navigace"] > a').count();
  check("navigace mobil: hlavní menu ≤ 8 položek", mainCount > 0 && mainCount <= 8, String(mainCount));
  check("navigace mobil: Další zavřené", !(await groupOpen(page, "[data-drawer-nav]", "more")));
  check("navigace mobil: Nastavení vidět dole", await menu.locator('[data-nav-group="system"]').getByRole("link", { name: "Nastavení" }).isVisible());
  const navHrefs = await menu.locator('nav[aria-label="Hlavní navigace"] a').evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  check("navigace mobil: bez Co se změnilo, Aktivity a Paměti", !["/changes", "/activity", "/memory"].some((h) => navHrefs.includes(h)), navHrefs.join(","));
  const summary = menu.locator('[data-nav-group="more"] summary');
  check("navigace mobil: skupina ≥ 44 px", ((await summary.boundingBox())?.height ?? 0) >= 44);
  // Past na fokus Draweru (Codex review #73): summary je v pasti, zavřená skupina se přeskočí, otevřená se projde.
  const focused = () => page.evaluate(() => {
    const el = document.activeElement;
    return el?.tagName === "SUMMARY" ? `summary:${el.closest("[data-nav-group]")?.getAttribute("data-nav-group")}` : el?.getAttribute("aria-label") || el?.textContent?.trim() || "";
  });
  await summary.focus();
  await page.keyboard.press("Tab");
  check("navigace mobil: Tab ze zavřené Další na Nastavení", (await focused()) === "Nastavení", await focused());
  await page.keyboard.press("Shift+Tab");
  check("navigace mobil: Shift+Tab zpět na Další", (await focused()) === "summary:more", await focused());
  await page.keyboard.press("Enter");
  check("navigace mobil: Enter rozbalí Další", await eventually(() => menu.getByRole("link", { name: "Plánovač" }).isVisible()));
  await page.keyboard.press("Tab");
  check("navigace mobil: Enter → Tab na první odkaz skupiny", (await focused()) === "Plánovač", await focused());
  await page.keyboard.press("Shift+Tab");
  check("navigace mobil: Shift+Tab zpět na Další", (await focused()) === "summary:more", await focused());
  check("navigace mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}nav-groups-mobile.png` });
  check("navigace mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/", { width: 1366, height: 768 });
  const aside = page.locator("[data-desktop-sidebar]");
  check("navigace desktop: Další zavřené", !(await aside.locator('[data-nav-group="more"]').evaluate((d) => d.open)));
  await aside.locator('[data-nav-group="more"] summary').click();
  check("navigace desktop: klik rozbalí Další", await eventually(() => aside.getByRole("link", { name: "Plánovač" }).isVisible()));
  // indikátor aktivní položky: jeden prvek u Řídicího centra
  const indicatorAt = () => page.evaluate(() => {
    const nav = document.querySelector('[data-desktop-sidebar] nav[aria-label="Hlavní navigace"]');
    const ind = nav.querySelector("[data-nav-indicator]").getBoundingClientRect();
    const link = nav.querySelector('a[aria-current="page"]').getBoundingClientRect();
    return Math.abs(ind.top + ind.height / 2 - (link.top + link.height / 2)) < 3 && ind.height > 0;
  });
  check("navigace desktop: indikátor u aktivní položky", await eventually(indicatorAt));
  // lišta zůstává na místě, když stránka sjede dolů
  const before = await aside.boundingBox();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(150);
  const after = await aside.boundingBox();
  const scrolled = await page.evaluate(() => window.scrollY);
  check("navigace desktop: lišta zůstane při scrollu na místě", scrolled > 200 && Math.abs((after?.y ?? -1) - (before?.y ?? 0)) < 1 && (after?.height ?? 0) <= 768 + 1, JSON.stringify({ scrolled, before: before?.y, after: after?.y, h: after?.height }));
  check("navigace desktop: hledání vidět i po scrollu", await aside.getByRole("button", { name: /Hledat/ }).isVisible());
  // kolečko nad lištou: rozbalená „Další“ se do 768 px nevejde → posune se lišta sama; sbalená se vejde → posune se
  // stránka (lišta scroll nesmí „spolknout“ – overscroll-contain to dřív dělal)
  await page.evaluate(() => window.scrollTo(0, 0));
  const box = await aside.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  const overflows = await aside.evaluate((el) => el.scrollHeight > el.clientHeight);
  await page.mouse.wheel(0, 400);
  check("navigace desktop: nevejde-li se lišta, posune se sama", overflows && await eventually(() => aside.evaluate((el) => el.scrollTop > 0)), String(overflows));
  await aside.locator('[data-nav-group="more"] summary').click();
  await page.mouse.wheel(0, -2000);
  await eventually(() => aside.evaluate((el) => el.scrollTop === 0));
  await page.evaluate(() => window.scrollTo(0, 0));
  check("navigace desktop: sbalená lišta se do okna vejde", await aside.evaluate((el) => el.scrollHeight <= el.clientHeight));
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.wheel(0, 400);
  check("navigace desktop: kolečko nad lištou posune stránku", await eventually(async () => (await page.evaluate(() => window.scrollY)) > 100), String(await page.evaluate(() => window.scrollY)));
  await page.screenshot({ path: `${OUT}nav-sidebar-sticky.png` });
  check("navigace desktop: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // MRK-124: aktivní odkaz ve sbalené „Další“ – indikátor se schová, po rozbalení se vrátí
  const { ctx, page, errors } = await open("/planner", { width: 1366, height: 900 });
  const aside = page.locator("[data-desktop-sidebar]");
  const more = aside.locator('[data-nav-group="more"]');
  const indicatorShown = () => aside.locator("[data-nav-indicator]").evaluate((el) => getComputedStyle(el).opacity !== "0" && el.getBoundingClientRect().height > 0);
  check("navigace desktop: na Plánovači je Další otevřené s indikátorem", (await more.evaluate((d) => d.open)) && await eventually(indicatorShown));
  await more.locator("summary").click();
  check("navigace desktop: sbalené Další schová indikátor", await eventually(async () => !(await indicatorShown())));
  await more.locator("summary").click();
  check("navigace desktop: rozbalené Další indikátor vrátí", await eventually(indicatorShown));
  check("navigace desktop (indikátor): bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // Co se změnilo / Aktivita / Paměť: mimo lištu, na nich svítí Nastavení, vede na ně karta v Nastavení
  const { ctx, page, errors } = await open("/memory", { width: 1366, height: 900 });
  const aside = page.locator("[data-desktop-sidebar]");
  check("navigace desktop: na Paměti svítí Nastavení", (await aside.locator('a[href="/settings"][aria-current="page"]').count()) === 1);
  check("navigace desktop: Paměť není v liště", (await aside.locator('a[href="/memory"]').count()) === 0);
  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  const card = page.locator("[data-settings-history]");
  await card.waitFor();
  const links = await card.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  check("nastavení: karta vede na Co se změnilo, Aktivitu, Paměť a Diagnostiku, Zdraví Hubu", JSON.stringify(links) === JSON.stringify(["/changes", "/activity", "/memory", "/server#diagnostika", "/system-health"]), JSON.stringify(links));
  check("nastavení: odkazy ≥ 44 px", (await card.locator("a").evaluateAll((as) => as.every((a) => a.getBoundingClientRect().height >= 44))));
  await card.locator('a[href="/activity"]').click();
  await page.waitForURL("**/activity", { timeout: 5000 }).catch(() => undefined);
  check("nastavení: odkaz otevře Aktivitu", page.url().endsWith("/activity"), page.url());
  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await card.screenshot({ path: `${OUT}settings-history.png` });
  check("nastavení: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 9) Panel notifikací: Drawer s popiskem, Escape, návrat fokusu, české texty.
for (const [width, label] of [[1366, "laptop"], [390, "mobile"]]) {
  const { ctx, page, errors } = await open("/", { width, height: width < 500 ? 844 : 900 });
  const bell = page.locator('button[aria-label^="Notifikace"]');
  await bell.click();
  const panel = page.getByRole("dialog", { name: "Notifikace" });
  await page.waitForTimeout(1500); // generate (POST) + seznam
  check(`notifikace @${label}: panel je dialog s popiskem`, (await panel.count()) === 1);
  // Panel přes celou výšku okna (dřív ho sticky hlavička s backdrop-filter ořízla na svou výšku).
  const box = await panel.boundingBox();
  const vh = page.viewportSize().height;
  check(`notifikace @${label}: panel přes celou výšku`, Boolean(box && box.height >= vh - 2), `${box?.height}/${vh}`);
  check(`notifikace @${label}: fokus v panelu`, await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))));
  const items = await panel.locator("li").count();
  check(`notifikace @${label}: seznam položek`, items > 0, String(items));
  const raw = await panel.evaluate((el) => /\b\d{4}-\d{2}-\d{2}\b|overdue|deadline/i.test(el.textContent || ""));
  check(`notifikace @${label}: bez surových ISO dat / angličtiny`, !raw);
  await page.screenshot({ path: `${OUT}notifications-${label}.png` });
  await page.keyboard.press("Escape");
  check(`notifikace @${label}: Escape zavře`, (await panel.count()) === 0);
  await page.waitForTimeout(50);
  check(`notifikace @${label}: fokus zpět na zvonek`, await bell.evaluate((el) => el === document.activeElement));
  check(`notifikace @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 10) Omezený pohyb pro Drawer: bez vjezdové animace.
{
  const { ctx, page } = await open("/", { reducedMotion: "reduce" });
  await page.locator('button[aria-label^="Notifikace"]').click();
  await page.waitForTimeout(100);
  const anim = await page.evaluate(() => {
    const el = document.querySelector(".motion-drawer");
    return el ? getComputedStyle(el).animationName : "missing";
  });
  check("reduced motion: Drawer bez animace", anim === "none", anim);
  await ctx.close();
}

// 11) Filtry (FilterBar): Aktivita posílá správné parametry, Paměť hledá s debounce.
{
  const urls = [];
  const { ctx, page, errors } = await open("/activity", {
    setup: async (p) => p.on("request", (r) => r.url().includes("/activity?") && urls.push(r.url())),
  });
  await page.getByRole("button", { name: "Finance", exact: true }).click();
  await page.getByRole("button", { name: "Práce", exact: true }).click();
  await page.getByLabel("Od").fill("2026-10-01");
  await page.waitForTimeout(800);
  const last = new URL(urls.at(-1) || "http://x/");
  check("aktivita: více oblastí v jednom dotazu", last.searchParams.get("area") === "finance,work", last.search);
  check("aktivita: datum jako from_date (začátek pražského dne)", last.searchParams.get("from_date") === "2026-09-30T22:00:00.000Z", last.search);
  check("aktivita: čip má aria-pressed", (await page.getByRole("button", { name: "Finance", exact: true }).getAttribute("aria-pressed")) === "true");
  check("aktivita: Zrušit filtry", (await page.getByRole("button", { name: /Zrušit filtry/ }).count()) >= 1);
  await page.getByRole("button", { name: "Detail" }).first().click();
  await page.waitForTimeout(300);
  check("aktivita: detail se rozbalí", (await page.locator('[id^="activity-detail-"]').count()) === 1);
  check("aktivita: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const urls = [];
  const { ctx, page } = await open("/memory", {
    setup: async (p) => p.on("request", (r) => r.url().includes("/memories?q=") && urls.push(r.url())),
  });
  await page.getByLabel("Hledat v paměti").pressSequentially("ráno", { delay: 60 });
  await page.waitForTimeout(800);
  check("paměť: hledání s debounce (1 dotaz na slovo)", urls.length === 1, String(urls.length));
  await ctx.close();
}

// 12) Roadmap 4B.1 / MRK-78 – vyvážení dashboardu na širokých displejích (nezávislé na konkrétních datech).
for (const width of [1920, 1366]) {
  const { ctx, page } = await open("/", { width, height: 1000 });
  const m = await page.evaluate(() => {
    const box = (id) => document.querySelector(`[data-widget="${id}"]`)?.getBoundingClientRect();
    const [burning, day, habits, goals, changes, finance, metrics] = ["burning", "day", "habits_today", "goals", "changes", "finance", "key_metrics"].map(box);
    return {
      topGap: Math.abs(burning.top - day.top),
      // MRK-104: sloupce se skládají – Návyky pod Co hoří, Cíle pod Můj den
      secondRow: Math.abs(habits.left - burning.left) + Math.abs(goals.left - day.left) + (habits.top >= burning.bottom && goals.top >= day.bottom ? 0 : 99),
      // sloupec Týden/Práce/Finance nesmí trčet pod Denní přehled + Od včera
      stackOverhang: finance.bottom - changes.bottom,
      metricsBelow: metrics.top >= Math.max(changes.bottom, finance.bottom),
    };
  });
  check(`dashboard @${width}: Co hoří | Můj den nahoře, Návyky | Cíle pod nimi`, m.topGap < 2 && m.secondRow < 2, JSON.stringify(m));
  check(`dashboard @${width}: Práce/Finance nepřečnívá sousedy`, m.stackOverhang <= 40, `${Math.round(m.stackOverhang)} px`);
  check(`dashboard @${width}: Klíčová čísla dole pod sloupci`, m.metricsBelow);
  await ctx.close();
}

// 13) Roadmap 4B.1 – žádné interní hodnoty v UI (popisky z lib/labels.ts).
{
  const RAW_ENTITY = /\b(WotGrind|WotResource|FinanceTransaction|WorkSession|MffCharacter|PendingAction|Assignment|Exam|Memory|Reminder|Goal)\s*#/;
  const { ctx, page, errors } = await open("/activity");
  const text = await page.locator("main").innerText();
  check("aktivita: žádné interní typy entit", !RAW_ENTITY.test(text), (text.match(RAW_ENTITY) || [""])[0]);
  check("aktivita: žádný surový zdroj (manual / ai_confirm)", !/zdroj: (manual|ai_confirm)\b/.test(text));
  check("aktivita: česká entita (např. Grind #)", /(Grind|Transakce|Pracovní záznam|Paměť|Úkol) #\d+/.test(text));
  check("aktivita: bez „Pamatka“ a „(hard)“", !/Pamatka|\(hard\)|\(soft\)/.test(text));
  check("aktivita: finance bez „work (sync)“ a anglických znamének", !/work \(sync\)|^-\d/m.test(text));
  check("aktivita: plánovač/práce bez desetinné tečky v hodinách", !/\d\.\d h\b/.test(text));
  const rows = page.getByRole("button", { name: "Detail" });
  const fieldNames = [];
  for (let i = 0; i < Math.min(await rows.count(), 6); i += 1) {
    await rows.nth(i).click();
    await page.waitForTimeout(250);
  }
  for (const dt of await page.locator('[id^="activity-detail-"] dt').allInnerTexts()) fieldNames.push(dt);
  check("aktivita: detail má české názvy polí", fieldNames.length > 0 && fieldNames.every((f) => !/_|^[a-z]+$/.test(f)), fieldNames.slice(0, 8).join(", "));
  check("aktivita (labels): bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/finance");
  const meta = await page.locator("main li").allInnerTexts();
  const raw = meta.filter((t) => /(^|\s|·)\s*(work|food|salary|rent)\s*(·|$)/im.test(t));
  check("finance: kategorie česky (žádné work/food)", raw.length === 0, raw.slice(0, 2).join(" | "));
  check("finance: work → Práce", meta.some((t) => /Práce/.test(t)));
  await ctx.close();
}
{
  // MRK-208: okno Financí má vlastní titulek (Jarvis pro PC ho podle něj nevyfotí), ostatní stránky ne.
  const titles = {};
  for (const path of ["/finance", "/finance/transactions", "/finance/settings", "/finance/import", "/", "/work"]) {
    const { ctx, page } = await open(path);
    titles[path] = await page.title();
    await ctx.close();
  }
  const fin = Object.entries(titles).filter(([p]) => p.startsWith("/finance"));
  check("finance: titulek okna „Finance · Standa Hub“ na všech stránkách Financí", fin.every(([, t]) => t === "Finance · Standa Hub"), JSON.stringify(titles));
  check("finance: ostatní stránky titulek Financí nemají", titles["/"] === "Standa Hub" && titles["/work"] === "Standa Hub", JSON.stringify(titles));
  const { ctx, page } = await open("/");
  await page.locator('a[href="/finance"]:visible').first().click();
  await page.waitForURL("**/finance");
  await page.waitForFunction(() => document.title.startsWith("Finance ·"), null, { timeout: 5000 }).catch(() => {});
  const afterIn = await page.title();
  await page.goBack();
  await page.waitForFunction(() => !document.title.startsWith("Finance ·"), null, { timeout: 5000 }).catch(() => {});
  const afterOut = await page.title();
  check("finance: titulek se přepne i při navigaci v aplikaci (tam i zpět)", afterIn === "Finance · Standa Hub" && afterOut === "Standa Hub", `${afterIn} / ${afterOut}`);
  await ctx.close();
}
{
  const { ctx, page } = await open("/memory");
  const text = await page.locator("main").innerText();
  check("paměť: kategorie česky (žádné plan/context/decision)", !/\b(plan|context|decision|routine|constraint)\b/.test(text)); // „preference" je i české slovo
  check("paměť: plan → Plán", /\bPlán\b/.test(text));
  await ctx.close();
}
{
  const { ctx, page } = await open("/work");
  const days = await page.evaluate(() => {
    const num = (s) => Number(s.replace(/[^\d,−-]/g, "").replace(",", ".").replace("−", "-"));
    return [...document.querySelectorAll("[data-day-total]")].map((el) => {
      const li = el.closest("li");
      const rows = [...li.querySelectorAll("[data-session-earnings]")].map((r) => num(r.textContent));
      return { total: num(el.textContent), sum: Math.round(rows.reduce((a, b) => a + b, 0) * 100) / 100, text: el.textContent };
    });
  });
  const bad = days.filter((d) => Math.abs(d.total - d.sum) > 0.001);
  check("práce: zobrazené řádky dávají zobrazený denní součet", days.length > 0 && bad.length === 0, bad.map((d) => `${d.sum} ≠ ${d.text}`).join(", "));
  await ctx.close();
}
for (const [label, width] of [["desktop", 1366], ["mobil", 390]]) {
  // MRK-269: výdělek tento měsíc – skutečnost oddělená od orientačního odhadu, scénář hodin
  const { ctx, page, errors } = await open("/work", { width, height: 900 });
  const card = page.locator("[data-work-forecast]");
  await card.locator("[data-forecast-actual]").waitFor({ timeout: 5000 }).catch(() => undefined);
  const actual = (await card.locator("[data-forecast-actual]").innerText().catch(() => "")).replace(/\s+/g, " ");
  check(`práce ${label}: skutečný výdělek s oběma sazbami`, /4\s?240/.test(actual) && /200 \/ 220 Kč\/h/.test(actual), actual);
  const estimate = await card.locator("[data-forecast-estimate]").innerText().catch(() => "");
  check(`práce ${label}: odhad je označený jako orientační`, /Orientační/.test(estimate) && /≈/.test(estimate), estimate);
  check(`práce ${label}: základ odhadu podle tempa`, /Podle tempa: 5 z 10 dní/.test(await card.locator("[data-forecast-basis]").innerText()));
  check(`práce ${label}: směny zapsané dopředu zvlášť`, (await card.locator("[data-forecast-ahead]").count()) === 1);
  await card.locator("[data-forecast-scenario]").fill("10");
  await card.getByText("Scénář: ještě 10 h × 220 Kč/h.").waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`práce ${label}: scénář přepočítá odhad`, /Scénář: ještě 10 h × 220 Kč\/h\./.test(await card.locator("[data-forecast-basis]").innerText()));
  check(`práce ${label}: scénář zahrnuje zapsané směny (bez dvojího započtení)`,
    /zahrnuto ve scénáři/.test(await card.locator("[data-forecast-ahead]").innerText().catch(() => ""))
    && /≈ 30 h celkem/.test(await card.locator("[data-forecast-estimate]").innerText().catch(() => "")),
    await card.locator("[data-forecast-estimate]").innerText().catch(() => ""));
  await card.locator("[data-forecast-scenario]").fill("abc");
  check(`práce ${label}: neplatný scénář je hlášen`, /Zadej číslo 0–744/.test(await card.innerText()));
  check(`práce ${label}: odhad bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await card.locator("[data-forecast-scenario]").fill("10");
  await card.screenshot({ path: `${OUT}work-forecast-${label}.png` });
  check(`práce ${label}: odhad bez chyb JS`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}
for (const [label, width] of [["desktop", 1366], ["mobil", 390]]) {
  // MRK-240: časovač směny – start → Ukončit (náhled s ruční korekcí) → Uložit; nic se nespustí samo
  const { ctx, page, errors } = await open("/work", { width, height: 900 });
  const card = page.locator('section[aria-labelledby="work-timer-title"]');
  await card.waitFor();
  check(`práce ${label}: časovač na začátku neběží`, /Neběží/.test(await card.innerText()));
  await card.getByRole("button", { name: "Začít směnu" }).click();
  await card.getByText("Běží", { exact: true }).waitFor();
  await page.screenshot({ path: `${OUT}work-timer-running-${width}.png`, fullPage: false });
  await card.getByRole("button", { name: "Ukončit" }).click();
  const form = card.getByRole("form", { name: "Náhled směny" });
  await form.waitFor();
  check(`práce ${label}: náhled předvyplní naměřené hodiny a poslední projekt`,
    (await form.getByLabel("Hodiny").inputValue()) === "0.75" && (await form.getByLabel("Projekt").inputValue()) === "Servind");
  await form.getByLabel("Hodiny").fill("1");
  check(`práce ${label}: ruční korekce je vidět`, /Ruční korekce/.test(await form.innerText()));
  await page.screenshot({ path: `${OUT}work-timer-preview-${width}.png`, fullPage: false });
  await form.getByRole("button", { name: "Uložit směnu" }).click();
  await card.getByRole("button", { name: "Začít směnu" }).waitFor();
  const saved = await (await fetch(`${process.env.MOCK_API_URL || "http://127.0.0.1:8000"}/__mock/work-timer`)).json();
  check(`práce ${label}: uloží se korekce a projekt`, saved.at(-1)?.hours === 1 && saved.at(-1)?.project === "Servind", JSON.stringify(saved.at(-1)));
  check(`práce ${label}: časovač bez chyb v konzoli`, errors.length === 0, errors.join(" | "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/wot");
  const text = await page.locator("main").innerText();
  check("wot: žádná sekce „Připravujeme“", !/Připravujeme/.test(text));
  check("wot: žádné prázdné zástupné dlaždice", (await page.locator("main .border-dashed").count()) === 0);
  await ctx.close();
}

// 14) Roadmap 4C – AI asistent (mock /chat, žádný Groq).
const RAW_AI = /\b(add_work_session|add_finance_transaction|upsert_\w+|update_wot_resource|save_memory|modify_records|manage_reminder|undo_change|date_value|hourly_rate|subject_id)\b/;
async function aiSend(page, text) {
  const box = page.getByLabel("Zpráva pro Standa AI");
  await box.fill(text);
  await box.press("Enter");
}
{
  const { ctx, page, errors } = await open("/ai", { width: 1366, height: 900, setup: (p) => p.addInitScript(() => localStorage.setItem("standa-hub:jarvis-companion:v1", "off")) });
  const box = page.getByLabel("Zpráva pro Standa AI");
  const avatar = page.locator('header [data-testid="jarvis-avatar"]');
  check("jarvis ai: avatar je viditelný (companion vypnutý)", (await avatar.count()) === 1 && await avatar.isVisible());
  check("jarvis ai: výchozí stav idle", (await avatar.getAttribute("data-jarvis-state")) === "idle");
  check("jarvis ai: lokální asset, sm a dekorativní", (await avatar.getAttribute("data-jarvis-asset")) === "asset" && (await avatar.getAttribute("data-jarvis-size")) === "sm" && (await avatar.getAttribute("aria-hidden")) === "true");
  check("ai: pole pro zprávu má popisek", (await box.count()) === 1);
  const unlabeled = await page.evaluate(() =>
    [...document.querySelectorAll("main textarea, main select, main input:not([type=hidden])")].filter((el) => {
      const id = el.id;
      return !(el.getAttribute("aria-label") || (id && document.querySelector(`label[for="${id}"]`)) || el.closest("label"));
    }).length,
  );
  check("ai: žádné pole bez popisku", unlabeled === 0, String(unlabeled));
  check("ai: odeslat zakázané bez textu", await page.getByRole("button", { name: "Odeslat" }).isDisabled());

  // Shift+Enter = nový řádek, Enter = odeslat
  await box.fill("první");
  await box.press("Shift+Enter");
  await box.pressSequentially("druhý");
  check("ai: Shift+Enter vloží nový řádek", (await box.inputValue()) === "první\ndruhý");
  await box.fill("");

  // přepnutí konverzace (prázdný stav ověřuje „nový chat“ níže – mock si pamatuje zprávy z dřívějších běhů)
  const rail = page.getByRole("complementary", { name: "Konverzace" });
  await rail.getByRole("button", { name: /^Finance – září/ }).click();
  await page.waitForTimeout(600);
  check("ai: přepnutí konverzace načte její zprávy", (await page.getByText("Kolik jsem utratil v září?").count()) === 1);
  check("ai: aktivní konverzace označená (aria-current)", (await rail.locator('[aria-current="true"]').innerText()).includes("Finance"));

  // nový chat
  const before = await rail.locator("li").count();
  await rail.getByRole("button", { name: "+ Nový chat" }).click();
  await page.waitForTimeout(800);
  check("ai: nový chat přibyl v seznamu", (await rail.locator("li").count()) === before + 1);
  check("ai: nový chat je prázdný", (await page.getByRole("heading", { name: "Na co se chceš zeptat?" }).count()) === 1);
  check("ai: po založení fokus v poli pro zprávu", await box.evaluate((el) => el === document.activeElement));

  // odeslání: busy + přemýšlí, pak odpověď s Markdownem
  await aiSend(page, "Ahoj, jak se máš?");
  await page.waitForTimeout(200);
  check("ai: během odesílání busy tlačítko", (await page.locator('button[aria-busy="true"]', { hasText: "Odesílám" }).count()) === 1);
  check("ai: indikátor přemýšlení (role=status)", (await page.getByText("Standa AI přemýšlí…").count()) === 1);
  check("jarvis ai: odesílání = thinking", (await avatar.getAttribute("data-jarvis-state")) === "thinking");
  check("ai: pole se po odeslání vyprázdní", (await box.inputValue()) === "");
  await page.waitForTimeout(1200);
  check("ai: odpověď vykreslená (Markdown nadpis)", (await page.getByRole("heading", { name: "Odpověď" }).count()) === 1);

  // plán v chatu = karta Planneru
  await aiSend(page, "Jaký mám plán na tento týden?");
  await page.waitForTimeout(1500);
  check("ai: plán v chatu jako karta Planneru", (await page.getByText("Týdenní plán", { exact: true }).count()) >= 1);
  await page.screenshot({ path: `${OUT}ai-planner.png` });

  // MRK-83 (Z16): chyba v pozdějším kole – už uložený návrh změny zůstane na obrazovce k potvrzení
  await aiSend(page, "Simuluj výpadek po návrhu");
  await page.waitForTimeout(1500);
  const leftover = page.getByRole("list", { name: "Akce čekající na potvrzení" }).locator("li");
  check("ai: návrh po chybě AI zůstane k potvrzení", (await leftover.count()) === 1 && (await page.getByText("Návrh změny z tohoto dotazu je připravený níže", { exact: false }).count()) >= 1);
  await leftover.first().getByRole("button", { name: "Zamítnout" }).click().catch(() => undefined);
  await page.waitForTimeout(600);

  // pending akce: náhled → potvrzení → výsledek s Vrátit → vrácení jako nová karta → zamítnutí
  await aiSend(page, "Zapiš práci 6,5 h pro Klient XYZ");
  await page.waitForTimeout(1500);
  const card = page.getByRole("list", { name: "Akce čekající na potvrzení" }).locator("li").first();
  check("jarvis ai: čekající potvrzení = warning", (await avatar.getAttribute("data-jarvis-state")) === "warning");
  check("ai: karta akce s českým titulkem", (await card.getByRole("heading", { name: "Přidat pracovní záznam" }).count()) === 1);
  const cardText = await card.innerText();
  check("ai: karta ukazuje hodnoty a výdělek", /10\. 10\. 2026/.test(cardText) && /6,5 h/.test(cardText) && /2\s437,50 Kč/.test(cardText), cardText.replace(/\n/g, " | ").slice(0, 160));
  await page.screenshot({ path: `${OUT}ai-pending.png` });
  await card.getByRole("button", { name: "Potvrdit" }).click();
  await page.waitForTimeout(150);
  check("ai: potvrzení – busy stav", (await card.locator('button[aria-busy="true"]').count()) === 1);
  await page.waitForTimeout(1100);
  const outcome = page.getByRole("list", { name: "Výsledky akcí" });
  check("ai: výsledek „Hotovo“ s nabídkou Vrátit", (await outcome.getByRole("button", { name: /^Vrátit změnu/ }).count()) === 1);
  check("ai: zpráva o provedení v historii", (await page.getByText("Přidán pracovní záznam.").count()) >= 1);
  check("jarvis ai: dokončená akce = success", (await avatar.getAttribute("data-jarvis-state")) === "success");
  await page.screenshot({ path: `${OUT}jarvis-ai-success.png` });
  await outcome.getByRole("button", { name: /^Vrátit změnu/ }).click();
  const undoCard = page.getByRole("list", { name: "Akce čekající na potvrzení" }).locator("li").first();
  // čekat na kartu, ne pevných 700 ms (CI 22. 11.: karta dorazila později a kontrola padla)
  check("ai: vrácení = nová karta k potvrzení", await eventually(async () => (await undoCard.getByText("Vrácení změny").count()) >= 1, 4000));
  await undoCard.getByRole("button", { name: "Zamítnout" }).click();
  await page.waitForTimeout(400);
  check("ai: zamítnutí – karta zmizí a zpráva v historii", (await page.getByRole("list", { name: "Akce čekající na potvrzení" }).count()) === 0 && (await page.getByText("Akce byla zrušena: Vrátit změnu.").count()) === 1);

  // dávka: počet, skryté položky, upozornění; první potvrzení selže → Zkusit znovu → projde
  await aiSend(page, "Smaž všechny obědy");
  await page.waitForTimeout(1500);
  const batch = page.getByRole("list", { name: "Akce čekající na potvrzení" }).locator(":scope > li").first();
  const batchText = await batch.innerText();
  check("ai: dávka ukazuje počet, další a upozornění", /12 záznamů/.test(batchText) && /a dalších 2/.test(batchText) && /nepůjde obnovit/.test(batchText));
  await batch.getByRole("button", { name: "Potvrdit" }).click();
  await page.waitForTimeout(1200);
  const failedCard = page.getByRole("list", { name: "Akce čekající na potvrzení" }).locator(":scope > li").first();
  check("ai: selhání potvrzení – Zkusit znovu", (await failedCard.getByRole("button", { name: "Zkusit znovu" }).count()) === 1);
  check("jarvis ai: selhání akce = error", (await avatar.getAttribute("data-jarvis-state")) === "error");
  await page.screenshot({ path: `${OUT}jarvis-ai-error.png` });
  // Roadmap 6A: selhání = krátký obrys (motion-error), karta se nehýbe (žádné třesení).
  const failedMotion = await failedCard.evaluate((el) => ({ cls: el.className, transform: getComputedStyle(el).transform }));
  check("ai: selhání – motion-error bez posunu", failedMotion.cls.includes("motion-error") && !failedMotion.cls.includes("motion-shake") && failedMotion.transform === "none", failedMotion.transform);
  await failedCard.getByRole("button", { name: "Zkusit znovu" }).click();
  await page.waitForTimeout(1200);
  check("ai: druhý pokus projde", (await page.getByRole("list", { name: "Akce čekající na potvrzení" }).count()) === 0);

  // chyby: rate limit (zkusit znovu), denní limit (bez zkusit znovu), 500
  await aiSend(page, "test limit");
  await page.waitForTimeout(1300);
  check("ai: rate limit – upozornění se Zkusit znovu", (await page.getByRole("alert").filter({ hasText: "vytížená" }).getByRole("button", { name: "Zkusit znovu" }).count()) === 1);
  check("jarvis ai: chyba požadavku = error", (await avatar.getAttribute("data-jarvis-state")) === "error");
  await page.screenshot({ path: `${OUT}ai-ratelimit.png` });
  await aiSend(page, "denní limit");
  await page.waitForTimeout(1300);
  const daily = page.getByRole("alert").filter({ hasText: "Denní limit" });
  check("ai: denní limit – bez Zkusit znovu", (await daily.count()) === 1 && (await daily.getByRole("button", { name: "Zkusit znovu" }).count()) === 0);
  await aiSend(page, "chyba");
  await page.waitForTimeout(1300);
  check("ai: chyba serveru – upozornění", (await page.getByRole("alert").filter({ hasText: "AI backend vrátil chybu" }).count()) === 1);

  const text = await page.locator("main").innerText();
  check("ai: žádné interní názvy toolů / klíčů", !RAW_AI.test(text), (text.match(RAW_AI) || [""])[0]);
  check("ai: právě jeden h1", (await page.locator("h1").count()) === 1);
  check("ai: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// Jarvis AI transientní stavy se nesmí přenést do jiné konverzace.
{
  const { ctx, page, errors } = await open("/ai", { width: 1366, height: 900 });
  const avatar = page.locator('header [data-testid="jarvis-avatar"]');
  await aiSend(page, "Zapiš práci 3 h");
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Potvrdit" }).first().click();
  await page.waitForTimeout(1200);
  check("jarvis ai lifecycle: úspěch v aktivním chatu", (await avatar.getAttribute("data-jarvis-state")) === "success");
  await page.getByRole("complementary", { name: "Konverzace" }).getByRole("button", { name: /^Finance – září/ }).click();
  await page.waitForTimeout(700);
  check("jarvis ai lifecycle: přepnutí chatu resetuje transientní stav", (await avatar.getAttribute("data-jarvis-state")) === "idle");
  check("jarvis ai lifecycle: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// přejmenování na místě a smazání přes ConfirmDialog
{
  const { ctx, page } = await open("/ai", { width: 1366, height: 900 });
  const rail = page.getByRole("complementary", { name: "Konverzace" });
  await rail.getByRole("button", { name: "+ Nový chat" }).click();
  await page.waitForTimeout(800);
  await rail.getByRole("button", { name: /^Přejmenovat chat Nový chat/ }).first().click();
  const input = rail.getByLabel("Nový název chatu");
  check("ai: přejmenování – pole s fokusem", await input.evaluate((el) => el === document.activeElement));
  await input.fill("Testovací chat");
  await input.press("Enter");
  await page.waitForTimeout(600);
  check("ai: přejmenování uloženo", (await rail.getByRole("button", { name: /^Testovací chat/ }).count()) === 1);
  await rail.getByRole("button", { name: "Smazat chat Testovací chat" }).click();
  const dialog = page.getByRole("dialog");
  check("ai: smazání chatu přes ConfirmDialog", (await dialog.count()) === 1 && (await dialog.getAttribute("aria-modal")) === "true");
  await dialog.getByRole("button", { name: "Smazat chat" }).click();
  await page.waitForTimeout(900);
  check("ai: chat smazán", (await rail.getByRole("button", { name: /^Testovací chat/ }).count()) === 0);
  await ctx.close();
}

// mobil: konverzace v Draweru (fokus, Escape, návrat fokusu, výběr zavře)
{
  const { ctx, page, errors } = await open("/ai", { width: 390, height: 844 });
  const avatar = page.locator('header [data-testid="jarvis-avatar"]');
  check("jarvis ai mobil: avatar sm je viditelný", await avatar.isVisible() && (await avatar.getAttribute("data-jarvis-size")) === "sm");
  check("ai mobil: bez postranního panelu konverzací", !(await page.getByRole("complementary", { name: "Konverzace" }).isVisible()));
  const opener = page.getByRole("button", { name: "Konverzace" });
  await opener.click();
  const drawer = page.getByRole("dialog", { name: "Konverzace" });
  check("ai mobil: Drawer konverzací", (await drawer.count()) === 1);
  await page.waitForTimeout(80);
  check("ai mobil: fokus v Draweru", await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))));
  await page.screenshot({ path: `${OUT}ai-drawer-mobile.png` });
  await page.keyboard.press("Escape");
  check("ai mobil: Escape zavře", (await drawer.count()) === 0);
  await page.waitForTimeout(60);
  check("ai mobil: fokus zpět na tlačítko", await opener.evaluate((el) => el === document.activeElement));
  await opener.click();
  await drawer.getByRole("button", { name: /^Plán na týden/ }).click();
  await page.waitForTimeout(700);
  check("ai mobil: výběr konverzace zavře Drawer", (await page.getByRole("dialog").count()) === 0);
  // MRK-265: odpověď z historie – náhled kontextu se neukládá, UI to řekne
  const histCtx = page.locator("[data-answer-context]").first();
  await histCtx.locator("summary").click();
  check("ai mobil: historie – kontext nedostupný", await histCtx.locator("[data-answer-context-unavailable]").isVisible());
  await aiSend(page, "Zapiš práci 2 h");
  await page.waitForTimeout(1500);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("ai mobil: karta akce bez přetečení", overflow <= 0, `${overflow}px`);
  const composerVisible = await page.getByLabel("Zpráva pro Standa AI").isVisible();
  check("ai mobil: pole pro zprávu viditelné", composerVisible);
  await page.screenshot({ path: `${OUT}ai-mobile-pending.png` });
  check("ai mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// omezený pohyb: indikátor přemýšlení a odpočet „Vrátit" bez animace
{
  const { ctx, page } = await open("/ai", { reducedMotion: "reduce" });
  await aiSend(page, "Zapiš práci 1 h");
  await page.waitForTimeout(150);
  const avatarMotion = await page.locator('header [data-testid="jarvis-avatar"]').evaluate((el) => ({
    state: el.getAttribute("data-jarvis-state"),
    self: getComputedStyle(el).animationName,
    after: getComputedStyle(el, "::after").animationName,
  }));
  check("jarvis reduced motion: thinking bez animace", avatarMotion.state === "thinking" && avatarMotion.self === "none" && avatarMotion.after === "none", JSON.stringify(avatarMotion));
  const dots = await page.evaluate(() => {
    const d = document.querySelector(".ai-wave-bar"); // MRK-132: hlasová vlna místo teček
    return d ? getComputedStyle(d).animationName : "missing";
  });
  check("ai reduced motion: indikátor bez animace", dots === "none", dots);
  await page.waitForTimeout(1400);
  await page.getByRole("button", { name: "Potvrdit" }).first().click();
  await page.waitForTimeout(1100);
  const timer = await page.evaluate(() => {
    const t = document.querySelector(".motion-undo-timer");
    return t ? getComputedStyle(t).animationName : "missing";
  });
  check("ai reduced motion: odpočet Vrátit bez animace", timer === "none", timer);
  await page.screenshot({ path: `${OUT}jarvis-ai-reduced-motion.png` });
  await ctx.close();
}

// Skutečný stav diktování z browserového SpeechRecognition adapteru → listening.
{
  const { ctx, page, errors } = await open("/ai", {
    setup: (p) => p.addInitScript(() => {
      class FakeSpeechRecognition {
        onstart = null;
        onresult = null;
        onerror = null;
        onend = null;
        onspeechend = null;
        onsoundend = null;
        onaudioend = null;
        start() { setTimeout(() => this.onstart?.(), 25); }
        stop() { setTimeout(() => this.onend?.(), 25); }
        abort() { setTimeout(() => this.onend?.(), 25); }
      }
      Object.defineProperty(window, "SpeechRecognition", { value: FakeSpeechRecognition, configurable: true });
      Object.defineProperty(window, "webkitSpeechRecognition", { value: FakeSpeechRecognition, configurable: true });
    }),
  });
  const avatar = page.locator('header [data-testid="jarvis-avatar"]');
  await page.getByRole("button", { name: "Diktovat zprávu (Ctrl+Shift+M)" }).click();
  await page.getByRole("region", { name: "Chat" }).getByText("Poslouchám…").waitFor();
  check("jarvis ai: skutečné diktování = listening", await eventually(async () => (await avatar.getAttribute("data-jarvis-state")) === "listening"));
  check("companion ai: skutečné diktování = listening", await eventually(async () => (await page.getByTestId("jarvis-companion").getAttribute("data-companion-state")) === "listening"));
  // MRK-95: diktování se nesmí samo ukončit hned po startu (úklid při změně stavu volal stop())
  await page.waitForTimeout(400);
  check("jarvis ai: diktování po startu běží dál", (await page.getByRole("button", { name: "Zastavit diktování" }).count()) === 1);
  await page.getByRole("button", { name: "Zastavit diktování" }).click();
  await page.getByRole("button", { name: "Diktovat zprávu (Ctrl+Shift+M)" }).waitFor();
  check("jarvis ai listening: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// Chybějící asset nesmí rozbít AI hlavičku: komponenta přepne na lokální vektorový fallback.
{
  const { ctx, page, errors } = await open("/ai", {
    setup: async (p) => {
      await p.addInitScript(() => localStorage.setItem("standa-hub:jarvis-companion:v1", "off"));
      await p.route("**/jarvis/jarvis-shell.svg", (route) => route.abort());
    },
  });
  const avatar = page.locator('header [data-testid="jarvis-avatar"]');
  await avatar.locator('[data-testid="jarvis-fallback"]').waitFor();
  check("jarvis fallback: chyba assetu přepne bezpečný fallback", (await avatar.getAttribute("data-jarvis-asset")) === "fallback");
  check("jarvis fallback: avatar zůstává viditelný", await avatar.isVisible());
  check("jarvis fallback: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 15) Roadmap 4C – proxy.ts (dříve middleware.ts) a login: skutečné přesměrování podle session cookie z mock API.
{
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await stubLongRequests(ctx);
  await ctx.addCookies([{ name: "standa_hub_session", value: "expired", domain: "127.0.0.1", path: "/" }]);
  const page = await ctx.newPage();
  const errors = [];
  const requests = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("request", (r) => requests.push(new URL(r.url()).pathname));
  await page.goto(`${BASE}/ai`, { waitUntil: "networkidle" });
  const u = new URL(page.url());
  check("proxy: chráněná stránka bez session → /login", u.pathname === "/login" && u.searchParams.get("next") === "/ai", page.url());
  check("login: bez zvonku a navigace", (await page.locator('button[aria-label^="Notifikace"]').count()) === 0 && (await page.locator("nav").count()) === 0);
  check("login: žádné dotazy na notifikace", !requests.some((r) => r.startsWith("/notifications")), requests.join(","));
  await page.waitForTimeout(500);
  check("login: bez smyčky přesměrování", new URL(page.url()).pathname === "/login");
  const pin = page.getByLabel("PIN", { exact: true });
  await pin.fill("0000");
  await page.getByRole("button", { name: "Přihlásit" }).click();
  await page.waitForTimeout(700);
  const alert = page.locator("main").getByRole("alert"); // Next má vlastní route announcer s role=alert mimo <main>
  check("login: neplatný PIN česky", (await alert.count()) === 1 && /Neplatný PIN/.test(await alert.innerText()), await alert.innerText().catch(() => ""));
  await pin.fill("1234");
  await page.getByRole("button", { name: "Přihlásit" }).click();
  await page.waitForURL("**/ai", { timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  check("login: úspěch → zpět na původní stránku", new URL(page.url()).pathname === "/ai", page.url());
  check("login: po přihlášení aplikace se zvonkem", (await page.locator('button[aria-label^="Notifikace"]').count()) === 1);
  await page.goto(`${BASE}/login?next=%2Ffinance`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  check("login: přihlášený uživatel na /login → přesměrován dál", new URL(page.url()).pathname === "/finance", page.url());
  check("proxy/login: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 16) Roadmap 4D – globální vyhledávání (Ctrl+K), mock /search = odpovědi skutečné search_service.
const MOCK_API = process.env.MOCK_API_URL || "http://127.0.0.1:8000";
async function searchCalls() {
  return (await fetch(`${MOCK_API}/__mock/search-calls`)).json();
}
{
  const { ctx, page, errors } = await open("/", { width: 1366, height: 900 });
  check("hledání: paleta na začátku zavřená", (await page.getByRole("dialog").count()) === 0);
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Hledat v Standa Hubu" });
  check("hledání: Ctrl+K otevře paletu", (await dialog.count()) === 1);
  const input = dialog.getByRole("combobox", { name: "Hledat stránku nebo záznam" });
  await page.waitForTimeout(80);
  check("hledání: fokus v poli (combobox s popiskem)", await input.evaluate((el) => el === document.activeElement));
  check("hledání: prázdný dotaz ukáže navigaci", (await dialog.getByRole("group", { name: "Navigace" }).getByRole("option").count()) === DEFAULT_NAV_COUNT); // jádro + moduly zapnuté z výroby
  await page.screenshot({ path: `${OUT}search-empty.png` });

  const first = async () => (await dialog.getByRole("option").first().innerText().catch(() => "")).split("\n")[0];
  // MRK-218: místo pevné pauzy čekat, až výsledek (debounce + fetch) opravdu dorazí – pomalý CI runner jinak občas selže
  const until = async (fn, timeout = 5000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await fn()) return true;
      await page.waitForTimeout(50);
    }
    return false;
  };
  await input.fill("prace");
  await until(async () => (await first()) === "Práce");
  check("hledání: „prace“ najde stránku Práce (bez diakritiky)", (await first()) === "Práce", await first());
  await input.fill("test");
  const school = dialog.getByRole("group", { name: "Škola" });
  await school.getByRole("option", { name: /^test Test · Fyzika/ }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check("hledání: zkouška „test“ ve skupině Škola", (await school.getByRole("option", { name: /^test Test · Fyzika/ }).count()) === 1);
  for (const [q, re, group] of [
    ["tvp", /^TVP T 50\/51/, "World of Tanks"],
    ["luna", /^Luna Snow/, "Marvel FF"],
    ["ucim", /^Nejlíp se učím ráno/, "Paměť"],
    ["obed", /^Oběd Výdaj · 189,90\s?Kč · Jídlo/, "Finance"],
    ["kvetiny", /^Zalít květiny/, "Připomínky"],
  ]) {
    await input.fill(q);
    const hit = dialog.getByRole("group", { name: group }).getByRole("option", { name: re });
    await hit.first().waitFor({ timeout: 5000 }).catch(() => undefined);
    check(`hledání: „${q}“ → ${group}`, (await hit.count()) === 1);
  }
  await input.fill("fyzika");
  await dialog.getByRole("option", { name: /^test Test · Fyzika/ }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check("hledání: více skupin a počet ve stavu", /\d+ výsled/.test(await dialog.getByRole("status").innerText()));
  await page.screenshot({ path: `${OUT}search-results.png` });

  // debounce: psaní po znacích = málo dotazů
  await input.fill("");
  await searchCalls();
  await input.pressSequentially("luna snow", { delay: 35 });
  await page.waitForTimeout(600);
  const calls = await searchCalls();
  check("hledání: debounce (psaní nespouští dotaz na každý znak)", calls.length >= 1 && calls.length <= 2, calls.join(" | "));

  // prázdný výsledek
  await input.fill("xyznic");
  await dialog.getByText("Nic nenalezeno.", { exact: false }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check("hledání: „Nic nenalezeno“", (await dialog.getByText("Nic nenalezeno.", { exact: false }).count()) >= 1);
  await page.screenshot({ path: `${OUT}search-none.png` });

  // šipky + Enter → přímo na záznam
  await input.fill("fyzika");
  await dialog.getByRole("option", { name: /^test Test · Fyzika/ }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  const sel = async () => input.getAttribute("aria-activedescendant");
  const count = await dialog.getByRole("option").count();
  const a0 = await sel();
  await input.press("ArrowDown");
  const a1 = await sel();
  await input.press("ArrowUp");
  const back = await sel();
  await input.press("ArrowUp");
  const wrapped = await sel();
  const lastId = await dialog.getByRole("option").nth(count - 1).getAttribute("id");
  check("hledání: šipky mění vybraný řádek a cyklí", Boolean(a0) && a1 !== a0 && back === a0 && wrapped === lastId, `${count} řádků`);
  await input.fill("luna");
  await dialog.getByRole("option", { name: /^Luna Snow/ }).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check("hledání: vybraný řádek má aria-selected", (await dialog.locator('[role="option"][aria-selected="true"]').count()) === 1);
  await input.press("Enter");
  await page.waitForURL("**/mff?character=*", { timeout: 5000 }).catch(() => undefined);
  check("hledání: Enter otevře záznam", /\/mff\?character=\d+$/.test(page.url()), page.url());
  await page.waitForTimeout(1200);
  const target = await page.evaluate(() => {
    const el = document.activeElement;
    return { attr: el?.getAttribute("data-search-target") ?? "", highlighted: Boolean(el?.classList.contains("search-target-active")) };
  });
  check("hledání: záznam má fokus a zvýraznění", target.attr.startsWith("character-") && target.highlighted, JSON.stringify(target));
  check("hledání: paleta po otevření výsledku zavřená", (await page.getByRole("dialog").count()) === 0);
  await page.screenshot({ path: `${OUT}search-deeplink.png` });

  // nedávno otevřené + Esc vrací fokus na tlačítko v shellu
  const field = page.getByRole("button", { name: /^Hledat…/ });
  await field.click();
  await page.waitForTimeout(100);
  check("hledání: nedávno otevřené", (await page.getByRole("group", { name: "Nedávno otevřené" }).getByRole("option", { name: /^Luna Snow/ }).count()) === 1);
  await page.keyboard.press("Escape");
  check("hledání: Esc zavře", (await page.getByRole("dialog").count()) === 0);
  await page.waitForTimeout(60);
  check("hledání: fokus zpět na spouštěč", await field.evaluate((el) => el === document.activeElement));
  check("hledání: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// mobil: tlačítko v hlavičce, celá obrazovka, ťuknutí otevře záznam
{
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  await page.getByRole("button", { name: "Hledat", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Hledat v Standa Hubu" });
  check("hledání mobil: otevře se tlačítkem v hlavičce", (await dialog.count()) === 1);
  const box = await dialog.boundingBox();
  check("hledání mobil: přes celou obrazovku", Boolean(box && box.width >= 389 && box.height >= 843), `${box?.width}×${box?.height}`);
  await page.keyboard.type("tvp");
  await page.waitForTimeout(600);
  const opt = dialog.getByRole("option", { name: /^TVP T 50\/51/ });
  const optBox = await opt.boundingBox();
  check("hledání mobil: dotykový cíl ≥ 44 px", Boolean(optBox && optBox.height >= 44), String(optBox?.height));
  check("hledání mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}search-mobile.png` });
  await opt.tap();
  await page.waitForURL("**/wot?grind=*", { timeout: 5000 }).catch(() => undefined);
  check("hledání mobil: ťuknutí otevře záznam", /\/wot\?grind=\d+$/.test(page.url()), page.url());
  await page.getByRole("button", { name: "Hledat", exact: true }).click();
  await page.getByRole("button", { name: "Zavřít" }).click();
  check("hledání mobil: Zavřít", (await page.getByRole("dialog").count()) === 0);
  check("hledání mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// login: žádné vyhledávání ani dotazy /search; omezený pohyb; světlý motiv OS
{
  const requests = [];
  const { ctx, page } = await open("/login", {
    setup: async (p) => {
      p.on("request", (r) => requests.push(new URL(r.url()).pathname));
      await p.route("**/auth/session/validate", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ valid: false, auth_disabled: false }) }),
      );
    },
  });
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(200);
  check("login: bez vyhledávání (Ctrl+K nic neotevře)", (await page.getByRole("dialog").count()) === 0 && (await page.getByRole("button", { name: /^Hledat/ }).count()) === 0);
  check("login: žádné dotazy /search", !requests.some((r) => r.startsWith("/search")));
  await ctx.close();
}
for (const [scheme, motion] of [["dark", "reduce"], ["light", "no-preference"]]) {
  const { ctx, page } = await open("/", { scheme, reducedMotion: motion });
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(150);
  const style = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    const cs = d ? getComputedStyle(d) : null;
    return { anim: cs?.animationName ?? "missing", bg: cs?.backgroundColor ?? "" };
  });
  if (motion === "reduce") check("hledání reduced motion: paleta bez animace", style.anim === "none", style.anim);
  else check("hledání (světlý motiv OS): paleta zůstává tmavá", !/255, 255, 255/.test(style.bg) && style.bg !== "", style.bg);
  await ctx.close();
}

// 16b) MRK-271 – klávesové zkratky: ? přehled, Esc zavře, g+t navigace, / hledání, psaní v poli zkratky blokuje,
// přehled dostupný i bez klávesnice (tlačítko v paletě)
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/", { width, height: width > 500 ? 900 : 844 });
  await page.waitForTimeout(400);
  if (width > 500) {
    await page.keyboard.press("?");
    const help = page.getByTestId("shortcuts-dialog");
    check(`zkratky ${label}: ? otevře přehled`, await eventually(() => help.isVisible(), 3000));
    check(`zkratky ${label}: přehled má navigaci na Úkoly`, (await help.innerText()).includes("Přejít: Úkoly"));
    // fokus přesouvá useModal až po vykreslení – na pomalém runneru až chvíli po viditelnosti dialogu
    check(`zkratky ${label}: fokus v přehledu`, await eventually(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="shortcuts-dialog"]'))), 2000));
    await help.screenshot({ path: `${OUT}shortcuts-desktop.png` });
    await page.keyboard.press("Escape");
    check(`zkratky ${label}: Esc zavře`, await eventually(async () => (await help.count()) === 0, 2000));
    await page.keyboard.press("g");
    await page.keyboard.press("t");
    check(`zkratky ${label}: g t → Úkoly`, await eventually(() => new URL(page.url()).pathname === "/tasks", 5000), page.url());
    await page.keyboard.press("/");
    const palette = page.getByRole("dialog", { name: "Hledat v Standa Hubu" });
    check(`zkratky ${label}: / otevře hledání s fokusem`, await eventually(async () => (await palette.count()) === 1
      && await page.evaluate(() => document.activeElement?.getAttribute("role") === "combobox"), 3000));
    await page.keyboard.type("g t");
    check(`zkratky ${label}: psaní v hledání nenaviguje`, new URL(page.url()).pathname === "/tasks" && (await palette.count()) === 1);
    await page.keyboard.press("Escape");
    await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(400);
    await page.keyboard.press("g");
    await page.keyboard.press("h");
    check(`zkratky ${label}: g h → Řídicí centrum`, await eventually(() => new URL(page.url()).pathname === "/", 5000), page.url());
  }
  // bez klávesnice: tlačítko hledání → „Klávesové zkratky“
  await page.getByRole("button", { name: /^Hledat/ }).first().click();
  const btn = page.getByTestId("palette-shortcuts");
  check(`zkratky ${label}: odkaz v paletě`, await eventually(() => btn.isVisible(), 3000));
  await btn.click();
  const help2 = page.getByTestId("shortcuts-dialog");
  check(`zkratky ${label}: přehled bez klávesnice`, await eventually(() => help2.isVisible(), 3000)
    && (await page.getByRole("dialog", { name: "Hledat v Standa Hubu" }).count()) === 0);
  check(`zkratky ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (width < 500) await page.screenshot({ path: `${OUT}shortcuts-mobile.png` });
  await help2.getByRole("button", { name: "Zavřít" }).click();
  check(`zkratky ${label}: Zavřít zavře`, await eventually(async () => (await help2.count()) === 0, 2000));
  check(`zkratky ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 17) Roadmap 4E – Rychlé přidání (Ctrl+Shift+K / „+"), mock /quick-add/parse = odpovědi skutečného parseru.
const quickAddLog = async () => (await fetch("http://127.0.0.1:8000/__mock/quick-add")).json();
const qaDialog = (page) => page.getByRole("dialog", { name: "Rychlé přidání" });
async function qaType(page, text) {
  const input = qaDialog(page).getByLabel("Co chceš přidat?");
  await input.fill(text);
  await page.waitForTimeout(450);
  return input;
}
{
  const { ctx, page, errors } = await open("/");
  await quickAddLog();
  await page.keyboard.press("Control+Shift+K");
  const dialog = qaDialog(page);
  check("quick add: Ctrl+Shift+K otevře Rychlé přidání", (await dialog.count()) === 1);
  check("quick add: Ctrl+Shift+K neotevře vyhledávání", (await page.getByRole("dialog", { name: "Hledat v Standa Hubu" }).count()) === 0);
  const input = dialog.getByLabel("Co chceš přidat?");
  // fokus se přesouvá po otevření dialogu (animace / requestAnimationFrame) – počkat, ne číst jednou (v CI občas pozdě)
  check("quick add: fokus v poli", await eventually(() => input.evaluate((el) => el === document.activeElement)));
  check("quick add: prázdný stav s příklady", (await dialog.getByRole("list", { name: "Příklady" }).getByRole("button").count()) >= 5);
  await page.screenshot({ path: `${OUT}quick-add-empty.png` });

  // finance: náhled → úprava pole → Enter neukládá → Uložit
  await qaType(page, "oběd 189,90 Kč");
  const preview = dialog.getByTestId("quick-add-preview");
  check("quick add: finance náhled", (await preview.getAttribute("data-kind")) === "finance" && (await preview.getByText("Rozpoznáno").count()) === 1);
  check("quick add: finance částka a kategorie", (await dialog.getByLabel(/^Částka/).inputValue()) === "189,9" && (await dialog.getByLabel("Kategorie").inputValue()) === "Jídlo");
  await page.screenshot({ path: `${OUT}quick-add-finance.png` });
  await dialog.getByLabel("Kategorie").fill("Restaurace");
  await input.press("Enter");
  await page.waitForTimeout(450);
  let log = await quickAddLog();
  check("quick add: rozbor nezapisuje a Enter neukládá", log.prepared.length === 0 && log.confirmed.length === 0, `${log.parse.length} rozborů`);
  await dialog.getByLabel("Kategorie").fill("Restaurace");
  await dialog.getByTestId("quick-add-save").click();
  await dialog.getByTestId("quick-add-saved").waitFor({ timeout: 4000 }).catch(() => undefined);
  log = await quickAddLog();
  check("quick add: Uložit = prepare + confirm s upraveným polem", log.prepared.length === 1 && log.prepared[0].fields.category === "Restaurace" && log.confirmed.length === 1, JSON.stringify(log.prepared[0]?.fields));
  check("quick add: potvrzení se zdrojem „Rychlé přidání“", (await dialog.getByText("v Aktivitě jako „Rychlé přidání“", { exact: false }).count()) === 1 && (await dialog.getByText("Uloženo").count()) >= 1);
  check("quick add: u vytvoření se nenabízí Vrátit", (await dialog.getByRole("button", { name: /Vrátit/ }).count()) === 0);
  await dialog.getByRole("button", { name: "Přidat další" }).click();
  check("quick add: Přidat další vyčistí pole a vrátí fokus", (await input.inputValue()) === "" && (await input.evaluate((el) => el === document.activeElement)));

  // nejednoznačné: „Albert 820" → otázka, Uložit zakázané, Enter nic, „Ano" povolí
  await qaType(page, "Albert 820");
  const save = dialog.getByTestId("quick-add-save");
  check("quick add: „Albert 820“ se ptá „Je to 820 Kč?“", await eventually(async () => (await dialog.getByText("Je to 820 Kč?").count()) >= 1 && (await preview.getByText("Zkontroluj").count()) === 1, 5000));
  check("quick add: nejednoznačné nejde uložit", await save.isDisabled());
  await input.press("Enter");
  await page.waitForTimeout(400);
  check("quick add: Enter nepotvrdí nejednoznačný náhled", (await quickAddLog()).prepared.length === 0);
  await page.screenshot({ path: `${OUT}quick-add-ambiguous.png` });
  await dialog.getByRole("button", { name: "Ano", exact: true }).click();
  check("quick add: po „Ano“ jde uložit", await save.isEnabled());

  // neznámé
  await qaType(page, "asdf qwer");
  check("quick add: „Tomu zatím nerozumím.“ + příklady", (await dialog.getByTestId("quick-add-unknown").count()) === 1 && (await dialog.getByRole("list", { name: "Příklady" }).count()) === 1);
  check("quick add: neznámé nejde uložit", await save.isDisabled());
  await page.screenshot({ path: `${OUT}quick-add-unknown.png` });

  // příklad z prázdného stavu vyplní pole
  await qaType(page, "");
  await dialog.getByRole("button", { name: "6,5 h Workshop za 375 Kč/h" }).click();
  await page.waitForTimeout(450);
  // rozbor běží po debounce – na pomalém runneru náhled přijde až po pevné pauze v qaType, proto eventually
  check("quick add: práce – sazba a výdělek", await eventually(async () => (await preview.getAttribute("data-kind")) === "work" && /2\s437,50\sKč/.test(await preview.innerText()) && (await dialog.getByLabel(/^Sazba/).inputValue()) === "375", 3000));
  await page.screenshot({ path: `${OUT}quick-add-work.png` });

  // připomínka: relativní den
  await qaType(page, "zítra fyzio v 17:00");
  check("quick add: připomínka zítra v 17:00", await eventually(async () => (await preview.getAttribute("data-kind")) === "reminder" && (await dialog.getByLabel(/^Kdy/).inputValue()) === "2026-10-12T17:00" && (await preview.getByText("zítra v 17:00").count()) === 1, 3000));
  await page.screenshot({ path: `${OUT}quick-add-reminder.png` });

  // MRK-11: „od 14 hodin" = čas začátku → připomínka, ne 14 hodin práce; „práce 4 h" zůstává délkou
  await qaType(page, "21.10.2026 fyzio od 14 hodin");
  check("quick add: „fyzio od 14 hodin“ = připomínka ve 14:00, ne práce", (await preview.getAttribute("data-kind")) === "reminder" && (await dialog.getByLabel(/^Kdy/).inputValue()) === "2026-10-21T14:00" && (await preview.getByText("st 21. 10. 2026 v 14:00").count()) === 1 && (await dialog.getByLabel(/^Hodiny/).count()) === 0);
  check("quick add: čas začátku vysvětlený v náhledu", (await dialog.getByText("Začátek v 14:00 – uloží se jako připomínka na tento čas.").count()) === 1 && (await save.isEnabled()));
  await page.screenshot({ path: `${OUT}quick-add-appointment.png` });
  await qaType(page, "přednáška od 9");
  check("quick add: „přednáška od 9“ = čas 09:00", (await preview.getAttribute("data-kind")) === "reminder" && (await dialog.getByLabel(/^Kdy/).inputValue()) === "2026-10-12T09:00");
  await qaType(page, "práce 4 h");
  check("quick add: „práce 4 h“ zůstává délkou práce", await eventually(async () => (await preview.getAttribute("data-kind")) === "work" && (await dialog.getByLabel(/^Hodiny/).count()) === 1 && (await dialog.getByLabel(/^Hodiny/).inputValue()) === "4", 5000));

  // škola: předmět + datum; neznámý předmět = otázka, výběr ze seznamu povolí uložení
  await qaType(page, "test z fyziky 18. 10.");
  check("quick add: škola – předmět a termín", (await preview.getAttribute("data-kind")) === "exam" && (await dialog.getByLabel(/^Předmět/).inputValue()) === "2" && (await dialog.getByLabel(/^Termín/).inputValue()) === "2026-10-18");
  await page.screenshot({ path: `${OUT}quick-add-school.png` });
  await qaType(page, "test z práva 18. 10.");
  check("quick add: neznámý předmět se nehádá", (await dialog.getByText("Ke kterému předmětu to patří?").count()) >= 1 && (await dialog.getByLabel(/^Předmět/).inputValue()) === "" && (await save.isDisabled()));
  await dialog.getByLabel(/^Předmět/).selectOption({ label: "Matematika" });
  check("quick add: výběr předmětu povolí uložení", await save.isEnabled());

  // neplatné: 40 h
  await qaType(page, "40 h práce");
  check("quick add: 40 h = chyba u pole", (await dialog.getByText("Hodiny musí být mezi 0 a 24.").count()) >= 1 && (await save.isDisabled()));

  // chyba rozboru → znovu
  await qaType(page, "simuluj chybu");
  check("quick add: chyba rozboru s „Zkusit znovu“", (await dialog.getByRole("button", { name: /Zkusit znovu/ }).count()) === 1);

  // selhání potvrzení → „Zkusit znovu" potvrdí TUTÉŽ pending akci
  await quickAddLog();
  await qaType(page, "oběd 189,90 Kč");
  await dialog.getByLabel("Popis").fill("chyba");
  await save.click();
  await dialog.getByRole("alert").waitFor({ timeout: 4000 }).catch(() => undefined);
  check("quick add: selhání uložení je vidět", /simulace/.test(await dialog.getByRole("alert").innerText().catch(() => "")));
  await dialog.getByTestId("quick-add-save").click();
  await dialog.getByTestId("quick-add-saved").waitFor({ timeout: 4000 }).catch(() => undefined);
  log = await quickAddLog();
  check("quick add: opakování nevytvoří druhou akci", log.prepared.length === 1 && log.confirmed.length === 1 && (await dialog.getByTestId("quick-add-saved").count()) === 1, JSON.stringify({ p: log.prepared.length, c: log.confirmed.length }));

  // Esc zavře a vrátí fokus na „+" v postranním panelu
  await page.keyboard.press("Escape");
  const plus = page.getByRole("button", { name: /^Rychlé přidání/ });
  await plus.click();
  check("quick add: „+“ v postranním panelu otevře dialog", (await dialog.count()) === 1);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(60);
  check("quick add: Esc zavře a vrátí fokus", (await dialog.count()) === 0 && (await plus.evaluate((el) => el === document.activeElement)));
  check("quick add: Ctrl+K dál otevírá vyhledávání", await (async () => {
    await page.keyboard.press("Control+k");
    const ok = (await page.getByRole("dialog", { name: "Hledat v Standa Hubu" }).count()) === 1 && (await dialog.count()) === 0;
    await page.keyboard.press("Escape");
    return ok;
  })());
  check("quick add: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// mobil 390 px: „+" v hlavičce, celá obrazovka, pole pod sebou, Uložit dosažitelné
{
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  await page.getByRole("button", { name: "Rychlé přidání", exact: true }).tap();
  const dialog = qaDialog(page);
  const box = await dialog.boundingBox();
  check("quick add mobil: přes celou obrazovku", Boolean(box && box.width >= 389 && box.height >= 843), `${box?.width}×${box?.height}`);
  await qaType(page, "příjem Servind 5000 Kč");
  const [a, b] = [await dialog.getByLabel("Typ").boundingBox(), await dialog.getByLabel(/^Částka/).boundingBox()];
  check("quick add mobil: pole pod sebou", Boolean(a && b && Math.abs(a.x - b.x) < 2 && b.y > a.y), `${a?.x}/${b?.x}`);
  const saveBox = await dialog.getByTestId("quick-add-save").boundingBox();
  check("quick add mobil: Uložit ve výřezu a ≥ 44 px", Boolean(saveBox && saveBox.y + saveBox.height <= 844 && saveBox.height >= 44), JSON.stringify(saveBox));
  check("quick add mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}quick-add-mobile.png` });
  await dialog.getByTestId("quick-add-save").tap();
  await dialog.getByTestId("quick-add-saved").waitFor({ timeout: 4000 }).catch(() => undefined);
  check("quick add mobil: uloženo", (await dialog.getByTestId("quick-add-saved").count()) === 1);
  await page.screenshot({ path: `${OUT}quick-add-mobile-saved.png` });
  check("quick add mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// login: žádné Rychlé přidání ani dotazy /quick-add; neautorizovaný dotaz = 401
{
  const requests = [];
  const { ctx, page } = await open("/login", {
    setup: async (p) => {
      p.on("request", (r) => requests.push(new URL(r.url()).pathname));
      await p.route("**/auth/session/validate", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ valid: false, auth_disabled: false }) }),
      );
    },
  });
  await page.keyboard.press("Control+Shift+K");
  await page.waitForTimeout(200);
  check("login: bez Rychlého přidání", (await page.getByRole("dialog").count()) === 0 && (await page.getByRole("button", { name: /Rychlé přidání/ }).count()) === 0);
  check("login: žádné dotazy /quick-add", !requests.some((r) => r.startsWith("/quick-add")));
  await ctx.addCookies([{ name: "standa_hub_session", value: "expired", domain: "127.0.0.1", path: "/" }]);
  const status = await page.evaluate(async () =>
    (await fetch("http://127.0.0.1:8000/quick-add/parse", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "oběd 100 Kč" }) })).status,
  );
  check("quick add: bez platné session 401", status === 401, String(status));
  await ctx.close();
}
{
  const { ctx, page } = await open("/", { reducedMotion: "reduce" });
  await page.keyboard.press("Control+Shift+K");
  await page.waitForTimeout(150);
  const anim = await qaDialog(page).evaluate((d) => getComputedStyle(d).animationName);
  check("quick add reduced motion: bez animace", anim === "none", anim);
  await ctx.close();
}

// 18) Roadmap 4F – Řídicí centrum na míru: registr widgetů, rozložení v localStorage (klíč verze 1).
// MRK-78: hlavní denní obrazovka (Co hoří + Můj den nahoře) a rozložení uložené na serveru (/preferences).
const LAYOUT_KEY = "standa-hub:dashboard-layout:v1";
const DEFAULT_ORDER = ["burning", "day", "habits_today", "goals", "games", "daily_briefing", "weekly_review", "changes", "work", "finance", "key_metrics", "quick_actions"];
const resetPrefs = (fail = "") => fetch(`http://127.0.0.1:8000/__mock/preferences/reset${fail ? `?fail=${fail}` : ""}`, { method: "POST" });
const serverPrefs = async () => (await fetch("http://127.0.0.1:8000/__mock/preferences")).json();
const widgetOrder = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-widget]")].sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((el) => el.getAttribute("data-widget")),
  );
const storedLayout = (page) => page.evaluate((k) => localStorage.getItem(k), LAYOUT_KEY);
const focusedName = (page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim() || "");
function countRequests(page) {
  const counts = {};
  page.on("request", (r) => {
    if (r.url().startsWith(BASE)) return; // jen API (Next sám přednačítá stránky /today, /changes z odkazů)
    const path = new URL(r.url()).pathname;
    if (["/dashboard", "/briefing/today", "/weekly-review", "/today", "/changes", "/timeline/day"].includes(path)) counts[path] = (counts[path] || 0) + 1;
  });
  return counts;
}
{
  await resetPrefs();
  let counts = {};
  const { ctx, page, errors } = await open("/", { setup: async (p) => (counts = countRequests(p)) });
  check("dashboard: výchozí pořadí widgetů", JSON.stringify(await widgetOrder(page)) === JSON.stringify(DEFAULT_ORDER), (await widgetOrder(page)).join(","));
  check("dashboard: normální režim bez ovládání úprav", (await page.getByRole("button", { name: /^Posunout/ }).count()) === 0 && (await page.getByRole("button", { name: /^Skrýt widget/ }).count()) === 0);
  check("dashboard: bez uloženého rozložení nic v localStorage", (await storedLayout(page)) === null);
  const widths = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-widget]")].map((el) => [el.getAttribute("data-widget"), Math.round(el.getBoundingClientRect().width)])));
  check("dashboard: výchozí vyvážení (Co hoří | Můj den a Návyky | Cíle napůl, Hry a čísla celá šířka, přehled 2/3)", widths.burning === widths.day && widths.habits_today === widths.goals && widths.habits_today === widths.burning && widths.daily_briefing > widths.weekly_review * 1.8 && widths.key_metrics > widths.daily_briefing * 1.4 && widths.games === widths.key_metrics && widths.work === widths.weekly_review, JSON.stringify(widths));
  check("dashboard: jeden dotaz na každý zdroj", ["/dashboard", "/briefing/today", "/weekly-review", "/today", "/changes", "/timeline/day"].every((k) => counts[k] === 1), JSON.stringify(counts));
  const burning = page.locator('[data-widget="burning"]');
  check("dashboard: Co hoří – po termínu, pozornost a Moodle test do 7 dní", (await burning.getByText("Sada").count()) === 1 && (await burning.getByText("Test 1 se zavírá").count()) === 1 && (await burning.getByText("Projekt").count()) === 0);
  const day = page.locator('[data-widget="day"]');
  check("dashboard: Můj den – další položka, zbytek dne a volno", (await day.getByText("Fyzioterapie").count()) === 1 && (await day.getByText("za 4 h").count()) === 1 && (await day.getByText("Vyndat prádlo").count()) === 1 && (await day.getByText("14:30–18:00").count()) === 1, await day.innerText());
  const visibleTitles = await page.evaluate(() => [...document.querySelectorAll("[data-widget] li")].map((li) => li.querySelector("p")?.textContent?.trim()).filter(Boolean));
  check("dashboard: žádný záznam dvakrát", visibleTitles.length === new Set(visibleTitles).size, visibleTitles.join(" | "));
  check("dashboard: Od včera – nejvýš 5 změn s odkazem na celý přehled", (await page.locator('[data-widget="changes"] li').count()) <= 5 && (await page.locator('[data-widget="changes"] a[href="/changes"]').count()) === 1);
  check("dashboard: Dnes a Týdenní přehled za odkazy z karet, ne v menu", (await page.locator('main a[href="/today"]').count()) >= 1 && (await page.locator('main a[href="/review"]').count()) === 1 && (await page.locator('nav[aria-label="Hlavní navigace"] a[href="/today"], nav[aria-label="Hlavní navigace"] a[href="/review"]').count()) === 0);
  check("dashboard: bez starého recent_activity a bez duplicitních bloků", (await page.locator('[data-widget="today"], [data-widget="attention"], [data-widget="upcoming"]').count()) === 0);
  await page.screenshot({ path: `${OUT}dashboard-default.png`, fullPage: true });

  await page.getByRole("button", { name: "Upravit dashboard" }).click();
  await page.waitForTimeout(100);
  check("dashboard úpravy: režim úprav je zřetelný", (await page.getByRole("note").filter({ hasText: "Režim úprav" }).count()) === 1);
  check("dashboard úpravy: fokus na Hotovo", (await focusedName(page)) === "Hotovo");
  check("dashboard úpravy: každý widget je pojmenovaná skupina", (await page.getByRole("group", { name: "Finance" }).count()) === 1 && (await page.locator('[role="group"][aria-labelledby^="widget-"]').count()) === DEFAULT_ORDER.length);
  check(
    "dashboard úpravy: obsah widgetů je neaktivní (inert)",
    await page.evaluate(() => {
      const a = document.querySelector('[data-widget="goals"] a[href="/goals"]');
      a?.focus();
      return Boolean(a?.closest("[inert]")) && document.activeElement !== a;
    }),
  );
  check("dashboard úpravy: první nahoru / poslední dolů zakázané", (await page.getByRole("button", { name: "Posunout nahoru: Co hoří" }).isDisabled()) && (await page.getByRole("button", { name: "Posunout dolů: Rychlé akce" }).isDisabled()));
  check("dashboard úpravy: velikost jen z povolených", JSON.stringify(await page.getByLabel("Velikost: Práce").locator("option").allInnerTexts()) === JSON.stringify(["Malý", "Střední"]));
  await page.screenshot({ path: `${OUT}dashboard-customize.png`, fullPage: true });

  await page.getByRole("button", { name: "Posunout dolů: Co hoří" }).click();
  await page.waitForTimeout(100);
  let order = await widgetOrder(page);
  check("dashboard úpravy: přesun dolů", order[0] === "day" && order[1] === "burning", order.slice(0, 3).join(","));
  check("dashboard úpravy: fokus zůstává na tlačítku", (await focusedName(page)) === "Posunout dolů: Co hoří");
  check("dashboard úpravy: přesun ohlášen čtečce", new RegExp(`Co hoří: pozice 2 z ${DEFAULT_ORDER.length}`).test(await page.getByRole("status").filter({ hasText: "pozice" }).innerText().catch(() => "")));
  check("dashboard úpravy: uloženo hned", JSON.parse((await storedLayout(page)) || "{}").widgets?.[0]?.id === "day");
  await page.waitForTimeout(600);
  check("dashboard úpravy: uloženo i na server (verze 2)", (await serverPrefs()).value?.widgets?.[0]?.id === "day" && (await serverPrefs()).value?.version === 2);

  await page.getByRole("button", { name: "Skrýt widget: Hry" }).click();
  await page.waitForTimeout(100);
  check("dashboard úpravy: skrytý widget zmizí", !(await widgetOrder(page)).includes("games"));
  const restore = page.getByRole("button", { name: "Zobrazit widget: Hry" });
  check("dashboard úpravy: Skryté widgety s obnovou + fokus", (await restore.count()) === 1 && (await focusedName(page)) === "Zobrazit widget: Hry");
  await page.screenshot({ path: `${OUT}dashboard-hidden.png`, fullPage: true });

  await page.getByLabel("Velikost: Finance").selectOption("medium");
  await page.waitForTimeout(100);
  const fin = page.locator('[data-widget="finance"]');
  check("dashboard úpravy: změna velikosti hned v rozložení", (await fin.getAttribute("data-size")) === "medium" && Math.round((await fin.boundingBox()).width) > widths.finance * 1.3, String((await fin.boundingBox())?.width));
  await page.screenshot({ path: `${OUT}dashboard-resized.png`, fullPage: true });
  check("dashboard úpravy: úpravy nic znovu nenačítají", ["/dashboard", "/briefing/today", "/weekly-review", "/today", "/changes"].every((k) => counts[k] === 1), JSON.stringify(counts));

  await page.getByRole("button", { name: "Hotovo" }).click();
  await page.waitForTimeout(150);
  check("dashboard: Hotovo vrátí čistý režim a fokus", (await page.getByRole("button", { name: /^Posunout/ }).count()) === 0 && (await focusedName(page)) === "Upravit dashboard");
  await page.screenshot({ path: `${OUT}dashboard-reordered.png`, fullPage: true });

  // regrese shellu: vyhledávání, Rychlé přidání, zvonek
  await page.keyboard.press("Control+k");
  check("dashboard: Ctrl+K dál otevírá vyhledávání", (await page.getByRole("dialog", { name: "Hledat v Standa Hubu" }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+K");
  check("dashboard: Ctrl+Shift+K dál otevírá Rychlé přidání", (await page.getByRole("dialog", { name: "Rychlé přidání" }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Notifikace/ }).click();
  check("dashboard: zvonek dál otevírá notifikace", (await page.getByRole("dialog").count()) === 1);
  await page.keyboard.press("Escape");

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  order = await widgetOrder(page);
  check("dashboard: po obnovení stránky rozložení drží", order[0] === "day" && !order.includes("games") && (await page.locator('[data-widget="finance"]').getAttribute("data-size")) === "medium", order.join(","));

  await page.getByRole("button", { name: "Upravit dashboard" }).click();
  await page.getByRole("button", { name: "Zobrazit widget: Hry" }).click();
  check("dashboard úpravy: obnova skrytého widgetu", (await widgetOrder(page)).includes("games") && (await focusedName(page)) === "Skrýt widget: Hry");
  await page.getByRole("button", { name: "Obnovit výchozí rozložení" }).click();
  const dlg = page.getByRole("dialog", { name: "Obnovit výchozí rozložení?" });
  check("dashboard: reset se potvrzuje dialogem", (await dlg.count()) === 1 && JSON.parse((await storedLayout(page)) || "{}").widgets?.[0]?.id === "day");
  await dlg.getByRole("button", { name: "Obnovit výchozí" }).click();
  await page.waitForTimeout(150);
  check("dashboard: reset = výchozí pořadí a velikosti", JSON.stringify(await widgetOrder(page)) === JSON.stringify(DEFAULT_ORDER) && (await storedLayout(page)) === null && (await page.locator('[data-widget="finance"]').getAttribute("data-size")) === "small");
  check("dashboard: reset tlačítko zakázané u výchozího", await page.getByRole("button", { name: "Obnovit výchozí rozložení" }).isDisabled());
  await page.waitForTimeout(600);
  check("dashboard: reset smaže i rozložení na serveru", (await serverPrefs()).value === null && (await serverPrefs()).calls.at(-1) === "DELETE", JSON.stringify(await serverPrefs()));
  check("dashboard: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// klávesnice: celé úpravy bez myši
{
  await resetPrefs();
  const { ctx, page, errors } = await open("/");
  const tabTo = async (name, max = 60) => {
    for (let i = 0; i < max; i++) {
      if ((await focusedName(page)) === name) return true;
      await page.keyboard.press("Tab");
    }
    return false;
  };
  check("klávesnice: Tab na Upravit dashboard", await tabTo("Upravit dashboard"));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  check("klávesnice: Enter zapne úpravy, fokus na Hotovo", (await focusedName(page)) === "Hotovo");
  check("klávesnice: Tab k posunu widgetu", await tabTo("Posunout dolů: Týdenní přehled"));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  let order = await widgetOrder(page);
  check("klávesnice: dvakrát dolů (fokus drží)", order.indexOf("weekly_review") === 8 && (await focusedName(page)) === "Posunout dolů: Týdenní přehled", order.join(","));
  await page.keyboard.press("Shift+Tab");
  check("klávesnice: posun nahoru", (await focusedName(page)) === "Posunout nahoru: Týdenní přehled");
  await page.keyboard.press("Space");
  await page.waitForTimeout(100);
  check("klávesnice: nahoru o jednu", (await widgetOrder(page)).indexOf("weekly_review") === 7);
  check("klávesnice: Tab ke Skrýt", await tabTo("Skrýt widget: Týdenní přehled", 6));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  check("klávesnice: skrytí → fokus na obnovu", (await focusedName(page)) === "Zobrazit widget: Týdenní přehled");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  check("klávesnice: obnova → fokus na Skrýt", (await focusedName(page)) === "Skrýt widget: Týdenní přehled" && (await widgetOrder(page)).includes("weekly_review"));
  await page.keyboard.press("Shift+Tab");
  check("klávesnice: výběr velikosti má popisek", (await page.evaluate(() => document.activeElement?.labels?.[0]?.textContent?.trim())) === "Velikost: Týdenní přehled");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(100);
  check("klávesnice: velikost šipkou", (await page.locator('[data-widget="weekly_review"]').getAttribute("data-size")) === "medium");
  await page.getByRole("button", { name: "Obnovit výchozí rozložení" }).focus();
  await page.keyboard.press("Enter");
  const dlg = page.getByRole("dialog", { name: "Obnovit výchozí rozložení?" });
  check("klávesnice: reset otevře dialog", (await dlg.count()) === 1);
  check("klávesnice: v dialogu potvrzení", await tabTo("Obnovit výchozí", 4));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  check("klávesnice: reset proveden, fokus na Hotovo", JSON.stringify(await widgetOrder(page)) === JSON.stringify(DEFAULT_ORDER) && (await focusedName(page)) === "Hotovo");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  check("klávesnice: Hotovo Enterem", (await focusedName(page)) === "Upravit dashboard");
  check("klávesnice: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// uložená data: poškozená, neznámá, vše skryté, žádné bliknutí výchozího
async function openSeeded(value, opts = {}) {
  await resetPrefs();
  let counts = {};
  const res = await open("/", {
    ...opts,
    setup: async (p) => {
      counts = countRequests(p);
      await p.addInitScript(([k, v]) => {
        if (!sessionStorage.getItem("seeded")) {
          localStorage.setItem(k, v);
          sessionStorage.setItem("seeded", "1");
        }
        window.__seenGames = false;
        new MutationObserver(() => {
          if (document.querySelector('[data-widget="games"]')) window.__seenGames = true;
        }).observe(document, { subtree: true, childList: true });
      }, [LAYOUT_KEY, value]);
    },
  });
  return { ...res, counts };
}
{
  const { ctx, page, errors } = await openSeeded("{not json");
  check("dashboard: poškozený JSON → výchozí rozložení bez chyby", JSON.stringify(await widgetOrder(page)) === JSON.stringify(DEFAULT_ORDER) && errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const seeded = JSON.stringify({ version: 2, widgets: [
    { id: "finance", visible: true, order: 10, size: "medium" },
    { id: "zastaraly_widget", visible: true, order: 20, size: "small" },
    { id: "games", visible: false, order: 30, size: "full" },
    { id: "work", visible: true, order: 40, size: "obrovsky" },
  ] });
  const { ctx, page, errors } = await openSeeded(seeded);
  const order = await widgetOrder(page);
  check("dashboard: uložené volby zachovány, neznámé zahozeno, chybějící doplněno (Návyky skryté – MRK-104)", order.length === 10 && !order.includes("habits_today") && !order.includes("games") && !order.includes("zastaraly_widget") && order.indexOf("finance") < order.indexOf("work") && (await page.locator('[data-widget="work"]').getAttribute("data-size")) === "small", order.join(","));
  check("dashboard: uložené rozložení bez bliknutí výchozího", !(await page.evaluate(() => window.__seenGames)));
  check("dashboard: neplatná data bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const allHidden = JSON.stringify({ version: 2, widgets: DEFAULT_ORDER.map((id, i) => ({ id, visible: false, order: (i + 1) * 10, size: "full" })) });
  const { ctx, page, counts } = await openSeeded(allHidden);
  check("dashboard: vše skryté → prázdný stav s cestou zpět", (await page.getByText("Všechny widgety jsou skryté.").count()) === 1 && (await page.getByRole("button", { name: "Upravit dashboard" }).count()) >= 1);
  check("dashboard: skryté widgety nic nenačítají", !counts["/dashboard"] && !counts["/briefing/today"] && !counts["/weekly-review"] && !counts["/today"] && !counts["/changes"], JSON.stringify(counts));
  await page.getByRole("button", { name: "Upravit dashboard" }).first().click();
  await page.getByRole("button", { name: "Zobrazit widget: Finance" }).click();
  await page.waitForTimeout(400);
  check("dashboard: zobrazení widgetu načte jen jeho data", counts["/dashboard"] === 1 && !counts["/briefing/today"] && !counts["/today"], JSON.stringify(counts));
  await ctx.close();
}
// MRK-78: rozložení upravené na PC platí v mobilu (jiný prohlížeč = prázdné localStorage), bez bliknutí výchozího
{
  await resetPrefs();
  const pc = await open("/", { width: 1366, height: 900 });
  await pc.page.getByRole("button", { name: "Upravit dashboard" }).click();
  await pc.page.getByRole("button", { name: "Skrýt widget: Hry" }).click();
  await pc.page.getByRole("button", { name: "Posunout dolů: Co hoří" }).click();
  await pc.page.getByRole("button", { name: "Hotovo" }).click();
  await pc.page.waitForTimeout(600);
  await pc.ctx.close();
  const phone = await open("/", {
    width: 390,
    height: 844,
    setup: (p) =>
      p.addInitScript(() => {
        window.__seenGames = false;
        new MutationObserver(() => {
          if (document.querySelector('[data-widget="games"]')) window.__seenGames = true;
        }).observe(document, { subtree: true, childList: true });
      }),
  });
  const order = await widgetOrder(phone.page);
  check("dashboard PC → mobil: rozložení ze serveru", order[0] === "day" && order[1] === "burning" && !order.includes("games"), order.join(","));
  check("dashboard PC → mobil: bez bliknutí výchozího", !(await phone.page.evaluate(() => window.__seenGames)));
  check("dashboard PC → mobil: lokální kopie převzata", JSON.parse((await storedLayout(phone.page)) || "{}").widgets?.[0]?.id === "day");
  check("dashboard PC → mobil: bez chyb JS", phone.errors.length === 0, phone.errors.join("; "));
  await phone.ctx.close();
}
// MRK-78: starší rozložení (verze 1) z tohoto zařízení se převede a převezme na server; nic není dvakrát
{
  const v1 = JSON.stringify({ version: 1, widgets: [
    { id: "daily_briefing", visible: true, order: 10, size: "large" },
    { id: "weekly_review", visible: true, order: 20, size: "small" },
    { id: "today", visible: true, order: 30, size: "large" },
    { id: "attention", visible: true, order: 40, size: "small" },
    { id: "key_metrics", visible: true, order: 50, size: "full" },
    { id: "goals", visible: true, order: 60, size: "medium" },
    { id: "upcoming", visible: true, order: 70, size: "small" },
    { id: "finance", visible: false, order: 80, size: "small" },
  ] });
  const { ctx, page, errors } = await openSeeded(v1);
  await page.waitForTimeout(600);
  const order = await widgetOrder(page);
  const server = (await serverPrefs()).value;
  check("dashboard v1 → v2: nové jádro nahoře, nahrazené bloky skryté, volby zachované", order[0] === "burning" && order[1] === "day" && !order.includes("today") && !order.includes("attention") && !order.includes("upcoming") && !order.includes("finance") && (await page.locator('[data-widget="goals"]').getAttribute("data-size")) === "medium", order.join(","));
  check("dashboard v1 → v2: převzato na server", server?.version === 2 && server.widgets.find((w) => w.id === "today")?.visible === false && server.widgets.find((w) => w.id === "finance")?.visible === false, JSON.stringify(server)?.slice(0, 200));
  check("dashboard v1 → v2: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-78: server nedostupný → výchozí / lokální rozložení a srozumitelná hláška s opakováním
{
  await resetPrefs("all");
  const { ctx, page, errors } = await open("/");
  const note = page.getByRole("status").filter({ hasText: "nepodařilo synchronizovat" });
  check("dashboard sync chyba: výchozí rozložení + hláška", JSON.stringify(await widgetOrder(page)) === JSON.stringify(DEFAULT_ORDER) && (await note.count()) === 1);
  await page.screenshot({ path: `${OUT}dashboard-sync-error.png` });
  await resetPrefs();
  await note.getByRole("button", { name: "Zkusit znovu" }).click();
  await page.waitForTimeout(400);
  check("dashboard sync chyba: Zkusit znovu hlášku odstraní", (await note.count()) === 0);
  check("dashboard sync chyba: bez chyb JS", errors.filter((e) => !/503|Failed to load resource/.test(e)).length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-78: mobil 390 px – první obrazovka bez posouvání ukáže Co hoří i další položku dne
{
  await resetPrefs();
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  const vh = 844;
  const burningBox = await page.locator('[data-widget="burning"]').boundingBox();
  const firstBurning = await page.locator('[data-widget="burning"] li').first().boundingBox();
  const nextBox = await page.locator('[data-widget="day"] a').filter({ hasText: "Další" }).boundingBox();
  check("dashboard mobil: Co hoří na první obrazovce", Boolean(burningBox && firstBurning && firstBurning.y + firstBurning.height <= vh), JSON.stringify(firstBurning));
  check("dashboard mobil: další položka dne na první obrazovce", Boolean(nextBox && nextBox.y + nextBox.height <= vh), JSON.stringify(nextBox));
  check("dashboard mobil: bez přetečení (denní jádro)", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}dashboard-mobile-first-screen.png` });
  await page.screenshot({ path: `${OUT}dashboard-mobile-full.png`, fullPage: true });
  check("dashboard mobil: bez chyb JS (denní jádro)", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-104: Návyky na Řídicím centru – Splnit / Přeskočit jedním klepnutím (stejné API jako Dnes), žádný návyk dvakrát
{
  const base = JSON.parse(readFileSync(new URL("./fixtures/today.json", import.meta.url), "utf8"));
  const habit = (id, title, measure) => ({ id: `habit:${id}`, type: "habit", title, subtitle: `Návyk · ${measure}`, area: "habits", date: base.date,
    time: null, status: "open", priority: null, severity: null, href: "/habits", source_id: id, actions: ["complete", "skip"] });
  for (const [width, height, label] of [[1366, 900, "desktop"], [390, 844, "mobil"]]) {
    await resetPrefs();
    const state = { "habit:31": null, "habit:32": null };
    const posts = [];
    let failNext = false;
    const { ctx, page, errors } = await open("/", {
      width, height,
      setup: async (p) => {
        await p.route(/:8000\/today(\?|$)/, (route) => {
          const timeline = [...base.timeline, habit(31, "Rehab kolene", "20 min"), habit(32, "Čtení", "denně")].map((it) =>
            state[it.id] ? { ...it, status: "done", actions: [], subtitle: `Návyk · ${state[it.id] === "done" ? "splněno" : "přeskočeno"} · ${it.subtitle.split(" · ")[1]}` } : it);
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...base, timeline }) });
        });
        await p.route(/:8000\/habits\/\d+\/entries/, async (route) => {
          const req = route.request();
          if (req.method() !== "POST") return route.fallback();
          const id = `habit:${req.url().match(/habits\/(\d+)/)[1]}`;
          const body = JSON.parse(req.postData() || "{}");
          posts.push({ id, state: body.state, today: new URL(req.url()).searchParams.get("source") === "today" });
          if (failNext) {
            failNext = false;
            return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "chyba" }) });
          }
          state[id] = body.state;
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        });
      },
    });
    const widget = page.locator('[data-widget="habits_today"]');
    await widget.getByRole("button", { name: "Splnit návyk: Rehab kolene" }).waitFor({ timeout: 5000 }).catch(() => {});
    const order = await widgetOrder(page);
    check(`dashboard návyky ${label}: widget hned za Můj den`, order.indexOf("habits_today") === order.indexOf("day") + 1, order.join(","));
    check(`dashboard návyky ${label}: návyk jen jednou na obrazovce`,
      (await page.locator('[data-widget="day"]').getByText("Rehab kolene").count()) === 0 && (await widget.getByText("Rehab kolene").count()) === 1);
    const done = widget.getByRole("button", { name: "Splnit návyk: Rehab kolene" });
    const skip = widget.getByRole("button", { name: "Přeskočit návyk: Čtení" });
    const sizes = [await done.boundingBox(), await skip.boundingBox()];
    check(`dashboard návyky ${label}: tlačítka aspoň 44 px`, sizes.every((b) => b && b.height >= 44 && b.width >= 44), JSON.stringify(sizes));
    await page.screenshot({ path: `${OUT}dashboard-habits-${label}.png`, fullPage: label === "desktop" });
    // chyba → řádek zůstane s „Zkusit znovu", druhý pokus projde
    failNext = true;
    await done.click();
    const retry = widget.locator('[data-item="habit:31"]').getByRole("button", { name: "Zkusit znovu" });
    check(`dashboard návyky ${label}: chyba ukáže Zkusit znovu`, await eventually(async () => (await retry.count()) === 1), JSON.stringify(posts));
    await retry.click();
    check(`dashboard návyky ${label}: Splnit jedním klepnutím (stejné API jako Dnes)`,
      await eventually(async () => (await widget.locator('[data-item="habit:31"]').getByText("Splněno", { exact: false }).count()) >= 1 && state["habit:31"] === "done"),
      JSON.stringify(posts));
    await skip.click();
    check(`dashboard návyky ${label}: Přeskočit jedním klepnutím`, await eventually(async () => state["habit:32"] === "skipped"), JSON.stringify(posts));
    check(`dashboard návyky ${label}: POST /habits/{id}/entries?source=today`,
      posts.length === 3 && posts.every((x) => x.today) && posts.map((x) => x.state).join(",") === "done,done,skipped", JSON.stringify(posts));
    check(`dashboard návyky ${label}: postup Dnes splněno`, await eventually(async () => /Dnes splněno\s+1 \/ 2/.test(await widget.innerText())), await widget.innerText());
    check(`dashboard návyky ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await widget.screenshot({ path: `${OUT}dashboard-habits-${label}-after.png` });
    check(`dashboard návyky ${label}: bez chyb JS`, errors.filter((e) => !/500|Failed to load resource/.test(e)).length === 0, errors.join("; "));
    await ctx.close();
  }
}
// mobil 390 px: úpravy bez tažení, ovládání se vejde, rozložení drží po obnovení
{
  await resetPrefs();
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  // MRK-125: na mobilu jsou akce v menu ⋯ vedle nadpisu, řádek tlačítek není vidět
  check("dashboard mobil: tlačítko Upravit dashboard není v řádku", !(await page.getByRole("button", { name: "Upravit dashboard" }).isVisible()));
  await page.getByRole("button", { name: "Akce dashboardu" }).tap();
  await page.getByRole("menuitem", { name: "Upravit dashboard" }).tap();
  await page.waitForTimeout(100);
  const groups = page.locator('[role="group"][aria-labelledby^="widget-"]');
  const boxes = await groups.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => [Math.round(r.x), Math.round(r.right)]));
  check("dashboard mobil: jeden widget na řádek, ovládání se vejde", boxes.every(([x, r]) => x >= 0 && r <= 390) && new Set(boxes.map(([x]) => x)).size === 1, JSON.stringify(boxes.slice(0, 3)));
  check("dashboard mobil: bez přetečení v úpravách", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const up = await page.getByRole("button", { name: "Posunout nahoru: Finance" }).boundingBox();
  check("dashboard mobil: tlačítka ≥ 44 px", Boolean(up && up.height >= 44 && up.width >= 44), JSON.stringify(up));
  await page.screenshot({ path: `${OUT}dashboard-mobile-customize.png` });
  await page.getByRole("button", { name: "Posunout nahoru: Finance" }).tap();
  await page.getByRole("button", { name: "Skrýt widget: Cíle" }).tap();
  await page.waitForTimeout(100);
  let order = await widgetOrder(page);
  check("dashboard mobil: přesun a skrytí", order.indexOf("finance") === order.indexOf("work") - 1 && !order.includes("goals"), order.join(","));
  await page.getByRole("button", { name: "Zobrazit widget: Cíle" }).tap();
  check("dashboard mobil: obnova", (await widgetOrder(page)).includes("goals"));
  await page.getByRole("button", { name: "Skrýt widget: Cíle" }).tap();
  await page.getByRole("button", { name: "Hotovo" }).tap();
  check("dashboard mobil: po Hotovo fokus zpět na menu ⋯", await eventually(async () => (await focusedName(page)) === "Akce dashboardu"), await focusedName(page));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  order = await widgetOrder(page);
  check("dashboard mobil: po obnovení drží", order.indexOf("finance") === order.indexOf("work") - 1 && !order.includes("goals"));
  check("dashboard mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}dashboard-mobile.png` });
  check("dashboard mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await resetPrefs(); // další sekce začínají bez uloženého rozložení
}

// 19) Roadmap 4G – režim Dnes (/today), mock GET /today = odpovědi skutečného today_service.
await fetch("http://127.0.0.1:8000/__mock/today/reset", { method: "POST" });
const todayFixture = (name) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
const serveToday = (body, status = 200) => async (p) =>
  p.route("http://127.0.0.1:8000/today", (route) => route.fulfill({ status, contentType: "application/json", body }));
{
  let todayCalls = 0;
  const { ctx, page, errors } = await open("/today", { setup: async (p) => p.on("request", (r) => { const u = new URL(r.url()); if (u.port === "8000" && u.pathname === "/today") todayCalls++; }) });
  const todayAvatar = page.locator('main [data-testid="jarvis-avatar"]').first();
  check("jarvis dnes: idle avatar sm je viditelný", await todayAvatar.isVisible() && (await todayAvatar.getAttribute("data-jarvis-state")) === "idle" && (await todayAvatar.getAttribute("data-jarvis-size")) === "sm");
  check("dnes: jeden dotaz /today", todayCalls === 1, String(todayCalls));
  check("dnes: h1 Dnes + český datum", (await page.getByRole("heading", { level: 1, name: "Dnes" }).count()) === 1 && (await page.getByText("Neděle 11. 10. 2026").count()) >= 1);
  check("dnes: souhrn s další položkou", (await page.getByRole("heading", { name: "Další: Fyzioterapie v 18:30" }).count()) === 1 && (await page.getByText(/za 4 h/).count()) >= 1);
  const section = (id) => page.locator(`[data-section="${id}"]`);
  const ids = (loc) => loc.locator("[data-item]").evaluateAll((els) => els.map((e) => e.getAttribute("data-item")));
  const att = await ids(section("attention"));
  check("dnes: Vyžaduje pozornost (po termínu nejdřív)", att[0] === "assignment:1" && att.length === 4 && (await section("attention").getByText("Důležité").count()) >= 1, att.join(","));
  check("dnes: dnešní plán z plánovače", (await ids(section("plan"))).length >= 1 && (await section("plan").getByText(/^Plán #\d/).count()) >= 1);
  const tl = await ids(section("timeline"));
  check("dnes: časová osa chronologicky, bez času „Během dne“", JSON.stringify(tl.slice(0, 3)) === JSON.stringify(["reminder:4", "reminder:7", "reminder:1"]) && (await section("timeline").getByRole("heading", { name: "Během dne" }).count()) === 1, tl.join(","));
  const next = section("timeline").locator('[aria-current="true"]');
  check("dnes: další položka označená textem (ne jen barvou)", (await next.getAttribute("data-item")) === "reminder:1" && (await next.getByText("Další", { exact: true }).count()) === 1);
  check("dnes: stavy slovem", (await section("timeline").getByText("proběhlo").count()) >= 1 && (await section("timeline").getByText("k vyřízení").count()) >= 1);
  const doneSummary = section("timeline").locator("summary");
  check("dnes: hotové sbalené", (await doneSummary.innerText()).includes("Hotovo (1 položka)") && !(await section("timeline").locator('[data-item="reminder:6"]').isVisible()));
  await doneSummary.click();
  check("dnes: hotové se rozbalí", await section("timeline").locator('[data-item="reminder:6"]').isVisible());
  const all = await page.locator("[data-item]").evaluateAll((els) => els.map((e) => e.getAttribute("data-item")));
  check("dnes: žádný záznam dvakrát", all.length === new Set(all).size, all.join(","));
  check("dnes: Potom max. 3", (await ids(section("upcoming"))).length <= 3 && (await ids(section("upcoming"))).length >= 1);
  await page.screenshot({ path: `${OUT}today.png`, fullPage: true });

  await page.getByRole("button", { name: "Přidat" }).click();
  check("dnes: + Přidat otevře Rychlé přidání", (await page.getByRole("dialog", { name: "Rychlé přidání" }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Hledat v Standa Hubu" });
  await search.getByRole("combobox").fill("dnes");
  await page.waitForTimeout(400);
  check("dnes: Ctrl+K funguje a najde stránku Dnes", (await search.getByRole("option").first().innerText()).startsWith("Dnes"));
  await page.keyboard.press("Escape");
  // MRK-78: Dnes není v hlavní navigaci – je za kartami Řídicího centra, to zůstává zvýrazněné
  check("dnes: v navigaci aktivní Řídicí centrum, Dnes v menu není", (await page.locator('nav[aria-label="Hlavní navigace"] a[href="/"][aria-current="page"]').count()) >= 1 && (await page.locator('nav[aria-label="Hlavní navigace"] a[href="/today"]').count()) === 0);

  await section("attention").getByRole("link", { name: /Sada/ }).click();
  await page.waitForURL("**/school?assignment=1", { timeout: 5000 }).catch(() => undefined);
  check("dnes: položka vede na záznam (deep link)", /\/school\?assignment=1$/.test(page.url()), page.url());
  await page.waitForTimeout(1000);
  check("dnes: záznam zvýrazněn", await page.evaluate(() => document.activeElement?.getAttribute("data-search-target") === "assignment-1"));
  check("dnes: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/today", { setup: serveToday(todayFixture("today-empty")) });
  check("dnes prázdný: záměrný prázdný stav", (await page.getByTestId("today-empty").innerText()) === "Dnes nemáš nic naplánovaného." && (await page.locator("[data-section]").count()) === 0);
  check("dnes prázdný: Přidat + Plánovač", (await page.getByRole("button", { name: "Přidat" }).count()) >= 1 && (await page.getByRole("link", { name: "Plánovač →" }).count()) === 1);
  await page.screenshot({ path: `${OUT}today-empty.png` });
  check("dnes prázdný: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/today", { setup: serveToday(todayFixture("today-partial")) });
  const plan = page.locator('[data-section="plan"]');
  check("dnes částečná chyba: jen sekce plánu hlásí chybu", (await plan.getByText("Dnešní plán se nepodařilo sestavit.").count()) === 1 && (await page.getByText("se nepodařilo").count()) === 1);
  check("dnes částečná chyba: ostatní sekce běží", (await page.locator('[data-section="timeline"] [data-item]').count()) >= 3 && (await page.locator('[data-section="attention"] [data-item]').count()) >= 1);
  await page.screenshot({ path: `${OUT}today-partial.png`, fullPage: true });
  check("dnes částečná chyba: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/today", { setup: serveToday(JSON.stringify({ detail: "boom" }), 500) });
  check("dnes výpadek: chyba s opakováním", (await page.getByRole("button", { name: /Zkusit znovu/ }).count()) === 1);
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/today", { width: 390, height: 844 });
  const head = await page.getByRole("heading", { name: /^Další:/ }).boundingBox();
  check("dnes mobil: další položka v prvním výřezu", Boolean(head && head.y + head.height < 844), JSON.stringify(head));
  const add = await page.getByRole("button", { name: "Přidat" }).boundingBox();
  check("dnes mobil: Přidat nahoře a ≥ 44 px", Boolean(add && add.y < 400 && add.height >= 44), JSON.stringify(add));
  check("dnes mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const small = await page.locator("[data-item] > a").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44).length);
  check("dnes mobil: položky ≥ 44 px", small === 0, String(small));
  await page.screenshot({ path: `${OUT}today-mobile.png`, fullPage: true });
  await page.getByRole("button", { name: "Rychlé přidání", exact: true }).tap();
  check("dnes mobil: Rychlé přidání z hlavičky", (await page.getByRole("dialog", { name: "Rychlé přidání" }).count()) === 1);
  check("dnes mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// 19b) MRK-256: Denní uzávěrka na /today – hotovo / otevřené / zítra, odložení jen kliknutím, nastavení času.
await fetch("http://127.0.0.1:8000/__mock/today/reset", { method: "POST" });
await fetch("http://127.0.0.1:8000/__mock/evening/reset", { method: "POST" });
{
  const { ctx, page, errors } = await open("/today");
  const card = page.locator("[data-evening-review]");
  await card.waitFor({ timeout: 10000 });
  const group = (g) => card.locator(`[data-evening-group="${g}"] [data-evening-item]`).evaluateAll((els) => els.map((e) => e.getAttribute("data-evening-item")));
  check("uzávěrka: karta se souhrnem spočítaným Hubem", (await card.getByRole("heading", { name: "Denní uzávěrka" }).count()) === 1 && (await card.locator("[data-evening-summary]").innerText()) === "Uzávěrka: hotovo 1 věc, otevřené 4, zítra 1 termín.");
  check("uzávěrka: hotovo / otevřené / zítra", JSON.stringify([await group("done"), await group("open"), await group("tomorrow")]) === JSON.stringify([["reminder:6"], ["reminder:7", "assignment:8", "assignment:1", "reminder:5"], ["reminder:2"]]));
  check("uzávěrka: odložit se nabízí jen u připomínek", JSON.stringify(await card.locator("[data-evening-snooze]").evaluateAll((els) => els.map((e) => e.getAttribute("data-evening-snooze")))) === JSON.stringify(["reminder:7", "reminder:5"]));
  check("uzávěrka: nic se samo neodložilo", !(await (await fetch("http://127.0.0.1:8000/__mock/today")).json()).some((c) => c.startsWith("snooze:")));
  check("uzávěrka: položka vede na záznam", (await card.locator('[data-evening-item="assignment:8"] a').getAttribute("href")) === "/school?assignment=8");
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}today-evening-desktop.png`, fullPage: true });
  await card.locator('[data-evening-snooze="reminder:7"]').click();
  await card.locator('[data-evening-notice]').waitFor({ timeout: 5000 });
  const calls = await (await fetch("http://127.0.0.1:8000/__mock/today")).json();
  check("uzávěrka: kliknutí odloží připomínku na zítra 8:00 (stávající endpoint)", calls.includes("snooze:reminder:7:2026-10-12T08:00"), JSON.stringify(calls));
  await page.waitForFunction(() => !document.querySelector('[data-evening-review] [data-evening-item="reminder:7"]'), null, { timeout: 5000 }).catch(() => undefined);
  check("uzávěrka: po odložení zmizí z otevřených", (await card.locator('[data-evening-item="reminder:7"]').count()) === 0 && (await card.getByText("Odloženo na zítra: Vyndat prádlo").count()) === 1);
  await card.locator("[data-evening-settings] summary").click();
  await card.locator("[data-evening-time]").fill("22:15");
  await card.locator("[data-evening-save]").click();
  await card.getByText("Uloženo.").waitFor({ timeout: 5000 }).catch(() => undefined);
  const puts = (await (await fetch("http://127.0.0.1:8000/__mock/evening")).json()).puts;
  check("uzávěrka: uložení času", JSON.stringify(puts) === JSON.stringify([{ enabled: true, time: "22:15" }]), JSON.stringify(puts));
  await page.waitForFunction(() => document.querySelector("[data-evening-review]")?.getAttribute("data-evening-due") === "0", null, { timeout: 5000 }).catch(() => undefined);
  check("uzávěrka: před nastaveným časem jen náhled", (await card.getByText(/Uzávěrka přijde v 22:15/).count()) === 1);
  check("uzávěrka: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/today/reset", { method: "POST" });
await fetch("http://127.0.0.1:8000/__mock/evening/reset", { method: "POST" });
{
  const { ctx, page, errors } = await open("/today", { width: 390, height: 844 });
  const card = page.locator("[data-evening-review]");
  await card.waitFor({ timeout: 10000 });
  await card.scrollIntoViewIfNeeded();
  check("uzávěrka mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const small = await card.locator("[data-evening-snooze]").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44).length);
  check("uzávěrka mobil: tlačítka odložení ≥ 44 px", small === 0, String(small));
  await card.screenshot({ path: `${OUT}today-evening-mobile.png` });
  check("uzávěrka mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/today/reset", { method: "POST" });
await fetch("http://127.0.0.1:8000/__mock/evening/reset", { method: "POST" });
for (const [scheme, motion] of [["light", "no-preference"], ["dark", "reduce"]]) {
  const { ctx, page } = await open("/today", { scheme, reducedMotion: motion });
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  if (scheme === "light") check("dnes (světlý motiv OS): zůstává tmavý", !/255, 255, 255/.test(bg), bg);
  else {
    const anims = await page.evaluate(() => [...document.querySelectorAll("main *")].filter((el) => getComputedStyle(el).animationName !== "none").length);
    check("dnes reduced motion: bez animací", anims === 0, String(anims));
  }
  await ctx.close();
}

// 20) Roadmap 4H – akce z režimu Dnes (mock: stav dne po akci = fixture ze skutečného backendu).
const MOCK = "http://127.0.0.1:8000";
const todayMock = async (path) => (await fetch(MOCK + path, { method: "POST" })).json();
const todayCalls = async () => (await fetch(`${MOCK}/__mock/today`)).json();
const rowOf = (page, id) => page.locator(`[data-item="${id}"]`);
const focusedLabel = (page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim() || "");
async function countTodayGets(page) {
  const counter = { n: 0 };
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.port === "8000" && u.pathname === "/today" && r.method() === "GET") counter.n++;
  });
  return counter;
}
{
  await todayMock("/__mock/today/reset");
  let gets;
  const { ctx, page, errors } = await open("/today", { setup: async (p) => (gets = await countTodayGets(p)) });
  const r7 = rowOf(page, "reminder:7");
  check("dnes akce: připomínka má Hotovo + Odložit", (await r7.getByRole("button", { name: "Dokončit připomínku: Vyndat prádlo" }).count()) === 1 && (await r7.getByRole("button", { name: "Odložit připomínku: Vyndat prádlo" }).count()) === 1);
  // Regrese 4H: „+N min" se počítá od teď – budoucí připomínku by odložení přiblížilo → jen Hotovo
  check("dnes akce: nadcházející připomínka jen Hotovo", (await rowOf(page, "reminder:1").getByRole("button").count()) === 1 && (await rowOf(page, "reminder:1").getByRole("button", { name: /^Odložit/ }).count()) === 0);
  check("dnes akce: opakovaná / hotová / Potom bez akcí", (await rowOf(page, "reminder:4").getByRole("button").count()) === 0 && (await page.locator('[data-section="upcoming"] button').count()) === 0);
  check("dnes akce: úkol jen Hotovo", (await rowOf(page, "assignment:1").getByRole("button").count()) === 1);
  check("dnes akce: zkouška = odkaz Zapsat výsledek", (await rowOf(page, "exam:3").getByRole("link", { name: "Zapsat výsledek zkoušky: test" }).getAttribute("href")) === "/school?exam=3");
  await page.screenshot({ path: `${OUT}today-actions.png`, fullPage: true });

  // Hotovo připomínky → jedno obnovení, řádek do Hotovo, fokus na další akční řádek
  const before = gets.n;
  await r7.getByRole("button", { name: "Dokončit připomínku: Vyndat prádlo" }).click();
  await page.getByText("Připomínka „Vyndat prádlo“ je hotová.").waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  check("dnes akce: hotovo ohlášeno (role=status)", (await page.locator('[data-today-notice][role="status"]').innerText()).includes("je hotová"));
  check("dnes akce: jedno obnovení /today", gets.n - before === 1, String(gets.n - before));
  check("dnes akce: připomínka v Hotovo", (await rowOf(page, "reminder:7").getAttribute("data-status")) === "done" && (await page.locator('[data-section="timeline"] summary').innerText()).includes("2 položky"));
  check("dnes akce: fokus na další akční řádek", await eventually(async () => (await focusedLabel(page)) === "Dokončit připomínku: Fyzioterapie", 5000), await focusedLabel(page));
  check("dnes akce: volání se zdrojem Dnes", JSON.stringify(await todayCalls()) === JSON.stringify(["done:reminder:7"]));
  await page.screenshot({ path: `${OUT}today-action-success.png` });

  // Odložit: volby ze serveru, Esc zavře a vrátí fokus
  await todayMock("/__mock/today/reset");
  await page.getByRole("button", { name: "Obnovit", exact: true }).click();
  await page.waitForTimeout(500);
  const toggle = rowOf(page, "reminder:7").getByRole("button", { name: "Odložit připomínku: Vyndat prádlo" });
  await toggle.click();
  const group = page.getByRole("group", { name: "Odložit „Vyndat prádlo“ – na kdy?" });
  check("dnes odložit: nabídka s pevnými volbami", JSON.stringify(await group.getByRole("button").allInnerTexts()) === JSON.stringify(["+15 min", "+1 h", "+3 h", "Zítra 8:00", "Zrušit"]) && (await toggle.getAttribute("aria-expanded")) === "true");
  check("dnes odložit: fokus na první volbu", await eventually(async () => (await focusedLabel(page)) === "+15 min: Vyndat prádlo"), await focusedLabel(page));
  await page.screenshot({ path: `${OUT}today-snooze.png` });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  check("dnes odložit: Esc zavře a vrátí fokus", await eventually(async () => (await group.count()) === 0 && (await focusedLabel(page)) === "Odložit připomínku: Vyndat prádlo"), await focusedLabel(page));
  check("dnes odložit: Esc nespustí globální zkratky", (await page.getByRole("dialog").count()) === 0);
  await toggle.click();
  await group.getByRole("button", { name: "Zítra 8:00: Vyndat prádlo" }).click();
  await page.getByText(/^Odloženo: Vyndat prádlo/).waitFor({ timeout: 5000 }).catch(() => undefined);
  check("dnes odložit: zítra 8:00 (pražské datum ze serveru)", (await todayCalls()).includes("snooze:reminder:7:2026-10-12T08:00"));
  check("dnes odložit: obnoveno", (await page.locator('[data-today-notice]').innerText()).includes("Odloženo: Vyndat prádlo (Zítra 8:00)"));

  // úkol: prepare + confirm, zmizí z Pozornosti, Vrátit = existující undo
  await todayMock("/__mock/today/reset");
  await page.getByRole("button", { name: "Obnovit", exact: true }).click();
  await page.waitForTimeout(500);
  await rowOf(page, "assignment:1").getByRole("button", { name: "Dokončit úkol: Sada" }).click();
  await page.getByText("Úkol „Sada“ je hotový.").waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  check("dnes úkol: prepare + confirm", JSON.stringify(await todayCalls()) === JSON.stringify(["prepare:assignment:1", "confirm:today-1"]));
  check("dnes úkol: zmizí z Pozornosti", await eventually(async () => (await page.locator('[data-section="attention"] [data-item="assignment:1"]').count()) === 0, 5000));
  const undo = page.locator("[data-today-notice]").getByRole("button", { name: "Vrátit" });
  check("dnes úkol: nabídne Vrátit (existující undo)", (await undo.count()) === 1);
  await undo.click();
  await page.getByText(/^Vráceno/).waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  check("dnes úkol: vrácení přes /actions/undo + confirm", await eventually(async () => JSON.stringify((await todayCalls()).slice(2)) === JSON.stringify(["undo:today-1", "confirm:today-undo-today-1"]) && (await page.locator('[data-section="attention"] [data-item="assignment:1"]').count()) === 1, 5000));

  // selhání: řádek zůstane, Zkusit znovu potvrdí TUTÉŽ pending akci
  await todayMock("/__mock/today/reset");
  await page.getByRole("button", { name: "Obnovit", exact: true }).click();
  await page.waitForTimeout(500);
  await todayMock("/__mock/today/fail?mode=confirm_error");
  await rowOf(page, "assignment:1").getByRole("button", { name: "Dokončit úkol: Sada" }).click();
  const alert = rowOf(page, "assignment:1").getByRole("alert");
  await alert.waitFor({ timeout: 5000 }).catch(() => undefined);
  check("dnes chyba: řádek zůstane s hláškou", (await alert.innerText()).includes("Akci se nepodařilo provést"));
  check("dnes chyba: zbytek stránky běží", (await page.locator('[data-section="timeline"] [data-item]').count()) >= 5);
  await page.screenshot({ path: `${OUT}today-action-error.png` });
  await alert.getByRole("button", { name: "Zkusit znovu" }).click();
  await page.getByText("Úkol „Sada“ je hotový.").waitFor({ timeout: 5000 }).catch(() => undefined);
  check("dnes chyba: opakování bez druhé pending akce", JSON.stringify(await todayCalls()) === JSON.stringify(["prepare:assignment:1", "confirm:today-1", "confirm:today-1"]));

  // zastaralé: už hotová jinde → hláška + obnovený stav, žádné opakování
  await todayMock("/__mock/today/reset");
  await page.getByRole("button", { name: "Obnovit", exact: true }).click();
  await page.waitForTimeout(500);
  await todayMock("/__mock/today/fail?mode=stale");
  await rowOf(page, "reminder:7").getByRole("button", { name: "Dokončit připomínku: Vyndat prádlo" }).click();
  await page.getByText(/už je hotová nebo zrušená/).waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  check("dnes zastaralé: hláška a obnovený stav", (await page.locator("[data-today-notice]").innerText()).includes("Stav jsem obnovil") && (await rowOf(page, "reminder:7").getAttribute("data-status")) === "done" && (await rowOf(page, "reminder:7").getByRole("alert").count()) === 0);

  // obecná chyba připomínky → Zkusit znovu
  await todayMock("/__mock/today/reset");
  await page.getByRole("button", { name: "Obnovit", exact: true }).click();
  await page.waitForTimeout(500);
  await todayMock("/__mock/today/fail?mode=error");
  await rowOf(page, "reminder:1").getByRole("button", { name: "Dokončit připomínku: Fyzioterapie" }).click();
  await rowOf(page, "reminder:1").getByRole("alert").waitFor({ timeout: 5000 }).catch(() => undefined);
  await rowOf(page, "reminder:1").getByRole("button", { name: "Zkusit znovu" }).click();
  await page.getByText("Připomínka „Fyzioterapie“ je hotová.").waitFor({ timeout: 5000 }).catch(() => undefined);
  check("dnes chyba připomínky: opakování projde", (await todayCalls()).filter((c) => c === "done:reminder:1").length === 2);

  // regrese: odkaz řádku, vyhledávání, Rychlé přidání
  await page.keyboard.press("Control+k");
  check("dnes akce: Ctrl+K dál funguje", (await page.getByRole("dialog", { name: "Hledat v Standa Hubu" }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Přidat" }).click();
  check("dnes akce: Rychlé přidání dál funguje", (await page.getByRole("dialog", { name: "Rychlé přidání" }).count()) === 1);
  await page.keyboard.press("Escape");
  await rowOf(page, "exam:3").getByRole("link", { name: "Zapsat výsledek zkoušky: test" }).click();
  await page.waitForURL("**/school?exam=3", { timeout: 5000 }).catch(() => undefined);
  check("dnes akce: Zapsat výsledek vede do Školy", /\/school\?exam=3$/.test(page.url()), page.url());
  check("dnes akce: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// klávesnice: Hotovo a Odložit bez myši
{
  await todayMock("/__mock/today/reset");
  const { ctx, page, errors } = await open("/today");
  const tabTo = async (name, max = 80) => {
    for (let i = 0; i < max; i++) {
      if ((await focusedLabel(page)) === name) return true;
      await page.keyboard.press("Tab");
    }
    return false;
  };
  check("klávesnice dnes: Tab na Hotovo připomínky", await tabTo("Dokončit připomínku: Vyndat prádlo"));
  await page.keyboard.press("Enter");
  await page.getByText("Připomínka „Vyndat prádlo“ je hotová.").waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  // fokus se přesune až po obnovení /today (useTodayActions.finish) – čekat na něj, ne pevně (MRK-115)
  check("klávesnice dnes: Enter dokončí, fokus dál", await eventually(async () => (await focusedLabel(page)) === "Dokončit připomínku: Fyzioterapie", 5000), await focusedLabel(page));
  // Odložit jen u připomínky, která už zazněla (nadcházející „Fyzioterapie" ho nenabízí)
  await todayMock("/__mock/today/reset");
  await page.reload();
  await page.getByRole("button", { name: "Dokončit připomínku: Vyndat prádlo" }).waitFor({ timeout: 5000 }).catch(() => undefined);
  await tabTo("Dokončit připomínku: Vyndat prádlo");
  await page.keyboard.press("Tab");
  check("klávesnice dnes: Tab na Odložit", (await focusedLabel(page)) === "Odložit připomínku: Vyndat prádlo");
  await page.keyboard.press("Enter");
  await eventually(async () => (await focusedLabel(page)) === "+15 min: Vyndat prádlo");
  await page.keyboard.press("Tab");
  check("klávesnice dnes: Tab na volbu +1 h", (await focusedLabel(page)) === "+1 h: Vyndat prádlo");
  await page.keyboard.press("Enter");
  await page.getByText(/^Odloženo: Vyndat prádlo \(\+1 h\)/).waitFor({ timeout: 5000 }).catch(() => undefined);
  check("klávesnice dnes: odloženo o hodinu", (await todayCalls()).includes("snooze:reminder:7:+60"));
  check("klávesnice dnes: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// mobil 390 px: akce ≥ 44 px, odložení se vejde, žádné přetečení
{
  await todayMock("/__mock/today/reset");
  const { ctx, page, errors } = await open("/today", { width: 390, height: 844 });
  const row = rowOf(page, "reminder:7");
  const done = await row.getByRole("button", { name: "Dokončit připomínku: Vyndat prádlo" }).boundingBox();
  check("dnes mobil: Hotovo ≥ 44 px", Boolean(done && done.height >= 44), JSON.stringify(done));
  await row.getByRole("button", { name: "Odložit připomínku: Vyndat prádlo" }).tap();
  const opts = await row.getByRole("group").getByRole("button").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.height)]; }));
  check("dnes mobil: volby odložení se vejdou a jsou ≥ 44 px", opts.every(([l, r, h]) => l >= 0 && r <= 390 && h >= 44), JSON.stringify(opts));
  check("dnes mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const title = await row.getByText(/Vyndat prádlo$/).first().boundingBox();
  const rowBox = await row.boundingBox();
  check("dnes mobil: název nahoře v řádku", Boolean(title && rowBox && title.y - rowBox.y < 80), JSON.stringify({ t: title?.y, r: rowBox?.y }));
  await row.screenshot({ path: `${OUT}today-mobile-actions.png` });
  await row.getByRole("button", { name: "+15 min: Vyndat prádlo" }).tap();
  await page.getByText(/^Odloženo: Vyndat prádlo/).waitFor({ timeout: 5000 }).catch(() => undefined);
  check("dnes mobil: odložení ťuknutím", (await todayCalls()).includes("snooze:reminder:7:+15"));
  check("dnes mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await todayMock("/__mock/today/reset");
}

// 21) Game Enrichment A – herní obrázky. Skutečné assety se necommitují (public/game-assets je gitignore), proto
// test podstrčí manifest (fixtures/game-assets-manifest.json) a neutrální testovací PNG/SVG (NE herní grafika) přes page.route.
const wotReset = () => fetch(`${MOCK}/__mock/wot/reset`, { method: "POST" });
await wotReset();
// Manifest ve tvaru výstupu skriptu (verze 2) se skutečnými metadaty z Tankopedie – sdílený s unit testy.
// Žádný registr tanků: názvy grindů se k vozidlům přiřadí za běhu. Object 279 early (#46849) nemá soubor → chyba načtení.
const TEST_MANIFEST = JSON.parse(readFileSync(new URL("./fixtures/game-assets-manifest.json", import.meta.url), "utf8"));
const MISSING_TANK_FILE = "/game-assets/wot/tanks/46849.png";
const STUB_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 14"><rect width="18" height="14" rx="3" fill="#8b96a8"/></svg>';
async function withGameAssets(p, manifest = TEST_MANIFEST, requests = null) {
  await p.route("**/game-assets/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    requests?.push(path);
    if (path === "/game-assets/manifest.json") {
      return manifest ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(manifest) }) : route.fulfill({ status: 404, body: "" });
    }
    if (path.startsWith("/game-assets/wot/tanks/") && path !== MISSING_TANK_FILE) {
      return route.fulfill({ status: 200, contentType: "image/png", body: stubPng(160, 100, [62, 74, 70]) });
    }
    if (path.startsWith("/game-assets/wot/resources/")) return route.fulfill({ status: 200, contentType: "image/svg+xml", body: STUB_SVG });
    if (path === "/game-assets/mff/characters/luna_snow.png") return route.fulfill({ status: 200, contentType: "image/png", body: stubPng(96, 96, [70, 86, 110]) });
    return route.fulfill({ status: 404, body: "" });
  });
}
/** Podstrčí jiné názvy grindů / postav (jen v prohlížeči) – ověří párování bez úpravy kódu i fixtures. */
const withApiList = (p, path, items) =>
  p.route(`http://127.0.0.1:8000${path}`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(items) }));
const imageState = (page, sel) =>
  page.locator(sel).evaluateAll((els) =>
    els.map((el) => {
      const img = el.querySelector("img");
      const r = el.getBoundingClientRect();
      return {
        state: el.getAttribute("data-state"),
        alt: img?.getAttribute("alt") ?? el.getAttribute("aria-label"),
        src: img?.getAttribute("src")?.split("/game-assets/")[1] ?? null,
        loaded: img ? img.complete && img.naturalWidth > 0 : null,
        lazy: img ? img.loading === "lazy" : null,
        text: el.textContent,
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    }),
  );
const byAlt = (list, alt) => list.find((x) => x.alt === alt);
{
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p) });
  await page.waitForTimeout(800);
  const row = (tank) => page.locator(`[data-search-target]`).filter({ hasText: tank }).locator('[data-game-image="tank"]');
  const tanks = await imageState(page, '[data-search-target] [data-game-image="tank"]');
  const kranvagn = byAlt(tanks, "Tank Kranvagn");
  check("wot obrázky: tank z manifestu Tankopedie se načte (alt = název)", kranvagn?.state === "image" && kranvagn.loaded === true && kranvagn.src === "wot/tanks/2433.png", JSON.stringify(kranvagn));
  const tvp = byAlt(tanks, "Tank TVP T 50/51");
  check("wot obrázky: tank bez ručního registru se spáruje sám", tvp?.state === "image" && tvp.src === "wot/tanks/2417.png", JSON.stringify(tvp));
  await page.waitForTimeout(300);
  const obj = byAlt(await imageState(page, '[data-game-image="tank"]'), "Tank Object 279 (e)");
  check("wot obrázky: chyba načtení → monogram, žádný rozbitý obrázek", obj?.state === "fallback" && obj.text === "O279", JSON.stringify(obj));
  const sizes = await imageState(page, '[data-search-target] [data-game-image="tank"]');
  check("wot obrázky: pevný rámeček 64 × 40 (žádný posun)", sizes.length >= 3 && sizes.every((x) => x.w === 64 && x.h === 40), JSON.stringify(sizes.map((x) => [x.w, x.h])));
  check("wot obrázky: aktivní grind má tank", (await row("Kranvagn").count()) === 1);
  // Game Enrichment B: splněné grindy jsou v historii (malá miniatura), milníky mají tank taky
  const done = await imageState(page, '[data-section="wot-completed"] [data-game-image="tank"]');
  check("wot obrázky: splněný grind v historii má tank (mimo manifest = monogram)", byAlt(done, "Tank T-100 LT")?.state === "image" && byAlt(done, "Tank Progetto 65")?.state === "fallback" && done.length === 2, JSON.stringify(done.map((x) => [x.alt, x.state])));
  // MRK-152: milníky jsou na vlastní stránce
  await page.goto(BASE + "/wot/milestones", { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  const ms = await imageState(page, '[aria-label="Milníky"] [data-game-image="tank"]');
  check("wot obrázky: milník (Mko) má tank z manifestu", ms.length === 4 && byAlt(ms, "Tank Kranvagn")?.state === "image" && ms.every((x) => x.state === "image" || x.state === "fallback"), JSON.stringify(ms.map((x) => [x.alt, x.state])));
  await page.goto(BASE + "/wot", { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
  const res = await imageState(page, '#resources [data-game-image="resource"]');
  check("wot měny: oficiální ikona u všech čtyř měn", res.length === 4 && res.every((x) => x.state === "image" && x.loaded === true), JSON.stringify(res.map((x) => [x.state, x.src])));
  check("wot měny: Credits / Gold / Bonds / Free XP ze správného souboru", JSON.stringify(res.map((x) => x.src).sort()) === JSON.stringify(["wot/resources/bonds.svg", "wot/resources/credits.svg", "wot/resources/free_xp.svg", "wot/resources/gold.svg"]), JSON.stringify(res.map((x) => x.src)));
  check("wot měny: ikony dekorativní (prázdný alt)", res.every((x) => x.alt === ""));
  check("wot měny: malé ikony 24 px", res.every((x) => x.w === 24 && x.h === 24), JSON.stringify(res.map((x) => [x.w, x.h])));
  const resText = await page.locator("#resources").innerText();
  check("wot měny: textové popisky a částky zůstávají", ["CREDITS", "GOLD", "BONDS", "FREE XP"].every((l) => resText.toUpperCase().includes(l)) && /8\s?450\s?000/.test(resText), resText.replace(/\s+/g, " ").slice(0, 120));
  await page.screenshot({ path: `${OUT}wot-assets.png`, fullPage: true });
  await page.locator("#resources").screenshot({ path: `${OUT}wot-resources.png` });
  check("wot obrázky: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // skutečné grindy uživatele + tank, který v kódu nikde není → jen manifest; neznámý název → monogram
  const grind = (id, tank) => ({ id, tank, xp_remaining: 100000, priority: "high", status: "active" });
  const requests = [];
  const { ctx, page, errors } = await open("/wot", {
    setup: async (p) => {
      await withGameAssets(p, TEST_MANIFEST, requests);
      await withApiList(p, "/wot/grinds", [grind(1, "VZ.55"), grind(2, "T34/100"), grind(3, "Hirschkäfer"), grind(4, "CAV 71"), grind(5, "Leopard 1"), grind(6, "Neexistující tank")]);
    },
  });
  await page.waitForTimeout(900);
  const tanks = await imageState(page, '[data-game-image="tank"]');
  const expected = { "VZ.55": "2929", "T34/100": "1649", "Hirschkäfer": "40977", "CAV 71": "6817" };
  for (const [name, id] of Object.entries(expected)) {
    const t = byAlt(tanks, `Tank ${name}`);
    check(`wot reálný grind: ${name} → obrázek z Tankopedie`, t?.state === "image" && t.loaded === true && t.src === `wot/tanks/${id}.png`, JSON.stringify(t));
  }
  const future = byAlt(tanks, "Tank Leopard 1");
  check("wot budoucí tank: spáruje se z manifestu bez úpravy kódu", future?.state === "image" && future.loaded === true && future.src === "wot/tanks/14609.png", JSON.stringify(future));
  const unknown = byAlt(tanks, "Tank Neexistující tank");
  check("wot neznámý tank: monogram s popiskem", unknown?.state === "fallback" && unknown.text === "NT", JSON.stringify(unknown));
  check("wot obrázky: líné načítání", tanks.filter((x) => x.state === "image").every((x) => x.lazy === true));
  // grindy + historie + Mka: stahují se jen soubory tanků, které jsou na stránce vidět
  const tankFiles = [...new Set(requests.filter((r) => r.startsWith("/game-assets/wot/tanks/")))];
  const shown = new Set((await imageState(page, '[data-game-image="tank"] img')).length ? (await page.locator('[data-game-image="tank"] img').evaluateAll((els) => els.map((i) => new URL(i.src).pathname))) : []);
  const manifestLoads = requests.filter((r) => r.endsWith("manifest.json")).length;
  check("wot obrázky: prohlížeč stáhne jen zobrazené tanky (ne celou cache)", tankFiles.length > 0 && tankFiles.length <= 10 && tankFiles.every((f) => shown.has(f) || f === MISSING_TANK_FILE) && manifestLoads === 1, JSON.stringify({ tankFiles: tankFiles.length, manifestLoads }));
  await page.screenshot({ path: `${OUT}wot-assets-real-grinds.png`, fullPage: true });
  check("wot reálné grindy: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p, null) });
  await page.waitForTimeout(600);
  const all = await imageState(page, "[data-game-image]");
  check("wot bez assetů: všude monogram, žádný <img>", all.length >= 8 && all.every((x) => x.state === "fallback") && (await page.locator("[data-game-image] img").count()) === 0, JSON.stringify(all.map((x) => x.state)));
  await page.screenshot({ path: `${OUT}wot-assets-fallback.png`, fullPage: true });
  check("wot bez assetů: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // skutečný záznam se jmenuje „Luna" → alias na Luna Snow
  const chars = JSON.parse(readFileSync(new URL("./fixtures/mff-characters.json", import.meta.url), "utf8")).map((c) => (c.name === "Luna Snow" ? { ...c, name: "Luna" } : c));
  const { ctx, page, errors } = await open("/mff", {
    setup: async (p) => {
      await withGameAssets(p);
      await withApiList(p, "/mff/characters", chars);
    },
  });
  await page.waitForTimeout(800);
  const portraits = await imageState(page, '[data-game-image="character"]');
  const luna = byAlt(portraits, "Portrét: Luna");
  check("mff portréty: Luna → portrét Luna Snow", luna?.state === "image" && luna.loaded === true && luna.src === "mff/characters/luna_snow.png" && luna.w === 56 && luna.h === 56, JSON.stringify(luna));
  const thor = byAlt(portraits, "Portrét: Thor");
  check("mff portréty: bez assetu → monogram s popiskem", thor?.state === "fallback" && thor.text === "TH", JSON.stringify(thor));
  check("mff portréty: na každé kartě", portraits.length === (await page.locator('[aria-label="Sledované postavy"] > li').count()));
  check("mff portréty: jméno zůstává nadpisem", (await page.getByRole("heading", { level: 3, name: "Luna" }).count()) === 1);
  await page.screenshot({ path: `${OUT}mff-assets.png`, fullPage: true });
  check("mff portréty: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
for (const path of ["/wot", "/mff"]) {
  const { ctx, page, errors } = await open(path, { width: 390, height: 844, setup: (p) => withGameAssets(p) });
  await page.waitForTimeout(700);
  check(`${path} obrázky mobil: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const imgs = await imageState(page, path === "/wot" ? '[data-search-target] [data-game-image="tank"]' : '[data-game-image="character"]');
  check(`${path} obrázky mobil: menší miniatury zůstávají`, imgs.length >= 3 && imgs.every((x) => x.h === 40), JSON.stringify(imgs.map((x) => [x.w, x.h])));
  const titleSel = path === "/wot" ? "[data-search-target] div.break-words.font-medium" : '[aria-label="Sledované postavy"] h3';
  const widths = await page.locator(titleSel).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  check(`${path} obrázky mobil: názvy mají místo (≥ 180 px)`, widths.length >= 3 && widths.every((w) => w >= 180), JSON.stringify(widths));
  if (path === "/wot") {
    const res = await imageState(page, '#resources [data-game-image="resource"]');
    check("/wot měny mobil: ikony zůstávají malé", res.length === 4 && res.every((x) => x.state === "image" && x.w === 24 && x.h === 24), JSON.stringify(res.map((x) => [x.state, x.w])));
  }
  await page.screenshot({ path: `${OUT}${path.slice(1)}-assets-mobile.png`, fullPage: true });
  check(`${path} obrázky mobil: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 22) Game Enrichment B – splnění grindu, historie, Mka a galerie screenshotů (stavový mock, screenshoty = neutrální PNG).
const activeRow = (page, tank) => page.locator('[aria-label="Aktivní grindy"] > *').filter({ hasText: tank });
const historyIds = (page) => page.locator('[data-section="wot-completed"] [data-completion]').evaluateAll((els) => els.map((e) => e.getAttribute("data-completion")));
const milestoneIds = (page) => page.locator('[aria-label="Milníky"] > li').evaluateAll((els) => els.map((e) => e.getAttribute("data-milestone")));
const milestoneCard = (page, id) => page.locator(`[aria-label="Milníky"] > li[data-milestone="${id}"]`);
{
  await wotReset();
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p) });
  await page.waitForTimeout(600);
  // MRK-152: pořadí přehledu: zdroje → Mka → aktivní grindy → splněné; milníky a tabulka M-ek jsou na podstránkách
  const order = await page.evaluate(() =>
    ["#resources", '[data-section="wot-mastery"]', '[aria-label="Aktivní grindy"]', '[data-section="wot-completed"]'].map((sel) => document.querySelector(sel)?.getBoundingClientRect().top ?? -1),
  );
  check("wot B: pořadí zdroje → Mka → aktivní → splněné", order.every((y, i) => y >= 0 && (i === 0 || y > order[i - 1])), JSON.stringify(order.map(Math.round)));
  check("wot přehled: milníky a tabulka M-ek nejsou na přehledu", (await page.locator('[aria-label="Milníky"]').count()) === 0 && (await page.locator("[data-wot-mastery]").count()) === 0);
  const links = page.locator("[data-wot-mastery-links]");
  check("wot přehled: odkazy z M-ek", (await links.getByRole("link", { name: "M-ka všech tanků" }).getAttribute("href")) === "/wot/mastery"
    && (await links.getByRole("link", { name: "M-ka a nejlepší bitvy" }).getAttribute("href")) === "/wot/milestones"
    && (await links.getByRole("button", { name: "Přidat Mko" }).count()) === 1 && (await links.getByRole("button", { name: "Přidat replay" }).count()) === 1);
  check("wot B: aktivní seznam bez splněných grindů", (await activeRow(page, "Kranvagn").count()) === 1 && (await activeRow(page, "T-100 LT").count()) === 0 && (await activeRow(page, "Progetto 65").count()) === 0);
  check("wot B: průběh grindu z výchozího XP", (await activeRow(page, "Kranvagn").innerText()).includes("75 %") && (await page.getByRole("progressbar", { name: /Kranvagn: 75 %/ }).count()) === 1);
  check("wot B: grind bez výchozího XP nemá vymyšlený průběh", (await activeRow(page, "TVP T 50/51").getByRole("progressbar").count()) === 0);
  check("wot B: historie – Progetto 65 + starší T-100 LT", JSON.stringify(await historyIds(page)) === JSON.stringify(["completion:1", "grind:3"]));
  const histText = await page.locator('[data-section="wot-completed"]').innerText();
  check("wot B: historie – datum, doba a XP", /58 dn/.test(histText) && /165\s?000/.test(histText) && /datum neznámé/.test(histText), histText.replace(/\s+/g, " ").slice(0, 160));

  // Regrese B (lokální ověření): nový grind nejde založit jako „Dokončeno"; Splněno je obrys, ne plná zelená
  await page.getByRole("button", { name: "Přidat grind" }).click();
  const statusOptions = await page.getByLabel("Stav").locator("option").evaluateAll((els) => els.map((o) => o.value));
  check("wot B: nový grind nenabízí stav Dokončeno", JSON.stringify(statusOptions) === JSON.stringify(["active", "paused"]), JSON.stringify(statusOptions));
  await page.getByRole("button", { name: "Zrušit" }).first().click();
  const fills = await page.evaluate(() => {
    const bg = (el) => (el ? getComputedStyle(el).backgroundColor : "");
    const done = document.querySelector('[aria-label^="Splněno: "]');
    const add = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Přidat grind");
    return { done: bg(done), add: bg(add) };
  });
  const alpha = (c) => (/rgba?\(([^)]+)\)/.exec(c)?.[1].split(",")[3] ?? "1").trim();
  check("wot B: Splněno tišší než Přidat grind (bez plné výplně)", Number(alpha(fills.done)) < 0.2 && Number(alpha(fills.add)) > 0.9, JSON.stringify(fills));
  const headerText = () => page.locator("p, div").filter({ hasText: /^\d+ aktivn\S* · zbývá / }).last().innerText();
  const parseHeader = (t) => { const m = /^(\d+) aktivn\S* · zbývá ([\d\s ]+) XP/.exec(t.trim()); return m ? { n: Number(m[1]), xp: Number(m[2].replace(/\D/g, "")) } : null; };
  const headerBefore = parseHeader(await headerText());
  const kranvagnXp = Number(((await activeRow(page, "Kranvagn").innerText()).match(/Zbývá ([\d\s ]+) XP/)?.[1] ?? "").replace(/\D/g, ""));

  // Splněno → potvrzení → GRIND COMPLETE → historie
  await activeRow(page, "Kranvagn").getByRole("button", { name: "Splněno: Kranvagn" }).click();
  const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog")).filter({ hasText: "Označit Kranvagn jako splněný?" });
  check("wot B: Splněno chce lehké potvrzení", (await confirm.count()) === 1);
  check("wot B: XP samo nic nesplní (bez potvrzení beze změny)", JSON.stringify(await historyIds(page)) === JSON.stringify(["completion:1", "grind:3"]));
  await confirm.getByRole("button", { name: "Splněno", exact: true }).click();
  const badge = page.getByTestId("grind-complete");
  await badge.waitFor({ timeout: 3000 }).catch(() => undefined);
  const celebrating = activeRow(page, "Kranvagn");
  const anim = await celebrating.evaluate((el) => {
    const state = el.querySelector('[data-complete="true"].motion-completion');
    return state ? getComputedStyle(state, "::after").animationName : "none";
  }).catch(() => "none");
  check("wot B: GRIND COMPLETE se zobrazí na řádku", (await badge.count()) === 1 && /grind complete/i.test(await badge.innerText()), String(await badge.count()));
  check("wot B: oslava používá sdílený CompletionState", anim === "motion-glow-once", anim);
  check("wot B: při oslavě 100 % a bez akcí", (await celebrating.innerText()).includes("100 %") && (await celebrating.getByRole("button").count()) === 0);
  check("wot B: oznámení pro čtečky (role=status)", (await page.getByTestId("grind-complete-notice").getAttribute("role")) === "status");
  const headerDuring = parseHeader(await headerText());
  check("wot B: hlavička během oslavy už bez splněného grindu", Boolean(headerBefore && headerDuring && headerDuring.n === headerBefore.n - 1 && headerDuring.xp === headerBefore.xp - kranvagnXp), JSON.stringify({ headerBefore, headerDuring, kranvagnXp }));
  await page.screenshot({ path: `${OUT}wot-grind-complete.png` });
  // navigace není blokovaná: odkaz v menu je dál klikatelný (jen ověříme, že nic nepřekrývá stránku)
  check("wot B: oslava nic nepřekrývá", (await page.locator('[role="dialog"], [role="alertdialog"]').count()) === 0);
  await page.waitForTimeout(1700);
  check("wot B: po oslavě grind opustí aktivní seznam", (await activeRow(page, "Kranvagn").count()) === 0 && (await badge.count()) === 0);
  check("wot B: hlavička po obnovení sedí se stavem během oslavy", JSON.stringify(parseHeader(await headerText())) === JSON.stringify(headerDuring), await headerText());
  const hist = await historyIds(page);
  check("wot B: splnění je nahoře v historii (stabilní id)", hist.length === 3 && /^completion:\d+$/.test(hist[0]) && hist[0] !== "completion:1", hist.join(","));
  check("wot B: nové splnění zvýrazněné v historii", (await page.locator(`[data-completion="${hist[0]}"]`).innerText()).includes("Kranvagn"));

  // MRK-152: milníky jsou na /wot/milestones
  await page.goto(BASE + "/wot/milestones", { waitUntil: "networkidle" });
  await page.locator('[aria-label="Milníky"] > li').first().waitFor({ timeout: 5000 }).catch(() => undefined);
  // Mka: oblíbené první, pak podle data; značka Legendární; bez screenshotů žádná galerie
  check("wot B: Mka – oblíbené první, pak nejnovější", JSON.stringify(await milestoneIds(page)) === JSON.stringify(["2", "1", "3", "4"]), (await milestoneIds(page)).join(","));
  check("wot B: oblíbené = viditelná značka", (await milestoneCard(page, "2").getByTestId("favorite-marker").count()) === 1 && (await page.getByTestId("favorite-marker").count()) === 1);
  const p65 = await milestoneCard(page, "1").innerText();
  check("wot B: Progetto 65 – statistiky Mka", /5\s?205/.test(p65) && /1\s?754/.test(p65) && /1\s?208/.test(p65) && /Útesy/.test(p65) && /Mistr/.test(p65), p65.replace(/\s+/g, " ").slice(0, 200));
  check("wot B: milník bez screenshotů = bez galerie", (await milestoneCard(page, "3").locator("[data-shot]").count()) === 0);
  const thumbs = milestoneCard(page, "1").locator("[data-shot]");
  check("wot B: galerie – 3 náhledy", (await thumbs.count()) === 3);
  await page.waitForTimeout(400);
  const thumbImgs = await thumbs.locator("img").evaluateAll((els) => els.map((i) => ({ ok: i.complete && i.naturalWidth > 0, lazy: i.loading === "lazy", fit: getComputedStyle(i).objectFit })));
  check("wot B: náhledy se načtou líně, ořez 16:9", thumbImgs.length === 3 && thumbImgs.every((x) => x.ok && x.lazy && x.fit === "cover"), JSON.stringify(thumbImgs));
  const ratio = await thumbs.first().evaluate((el) => el.getBoundingClientRect().width / el.getBoundingClientRect().height);
  check("wot B: náhled má poměr 16:9", Math.abs(ratio - 16 / 9) < 0.05, ratio.toFixed(3));
  await page.waitForTimeout(300);
  check("wot B: chybějící soubor → náhradní stav, ne rozbitý obrázek", (await milestoneCard(page, "4").locator('[data-shot-state="missing"]').count()) === 1 && (await milestoneCard(page, "4").locator("img").count()) === 1);

  // zvětšení: dialog, fokus na Zavřít, šipky, Esc vrátí fokus
  await thumbs.first().click();
  const box = page.getByTestId("shot-lightbox");
  await box.waitFor({ timeout: 2000 }).catch(() => undefined);
  check("wot B: klik na náhled otevře zvětšení", (await box.count()) === 1 && (await box.getAttribute("role")) === "dialog");
  check("wot B: zvětšení – fokus na Zavřít", await eventually(async () => (await focusedLabel(page)) === "Zavřít náhled"), await focusedLabel(page));
  const big = await box.locator("img").evaluate((i) => ({ fit: getComputedStyle(i).objectFit, ok: i.complete && i.naturalWidth > 0 })).catch(() => null);
  check("wot B: zvětšení zachová poměr stran (object-contain)", big?.fit === "contain", JSON.stringify(big));
  check("wot B: zvětšení – popisek a pozice", /Výsledková tabulka/.test(await box.innerText()) && /1 \/ 3/.test(await box.innerText()));
  await page.keyboard.press("ArrowRight");
  check("wot B: šipka → další screenshot", /2 \/ 3/.test(await box.innerText()) && /Mistr!/.test(await box.innerText()));
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  check("wot B: šipka ← dokola na poslední", /3 \/ 3/.test(await box.innerText()));
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${OUT}wot-lightbox.png` });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check("wot B: Esc zavře a vrátí fokus na náhled", (await box.count()) === 0 && /^Zvětšit: Screenshot 1 z 3/.test(await focusedLabel(page)), await focusedLabel(page));

  // oblíbení: přepínač s aria-pressed, změní pořadí
  const fav = milestoneCard(page, "3").getByRole("button", { name: "Označit jako legendární: Object 140" });
  check("wot B: oblíbení = přepínač (aria-pressed)", (await fav.getAttribute("aria-pressed")) === "false");
  await fav.click();
  await page.waitForTimeout(500);
  check("wot B: oblíbení přepne značku a pořadí", (await milestoneCard(page, "3").getByTestId("favorite-marker").count()) === 1 && (await milestoneIds(page)).slice(0, 2).sort().join(",") === "2,3", (await milestoneIds(page)).join(","));
  await milestoneCard(page, "3").getByRole("button", { name: "Zrušit legendární: Object 140", pressed: true }).click();
  await page.waitForTimeout(500);

  // nový milník: jen tank je povinný, obrázek tanku se doplní sám, screenshot nahraný po uložení
  await page.getByRole("button", { name: "Přidat Mko" }).click();
  const form = page.getByTestId("milestone-form");
  await form.waitFor({ timeout: 2000 }).catch(() => undefined);
  check("wot B: formulář milníku v panelu", (await form.count()) === 1 && (await page.getByRole("dialog", { name: "Nové Mko / milník" }).count()) === 1);
  await form.getByRole("button", { name: "Uložit milník" }).click();
  check("wot B: prázdný tank = chyba u pole", (await form.getByText(/tank/i).filter({ hasText: /Vyplň|Zadej|povinn/i }).count()) >= 1);
  await form.getByLabel("Tank *").fill("Kranvagn");
  await page.waitForTimeout(400);
  const preview = await imageState(page, '[data-testid="milestone-form"] [data-game-image="tank"]');
  check("wot B: tank ve formuláři hned s obrázkem (Game Enrichment A)", preview[0]?.state === "image" && preview[0]?.src === "wot/tanks/2433.png", JSON.stringify(preview));
  await form.getByLabel("Mapa").fill("Prochorovka");
  await form.getByLabel("Poškození").fill("6100");
  await form.getByLabel("Zničení").fill("4");
  const fileInput = form.locator('input[type="file"]');
  await fileInput.setInputFiles({ name: "poznamky.txt", mimeType: "text/plain", buffer: Buffer.from("ne") });
  check("wot B: nepodporovaný soubor odmítnut v prohlížeči", (await form.getByRole("alert").filter({ hasText: /PNG|JPEG|WebP/ }).count()) === 1);
  await fileInput.setInputFiles({ name: "kranvagn-mko.png", mimeType: "image/png", buffer: stubPng(320, 180, [60, 80, 90]) });
  check("wot B: obrázek čeká na nahrání s popiskem", (await form.getByLabel("Popisek: kranvagn-mko.png").count()) === 1);
  await form.getByLabel("Popisek: kranvagn-mko.png").fill("Konec bitvy");
  await form.getByRole("button", { name: "Uložit milník" }).click();
  await form.waitFor({ state: "detached", timeout: 4000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  const ids = await milestoneIds(page);
  const created = ids.find((id) => !["1", "2", "3", "4"].includes(id));
  check("wot B: nový milník v seznamu", ids.length === 5 && Boolean(created), ids.join(","));
  const newCard = milestoneCard(page, created);
  check("wot B: nový milník – screenshot nahraný", (await newCard.locator("[data-shot]").count()) === 1 && /Prochorovka/.test(await newCard.innerText()));
  await page.screenshot({ path: `${OUT}wot-milestones.png`, fullPage: true });

  // smazání: výslovné potvrzení
  await newCard.getByRole("button", { name: /Smazat/ }).click();
  const del = page.getByRole("alertdialog").or(page.getByRole("dialog")).filter({ hasText: "Smazat milník" });
  check("wot B: smazání milníku chce potvrzení", (await del.count()) === 1 && /screenshoty/.test(await del.innerText()));
  await del.getByRole("button", { name: "Smazat milník" }).click();
  await page.waitForTimeout(600);
  check("wot B: milník smazán", (await milestoneIds(page)).length === 4);
  check("wot B: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // omezený pohyb: žádná animace, grind rovnou v historii
  await wotReset();
  const { ctx, page, errors } = await open("/wot", { reducedMotion: "reduce", setup: (p) => withGameAssets(p) });
  await activeRow(page, "Object 279 (e)").getByRole("button", { name: /^Splněno/ }).click();
  await page.getByRole("button", { name: "Splněno", exact: true }).click();
  await page.waitForTimeout(700);
  check("wot B omezený pohyb: bez oslavné animace", (await page.getByTestId("grind-complete").count()) === 0);
  check("wot B omezený pohyb: grind hned v historii", (await activeRow(page, "Object 279 (e)").count()) === 0 && (await historyIds(page)).length === 3);
  check("wot B omezený pohyb: textové oznámení zůstává", (await page.getByTestId("grind-complete-notice").count()) === 1);
  const animations = await page.evaluate(() => [...document.querySelectorAll(".motion-completion, .motion-completion-label")].map((e) => getComputedStyle(e).animationName));
  check("wot B omezený pohyb: CSS animace vypnutá", animations.every((a) => a === "none"), animations.join(","));
  check("wot B omezený pohyb: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
for (const [width, label] of [[1366, "laptop"], [390, "mobile"]]) {
  await wotReset();
  const { ctx, page, errors } = await open("/wot/milestones", { width, height: width < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
  await page.waitForTimeout(600);
  check(`wot B @${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const cards = await page.locator('[aria-label="Milníky"] > li').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  check(`wot B @${label}: karty Mk se vejdou`, cards.length === 4 && cards.every((w) => w <= width - 24), JSON.stringify(cards));
  if (width < 500) {
    const t = milestoneCard(page, "1").locator("[data-shot]").first();
    const tb = await t.boundingBox();
    check("wot B mobil: náhled je dotykový cíl ≥ 44 px", Boolean(tb && tb.height >= 44), String(tb?.height));
    await t.tap();
    const box = page.getByTestId("shot-lightbox");
    await box.waitFor({ timeout: 2000 }).catch(() => undefined);
    const img = await box.locator("img").boundingBox();
    check("wot B mobil: zvětšení na šířku displeje", Boolean(img && img.width >= 340 && img.width <= 390), JSON.stringify(img));
    await page.waitForTimeout(350); // po náběhu dialogu
    await page.screenshot({ path: `${OUT}wot-lightbox-mobile.png` });
    await box.getByRole("button", { name: "Zavřít náhled" }).tap();
    await page.getByRole("button", { name: "Přidat Mko" }).tap();
    await page.waitForTimeout(400);
    check("wot B mobil: formulář milníku bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wot-milestone-form-mobile.png` });
  }
  await page.screenshot({ path: `${OUT}wot-b-${label}.png`, fullPage: true });
  check(`wot B @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
await wotReset();

// 23) Game Enrichment C – knihovna replayů (stavový mock, fixtures ze skutečného wot_replay_service; syntetické replaye).
const REPLAY_FILE = readFileSync(new URL("./fixtures/replay-upload.wotreplay", import.meta.url));
const replayIds = (page) => page.locator('[aria-label="Replaye"] > li').evaluateAll((els) => els.map((e) => e.getAttribute("data-search-target")));
const replayRow = (page, id) => page.locator(`[aria-label="Replaye"] > li[data-search-target="replay-${id}"]`);
const pickFilter = (page, label, value) => page.getByRole("search", { name: "Filtry replayů" }).getByLabel(label, { exact: true }).selectOption(value);
const settle = (page, ms = 500) => page.waitForTimeout(ms);
{
  await wotReset();
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p) });
  await page.locator("[data-wot-mastery-links]").getByRole("link", { name: "Knihovna replayů" }).click();
  await page.waitForURL("**/wot/replays", { timeout: 5000 }).catch(() => undefined);
  await settle(page, 800);
  check("replaye: /wot → knihovna", page.url().endsWith("/wot/replays") && (await page.getByRole("heading", { level: 1 }).innerText()) === "Knihovna replayů", page.url());
  check("replaye: nejnovější bitva první, bez data na konci", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-3", "replay-2", "replay-1", "replay-4", "replay-5"]), (await replayIds(page)).join(","));
  const tanks = await imageState(page, '[aria-label="Replaye"] [data-game-image="tank"]');
  check("replaye: tag z replaye → název a obrázek z manifestu (Leopard 1)", byAlt(tanks, "Tank Leopard 1")?.state === "image" && (await replayRow(page, 3).innerText()).includes("Leopard 1"), JSON.stringify(tanks.map((x) => [x.alt, x.state])));
  check("replaye: tank mimo manifest → monogram", byAlt(tanks, "Tank Progetto 65")?.state === "fallback" && byAlt(tanks, "Tank 20260930_novy_format.wotreplay")?.state === "fallback");
  check("replaye: stav parseru u částečného a nenačteného", (await replayRow(page, 4).locator('[data-parser-status="partial"]').count()) === 1 && (await replayRow(page, 5).locator('[data-parser-status="unsupported"]').innerText()).includes("Metadata nenačtena") && (await replayRow(page, 1).locator("[data-parser-status]").count()) === 0);
  check("replaye: oblíbený = značka ★ Oblíbený", (await replayRow(page, 1).getByTestId("replay-favorite").count()) === 1 && (await page.getByTestId("replay-favorite").count()) === 1);
  check("replaye: propojené Mko vidět v seznamu", (await replayRow(page, 1).getByTestId("replay-milestone-link").innerText()).includes("Progetto 65") && (await page.getByTestId("replay-milestone-link").count()) === 2);
  check("replaye: štítky jako čipy", JSON.stringify(await replayRow(page, 1).locator("[data-tag]").allInnerTexts()) === JSON.stringify(["Mko", "Carry", "Těsná bitva"]));

  // filtry
  await pickFilter(page, "Štítek", "mko");
  await settle(page);
  check("replaye filtr: štítek Mko", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-2", "replay-1"]));
  await page.getByRole("group", { name: "Oblíbené" }).getByRole("button", { name: "★ Jen oblíbené" }).click();
  await settle(page);
  check("replaye filtr: + jen oblíbené", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-1"]));
  check("replaye filtr: počet aktivních filtrů", (await page.getByRole("button", { name: "Zrušit filtry (2)" }).count()) === 1);
  await page.getByRole("button", { name: "Zrušit filtry (2)" }).click();
  await page.getByRole("searchbox", { name: "Hledat v replayích" }).fill("utesy");
  await settle(page, 700);
  check("replaye hledání: mapa bez diakritiky", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-1"]));
  await page.getByRole("searchbox", { name: "Hledat v replayích" }).fill("xyz-nic");
  await settle(page, 700);
  check("replaye hledání: nic nenalezeno = vlastní prázdný stav", (await page.getByTestId("replay-no-match").count()) === 1);
  await page.getByRole("searchbox", { name: "Hledat v replayích" }).fill("");
  const tankOptions = await page.getByRole("search", { name: "Filtry replayů" }).getByLabel("Tank", { exact: true }).locator("option").allInnerTexts();
  check("replaye filtr: tank – názvy z manifestu místo tagů", tankOptions.includes("Leopard 1") && tankOptions.includes("Kranvagn") && !tankOptions.some((t) => t.includes(":")), tankOptions.join("|"));
  await pickFilter(page, "Tank", "germany:G89_Leopard1");
  await settle(page, 700);
  check("replaye filtr: tank", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-3"]));
  await pickFilter(page, "Tank", "");
  await pickFilter(page, "Odznak", "none");
  await settle(page);
  check("replaye filtr: bez odznaku", JSON.stringify(await replayIds(page)) === JSON.stringify(["replay-3", "replay-4", "replay-5"]));
  await pickFilter(page, "Odznak", "");
  await pickFilter(page, "Řazení", "played_asc");
  await settle(page);
  check("replaye řazení: nejstarší bitva první", (await replayIds(page))[0] === "replay-4");
  await pickFilter(page, "Řazení", "played_desc");
  await settle(page);

  // detail (URL ?replay=ID)
  await replayRow(page, 1).getByRole("button", { name: "Detail replaye: Progetto 65" }).click();
  const detail = page.getByTestId("replay-detail");
  await detail.waitFor({ timeout: 3000 }).catch(() => undefined);
  const dText = await detail.innerText().catch(() => "");
  check("replaye detail: otevře se a má odkaz v URL", page.url().endsWith("/wot/replays?replay=1") && (await detail.count()) === 1);
  check("replaye detail: statistiky, mapa, datum, štítky, poznámka", /5\s?205/.test(dText) && /1\s?754/.test(dText) && /1\s?208/.test(dText) && /Útesy · 14\. 9\. 2026/.test(dText) && dText.includes("Těsná bitva") && dText.includes("1 vs 3"), dText.replace(/\s+/g, " ").slice(0, 200));
  check("replaye detail: soubor, velikost, stav parseru", dText.includes("20260914_2015_italy-It13_Progetto_M35_mod_46_18_cliff.wotreplay") && /kB/.test(dText) && (await detail.locator('[data-parser-status="parsed"]').innerText()).includes("Načteno z replaye"));
  check("replaye detail: Mko + jeho screenshoty (galerie B)", (await detail.getByTestId("replay-detail-milestone").innerText()).includes("Progetto 65") && (await detail.locator("[data-shot]").count()) === 3);
  const dl = detail.getByTestId("replay-download");
  check("replaye detail: stažení originálu", (await dl.getAttribute("href"))?.endsWith("/wot/replays/1/file") && (await dl.getAttribute("download")) !== null);
  await page.screenshot({ path: `${OUT}wot-replay-detail.png` });
  await page.keyboard.press("Escape");
  await settle(page, 400);
  check("replaye detail: Esc zavře a vyčistí URL", page.url().endsWith("/wot/replays") && (await detail.count()) === 0, page.url());

  // oblíbení
  await replayRow(page, 3).getByRole("button", { name: "Oblíbit replay: Leopard 1" }).click();
  await settle(page, 600);
  // na pomalém runneru (CI #152) nestačilo pevných 600 ms – počkat na stav, ne na čas
  check("replaye: oblíbení přepne značku (aria-pressed)", await eventually(async () => (await replayRow(page, 3).getByTestId("replay-favorite").count()) === 1
    && (await replayRow(page, 3).getByRole("button", { name: "Zrušit oblíbení: Leopard 1" }).getAttribute("aria-pressed").catch(() => null)) === "true", 5000));

  // upload: neplatný soubor, pak replay → kontrola údajů → uložení
  const input = page.getByTestId("replay-file-input");
  await input.setInputFiles({ name: "bitva.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
  check("replaye upload: jiná přípona odmítnuta v prohlížeči", (await page.getByTestId("replay-notice").innerText()).includes(".wotreplay") && (await page.getByTestId("replay-notice").getAttribute("role")) === "alert");
  const uploadUrls = [];
  page.on("request", (rq) => { const u = new URL(rq.url()); if (u.port === "8000" && u.pathname === "/wot/replays" && rq.method() === "POST") uploadUrls.push(u.search); });
  await input.setInputFiles({ name: "20261005_2105_usa-A67_T57_58_08_ruinberg.wotreplay", mimeType: "application/octet-stream", buffer: REPLAY_FILE });
  const form = page.getByTestId("replay-form");
  await form.waitFor({ timeout: 4000 }).catch(() => undefined);
  check("replaye upload: hned kontrola údajů v panelu", (await page.getByRole("dialog", { name: "Zkontroluj údaje replaye" }).count()) === 1 && (await form.locator('[data-parser-status="parsed"]').innerText()).includes("Načteno z replaye"));
  await settle(page, 300);
  // Regrese z lokálního ověření: replay znal jen technický tag → hledání „T57 Heavy" a Aktivita s tagem
  check("replaye upload: lidský název z manifestu poslaný se souborem", uploadUrls.length === 1 && new URLSearchParams(uploadUrls[0]).get("tank_name") === "T57 Heavy", JSON.stringify(uploadUrls));
  check("replaye upload: tank předvyplněný z manifestu, statistiky z replaye", (await form.getByLabel("Tank").inputValue()) === "T57 Heavy" && (await form.getByLabel("Poškození").inputValue()) === "7410" && (await form.getByLabel("Odznak zvládnutí").inputValue()) === "ace" && (await form.getByLabel("Výsledek").inputValue()) === "win");
  const formTank = await imageState(page, '[data-testid="replay-form"] [data-game-image="tank"]');
  check("replaye upload: obrázek tanku ve formuláři (Game Enrichment A)", formTank[0]?.state === "image" && formTank[0]?.src === "wot/tanks/14881.png", JSON.stringify(formTank));
  await form.getByRole("group", { name: "Předvolené štítky" }).getByRole("button", { name: "Rekord" }).click();
  await form.getByLabel("Vlastní štítek").fill("<b>");
  await form.getByRole("button", { name: "Přidat", exact: true }).click();
  check("replaye upload: neplatný vlastní štítek", (await form.getByRole("alert").innerText()).includes("1–24 znaků"));
  await form.getByLabel("Vlastní štítek").fill("Ruinberg  Rush");
  await form.getByLabel("Vlastní štítek").press("Enter");
  check("replaye upload: vlastní štítek normalizovaný", (await form.getByRole("list", { name: "Vlastní štítky" }).innerText()).includes("ruinberg rush"));
  await form.getByLabel("Propojit s Mkem / milníkem").selectOption("3");
  await form.getByLabel("Poznámka").fill("Rush přes střed.");
  await page.screenshot({ path: `${OUT}wot-replay-review.png` });
  await form.getByRole("button", { name: "Uložit údaje" }).click();
  await form.waitFor({ state: "detached", timeout: 4000 }).catch(() => undefined);
  await settle(page, 600);
  const ids = await replayIds(page);
  const created = ids.find((x) => !["replay-1", "replay-2", "replay-3", "replay-4", "replay-5"].includes(x));
  const newRow = page.locator(`[aria-label="Replaye"] > li[data-search-target="${created}"]`);
  check("replaye upload: nový replay v knihovně (nejnovější bitva nahoře)", ids.length === 6 && ids[0] === created, ids.join(","));
  check("replaye upload: uložené štítky a propojené Mko", JSON.stringify(await newRow.locator("[data-tag]").allInnerTexts()) === JSON.stringify(["Rekord", "ruinberg rush"]) && (await newRow.getByTestId("replay-milestone-link").innerText()).includes("Object 140"));

  // duplicita: stejný obsah (jiný název) → nic nového, odkaz na existující
  await input.setInputFiles({ name: "kopie.wotreplay", mimeType: "application/octet-stream", buffer: REPLAY_FILE });
  await page.getByTestId("replay-notice").waitFor({ timeout: 4000 }).catch(() => undefined);
  check("replaye duplicita: oznámení, žádná druhá kopie", (await page.getByTestId("replay-notice").innerText()).includes("už v knihovně") && (await replayIds(page)).length === 6);
  await page.getByRole("button", { name: "Otevřít existující" }).click();
  await detail.waitFor({ timeout: 3000 }).catch(() => undefined);
  check("replaye duplicita: Otevřít existující → detail", page.url().endsWith(`?replay=${created.split("-")[1]}`) && (await detail.innerText()).includes("T57 Heavy"));

  // smazání s potvrzením
  await detail.getByRole("button", { name: /^Smazat replay/ }).click();
  const confirmDel = page.getByRole("alertdialog").or(page.getByRole("dialog")).filter({ hasText: "Smazat replay?" });
  check("replaye smazání: výslovné potvrzení", (await confirmDel.count()) === 1 && (await confirmDel.innerText()).includes("Propojené Mko zůstane"));
  await confirmDel.getByRole("button", { name: "Smazat replay" }).click();
  await settle(page, 700);
  check("replaye smazání: replay zmizí, detail zavřený", (await replayIds(page)).length === 5 && !page.url().includes("replay=") && (await detail.count()) === 0);

  // ruční doplnění částečného replaye
  await replayRow(page, 4).getByRole("button", { name: "Detail replaye: Kranvagn" }).click();
  await detail.waitFor({ timeout: 3000 }).catch(() => undefined);
  check("replaye částečný: detail vysvětlí, co chybí", (await detail.innerText()).includes("doplň je ručně") && (await detail.innerText()).includes("Statistiky zatím nejsou vyplněné"));
  await detail.getByRole("button", { name: "Upravit údaje" }).click();
  await form.waitFor({ timeout: 3000 }).catch(() => undefined);
  check("replaye ruční úprava: tank z manifestu, stav Načteno částečně", (await form.getByLabel("Tank").inputValue()) === "Kranvagn" && (await form.locator('[data-parser-status="partial"]').count()) === 1);
  await form.getByLabel("Zničení").fill("30");
  await form.getByRole("button", { name: "Uložit údaje" }).click();
  check("replaye ruční úprava: validace mezí", (await form.getByText("Zničení: celé číslo 0–15.").count()) === 1);
  await form.getByLabel("Zničení").fill("3");
  await form.getByLabel("Poškození").fill("6120");
  await form.getByLabel("Odznak zvládnutí").selectOption("ace");
  await form.getByRole("button", { name: "Uložit údaje" }).click();
  await form.waitFor({ state: "detached", timeout: 4000 }).catch(() => undefined);
  await settle(page, 600);
  const kr = await detail.innerText().catch(() => "");
  check("replaye ruční úprava: uloženo, detail zpět s novými údaji", /6\s?120/.test(kr) && kr.includes("Mistr (Mko)"), kr.replace(/\s+/g, " ").slice(0, 160));
  await page.keyboard.press("Escape");
  await settle(page, 300);
  const krRow = await replayRow(page, 4).innerText();
  check("replaye ruční úprava: řádek v seznamu", /6\s?120 dmg/.test(krRow) && krRow.includes("Mistr (Mko)"), krRow.replace(/\s+/g, " ").slice(0, 160));
  check("replaye: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // Mko → replay (odkaz na kartě milníku) a globální vyhledávání → detail replaye
  await wotReset();
  const { ctx, page, errors } = await open("/wot/milestones", { setup: (p) => withGameAssets(p) });
  const link = page.locator('[aria-label="Milníky"] > li[data-milestone="1"]').getByTestId("milestone-replay-link");
  check("replaye: karta Mka ukazuje propojený replay", (await link.count()) === 1 && (await page.getByTestId("milestone-replay-link").count()) === 2);
  await link.getByRole("link").click();
  await page.waitForURL("**/wot/replays?replay=1", { timeout: 5000 }).catch(() => undefined);
  await page.getByTestId("replay-detail").waitFor({ timeout: 4000 }).catch(() => undefined);
  check("replaye: Mko → detail replaye", page.url().endsWith("/wot/replays?replay=1") && (await page.getByTestId("replay-detail").count()) === 1);
  await page.keyboard.press("Escape");
  await settle(page, 300);
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Hledat v Standa Hubu" });
  await palette.getByRole("combobox", { name: "Hledat stránku nebo záznam" }).fill("progetto");
  await settle(page, 800);
  const opt = palette.getByRole("option", { name: /Progetto 65/ }).first();
  check("hledání: replay ve výsledcích", (await opt.count()) === 1 && (await opt.innerText()).includes("Replay"));
  await opt.click();
  await page.waitForURL("**/wot/replays?replay=1", { timeout: 5000 }).catch(() => undefined);
  await page.getByTestId("replay-detail").waitFor({ timeout: 4000 }).catch(() => undefined);
  check("hledání: replay → detail v knihovně", (await page.getByTestId("replay-detail").count()) === 1);
  check("replaye odkazy: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  // prázdná knihovna
  await fetch(`${MOCK}/__mock/wot/replays-empty`, { method: "POST" });
  const { ctx, page, errors } = await open("/wot/replays", { setup: (p) => withGameAssets(p) });
  check("replaye prázdné: záměrný prázdný stav s nahráním", (await page.getByTestId("replay-empty").count()) === 1 && (await page.getByRole("button", { name: "Nahrát replay" }).count()) === 2 && (await page.getByRole("search").count()) === 0);
  await page.screenshot({ path: `${OUT}wot-replays-empty.png` });
  check("replaye prázdné: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await wotReset();
}
// Lokální ověření: bez jediného Mka nešel replay propojit a formulář neřekl proč → nápověda + „Vytvořit Mko z tohoto replaye"
{
  await wotReset();
  await fetch(`${MOCK}/__mock/wot/milestones-empty`, { method: "POST" });
  const { ctx, page, errors } = await open("/wot/replays?replay=1", { setup: (p) => withGameAssets(p) });
  await page.getByTestId("replay-detail").waitFor({ timeout: 4000 }).catch(() => undefined);
  await page.getByTestId("replay-detail").getByRole("button", { name: "Upravit údaje" }).click();
  const form = page.getByTestId("replay-form");
  await form.waitFor({ timeout: 3000 }).catch(() => undefined);
  const box = form.getByTestId("replay-create-milestone");
  check("replay → Mko: prázdný seznam Mk vysvětlený", (await box.innerText()).includes("Zatím nemáš žádné Mko"), await box.innerText().catch(() => ""));
  await box.getByRole("button", { name: "Vytvořit Mko z tohoto replaye" }).click();
  const done = form.getByTestId("replay-milestone-created");
  await done.waitFor({ timeout: 4000 }).catch(() => undefined);
  check("replay → Mko: vytvořené z replaye a propojené", (await done.count()) === 1 && (await done.getAttribute("role")) === "status" && (await done.innerText()).includes("je vytvořené a propojené"), await done.innerText().catch(() => ""));
  const selected = await form.getByLabel("Propojit s Mkem / milníkem").evaluate((sel) => sel.options[sel.selectedIndex]?.text ?? "");
  check("replay → Mko: nové Mko vybrané ve formuláři", selected.includes("Progetto 65"), selected);
  await page.keyboard.press("Escape");
  await settle(page, 500);
  const detailLink = await page.getByTestId("replay-detail").innerText().catch(() => "");
  check("replay → Mko: detail ukazuje propojení", detailLink.includes("Progetto 65") && !detailLink.includes("Bez propojení"), detailLink.replace(/\s+/g, " ").slice(0, 200));
  check("replay → Mko: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await wotReset();
}
for (const [width, label] of [[1366, "laptop"], [390, "mobile"]]) {
  await wotReset();
  const { ctx, page, errors } = await open("/wot/replays", { width, height: width < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
  await settle(page, 600);
  check(`replaye @${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  // celostránkový screenshot až na konci: v Chromiu po něm emulace přestane hlásit pointer: coarse
  if (width < 500) {
    // Regrese z lokálního ověření: hledání a filtry měly 40 px, hvězdička 36 px na šířku
    const targets = await page.evaluate(() => {
      const box = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; };
      const back = [...document.querySelectorAll("main a")].find((a) => a.textContent.includes("World of Tanks") && a.getAttribute("href") === "/wot");
      const bb = back.getBoundingClientRect();
      const hit = (dy) => { const el = document.elementFromPoint(bb.left + bb.width / 2, bb.top + bb.height / 2 + dy); return Boolean(el && back.contains(el)); };
      return {
        search: box(document.querySelector('main input[type="search"]')),
        selects: [...document.querySelectorAll("main select")].map(box),
        stars: [...document.querySelectorAll('main button[aria-label^="Oblíbit replay"], main button[aria-label^="Zrušit oblíbení"]')].map(box),
        backHit44: hit(-21) && hit(21),
      };
    });
    check("replaye mobil: hledání a filtry ≥ 44 px", targets.search[1] >= 44 && targets.selects.length >= 6 && targets.selects.every(([, h]) => h >= 44), JSON.stringify(targets));
    check("replaye mobil: hvězdička ≥ 44 × 44 px", targets.stars.length > 0 && targets.stars.every(([w, h]) => w >= 44 && h >= 44), JSON.stringify(targets.stars));
    check("replaye mobil: odkaz zpět má dotykovou plochu ≥ 44 px", targets.backHit44);
    await replayRow(page, 1).getByRole("button", { name: "Detail replaye: Progetto 65" }).tap();
    const d = page.getByTestId("replay-detail");
    await d.waitFor({ timeout: 3000 }).catch(() => undefined);
    await settle(page, 900); // po vjezdu panelu
    const dl = await d.getByTestId("replay-download").boundingBox();
    check("replaye mobil: detail přes celou šířku, stažení ≥ 40 px", Boolean(dl && dl.height >= 40) && (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, JSON.stringify(dl));
    await page.screenshot({ path: `${OUT}wot-replay-detail-mobile.png` });
    await d.getByRole("button", { name: "Upravit údaje" }).tap();
    await page.getByTestId("replay-form").waitFor({ timeout: 3000 }).catch(() => undefined);
    await settle(page, 400);
    check("replaye mobil: formulář bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wot-replay-form-mobile.png` });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await settle(page, 400);
  }
  await page.screenshot({ path: `${OUT}wot-replays-${label}.png`, fullPage: true });
  check(`replaye @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
await wotReset();

// 24) MRK-14 – Škola: Splnit / Uzavřít (volitelný výsledek) / Znovu otevřít (stavový mock).
{
  const schoolReset = () => fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  await schoolReset();
  const { ctx, page, errors } = await open("/school");
  // MRK-123: otevřené = aktuální + sbalené „Starší po termínu“ (fixtury mají pevná data → většina je starší); skupiny
  // se tu otevřou, ať jdou řádky číst a ovládat
  await page.locator("details[data-collapsible-group]").first().waitFor({ timeout: 4000 }).catch(() => undefined);
  await page.evaluate(() => document.querySelectorAll("details[data-collapsible-group]").forEach((d) => { d.open = true; }));
  const openList = page.getByRole("list", { name: /^(Otevřené úkoly a zkoušky|Starší po termínu)$/ });
  const closedList = page.getByRole("list", { name: "Hotové úkoly a uzavřené zkoušky" });
  const inOpen = async (t) => (await openList.locator(`[data-search-target="${t}"]`).count()) === 1;
  const inClosed = async (t) => (await closedList.locator(`[data-search-target="${t}"]`).count()) === 1;
  check("škola: otevřený úkol má Splnit a ⋯", (await openList.getByRole("button", { name: "Splnit úkol Sada" }).count()) === 1 && (await openList.getByRole("button", { name: "Další akce: Sada" }).count()) === 1);
  check("škola: otevřená zkouška má Uzavřít", (await openList.getByRole("button", { name: "Uzavřít zkoušku test" }).count()) === 1);
  check("škola: hotová položka má Znovu otevřít", (await closedList.getByRole("button", { name: "Znovu otevřít úkol Esej" }).count()) === 1);

  // úkol po termínu → Splnit → potvrzení → Hotové a uzavřené
  check("škola: úkol po termínu je v otevřených", (await inOpen("assignment-1")) && (await openList.locator('[data-search-target="assignment-1"]').innerText()).includes("Po termínu"));
  await openList.getByRole("button", { name: "Splnit úkol Sada" }).click();
  const confirmDone = page.getByRole("dialog", { name: "Splnit úkol Sada?" });
  check("škola: Splnit chce lehké potvrzení", (await confirmDone.count()) === 1 && (await confirmDone.innerText()).includes("znovu otevřít"));
  await confirmDone.getByRole("button", { name: "Splnit", exact: true }).click();
  await page.getByTestId("school-notice").waitFor({ timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  check("škola: splněný úkol přejde do Hotové a uzavřené", (await inClosed("assignment-1")) && !(await inOpen("assignment-1")));
  const doneRow = closedList.locator('[data-search-target="assignment-1"]');
  check("škola: přechod zvýrazněný (Motion System) + datum splnění", ((await doneRow.getAttribute("class")) || "").includes("motion-highlight-row") && (await doneRow.innerText()).includes("splněno"));
  check("škola: oznámení pro čtečky", (await page.getByTestId("school-notice").getAttribute("role")) === "status" && (await page.getByTestId("school-notice").innerText()).includes("Sada"));
  await page.screenshot({ path: `${OUT}school-completed.png`, fullPage: true });

  // zkouška → Uzavřít s výsledkem (nejdřív neplatný)
  await openList.getByRole("button", { name: "Uzavřít zkoušku test" }).click();
  const closeDlg = page.getByRole("dialog", { name: "Uzavřít zkoušku test?" });
  check("škola: Uzavřít = dialog s nepovinným výsledkem", (await closeDlg.count()) === 1 && (await closeDlg.getByLabel("Výsledek zkoušky").inputValue()) === "passed" && (await closeDlg.getByLabel("Hodnocení").inputValue()) === "");
  await closeDlg.getByLabel("Hodnocení").selectOption("percent");
  await closeDlg.getByLabel("Hodnota").fill("120");
  await closeDlg.getByRole("button", { name: "Uzavřít", exact: true }).click();
  check("škola: neplatný výsledek = chyba, dialog zůstane", (await closeDlg.getByRole("alert").innerText()).includes("0–100") && (await inOpen("exam-3")));
  await closeDlg.getByLabel("Hodnota").fill("87,5");
  await page.screenshot({ path: `${OUT}school-close-exam.png` });
  await closeDlg.getByRole("button", { name: "Uzavřít", exact: true }).click();
  await page.waitForTimeout(800);
  const examRow = closedList.locator('[data-search-target="exam-3"]');
  check("škola: uzavřená zkouška s výsledkem v Hotové", (await inClosed("exam-3")) && (await examRow.innerText()).includes("87,5 %") && (await examRow.innerText()).includes("Splněno"));

  // zkouška bez hodnocení
  await openList.getByRole("button", { name: "Uzavřít zkoušku Zkouška fyzika" }).click();
  const closeDlg2 = page.getByRole("dialog", { name: "Uzavřít zkoušku Zkouška fyzika?" });
  await closeDlg2.getByLabel("Výsledek zkoušky").selectOption("closed");
  await closeDlg2.getByRole("button", { name: "Uzavřít", exact: true }).click();
  await page.waitForTimeout(800);
  check("škola: uzavření bez hodnocení → Uzavřeno", (await inClosed("exam-1")) && (await closedList.locator('[data-search-target="exam-1"]').innerText()).includes("Uzavřeno"));

  // znovu otevřít
  await closedList.getByRole("button", { name: "Znovu otevřít zkoušku test" }).click();
  await page.waitForTimeout(800);
  check("škola: znovu otevřená zkouška zpět v otevřených, bez výsledku", (await inOpen("exam-3")) && !(await openList.locator('[data-search-target="exam-3"]').innerText()).includes("87,5"));
  await closedList.getByRole("button", { name: "Znovu otevřít úkol Sada" }).click();
  await page.waitForTimeout(800);
  check("škola: znovu otevřený úkol zpět v otevřených", (await inOpen("assignment-1")) && (await openList.getByRole("button", { name: "Splnit úkol Sada" }).count()) === 1);
  check("škola: mazání v nabídce ⋯ u každého úkolu a zkoušky", (await page.getByRole("button", { name: /^Další akce: / }).count()) === 10);
  check("škola akce: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await schoolReset();
}
{
  const { ctx, page, errors } = await open("/school", { width: 390, height: 844 });
  await page.evaluate(() => document.querySelectorAll("details[data-collapsible-group]").forEach((d) => { d.open = true; }));
  check("škola mobil: akce bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const b = await page.getByRole("button", { name: "Splnit úkol Sada" }).boundingBox();
  check("škola mobil: Splnit ≥ 40 px", Boolean(b && b.height >= 40), JSON.stringify(b));
  check("škola mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-172: příprava na zkoušku – stav u řádku, odkaz z upozornění otevře panel, návrh → uložení plánu, odškrtnutí bloku
for (const width of [1366, 390]) {
  await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  const { ctx, page, errors } = await open("/school?exam=1", { width, height: width > 800 ? 900 : 844 });
  const panel = page.getByRole("group", { name: "Příprava: Zkouška fyzika" });
  await panel.waitFor({ state: "attached", timeout: 5000 }).catch(() => undefined);
  // fixtures jsou z října – podle skutečného data může být zkouška ve sbalené skupině „po termínu"
  await page.evaluate(() => document.querySelectorAll("details[data-collapsible-group]").forEach((d) => { d.open = true; }));
  const row = page.locator('[data-search-target="exam-1"]');
  check(`příprava ${width}: stav u řádku zkoušky`, (await row.innerText()).includes("1/5 bloků, pozadu o 1 blok"));
  check(`příprava ${width}: ?exam=1 otevře panel`, (await panel.count()) === 1);
  check(`příprava ${width}: materiály předmětu jako odkaz`, (await panel.getByRole("link", { name: "Přednáška 1 – limity" }).getAttribute("href")) === "/school/materials?material=1");
  check(`příprava ${width}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (width > 800) {
    check("příprava: u uloženého plánu návrh schovaný za Přeplánovat", !/Návrh:/.test(await panel.innerText()) && (await panel.getByRole("button", { name: "Přeplánovat" }).count()) === 1);
    await page.screenshot({ path: `${OUT}school-exam-prep.png`, fullPage: true });
    await panel.getByRole("checkbox", { name: /Blok 10\. 10\. 2026, Limity: nesplněno/ }).click();
    await panel.getByText("Blok 10. 10. 2026 splněn.").waitFor({ timeout: 4000 }).catch(() => undefined);
    check("příprava: odškrtnutí bloku dožene skluz", (await panel.innerText()).includes("2/5 bloků, v plánu") && (await row.innerText()).includes("2/5 bloků, v plánu"));
    await panel.getByRole("button", { name: "Upravit" }).click();
    await panel.getByLabel("Hodin celkem").fill("8");
    await panel.getByRole("button", { name: "Navrhnout bloky" }).click();
    await panel.getByText(/Nahradí/).waitFor({ timeout: 4000 }).catch(() => undefined);
    check("příprava: návrh nahradí nesplněné bloky", /Nahradí 3 bloky/.test(await panel.innerText()));
    await panel.getByRole("button", { name: "Uložit nový plán" }).click();
    await panel.getByText(/^Plán uložen/).waitFor({ timeout: 4000 }).catch(() => undefined);
    check("příprava: plán uložen", (await panel.getByText(/^Plán uložen/).count()) === 1 && /\d\/\d bloků/.test(await row.innerText()));
  } else {
    await page.screenshot({ path: `${OUT}school-exam-prep-mobile.png`, fullPage: true });
  }
  // MRK-266: souhrn přípravy v kartě zkoušky (plán + kartičky + testy po tématech, jen čtení)
  const summary = panel.getByTestId("exam-summary");
  check(`souhrn ${width}: plán, kartičky a testy`, await eventually(async () => /Plán: \d\/\d bloků/.test(await summary.innerText())
    && (await summary.getByRole("group", { name: "Souhrn: Kartičky" }).count()) === 1
    && (await summary.getByRole("group", { name: "Souhrn: Testy" }).count()) === 1, 5000));
  check(`souhrn ${width}: neznámé téma označené`, (await summary.getByRole("list", { name: "Témata" }).locator("li", { hasText: "Integrály" }).innerText()).includes("Bez kartiček a otázek")
    && (await summary.getByRole("list", { name: "Témata" }).locator("li", { hasText: "Posloupnosti" }).innerText()).includes("Mimo témata plánu"));
  check(`souhrn ${width}: starší pokusy testů zůstávají`, (await summary.getByRole("list", { name: "Starší výsledky: Testy" }).locator("li").count()) === 2);
  check(`souhrn ${width}: odkaz na kartičky`, (await summary.getByRole("link", { name: "Kartičky" }).getAttribute("href")) === "/flashcards?deck=1");
  check(`souhrn ${width}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (width < 800) {
    await summary.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}school-exam-summary-mobile.png` });
  } else {
    await summary.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}school-exam-summary-desktop.png` });
  }
  check(`příprava ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
// MRK-123 – méně šumu v řádcích: Škola (staré po termínu a hotové sbalené, červená jen čerstvé, Smazat v ⋯),
// Připomínky (Hotovo + Odložit ▾ + ⋯, nabídka z klávesnice).
{
  const schoolReset = () => fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  await schoolReset();
  const { ctx, page, errors } = await open("/school", { width: 1366, height: 900 });
  const stale = page.locator('details[data-collapsible-group="school-stale"]');
  await stale.waitFor({ timeout: 4000 }).catch(() => undefined);
  check("řádky škola: Starší po termínu sbalené s počtem", (await stale.count()) === 1 && !(await stale.evaluate((d) => d.open)) && /\(\d+\)/.test(await stale.locator("summary").innerText()));
  check("řádky škola: Hotové a uzavřené sbalené", !(await page.locator('details[data-collapsible-group="school-closed-list"]').evaluate((d) => d.open)));
  const tones = await page.evaluate(() => {
    return [...document.querySelectorAll('[aria-label="Starší po termínu"] > li')].map((li) => li.className.includes("motion-attention"));
  });
  check("řádky škola: staré po termínu nepulzují", tones.length > 0 && tones.every((t) => !t), JSON.stringify(tones));
  await stale.locator("summary").click();
  const sada = page.getByRole("button", { name: "Další akce: Sada" });
  await sada.click();
  const menu = page.getByRole("menu", { name: "Další akce: Sada" });
  check("řádky škola: ⋯ otevře nabídku se Smazat", (await menu.count()) === 1 && (await menu.getByRole("menuitem", { name: "Smazat úkol Sada" }).count()) === 1);
  await page.keyboard.press("Escape");
  check("řádky škola: Escape zavře a vrátí fokus", (await menu.count()) === 0 && (await sada.evaluate((el) => el === document.activeElement)));
  await sada.click();
  await menu.getByRole("menuitem", { name: "Smazat úkol Sada" }).click();
  check("řádky škola: Smazat dál potvrzuje", (await page.getByRole("dialog", { name: /Smazat úkol Sada/ }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.screenshot({ path: `${OUT}rows-school.png`, fullPage: true });
  check("řádky škola: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await schoolReset();
}
for (const [width, height, label] of [[1366, 900, "desktop"], [390, 844, "mobil"]]) {
  const { ctx, page, errors } = await open("/reminders", { width, height });
  const row = page.locator('[data-search-target^="reminder-"]').first();
  await row.waitFor({ timeout: 4000 }).catch(() => undefined);
  const names = await row.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") || b.textContent.trim()));
  check(`řádky připomínky ${label}: jen Hotovo, Odložit a ⋯`, names.length === 3 && names[0] === "Hotovo" && /^Odložit připomínku: /.test(names[1]) && /^Další akce: /.test(names[2]), JSON.stringify(names));
  const snooze = row.getByRole("button", { name: /^Odložit připomínku: / });
  await snooze.focus();
  await page.keyboard.press("Enter");
  const snoozeMenu = page.getByRole("menu", { name: /^Odložit připomínku: / });
  const items = await snoozeMenu.getByRole("menuitem").allInnerTexts();
  check(`řádky připomínky ${label}: Odložit nabídne časy, fokus na první`, items.length >= 3 && items[0] === "+15 min" && await eventually(() => snoozeMenu.getByRole("menuitem").first().evaluate((el) => el === document.activeElement)), JSON.stringify(items));
  await page.keyboard.press("ArrowDown");
  check(`řádky připomínky ${label}: šipka dolů na další volbu`, await snoozeMenu.getByRole("menuitem").nth(1).evaluate((el) => el === document.activeElement));
  const sizes = await snoozeMenu.getByRole("menuitem").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.height)]; }));
  check(`řádky připomínky ${label}: nabídka v okně`, sizes.every(([l, r]) => l >= 0 && r <= width), JSON.stringify(sizes));
  if (width < 500) check("řádky připomínky mobil: položky ≥ 44 px", sizes.every(([, , h]) => h >= 44), JSON.stringify(sizes));
  await page.screenshot({ path: `${OUT}rows-reminders-${label}.png` });
  await page.keyboard.press("Escape");
  check(`řádky připomínky ${label}: Escape vrátí fokus na Odložit`, (await snoozeMenu.count()) === 0 && (await snooze.evaluate((el) => el === document.activeElement)));
  await page.mouse.click(5, 5);
  check(`řádky připomínky ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  check(`řádky připomínky ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-75 – předměty: úprava, archivace / obnovení, archiv mimo nabídky (stavový mock).
{
  const schoolReset = () => fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  await schoolReset();
  const { ctx, page, errors } = await open("/school", { width: 1366, height: 900 });
  const list = page.getByRole("list", { name: "Předměty" });
  const card = (id) => list.locator(`[data-search-target="subject-${id}"]`);
  const toggle = page.getByLabel(/^Zobrazit archivované/);
  check("předměty: archivovaný skrytý, přepínač s počtem", (await list.locator("li").count()) === 3 && (await card(4).count()) === 0 && (await toggle.count()) === 1 && (await toggle.locator("..").innerText()).includes("(1)"));
  await page.getByRole("button", { name: "Přidat zkoušku" }).click().catch(() => undefined);
  const examSubjects = await page.locator("#school-exam-form select").first().locator("option").allInnerTexts().catch(() => []);
  check("předměty: archivovaný není ve formuláři", examSubjects.length === 3 && !examSubjects.includes("Právo"), examSubjects.join(", "));
  await toggle.check();
  check("předměty: archiv po zapnutí se štítkem a Obnovit", (await card(4).count()) === 1 && (await card(4).innerText()).includes("Archivovaný") && (await card(4).getByRole("button", { name: "Obnovit" }).count()) === 1);
  await card(3).getByRole("button", { name: "Archivovat" }).click();
  await page.waitForTimeout(700);
  check("předměty: Archivovat přesune předmět do archivu", (await card(3).innerText()).includes("Archivovaný") && (await toggle.locator("..").innerText()).includes("(2)"));
  await card(2).getByRole("button", { name: "Upravit" }).click();
  const form = page.getByRole("form", { name: "Upravit předmět Fyzika" });
  await form.getByLabel("Název *").fill("  ");
  await form.getByRole("button", { name: "Uložit" }).click();
  check("předměty: prázdný název = chyba, formulář zůstane", (await form.getByRole("alert").count()) === 1);
  await form.getByLabel("Název *").fill("Fyzika I");
  await form.getByLabel("Kredity").fill("6");
  await page.screenshot({ path: `${OUT}school-subjects-edit.png`, fullPage: true });
  await form.getByRole("button", { name: "Uložit" }).click();
  await page.waitForTimeout(700);
  check("předměty: úprava uložena", (await card(2).innerText()).includes("Fyzika I") && (await card(2).innerText()).includes("6 kreditů"));
  await card(4).getByRole("button", { name: "Obnovit" }).click();
  await page.waitForTimeout(700);
  check("předměty: Obnovit vrátí předmět", !(await card(4).innerText()).includes("Archivovaný"));
  await page.screenshot({ path: `${OUT}school-subjects.png`, fullPage: true });
  check("předměty: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await schoolReset();
}
{
  const { ctx, page, errors } = await open("/school?subject=4", { width: 390, height: 844 });
  await page.waitForTimeout(800);
  const archived = page.locator('[data-search-target="subject-4"]');
  check("předměty mobil: odkaz z hledání ukáže archivovaný předmět", (await archived.count()) === 1 && (await archived.innerText()).includes("Archivovaný"));
  check("předměty mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  const b = await archived.getByRole("button", { name: "Obnovit" }).boundingBox();
  check("předměty mobil: Obnovit ≥ 40 px", Boolean(b && b.height >= 40), JSON.stringify(b));
  await page.locator('[data-search-target="subject-2"]').getByRole("button", { name: "Upravit" }).click();
  await page.screenshot({ path: `${OUT}school-subjects-mobile.png`, fullPage: true });
  check("předměty mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// MRK-86 – zápočty a docházka: Byl / Nebyl jedním klepnutím, absence proti limitu, zápočet, chyba zápisu
for (const [width, height, label] of [[1366, 900, "desktop"], [390, 844, "mobil"]]) {
  await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  const calls = async () => (await fetch("http://127.0.0.1:8000/__mock/school/progress-calls")).json();
  const { ctx, page, errors } = await open("/school", { width, height });
  const section = page.getByRole("list", { name: "Zápočty a docházka" });
  await section.waitFor({ timeout: 5000 }).catch(() => undefined);
  const card = (id) => section.locator(`[data-progress-subject="${id}"]`);
  const fyz = card(2);
  check(`docházka ${label}: jen aktivní předměty`, (await section.locator("[data-progress-subject]").count()) === 3 && (await card(4).count()) === 0);
  check(`docházka ${label}: absence proti limitu + varování`, /absence 1 z max\. 2 \(zbývá poslední\)/.test(await fyz.innerText()) && (await fyz.innerText()).includes("zbývá poslední povolená absence"));
  check(`docházka ${label}: splněný zápočet s datem`, (await card(3).innerText()).includes("Zápočet splněn · 2. 10."));
  check(`docházka ${label}: souhrn zkoušek`, (await card(3).innerText()).includes("Zkoušky: 1 uzavřená (1 složeno)"));
  const byl = fyz.getByRole("button", { name: "Byl – Fyzika, Tento týden", exact: true });
  const nebyl = fyz.getByRole("button", { name: "Nebyl – Fyzika, Tento týden" });
  const sizes = [await byl.boundingBox(), await nebyl.boundingBox()];
  check(`docházka ${label}: Byl / Nebyl ≥ 44 px`, sizes.every((b) => b && b.height >= 44), JSON.stringify(sizes));
  await page.screenshot({ path: `${OUT}school-progress-${label}.png`, fullPage: width < 500 });
  await byl.click();
  check(`docházka ${label}: Byl jedním klepnutím`, await eventually(async () => (await byl.getAttribute("aria-pressed")) === "true"), JSON.stringify(await calls()));
  const c1 = (await calls()).at(-1);
  check(`docházka ${label}: zápis tohoto týdne`, c1?.kind === "attendance" && c1.body.week_start === "2026-10-05" && c1.body.present === true, JSON.stringify(c1));
  check(`docházka ${label}: ohlášeno čtečce`, (await page.getByRole("status").filter({ hasText: "týden od 5. 10.: byl" }).count()) === 1);
  await nebyl.click();
  check(`docházka ${label}: oprava na Nebyl = vyčerpané absence`, await eventually(async () => /absence 2 z max\. 2 \(už žádná nezbývá\)/.test(await fyz.innerText())), await fyz.innerText());
  await nebyl.click();
  check(`docházka ${label}: druhé klepnutí zápis zruší`, await eventually(async () => (await nebyl.getAttribute("aria-pressed")) === "false" && (await calls()).at(-1)?.body.present === null));
  // chyba zápisu → hláška u předmětu, nic se neztratí
  await fetch("http://127.0.0.1:8000/__mock/school/fail-next-attendance", { method: "POST" });
  await card(1).getByRole("button", { name: "Byl – Matematika, Minulý týden", exact: true }).click();
  check(`docházka ${label}: chyba = hláška u předmětu`, await eventually(async () => (await card(1).getByRole("alert").count()) === 1));
  check(`docházka ${label}: po chybě stav beze změny`, (await card(1).getByRole("button", { name: "Byl – Matematika, Minulý týden", exact: true }).getAttribute("aria-pressed")) === "false");
  // limit: neplatný → chyba u předmětu; oprava → chyba zmizí a limit se uloží (review MRK-86)
  const limit = card(1).getByLabel("Limit absencí – Matematika");
  await limit.fill("53");
  await card(1).getByRole("button", { name: "Uložit" }).click();
  check(`docházka ${label}: neplatný limit = hláška`, await eventually(async () => /0–52/.test(await card(1).getByRole("alert").innerText().catch(() => ""))));
  await limit.fill("3");
  await card(1).getByRole("button", { name: "Uložit" }).click();
  check(`docházka ${label}: opravený limit smaže starou chybu`,
    await eventually(async () => (await card(1).getByRole("alert").count()) === 0 && /z max\. 3/.test(await card(1).innerText())),
    await card(1).innerText());
  // zápočet
  await fyz.getByLabel("Stav zápočtu – Fyzika").selectOption("passed");
  check(`docházka ${label}: zápočet splněn`, await eventually(async () => (await fyz.innerText()).includes("Zápočet splněn")));
  check(`docházka ${label}: po splnění zápočtu bez varování`, !(await fyz.innerText()).includes("povolená absence"));
  // MRK-112: starší týdny jde doplnit (sbalená historie týdnů s výukou)
  const older = fyz.locator("[data-older-weeks]");
  await older.locator("summary").click();
  const old = fyz.getByRole("button", { name: "Nebyl – Fyzika, týden od 14. 9.", exact: true });
  check(`docházka ${label}: historie nabízí starší týdny`, await eventually(async () => (await old.count()) === 1));
  await old.click();
  check(`docházka ${label}: zápis staršího týdne`,
    await eventually(async () => (await calls()).at(-1)?.body.week_start === "2026-09-14" && (await old.getAttribute("aria-pressed")) === "true"),
    JSON.stringify((await calls()).at(-1)));
  const more = fyz.getByRole("button", { name: "Zobrazit starší" });
  check(`docházka ${label}: historie po částech`, (await more.count()) === 1);
  await more.click();
  check(`docházka ${label}: Zobrazit starší přidá týdny`, await eventually(async () => (await fyz.getByRole("button", { name: /^Byl – Fyzika, týden od/ }).count()) > 8));
  // MRK-112: výuka ob týden – Matematika s výukou minulý týden: tento týden bez tlačítek, „Minulá výuka", historie ob týden
  const math = card(1);
  await math.getByLabel("Rytmus výuky – Matematika").selectOption("prev");
  check(`docházka ${label}: ob týden – tento týden výuka není`, await eventually(async () => (await math.locator("[data-no-class-week]").count()) === 1),
    await math.innerText());
  check(`docházka ${label}: ob týden – minulá výuka`, (await math.getByRole("button", { name: "Byl – Matematika, Minulá výuka", exact: true }).count()) === 1);
  check(`docházka ${label}: ob týden – štítek u docházky`, (await math.innerText()).includes("ob týden"));
  await math.locator("[data-older-weeks] summary").click();
  check(`docházka ${label}: ob týden – historie jen týdnů s výukou`,
    (await math.getByRole("button", { name: "Byl – Matematika, týden od 14. 9.", exact: true }).count()) === 1
      && (await math.getByRole("button", { name: "Byl – Matematika, týden od 21. 9.", exact: true }).count()) === 0);
  if (width < 500) check("docházka mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await math.screenshot({ path: `${OUT}school-progress-${label}-biweekly.png` });
  await fyz.screenshot({ path: `${OUT}school-progress-${label}-after.png` });
  check(`docházka ${label}: bez chyb JS`, errors.filter((e) => !/500|Failed to load resource/.test(e)).length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
// MRK-148 – docházka podle rozvrhu: místo výběru rytmu „podle rozvrhu“, nabízí se jen týdny s cvičením
for (const [width, height, label] of [[1366, 900, "desktop"], [390, 844, "mobil"]]) {
  await fetch("http://127.0.0.1:8000/__mock/school/timetable?subject=2", { method: "POST" });
  const { ctx, page, errors } = await open("/school", { width, height });
  const section = page.getByRole("list", { name: "Zápočty a docházka" });
  await section.waitFor({ timeout: 5000 }).catch(() => undefined);
  const fyz = section.locator('[data-progress-subject="2"]');
  check(`docházka z rozvrhu ${label}: „podle rozvrhu“ místo výběru rytmu`,
    (await fyz.locator('[data-schedule-source="timetable"]').count()) === 1 && (await fyz.getByLabel("Rytmus výuky – Fyzika").count()) === 0);
  check(`docházka z rozvrhu ${label}: štítek u předmětu`, (await fyz.innerText()).includes("podle rozvrhu"));
  check(`docházka z rozvrhu ${label}: minulá výuka = před dvěma týdny`, (await fyz.innerText()).includes("Minulá výuka"));
  await fyz.screenshot({ path: `${OUT}school-progress-${label}-timetable.png` });
  check(`docházka z rozvrhu ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
  await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
}
// MRK-76 – Moodle testy a uzávěrky u předmětu: Škola → Termíny (štítek Moodle, odkaz do Kalendáře) a hlavní obrazovka.
for (const [width, height, label] of [[1366, 900, "desktop"], [390, 844, "mobil"]]) {
  const { ctx, page, errors } = await open("/school", { width, height });
  await page.locator("details[data-collapsible-group]").first().waitFor({ timeout: 4000 }).catch(() => undefined);
  await page.evaluate(() => document.querySelectorAll("details[data-collapsible-group]").forEach((d) => { d.open = true; }));
  const openList = page.getByRole("list", { name: /^(Otevřené úkoly a zkoušky|Starší po termínu)$/ });
  const row = openList.locator('[data-search-target="moodle-41"]');
  await row.waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`moodle ${label}: termín v otevřených se štítkem a předmětem`, (await row.count()) === 1 && (await row.innerText()).includes("Moodle") && (await row.innerText()).includes("Fyzika"));
  check(`moodle ${label}: odkaz do Kalendáře`, (await row.getByRole("link", { name: /^V Kalendáři.*Test 1 se zavírá$/ }).getAttribute("href")) === "/calendar?event=41");
  check(`moodle ${label}: Moodle termín nejde smazat ani splnit`, (await row.getByRole("button").count()) === 0);
  check(`moodle ${label}: není v hotových`, (await page.getByRole("list", { name: "Hotové úkoly a uzavřené zkoušky" }).locator('[data-search-target^="moodle-"]').count()) === 0);
  if (width < 500) check("moodle mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await row.scrollIntoViewIfNeeded().catch(() => undefined);
  await page.screenshot({ path: `${OUT}school-moodle-${label}.png`, fullPage: width < 500 });
  check(`moodle ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/", { width: 1366, height: 900 });
  // MRK-78: školní termíny do 7 dní ukazuje „Co hoří" (Nadcházející je ve výchozím rozložení skryté)
  const card = page.locator('[aria-labelledby="burning-title"]');
  await card.waitFor({ timeout: 4000 }).catch(() => undefined);
  const moodleRow = card.getByRole("listitem").filter({ hasText: "Test 1 se zavírá" });
  check("moodle hlavní obrazovka: Co hoří se štítkem Moodle a předmětem", (await moodleRow.count()) === 1 && (await moodleRow.innerText()).includes("Moodle") && (await moodleRow.innerText()).includes("Fyzika"));
  await card.screenshot({ path: `${OUT}dashboard-upcoming-moodle.png` }).catch(() => undefined);
  check("moodle hlavní obrazovka: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
// 30) MRK-16 – Jarvis companion: volné kotvy (nezakrývá obsah), scroll, stavy, chůze, klik, bubliny,
//     reduced motion, vypnutí, mobil, záloha obrázku, jediný Jarvis na /ai.
{
  const companion = (page) => page.getByTestId("jarvis-companion");
  const cState = (page) => companion(page).getAttribute("data-companion-state");
  const cAnchor = (page) => companion(page).getAttribute("data-companion-anchor");
  const cShown = (page) => companion(page).getAttribute("data-companion-visible");
  const cBox = (page) => page.getByTestId("jarvis-companion-link").boundingBox();
  const overlap = (a, b) => Boolean(a && b) && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const lanePadding = (page) => page.locator('[data-jarvis-lane="dock"]').evaluate((el) => getComputedStyle(el).paddingBottom);
  const toBottom = async (page) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await settle(page, 600);
  };
  // Nezávislá kontrola: viditelná část companiona se nekříží s kartou, ovládacím prvkem ani textem stránky.
  const coveredContent = (page) =>
    page.evaluate(() => {
      const root = document.querySelector('[data-testid="jarvis-companion"]');
      if (!root || root.getAttribute("data-companion-visible") !== "true") return [];
      const r = root.querySelector('[data-testid="jarvis-companion-link"]').getBoundingClientRect();
      const vis = { left: Math.max(r.left, 0), right: Math.min(r.right, document.documentElement.clientWidth), top: r.top, bottom: r.bottom };
      const sel = ".rounded-card, a[href], button, input, textarea, select, [role='button'], [role='switch'], p, h1, h2, h3, li, img, table";
      return [...document.querySelectorAll(sel)]
        .filter((el) => !root.contains(el) && !el.closest("[data-desktop-sidebar]"))
        .map((el) => ({ el, b: el.getBoundingClientRect() }))
        .filter(({ b }) => b.width > 0 && b.height > 0 && b.left < vis.right && vis.left < b.right && b.top < vis.bottom && vis.top < b.bottom)
        // jen opravdu viditelné: prvek oříznutý scrollem (např. dlouhý seznam konverzací) pod Jarvisem není
        .filter(({ el, b }) => {
          const x = (Math.max(b.left, vis.left) + Math.min(b.right, vis.right)) / 2;
          const y = (Math.max(b.top, vis.top) + Math.min(b.bottom, vis.bottom)) / 2;
          return document.elementsFromPoint(x, y).includes(el);
        })
        .map(({ el }) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]}`)
        .slice(0, 5);
    });

  for (const [label, width, height] of [["1366", 1366, 768], ["wide", 1920, 1080]]) {
    const { ctx, page, errors } = await open("/", { width, height });
    await companion(page).waitFor({ timeout: 4000 }).catch(() => undefined);
    await settle(page, 1500); // první měření + pozdější kontrola po načtení dat
    const top = { state: await cState(page), anchor: await cAnchor(page), shown: await cShown(page) };
    const coveredTop = await coveredContent(page);
    check(`companion @${label} nahoře: nezakrývá karty ani ovládání`, coveredTop.length === 0, `${JSON.stringify(top)} ${coveredTop.join(", ")}`);
    check(`companion @${label} nahoře: je vidět (volná kotva nebo vykouknutí od okraje)`, top.shown === "true" && ["left", "left-mid", "center", "right-mid", "right", "edge"].includes(top.anchor ?? ""), JSON.stringify(top));
    const sidebar = await page.locator("[data-desktop-sidebar]").boundingBox();
    check(`companion @${label}: nepřekrývá navigaci`, !overlap(await cBox(page), sidebar));
    await page.screenshot({ path: `${OUT}companion-top-${label}.png` });

    // během scrollu průhledný, po dosednutí znovu na volném místě.
    // MRK-137: průhlednost trvá jen ~220 ms po posledním scrollu (COMPANION_TIMING.scrollSettleMs), takže pevný
    // vzorek po 60 ms na pomalém runneru občas minul. Změny atributu proto zaznamenává MutationObserver
    // od chvíle před scrollem a kolečko jde nad obsah (myš je jinak v [0,0] nad posuvným sidebarem).
    await companion(page).evaluate((el) => {
      const seen = [el.getAttribute("data-companion-visible")];
      new MutationObserver(() => seen.push(el.getAttribute("data-companion-visible"))).observe(el, { attributes: true, attributeFilter: ["data-companion-visible"] });
      window.__companionVisibleLog = seen;
    });
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.mouse.move(Math.round((sidebar ? sidebar.x + sidebar.width : 0) + (width - (sidebar ? sidebar.x + sidebar.width : 0)) / 2), Math.round(height / 2));
    await page.mouse.wheel(0, 500);
    const scrolled = await eventually(async () => (await page.evaluate(() => window.scrollY)) > scrollBefore, 1500);
    const hidMidScroll = await eventually(() => page.evaluate(() => window.__companionVisibleLog.includes("false")), 1500);
    const log = await page.evaluate(() => window.__companionVisibleLog.join("→"));
    check(`companion @${label}: během scrollu průhledný`, scrolled && hidMidScroll, `scrollY ${scrollBefore}→${await page.evaluate(() => window.scrollY)}, visible ${log}`);
    const shownAgain = await eventually(async () => (await cShown(page)) === "true", 1500);
    const coveredMid = await coveredContent(page);
    check(`companion @${label}: po scrollu zase vidět a nic nezakrývá`, shownAgain && coveredMid.length === 0, coveredMid.join(", "));
    await page.screenshot({ path: `${OUT}companion-scrolled-${label}.png` });

    await toBottom(page);
    const bottom = { anchor: await cAnchor(page), shown: await cShown(page) };
    check(`companion @${label} dole: v pruhu na běžné kotvě`, ["left", "left-mid", "center", "right-mid", "right"].includes(bottom.anchor ?? "") && bottom.shown === "true", JSON.stringify(bottom));
    check(`companion @${label} dole: nic nezakrývá`, (await coveredContent(page)).length === 0);
    const lane = await lanePadding(page);
    check(`companion @${label}: pruh dole jen 104 px (žádná velká mrtvá plocha)`, lane === "104px", lane);
    const fig = await page.getByTestId("jarvis-figure").getAttribute("data-jarvis-asset");
    check(`companion @${label}: postavička z jarvis-shell.svg`, fig === "asset", fig);
    await page.screenshot({ path: `${OUT}companion-bottom-${label}.png` });

    if (label === "1366") {
      // Rychlé přidání: dialog (z-50) companiona překryje
      await page.keyboard.press("Control+Shift+K");
      await qaDialog(page).waitFor({ timeout: 3000 }).catch(() => undefined);
      const covered = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="jarvis-companion-link"]');
        const r = el.getBoundingClientRect();
        return !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
      check("companion: modální dialog ho překryje (neblokuje akce dialogu)", covered);
      await page.keyboard.press("Escape");
      await settle(page, 300);
      // fokus ovládacího prvku pod Jarvisem → ustoupí na jinou kotvu
      const before = await cAnchor(page);
      const at = await cBox(page);
      await page.evaluate((r) => {
        const input = document.createElement("input");
        input.id = "companion-probe";
        input.style.cssText = `position:fixed;left:${r.x - 10}px;top:${r.y + 20}px;width:90px;height:32px;z-index:1`;
        document.body.appendChild(input);
      }, at);
      await page.focus("#companion-probe");
      await settle(page, 100);
      const after = await cAnchor(page);
      check("companion: fokusované pole pod ním → ustoupí na jinou kotvu", after !== before && after !== `→${before}`, `${before} → ${after}`);
      await page.evaluate(() => document.getElementById("companion-probe")?.remove());
      await settle(page, 6500);
      // klik → AI asistent
      await page.getByTestId("jarvis-companion-link").click();
      await page.waitForURL("**/ai", { timeout: 5000 }).catch(() => undefined);
      check("companion: klik otevře AI asistenta", new URL(page.url()).pathname === "/ai", page.url());
      await settle(page, 800);
      const aiBox = await cBox(page);
      const composer = await page.getByPlaceholder("Napiš, co potřebuješ…").boundingBox();
      const aside = await page.locator("[data-jarvis-ai-dock]").boundingBox();
      const docked = (await cAnchor(page)) === "ai" && aiBox && aside && aiBox.x >= aside.x && aiBox.x + aiBox.width <= aside.x + aside.width;
      check("companion /ai: zaparkovaný ve sloupci konverzací", Boolean(docked), JSON.stringify({ aiBox, aside }));
      check("companion /ai: nepřekrývá pole zprávy ani konverzace", !overlap(aiBox, composer) && (await coveredContent(page)).length === 0);
    }
    check(`companion @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }

  // /ai: jen jeden Jarvis – companion zapnutý → avatar v hlavičce skrytý; vypnutý / mobil → avatar zůstává
  const headerAvatar = (page) => page.locator('header [data-testid="jarvis-avatar"]');
  for (const [label, opts, expectCompanion] of [
    ["desktop", { width: 1366, height: 768 }, true],
    ["desktop reduced", { width: 1366, height: 768, reducedMotion: "reduce" }, true],
    ["vypnutý", { width: 1366, height: 768, setup: (p) => p.addInitScript(() => localStorage.setItem("standa-hub:jarvis-companion:v1", "off")) }, false],
    ["mobil 390", { width: 390, height: 844 }, false],
  ]) {
    const { ctx, page, errors } = await open("/ai", opts);
    await settle(page, 400);
    const avatarShown = await headerAvatar(page).isVisible();
    const companionShown = (await companion(page).count()) === 1 && (await cShown(page)) === "true";
    check(
      `companion /ai ${label}: právě jeden Jarvis (${expectCompanion ? "companion" : "avatar v hlavičce"})`,
      expectCompanion ? companionShown && !avatarShown : !companionShown && avatarShown,
      JSON.stringify({ avatarShown, companionShown }),
    );
    if (label === "desktop") await page.screenshot({ path: `${OUT}companion-ai-1366.png` });
    if (label === "vypnutý") await page.screenshot({ path: `${OUT}companion-ai-off.png` });
    check(`companion /ai ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    // hlavička /ai se po hydrataci neposune: avatar je skrytý už v prvním vykreslení (skript v <head>)
    const { ctx, page } = await open("/ai", {
      width: 1366,
      height: 768,
      setup: (p) =>
        p.addInitScript(() => {
          document.addEventListener("DOMContentLoaded", () => {
            const el = document.querySelector("[data-jarvis-header-avatar]");
            window.__firstDisplay = el ? getComputedStyle(el).display : "missing";
          });
        }),
    });
    const first = await page.evaluate(() => window.__firstDisplay);
    const now = await page.locator("[data-jarvis-header-avatar]").evaluate((el) => getComputedStyle(el).display);
    check("companion /ai: avatar skrytý už při prvním vykreslení (bez skoku hlavičky)", first === "none" && now === "none", `${first} → ${now}`);
    await ctx.close();
  }

  // chůze mezi kotvami (řízený čas): vzácně (~40–50 s), krátký skok k sousední kotvě,
  // otočení → rozjezd/cesta/dojezd (linear() křivka) → doběhnutí na kotvě
  {
    const { ctx, page, errors } = await open("/", { width: 1366, height: 768, setup: (p) => p.clock.install() });
    const phase = () => companion(page).getAttribute("data-walk-phase");
    const tick = async (ms) => {
      await page.clock.fastForward(ms);
      await settle(page, 120);
    };
    await companion(page).waitFor({ timeout: 4000 }).catch(() => undefined);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await settle(page, 150); // scroll událost přijde až s dalším snímkem
    await tick(2_000);
    check("companion: dole stojí na pravé kotvě", (await cState(page)) === "idle" && (await cAnchor(page)) === "right", `${await cState(page)} ${await cAnchor(page)}`);
    await tick(30_000);
    check("companion: po 30 s pořád stojí (žádný neustálý pohyb)", (await cState(page)) === "idle");
    await tick(13_000);
    const depart = { state: await cState(page), anchor: await cAnchor(page), facing: await companion(page).getAttribute("data-companion-facing"), phase: await phase() };
    check("companion: po ~45 s vyrazí k sousední kotvě, nejdřív se otočí", depart.state === "walking" && depart.anchor === "→right-mid" && depart.facing === "left" && depart.phase === "depart", JSON.stringify(depart));
    const motion = await companion(page).evaluate((el) => ({ delay: el.style.transitionDelay, easing: el.style.transitionTimingFunction, step: el.style.getPropertyValue("--jarvis-step") }));
    check("companion: cesta s rozjezdem a dojezdem (linear() křivka, vykročení po otočení)", motion.delay === "280ms" && motion.easing.startsWith("linear(") && motion.step === "500ms", JSON.stringify(motion));
    await tick(300);
    const legs = await page.locator(".jarvis-leg-l").evaluate((el) => getComputedStyle(el).animationName);
    check("companion: při cestě kroky nohou synchronizované s rychlostí", (await phase()) === "travel" && legs === "jarvis-swing", `${await phase()} ${legs}`);
    await page.screenshot({ path: `${OUT}companion-walking.png` });
    // fáze arrive (doběhnutí 360 ms) je pokrytá deterministicky v lib/jarvisCompanion.test.mjs
    await tick(8_000);
    await tick(1_000);
    const arrived = { state: await cState(page), anchor: await cAnchor(page) };
    check("companion: dojde na sousední kotvu a zase stojí", arrived.state === "idle" && arrived.anchor === "right-mid", JSON.stringify(arrived));
    check("companion chůze: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }

  // obsazené kotvy: karta přes pravou kotvu → jiná volná; všechno obsazené → vykoukne od okraje
  {
    const { ctx, page, errors } = await open("/", { width: 1366, height: 768 });
    await toBottom(page);
    const block = async (css) => {
      await page.evaluate((style) => {
        const el = document.createElement("div");
        el.className = "companion-blocker rounded-card";
        el.style.cssText = `position:fixed;z-index:20;bottom:0;height:120px;${style}`;
        document.body.appendChild(el);
      }, css);
      await page.mouse.wheel(0, -1);
      await settle(page, 600);
    };
    await block("right:30px;width:170px");
    check("companion: obsazená pravá kotva → přesun na volnou", ["right-mid", "→right-mid"].includes(await cAnchor(page) ?? ""), await cAnchor(page));
    await settle(page, 6500);
    check("companion: po přesunu nic nezakrývá", (await coveredContent(page)).filter((c) => !c.includes("companion-blocker")).length === 0);
    await block("left:240px;width:1080px");
    const peek = { anchor: await cAnchor(page), state: await cState(page) };
    check("companion: všechny kotvy obsazené → vykoukne od pravého okraje", peek.anchor === "edge", JSON.stringify(peek));
    await page.screenshot({ path: `${OUT}companion-edge.png` });
    await block("right:0;width:60px");
    check("companion: ani okraj volný → dočasně schovaný", (await companion(page).count()) === 0);
    await page.evaluate(() => document.querySelectorAll(".companion-blocker").forEach((el) => el.remove()));
    await page.mouse.wheel(0, 1);
    await settle(page, 700);
    check("companion: po uvolnění se vrátí", (await companion(page).count()) === 1 && (await cShown(page)) === "true");
    check("companion obsazené kotvy: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }

  // všechny stavy a priority přes vývojovou ukázku
  const jarvisProbe = await fetch(`${BASE}/dev/jarvis`, { redirect: "manual" }).catch(() => null);
  if (!jarvisProbe || jarvisProbe.status === 404) {
    console.log("· /dev/jarvis není zapnutá (MOTION_PREVIEW=1) – kontroly stavů companiona přeskočeny");
  } else {
    for (const motion of ["no-preference", "reduce"]) {
      const tag = motion === "reduce" ? "companion stavy (reduced)" : "companion stavy";
      const { ctx, page, errors } = await open("/dev/jarvis", { width: 1366, height: 768, reducedMotion: motion });
      await settle(page, 400);
      const btn = (name) => page.getByRole("button", { name, exact: true });
      const bubble = async () => (await page.getByTestId("jarvis-bubble").innerText()).trim();
      const moods = [
        ["Poslouchá", "listening", "Poslouchám…"],
        ["Přemýšlí", "thinking", "Moment, přemýšlím…"],
        ["Čeká na potvrzení", "warning", "Čekám na tvoje potvrzení."],
      ];
      for (const [button, state, text] of moods) {
        await btn(button).click();
        await settle(page, 250);
        const got = { state: await cState(page), bubble: await bubble() };
        check(`${tag}: ${state} + bublina`, got.state === state && got.bubble === text, JSON.stringify(got));
        if (motion !== "reduce") await page.screenshot({ path: `${OUT}companion-${state}.png` });
      }
      await btn("Úspěch").click();
      await settle(page, 100);
      check(`${tag}: úspěch nepřebije čekající potvrzení (priorita)`, (await cState(page)) === "warning");
      await btn("Klid").click();
      await settle(page, 100);
      check(`${tag}: po vyřešení potvrzení se ukáže odložená oslava`, (await cState(page)) === "success");
      await settle(page, 2600);
      await btn("Úspěch").click();
      await settle(page, 250);
      check(`${tag}: success`, (await cState(page)) === "success");
      const cheer = await page.locator(".jarvis-body").evaluate((el) => getComputedStyle(el).animationName);
      check(`${tag}: oslava ${motion === "reduce" ? "bez poskakování" : "poskočí"}`, motion === "reduce" ? cheer === "none" : cheer === "jarvis-cheer", cheer);
      if (motion !== "reduce") await page.screenshot({ path: `${OUT}companion-success.png` });
      await settle(page, 2800);
      check(`${tag}: po oslavě zpět idle, bublina zmizí`, (await cState(page)) === "idle" && (await bubble()) === "");
      await btn("Chyba").click();
      await settle(page, 250);
      const err = { state: await cState(page), bubble: await bubble() };
      check(`${tag}: error + bublina`, err.state === "error" && err.bubble === "Tohle se nepovedlo.", JSON.stringify(err));
      if (motion !== "reduce") await page.screenshot({ path: `${OUT}companion-error.png` });
      await btn("Přemýšlí").click();
      await settle(page, 100);
      check(`${tag}: chyba má přednost před přemýšlením`, (await cState(page)) === "error");
      await settle(page, 3300);
      check(`${tag}: chyba odezní → zpět k přemýšlení`, (await cState(page)) === "thinking");
      if (motion === "reduce") {
        const anims = await page.evaluate(() => document.querySelector('[data-testid="jarvis-companion"]').getAnimations({ subtree: true }).length);
        check("companion reduced: žádné animace ani dýchání", anims === 0, String(anims));
        await page.screenshot({ path: `${OUT}companion-reduced.png` });
      }
      await btn("Klid").click();
      check(`${tag}: bez chyb JS`, errors.length === 0, errors.join("; "));
      await ctx.close();
    }
  }

  // reduced motion: žádné potulování; obsazená kotva → přestaví se (nechodí) a nic nezakrývá
  {
    const { ctx, page } = await open("/", { width: 1366, height: 768, reducedMotion: "reduce", setup: (p) => p.clock.install() });
    await companion(page).waitFor({ timeout: 4000 }).catch(() => undefined);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await settle(page, 150); // scroll událost přijde až s dalším snímkem
    await page.clock.fastForward(2_000);
    await page.clock.fastForward(200_000);
    await settle(page, 100);
    check("companion reduced: ani po 200 s nechodí, stojí vpravo", (await cState(page)) === "idle" && (await cAnchor(page)) === "right");
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page, 150);
    await page.clock.fastForward(2_000);
    await settle(page, 100);
    const st = { state: await cState(page), anchor: await cAnchor(page), covered: await coveredContent(page) };
    check("companion reduced nahoře: nechodí a nic nezakrývá", st.state !== "walking" && !String(st.anchor).startsWith("→") && st.covered.length === 0, JSON.stringify(st));
    await ctx.close();
  }

  // vypnutí v postranním panelu (preference v localStorage, přežije reload)
  {
    const { ctx, page, errors } = await open("/", { width: 1366, height: 768 });
    const toggle = page.getByTestId("jarvis-companion-toggle");
    check("companion: přepínač je switch, zapnutý", (await toggle.getAttribute("role")) === "switch" && (await toggle.getAttribute("aria-checked")) === "true");
    await toggle.click();
    await settle(page, 200);
    const lane = await lanePadding(page);
    check("companion vypnutý: zmizí i vyhrazený pruh", (await companion(page).count()) === 0 && lane === "0px", lane);
    await page.screenshot({ path: `${OUT}companion-off.png` });
    await page.reload({ waitUntil: "networkidle" });
    await settle(page, 500);
    check("companion vypnutý: zůstane vypnutý po obnovení", (await companion(page).count()) === 0 && (await toggle.getAttribute("aria-checked")) === "false");
    await toggle.click();
    await settle(page, 300);
    check("companion: znovu zapnutý", (await companion(page).count()) === 1);
    check("companion přepínač: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }

  // mobil / tablet: žádný companion, žádné potulování
  for (const [label, width, height] of [["390", 390, 844], ["768", 768, 1024]]) {
    const { ctx, page, errors } = await open("/", { width, height });
    check(`companion @${label}: nezobrazuje se`, (await companion(page).count()) === 0);
    check(`companion @${label}: bez vodorovného přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    if (label === "390") await page.screenshot({ path: `${OUT}companion-mobile-390.png` });
    check(`companion @${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }

  // obrázek se nenačte → CSS záloha hlavy
  {
    const { ctx, page, errors } = await open("/", {
      width: 1366,
      height: 768,
      setup: (p) => p.route(/jarvis-shell\.svg/, (route) => route.fulfill({ status: 404, body: "" })),
    });
    await toBottom(page);
    const figure = page.getByTestId("jarvis-figure");
    const mode = await figure.getAttribute("data-jarvis-asset");
    check("companion: když obrázek selže, ukáže zálohu", mode === "fallback" && (await figure.getByTestId("jarvis-fallback").count()) === 1, mode);
    await page.screenshot({ path: `${OUT}companion-fallback.png` });
    check("companion záloha: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// 25) MRK-15 – vizuální základ: jednotné čárové ikony místo emoji (Řídicí centrum, Dnes, Škola, WoT).
{
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}]/u;
  for (const [path, name] of [["/", "dashboard"], ["/today", "dnes"], ["/school", "škola"], ["/wot", "wot"]]) {
    const { ctx, page, errors } = await open(path);
    await page.waitForTimeout(500);
    const mainText = await page.locator("main").innerText();
    check(`ikony ${name}: žádná funkční emoji v obsahu`, !EMOJI.test(mainText), (mainText.match(EMOJI) || []).join(""));
    const svgs = await page.locator("main svg[data-icon]").evaluateAll((els) => els.map((e) => ({ w: e.getBoundingClientRect().width, sw: e.getAttribute("stroke-width"), hidden: e.getAttribute("aria-hidden") })));
    if (path === "/" || path === "/today") {
      const tiles = await page.locator("main [data-icon-tile]").count();
      check(`ikony ${name}: hlavičky karet s ikonou v rámečku`, tiles >= 3, String(tiles));
    }
    check(`ikony ${name}: jednotný tah a dekorativní (aria-hidden)`, svgs.length > 0 && svgs.every((x) => x.sw === "1.75" && x.hidden === "true"), JSON.stringify(svgs.slice(0, 3)));
    check(`ikony ${name}: bez chyb JS`, errors.length === 0, errors.join("; "));
    if (path === "/") {
      const bell = page.locator('button[aria-label^="Notifikace"] svg[data-icon="bell"]');
      check("ikony shell: zvonek = SVG ikona", (await bell.count()) >= 1);
      await page.screenshot({ path: `${OUT}icons-dashboard.png`, fullPage: true });
    }
    if (path === "/school") await page.screenshot({ path: `${OUT}icons-school.png`, fullPage: true });
    await ctx.close();
  }
}

// 27) MRK-126 – řádek po Hotovo / Splnit / Zrušit plynule zmizí, fokus přejde na souseda (oba režimy pohybu)
for (const reducedMotion of ["no-preference", "reduce"]) {
  const mode = reducedMotion === "reduce" ? "reduce" : "plný pohyb";
  const MOCK = "http://127.0.0.1:8000/__mock";
  const focusInfo = (page) => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName ?? "", row: el?.closest("[data-row-key]")?.getAttribute("data-row-key") ?? null, label: el?.getAttribute("aria-label") || el?.textContent?.trim() || "" };
  });
  const exitAnim = (page, key) => page.evaluate((k) => {
    const row = document.querySelector(`[data-row-key="${k}"][data-row-exiting]`);
    return row ? { anim: getComputedStyle(row).animationName, inert: row.inert } : null;
  }, key);

  // Škola: Splnit → řádek odejde z otevřených, fokus na souseda
  await fetch(`${MOCK}/school/reset`, { method: "POST" });
  {
    const { ctx, page, errors } = await open("/school", { width: 1366, height: 900, reducedMotion });
    await page.locator("details[data-collapsible-group]").first().waitFor({ timeout: 4000 }).catch(() => undefined);
    await page.evaluate(() => document.querySelectorAll("details[data-collapsible-group]").forEach((d) => { d.open = true; }));
    await page.getByRole("button", { name: "Splnit úkol Sada" }).click();
    await page.getByRole("dialog", { name: "Splnit úkol Sada?" }).getByRole("button", { name: "Splnit", exact: true }).click();
    const during = await eventually(() => exitAnim(page, "a-1"), 1000) ? await exitAnim(page, "a-1") : null;
    check(`mizení řádků ${mode}: škola – řádek mizí (${reducedMotion === "reduce" ? "bez animace" : "motion-row-exit"}) a je inert`,
      Boolean(during && during.inert && during.anim === (reducedMotion === "reduce" ? "none" : "motion-row-exit")), JSON.stringify(during));
    const openList = page.getByRole("list", { name: /^(Otevřené úkoly a zkoušky|Starší po termínu)$/ });
    check(`mizení řádků ${mode}: škola – řádek odešel z otevřených`, await eventually(async () => (await openList.locator('[data-row-key="a-1"]').count()) === 0, 3000));
    const f = await eventually(async () => { const x = await focusInfo(page); return x.row && x.row !== "a-1" ? x : null; }, 2000) ? await focusInfo(page) : await focusInfo(page);
    check(`mizení řádků ${mode}: škola – fokus na sousedním řádku (ne body)`, Boolean(f.row && f.row !== "a-1" && f.tag !== "BODY"), JSON.stringify(f));
    check(`mizení řádků ${mode}: škola – bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/school/reset`, { method: "POST" });

  // Připomínky: Hotovo u jednorázové + Zrušit přes dialog – řádek zmizí, fokus na souseda; opakovaná zůstane
  await fetch(`${MOCK}/reminders/reset`, { method: "POST" });
  await fetch(`${MOCK}/reminders/stateful`, { method: "POST" });
  {
    const { ctx, page, errors } = await open("/reminders", { width: 1366, height: 900, reducedMotion });
    const row = (id) => page.locator(`[data-row-key="reminder-${id}"]`);
    await row(2).waitFor({ timeout: 4000 });
    await row(2).getByRole("button", { name: "Hotovo" }).click();
    const during = await eventually(() => exitAnim(page, "reminder-2"), 1000) ? await exitAnim(page, "reminder-2") : null;
    check(`mizení řádků ${mode}: připomínka Hotovo – řádek mizí`, Boolean(during && during.anim === (reducedMotion === "reduce" ? "none" : "motion-row-exit")), JSON.stringify(during));
    check(`mizení řádků ${mode}: připomínka Hotovo – řádek zmizel`, await eventually(async () => (await row(2).count()) === 0, 3000));
    let f = await focusInfo(page);
    await eventually(async () => { f = await focusInfo(page); return Boolean(f.row && f.row !== "reminder-2"); }, 2000);
    check(`mizení řádků ${mode}: připomínka Hotovo – fokus na sousední řádek`, Boolean(f.row && f.row !== "reminder-2"), JSON.stringify(f));
    // Zrušit přes ⋯ a potvrzovací dialog – po zavření dialogu fokus na sousedovi, ne v body
    await page.getByRole("button", { name: "Další akce: Odeslat fakturu" }).click();
    await page.getByRole("menuitem", { name: "Zrušit připomínku: Odeslat fakturu" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Zrušit připomínku", exact: true }).click();
    check(`mizení řádků ${mode}: Zrušit – řádek zmizel a dialog zavřený`, await eventually(async () => (await row(3).count()) === 0 && (await page.getByRole("dialog").count()) === 0, 3000));
    await eventually(async () => { f = await focusInfo(page); return Boolean(f.row && f.row !== "reminder-3"); }, 2000);
    check(`mizení řádků ${mode}: Zrušit – fokus na sousední řádek (ne body)`, Boolean(f.row && f.row !== "reminder-3" && f.tag !== "BODY"), JSON.stringify(f));
    // opakovaná připomínka po Hotovo v seznamu zůstává – bez mizení
    await row(4).getByRole("button", { name: "Hotovo" }).click();
    await page.waitForTimeout(150);
    check(`mizení řádků ${mode}: opakovaná připomínka nemizí`, (await row(4).getAttribute("data-row-exiting")) === null && (await row(4).count()) === 1);
    await page.waitForTimeout(500);
    if (reducedMotion !== "reduce") await page.screenshot({ path: `${OUT}rows-exit-reminders.png` });
    check(`mizení řádků ${mode}: připomínky – bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/reminders/reset`, { method: "POST" });
}
// 26) MRK-125 – jednotné hlavičky stránek: HUD štítek + jeden h1 v PageHeader; mobilní Řídicí centrum bez řádku tlačítek
{
  const PAGES = ["/", "/today", "/planner", "/school", "/school/materials", "/reminders", "/calendar", "/habits", "/goals", "/work",
    "/finance", "/finance/import", "/fitness", "/wot", "/wot/replays", "/wow", "/mff", "/review", "/settings", "/jarvis/settings", "/changes", "/activity", "/memory"];
  const { ctx, page } = await open("/", { width: 1366, height: 900 });
  const bad = [];
  for (const path of PAGES) {
    await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
    const ok = await eventually(() => page.evaluate(() => {
      const headers = document.querySelectorAll("main header[data-page-header]");
      const h1 = document.querySelectorAll("main h1");
      const hud = headers[0]?.querySelector("[data-page-hud]");
      return headers.length === 1 && h1.length === 1 && headers[0].contains(h1[0]) && Boolean(hud?.textContent?.trim());
    }), 4000);
    if (!ok) bad.push(path);
  }
  check("hlavičky: každá stránka má PageHeader s HUD štítkem a jedním h1", bad.length === 0, bad.join(", "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
  const trigger = page.getByRole("button", { name: "Akce dashboardu" });
  await trigger.waitFor();
  const [h1Box, trigBox] = [await page.locator("main h1").boundingBox(), await trigger.boundingBox()];
  check("dashboard mobil: menu ⋯ na řádku nadpisu", Boolean(h1Box && trigBox && Math.abs((trigBox.y + trigBox.height / 2) - (h1Box.y + h1Box.height / 2)) < 16 && trigBox.x + trigBox.width <= 390), JSON.stringify({ h1Box, trigBox }));
  const headerH = await page.locator("main header[data-page-header]").evaluate((el) => el.getBoundingClientRect().height);
  check("dashboard mobil: hlavička bez řádku tlačítek (nižší)", headerH < 110, String(headerH));
  await trigger.focus();
  await page.keyboard.press("Enter");
  check("dashboard mobil: menu klávesnicí – fokus na Upravit dashboard", await eventually(async () => (await focusedName(page)) === "Upravit dashboard"), await focusedName(page));
  await page.keyboard.press("ArrowDown");
  check("dashboard mobil: šipka na Obnovit", (await focusedName(page)) === "Obnovit", await focusedName(page));
  await page.keyboard.press("Enter");
  check("dashboard mobil: Obnovit z menu zavře menu a vrátí fokus", await eventually(async () => (await page.getByRole("menu").count()) === 0 && (await focusedName(page)) === "Akce dashboardu"));
  await page.screenshot({ path: `${OUT}dashboard-mobile-header.png` });
  check("dashboard mobil (hlavička): bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/", { width: 1366, height: 900 });
  check("dashboard desktop: tlačítka v hlavičce, menu ⋯ skryté",
    (await page.getByRole("button", { name: "Upravit dashboard" }).isVisible()) && !(await page.getByRole("button", { name: "Akce dashboardu" }).isVisible()));
  await ctx.close();
}

// 28) MRK-80 – upozornění na telefon v Nastavení (s návodem na zvuk), z Připomínek odkaz
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/settings", { width, height: 900 });
  const push = page.locator("[data-settings-push]");
  await push.waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`push nastavení ${label}: karta upozornění v Nastavení`, (await push.locator("#push-settings").count()) === 1);
  check(`push nastavení ${label}: návod na zvuk na Androidu`, (await push.locator("[data-settings-android-sound] li").count()) === 4);
  check(`push nastavení ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await push.screenshot({ path: `${OUT}settings-push-${label}.png` });
  check(`push nastavení ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/reminders", { width: 1366, height: 900 });
  const link = page.locator("[data-reminders-push-link] a");
  await link.waitFor({ timeout: 4000 }).catch(() => undefined);
  check("push připomínky: místo nastavení jen odkaz do Nastavení", (await page.locator("#push-settings").count()) === 0 && (await link.getAttribute("href")) === "/settings#push");
  await link.click();
  check("push připomínky: odkaz vede na kartu v Nastavení", await eventually(async () => page.url().endsWith("/settings#push") && (await page.locator("#push-settings").count()) === 1, 4000), page.url());
  check("push připomínky: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28c) MRK-248 – Nastavení → Historie doručení podle zařízení (fáze, pokusy, bez obsahu)
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/settings", { width, height: 900 });
  const card = page.locator("[data-delivery-history]");
  await card.locator("[data-delivery-item]").first().waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`historie doručení ${label}: zařízení a tři doručení`,
    (await card.locator("[data-delivery-device]").count()) === 1 && (await card.locator("[data-delivery-item]").count()) === 3);
  check(`historie doručení ${label}: fáze odlišené`,
    (await card.locator('[data-delivery-stage="opened"]').getByText("Otevřeno na zařízení", { exact: true }).count()) === 1
    && (await card.locator('[data-delivery-stage="handed"]').getByText("Předáno push službě", { exact: true }).count()) >= 1
    && (await card.locator('[data-delivery-stage="failed"]').getByText("Nedoručeno", { exact: true }).count()) === 1);
  check(`historie doručení ${label}: přečteno v aplikaci zvlášť`,
    (await card.locator('[data-delivery-stage="opened"] [data-delivery-read]').textContent())?.includes("ano") === true);
  const retry = card.locator('[data-delivery-stage="handed"] [data-delivery-attempts]');
  await retry.locator("summary").click();
  check(`historie doručení ${label}: pokusy s opakováním a chybou`,
    (await retry.textContent())?.includes("2. pokus · automatické opakování · předáno") === true
    && (await retry.textContent())?.includes("odpověď služby 503") === true);
  check(`historie doručení ${label}: důvod nedoručení česky`,
    (await card.locator('[data-delivery-stage="failed"]').getByText("Důvod: vyčerpané pokusy (síť (Timeout))").count()) === 1);
  check(`historie doručení ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await card.screenshot({ path: `${OUT}delivery-history-${label}.png` });
  check(`historie doručení ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28b) MRK-241 – Nastavení → Export dat: výběr modulu, období, stažení; Finance jen s PINem
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  await fetch(`${MOCK_API}/__mock/exports/reset`);
  const { ctx, page, errors } = await open("/settings", { width, height: 900 });
  const card = page.locator("[data-export-card]");
  const select = card.locator("[data-export-module]");
  await select.waitFor({ timeout: 4000 }).catch(() => undefined);
  const options = await select.locator("option").allTextContents();
  check(`export ${label}: moduly + Finance zvlášť (s PINem)`, options.length === 4 && options[3] === "Finance (s PINem)", options.join(" | "));
  check(`export ${label}: bez PINu u běžného modulu`, (await card.locator("[data-export-pin]").count()) === 0);
  await card.locator("[data-export-from]").fill("2027-02-01");
  await card.locator("[data-export-to]").fill("2027-01-01");
  check(`export ${label}: obrácené období = chyba a tlačítko vypnuté`,
    (await card.getByText("Začátek období je po jeho konci.").count()) === 1 && (await card.locator("[data-export-download]").isDisabled()));
  await card.locator("[data-export-from]").fill("");
  await select.selectOption("school");
  const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await card.locator("[data-export-download]").click();
  const download = await dl;
  check(`export ${label}: stažení se jménem ze serveru`, download?.suggestedFilename() === "standa-hub-school-20270110-090000.zip", download?.suggestedFilename());
  check(`export ${label}: hláška s počtem záznamů`, await eventually(async () => (await card.locator("[data-export-done]").textContent())?.includes("12 záznamů"), 4000));
  await select.selectOption("finance");
  check(`export ${label}: Finance ukáže pole PIN`, (await card.locator("[data-export-pin]").count()) === 1);
  await card.locator("[data-export-download]").click();
  check(`export ${label}: Finance bez PINu nic neodešle`, (await card.locator("[data-export-error]").textContent()) === "Export Finance vyžaduje PIN.");
  await card.locator("[data-export-pin]").fill("1111");
  await card.locator("[data-export-download]").click();
  check(`export ${label}: špatný PIN = chyba`, await eventually(async () => (await card.locator("[data-export-error]").textContent()) === "Nesprávný PIN.", 4000));
  await card.locator("[data-export-pin]").fill("4821");
  const dl2 = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await card.locator("[data-export-download]").click();
  check(`export ${label}: Finance po PINu stáhne`, (await dl2)?.suggestedFilename()?.startsWith("standa-hub-finance-") === true);
  const calls = (await (await fetch(`${MOCK_API}/__mock/exports`)).json()).calls;
  check(`export ${label}: Finance jen přes autorizovaný endpoint`,
    calls.filter((c) => c.module === "finance").every((c) => c.authorized) && calls.filter((c) => c.module === "finance").length === 2,
    JSON.stringify(calls));
  check(`export ${label}: běžný export bez PINu`, calls.filter((c) => c.module === "school").every((c) => c.body.pin === undefined));
  check(`export ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await card.locator("[data-export-pin]").fill("");
  await card.screenshot({ path: `${OUT}export-${label}.png` });
  check(`export ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28a) MRK-184 – Jarvis → Osobnost: šest posuvníků, hotové profily, uložení, obnovení výchozích, budoucí sekce
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  await fetch(`${MOCK}/__mock/personality/reset`);
  const { ctx, page, errors } = await open("/jarvis/settings", { width, height: 900 });
  const card = page.getByTestId("jarvis-personality");
  await card.locator('input[type="range"]').first().waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`osobnost ${label}: šest posuvníků`, (await card.locator('input[type="range"]').count()) === 6);
  const presets = card.getByTestId("jarvis-presets");
  const pressed = async () => (await presets.locator('button[aria-pressed="true"]').textContent())?.trim();
  const save = card.getByRole("button", { name: "Uložit" });
  check(`osobnost ${label}: výchozí profil, nic k uložení`, (await pressed()) === "Výchozí" && (await save.isDisabled()));
  await presets.getByRole("button", { name: "Tichý" }).click();
  check(`osobnost ${label}: profil Tichý nastaví posuvníky`, (await pressed()) === "Tichý" && (await card.locator("#jarvis-trait-talkativeness").inputValue()) === "5" && !(await save.isDisabled()));
  await card.locator("#jarvis-trait-sarcasm").fill("55");
  check(`osobnost ${label}: ruční změna = Vlastní`, (await pressed()) === "Vlastní");
  await save.click();
  const calls = async () => (await (await fetch(`${MOCK}/__mock/personality`)).json()).calls;
  check(`osobnost ${label}: uložení pošle celý profil`, await eventually(async () => {
    const c = await calls();
    return c.length === 1 && c[0].method === "PUT" && c[0].traits.sarcasm === 55 && c[0].traits.talkativeness === 5;
  }, 4000), JSON.stringify(await calls()));
  check(`osobnost ${label}: po uložení stav Uloženo`, await eventually(async () => (await card.textContent()).includes("Uloženo") && (await save.isDisabled()), 4000));
  if (label === "desktop") await page.screenshot({ path: `${OUT}jarvis-personality-desktop.png`, fullPage: true });
  await card.getByRole("button", { name: "Obnovit výchozí" }).click();
  check(`osobnost ${label}: obnovení výchozích`, await eventually(async () => (await pressed()) === "Výchozí" && (await card.locator("#jarvis-trait-sarcasm").inputValue()) === "45", 4000));
  check(`osobnost ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (label === "mobil") await page.screenshot({ path: `${OUT}jarvis-personality-mobile.png`, fullPage: true });
  await page.getByRole("tab", { name: "Hlas" }).click();
  check(`osobnost ${label}: budoucí sekce Hlas = připravujeme`, (await page.getByTestId("jarvis-section-voice").textContent()).includes("připravujeme"));
  if (label === "desktop") check("osobnost desktop: v navigaci svítí Nastavení", (await page.locator('aside a[href="/settings"][aria-current="page"]').count()) === 1);
  if (label === "desktop") {
    await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
    const link = page.locator('[data-settings-jarvis] a[href="/jarvis/settings"]');
    await link.waitFor({ timeout: 4000 }).catch(() => undefined);
    check("osobnost desktop: Nastavení odkazuje na Nastavení Jarvise", (await link.count()) === 1);
  }
  check(`osobnost ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28a3) MRK-257 – zdroje v odpovědi Jarvise: klikatelné, stáří dat, výpočet vs. fakt, chybějící data, žádný cizí odkaz
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/ai", { width, height: width > 500 ? 900 : 844 });
  if (width > 500) {
    await page.getByRole("complementary", { name: "Konverzace" }).getByRole("button", { name: "+ Nový chat" }).click();
    await page.waitForTimeout(600);
  }
  await aiSend(page, "Kdy mám zápočet z fyziky?");
  const box = page.locator("[data-answer-sources]").last();
  check(`zdroje ${label}: pod odpovědí`, await eventually(() => box.isVisible(), 6000));
  const links = box.getByRole("link");
  check(`zdroje ${label}: 3 ověřené odkazy (cizí zahozen)`, (await links.count()) === 3, String(await links.count()));
  const hrefs = await links.evaluateAll((els) => els.map((e) => e.getAttribute("href")));
  check(`zdroje ${label}: jen interní cesty`, hrefs.every((h) => /^\/(school|goals)\?/.test(h || "")), hrefs.join(","));
  check(`zdroje ${label}: stáří a zastaralost`, (await box.innerText()).includes("aktualizováno 28. 12. 2026")
    && (await box.locator("[data-source-stale]").count()) === 1 && (await box.innerText()).includes("možná zastaralé"));
  check(`zdroje ${label}: výpočet odlišen`, (await box.innerText()).includes("Cíl · výpočet"));
  check(`zdroje ${label}: chybějící data`, (await box.locator("[data-answer-missing]").innerText()).includes("připomínky"));
  check(`zdroje ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await box.screenshot({ path: `${OUT}ai-sources-${label === "mobil" ? "mobile" : "desktop"}.png` });
  // MRK-265: náhled použitého kontextu – sbalený, po rozbalení oblasti a nástroje, neplatný název zahozen
  const ctxBox = page.locator("[data-answer-context]").last();
  check(`kontext ${label}: souhrn pod odpovědí`, (await ctxBox.locator("summary").innerText()).includes("3 oblasti · 2 nástroje"));
  await ctxBox.locator("summary").click();
  check(`kontext ${label}: nástroje a bez dat`, (await ctxBox.locator("[data-context-tool]").count()) === 2
    && (await ctxBox.innerText()).includes("připomínky (bez dat)") && !(await ctxBox.innerText()).includes("script"));
  await ctxBox.screenshot({ path: `${OUT}ai-context-${label === "mobil" ? "mobile" : "desktop"}.png` });
  await links.first().click();
  check(`zdroje ${label}: odkaz otevře záznam`, await eventually(() => new URL(page.url()).pathname === "/school" && new URL(page.url()).searchParams.get("exam") === "1", 5000), page.url());
  check(`zdroje ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28a1) MRK-258 – Jarvis → Limity AI: využití (odhad, ne faktura), nepovolený Vision model, validace, uložení
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  await fetch(`${MOCK}/__mock/budget/reset`);
  const { ctx, page, errors } = await open("/jarvis/settings", { width, height: 900 });
  await page.getByRole("tab", { name: "Limity AI" }).click();
  const card = page.getByTestId("jarvis-budget");
  await card.getByTestId("jarvis-budget-usage").waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`limity AI ${label}: čtyři ukazatele využití`, (await card.getByTestId("jarvis-budget-usage").locator("li").count()) === 4);
  check(`limity AI ${label}: využití je odhad, ne faktura`, (await card.getByTestId("jarvis-budget-disclaimer").textContent()).includes("ne faktura"));
  check(`limity AI ${label}: dnešní volání 412 z 500`, (await card.getByTestId("jarvis-budget-usage").textContent()).includes("412 z 500"));
  check(`limity AI ${label}: upozornění na nepovolený Vision model`, (await card.getByTestId("jarvis-budget-blocked").textContent()).includes("meta-llama/vision-demo"));
  const save = card.getByRole("button", { name: "Uložit limity" });
  check(`limity AI ${label}: beze změny nic k uložení`, await save.isDisabled());
  await card.getByTestId("jarvis-budget-daily_calls").fill("-5");
  check(`limity AI ${label}: neplatný limit zablokuje uložení`, await save.isDisabled() && (await card.textContent()).includes("Celé číslo 0–"));
  await card.getByTestId("jarvis-budget-daily_calls").fill("200");
  await card.getByTestId("jarvis-budget-models").fill("openai/gpt-oss-120b\nmeta-llama/vision-demo");
  await save.click();
  const calls = async () => (await (await fetch(`${MOCK}/__mock/budget`)).json()).calls;
  check(`limity AI ${label}: uložení pošle limity i modely`, await eventually(async () => {
    const c = await calls();
    return c.length === 1 && c[0].daily_calls === 200 && c[0].allowed_models.length === 2 && c[0].monthly_tokens === 6000000;
  }, 4000), JSON.stringify(await calls()));
  check(`limity AI ${label}: po uložení Uloženo a bez upozornění`, await eventually(async () =>
    (await card.textContent()).includes("Uloženo") && (await card.getByTestId("jarvis-budget-blocked").count()) === 0, 4000));
  check(`limity AI ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}jarvis-budget-${label === "desktop" ? "desktop" : "mobile"}.png`, fullPage: true });
  check(`limity AI ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28a2) MRK-168 – „Špatná odpověď“ v chatu (desktop i mobil) → Nastavení → Jarvis → Nahlášené odpovědi → test + scénář
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/ai", { width, height: width > 500 ? 900 : 844 });
  const rail = page.getByRole("complementary", { name: "Konverzace" });
  if (width > 500) {
    await rail.getByRole("button", { name: "+ Nový chat" }).click();
    await page.waitForTimeout(600);
  }
  await aiSend(page, "Ahoj, jak se máš?");
  const report = page.getByRole("button", { name: "Špatná odpověď" }).last();
  check(`feedback ${label}: u odpovědi je „Špatná odpověď“`, await eventually(() => report.isVisible(), 5000));
  await report.click();
  const form = page.getByRole("form", { name: "Nahlásit špatnou odpověď" });
  await form.getByLabel(/Co bylo špatně/).fill(`Měl se podívat do Aktivity (${label}).`);
  if (label === "desktop") await page.screenshot({ path: `${OUT}ai-feedback-form-desktop.png` });
  await form.getByRole("button", { name: "Nahlásit" }).click();
  check(`feedback ${label}: nahlášeno`, await eventually(() => page.getByText(/Nahlášeno – díky/).isVisible(), 4000));
  check(`feedback ${label}: chat bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (label === "mobil") await page.screenshot({ path: `${OUT}ai-feedback-mobile.png` });

  await page.goto(`${BASE}/jarvis/settings`, { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: /Nahlášené odpovědi/ }).click();
  const item = page.getByRole("list", { name: "Nahlášené odpovědi" }).locator("li").filter({ hasText: `(${label})` }).first();
  check(`feedback ${label}: v přehledu s dotazem, poznámkou a souhrnem`, await eventually(() => item.isVisible(), 4000)
    && (await item.innerText()).includes("Ahoj, jak se máš?") && (await item.innerText()).includes("Router: areas"));
  const toTest = item.getByRole("button", { name: "Převést na test" });
  check(`feedback ${label}: bez nástroje nejde převést na test`, await toTest.isDisabled());
  await item.getByRole("button", { name: "get_recent_activity" }).click();
  // Závod z review/CI: PATCH na serveru proběhne, ale odpověď podržíme, dokud se nenačte záložka „Převedeno na test“.
  // Pozdě doručené uložení pak nesmí přepsat nově načtený výpis (dřív položka zmizela a ukázal se prázdný stav).
  let releasePatch, patchApplied;
  const held = new Promise((resolve) => (releasePatch = resolve));
  // MRK-192: záložku přepnout až po zápisu na serveru – jinak GET výpisu občas předběhne PATCH (flaky v CI)
  const applied = new Promise((resolve) => (patchApplied = resolve));
  const patchRoute = /:8000\/ai\/feedback\/\d+$/;
  await page.route(patchRoute, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const response = await route.fetch();
    patchApplied();
    await held;
    await route.fulfill({ response });
  });
  await toTest.click();
  await Promise.race([applied, page.waitForTimeout(4000)]);
  await page.getByRole("tab", { name: /Převedeno na test/ }).click();
  const tested = page.getByRole("list", { name: "Nahlášené odpovědi" }).locator("li").filter({ hasText: `(${label})` }).first();
  const shownBeforeSave = await eventually(() => tested.isVisible(), 4000);
  releasePatch();
  await page.waitForTimeout(1000);
  await page.unroute(patchRoute);
  check(`feedback ${label}: převedeno na test (i když uložení doběhne po přepnutí záložky)`,
    shownBeforeSave && (await tested.isVisible()));
  if (label === "desktop") {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 4000 }).catch(() => null),
      tested.getByRole("button", { name: "Stáhnout scénář" }).click(),
    ]);
    check("feedback desktop: scénář se stáhne jako feedback-N.json", /^feedback-\d+\.json$/.test(download?.suggestedFilename() ?? ""), download?.suggestedFilename());
    await page.screenshot({ path: `${OUT}jarvis-feedback-desktop.png`, fullPage: true });
  } else {
    check("feedback mobil: přehled bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}jarvis-feedback-mobile.png`, fullPage: true });
  }
  check(`feedback ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 28b) MRK-170 – Nastavení → Hlídání (Proactive Engine): stav pravidel, vypnutí, push, parametr; Odložit ve zvonku
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  await fetch(`${MOCK}/__mock/watch/reset`);
  const { ctx, page, errors } = await open("/settings", { width, height: 900 });
  const card = page.getByTestId("watch-rules");
  await card.waitFor({ timeout: 4000 }).catch(() => undefined);
  await card.locator('[data-testid^="watch-rule-"]').first().waitFor({ timeout: 4000 }).catch(() => undefined);
  check(`hlídání ${label}: karta se seznamem pravidel`, (await card.locator('[data-testid^="watch-rule-"]').count()) === 5);
  const absence = card.getByTestId("watch-rule-school.absence_limit");
  check(`hlídání ${label}: stav otevřené / odložené`, (await absence.textContent()).includes("1 odložené") && (await absence.textContent()).includes("každou hodinu"));
  const trading = card.getByTestId("watch-rule-trading.paper");
  check(`hlídání ${label}: pravidlo vypnutého modulu nejde přepnout`,
    (await trading.textContent()).includes("Modul je vypnutý") && (await card.getByTestId("watch-toggle-trading.paper").isDisabled()));
  check(`hlídání ${label}: přepínače ≥ 24 px a s popiskem`, await card.locator('[role="switch"]').evaluateAll((els) =>
    els.every((el) => el.getBoundingClientRect().height >= 24 && el.getAttribute("aria-label"))));
  check(`hlídání ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await card.screenshot({ path: `${OUT}settings-watch-${label}.png` });
  if (label === "desktop") {
    const toggle = card.getByTestId("watch-toggle-school.absence_limit");
    await toggle.click();
    check("hlídání: vypnutí pravidla", await eventually(async () => (await toggle.getAttribute("aria-checked")) === "false" && (await absence.textContent()).includes("Vypnuto"), 4000));
    check("hlídání: vypnuté pravidlo skryje push", (await card.getByTestId("watch-push-school.absence_limit").count()) === 0);
    const horizon = card.getByTestId("watch-param-school.deadline_collision-horizon_days");
    await horizon.fill("400");
    check("hlídání: hodnota mimo rozsah se neuloží", (await card.getByText("1–180").count()) === 1 && (await card.getByRole("button", { name: "Uložit" }).count()) === 0);
    await horizon.fill("30");
    await card.getByRole("button", { name: "Uložit" }).click();
    const calls = async () => (await (await fetch(`${MOCK}/__mock/watch`)).json()).calls;
    check("hlídání: PATCH s parametrem a zapnutím", await eventually(async () => JSON.stringify(await calls()) === JSON.stringify([
      { id: "school.absence_limit", body: { enabled: false } }, { id: "school.deadline_collision", body: { params: { horizon_days: 30 } } }]), 4000),
      JSON.stringify(await calls()));
    // MRK-171: hraní před zkouškou – dva parametry, hodiny s desetinnou čárkou
    const hoursField = card.getByTestId("watch-param-computer.gaming_before_exam-hours_threshold");
    check("hlídání: hraní před zkouškou má dny i hodiny", (await card.getByTestId("watch-param-computer.gaming_before_exam-days_before").inputValue()) === "5"
      && (await hoursField.inputValue()) === "2");
    await hoursField.fill("1,5");
    await card.getByTestId("watch-rule-computer.gaming_before_exam").getByRole("button", { name: "Uložit" }).click();
    check("hlídání: limit hraní 1,5 h se uloží jako číslo", await eventually(async () => JSON.stringify((await calls()).at(-1))
      === JSON.stringify({ id: "computer.gaming_before_exam", body: { params: { hours_threshold: 1.5 } } }), 4000), JSON.stringify(await calls()));
    await card.screenshot({ path: `${OUT}settings-watch-changed.png` });
  }
  check(`hlídání ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  await fetch(`${MOCK}/__mock/watch/reset`);
  const { ctx, page, errors } = await open("/", { width: 1366, height: 900 });
  await page.locator('button[aria-label^="Notifikace"]').click();
  const panel = page.getByRole("dialog", { name: "Notifikace" });
  const snooze = panel.locator('[data-testid^="notification-snooze-"]').first();
  await snooze.waitFor({ timeout: 4000 }).catch(() => undefined);
  const before = await panel.locator('[data-testid^="notification-snooze-"]').count();
  const id = Number((await snooze.getAttribute("data-testid")).split("-").pop());
  await snooze.click();
  const snoozed = async () => (await (await fetch(`${MOCK}/__mock/watch`)).json()).snoozed;
  check("odložení: POST snooze na 24 h", await eventually(async () => JSON.stringify(await snoozed()) === JSON.stringify([{ id, hours: 24 }]), 4000),
    JSON.stringify(await snoozed()));
  check("odložení: upozornění zmizí ze seznamu", await eventually(async () => (await panel.locator('[data-testid^="notification-snooze-"]').count()) === before - 1, 4000));
  check("odložení: bez chyb JS", errors.length === 0, errors.join("; "));
  await fetch(`${MOCK}/__mock/watch/reset`);
  await ctx.close();
}

// 28) MRK-81 – návrhy otázek pro Jarvise: prázdný chat podle modulů (nikdy Finance), „Zeptej se Jarvise" na stránkách
{
  const { ctx, page, errors } = await open("/ai", { width: 1366, height: 900 });
  const rail = page.getByRole("complementary", { name: "Konverzace" });
  await rail.getByRole("button", { name: "+ Nový chat" }).click();
  const list = page.getByRole("list", { name: "Návrhy otázek" });
  await list.waitFor({ timeout: 5000 }).catch(() => undefined);
  const items = await list.getByRole("button").allInnerTexts();
  check("ai návrhy: nejvýš 6, žádná Finance", items.length >= 4 && items.length <= 6 && !items.some((t) => /financ|bilanc|peníz/i.test(t)), items.join(" | "));
  await list.getByRole("button", { name: "Jak jsem na tom s cíli?" }).click();
  check("ai návrhy: klik vloží otázku do pole (neodešle)", (await page.getByLabel("Zpráva pro Standa AI").inputValue()) === "Jak jsem na tom s cíli?");
  check("ai návrhy: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/school", { width, height: 900 });
  const card = page.locator('[data-ask-jarvis="school"]');
  await card.waitFor({ timeout: 5000 }).catch(() => undefined);
  const links = card.getByRole("link");
  check(`zeptej se ${label}: karta ve Škole s otázkami`, (await links.count()) >= 2 && (await links.first().getAttribute("href")).startsWith("/ai?ask="));
  check(`zeptej se ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await card.screenshot({ path: `${OUT}ask-jarvis-school-${label}.png` });
  if (label === "desktop") {
    const prompt = await links.first().innerText();
    await links.first().click();
    await page.waitForURL("**/ai**", { timeout: 5000 }).catch(() => undefined);
    const input = page.getByLabel("Zpráva pro Standa AI");
    check("zeptej se: chat s předvyplněnou otázkou", await eventually(async () => (await input.inputValue()) === prompt, 5000), await input.inputValue().catch(() => ""));
    check("zeptej se: ?ask= zmizí z adresy", await eventually(async () => !page.url().includes("ask="), 3000), page.url());
  }
  check(`zeptej se ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
for (const path of ["/goals", "/wot", "/habits"]) {
  const { ctx, page } = await open(path, { width: 1366, height: 900 });
  const card = page.locator("[data-ask-jarvis]");
  check(`zeptej se ${path}: karta s otázkami`, await eventually(async () => (await card.getByRole("link").count()) >= 1, 5000));
  await ctx.close();
}

// 29) MRK-117 – Paměť: druh a platnost u vzpomínky, filtr vypršelých, dočasná vzpomínka při přidání
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const posted = [];
  const { ctx, page, errors } = await open("/memory", {
    width, height: 900,
    setup: async (p) => p.route("**/memory", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posted.push(JSON.parse(route.request().postData() || "{}"));
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "ok", id: 99 }) });
    }),
  });
  const list = page.getByRole("list", { name: "Poznámky paměti" });
  await list.waitFor({ timeout: 5000 }).catch(() => undefined);
  const sick = list.locator('[data-search-target="memory-90"]');
  check(`paměť ${label}: dočasná vzpomínka má druh a platnost`, (await sick.locator('[data-memory-kind="temporary"]').innerText()) === "Dočasná" && (await sick.locator('[data-memory-validity="valid"]').innerText()).startsWith("Platí do"));
  const old = list.locator('[data-search-target="memory-91"]');
  check(`paměť ${label}: vypršelá je odlišená`, (await old.locator('[data-memory-validity="expired"]').innerText()).startsWith("Vypršela"));
  await page.getByLabel("Platnost").selectOption("expired");
  check(`paměť ${label}: filtr Vypršelé`, await eventually(async () => (await list.locator("li[data-search-target]").count()) === 1 && (await list.locator('[data-search-target="memory-91"]').count()) === 1, 3000));
  await page.getByLabel("Platnost").selectOption("all");
  check(`paměť ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}memory-kinds-${label}.png`, fullPage: true });
  if (label === "desktop") {
    const form = page.locator("form").last();
    await form.getByLabel("Obsah").fill("Tento týden mám zkouškové.");
    await form.getByLabel("Druh").selectOption("temporary");
    await form.getByRole("button", { name: "Uložit poznámku" }).click();
    check("paměť: dočasná bez platnosti = chyba, nic se neodešle", (await form.innerText()).includes("potřebuje datum platnosti") && posted.length === 0);
    await form.getByLabel("Platí do").fill("2099-12-31T18:00");
    await form.getByRole("button", { name: "Uložit poznámku" }).click();
    check("paměť: odešle druh a platnost (UTC ISO)", await eventually(() => posted.length === 1 && posted[0].kind === "temporary" && /^2099-12-31T\d\d:00:00\.000Z$/.test(posted[0].expires_at), 3000), JSON.stringify(posted));
  }
  check(`paměť ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 29b) MRK-111 – Paměť: stav platnosti, zdroj, odkazy na nahrazenou / nahrazující vzpomínku, ruční změna stavu
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const patched = [];
  const { ctx, page, errors } = await open("/memory", {
    width, height: 900,
    setup: async (p) => p.route("**/memory/*", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      patched.push({ url: route.request().url(), body: JSON.parse(route.request().postData() || "{}") });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "ok" }) });
    }),
  });
  const list = page.getByRole("list", { name: "Poznámky paměti" });
  await list.waitFor({ timeout: 5000 }).catch(() => undefined);
  const oldRow = list.locator('[data-search-target="memory-92"]');
  const newRow = list.locator('[data-search-target="memory-93"]');
  const consideredRow = list.locator('[data-search-target="memory-94"]');
  check(`paměť stav ${label}: nahrazená má štítek a odkaz na novou`,
    (await oldRow.locator('[data-memory-status="superseded"]').innerText()) === "Nahrazeno"
      && (await oldRow.locator('[data-memory-link="superseded-by"] a').getAttribute("href")) === "/memory?memory=93");
  check(`paměť stav ${label}: nová odkazuje na nahrazenou a ukazuje zdroj`,
    (await newRow.locator('[data-memory-link="supersedes"] a').getAttribute("href")) === "/memory?memory=92"
      && (await newRow.innerText()).includes("Zdroj: chat s Jarvisem")
      && (await newRow.locator("[data-memory-status]").count()) === 0);
  check(`paměť stav ${label}: zvažovaná má štítek`, (await consideredRow.locator('[data-memory-status="considered"]').innerText()) === "Zvažováno");
  check(`paměť stav ${label}: starší vzpomínka bez zdroje`, (await list.locator('[data-search-target="memory-1"]').innerText()).includes("Zdroj: neznámý"));
  const linkBox = await newRow.locator('[data-memory-link="supersedes"] a').boundingBox();
  check(`paměť stav ${label}: odkaz je dost velký na dotyk`, Boolean(linkBox && linkBox.height >= 40), JSON.stringify(linkBox));
  await page.getByLabel("Stav", { exact: true }).first().selectOption("valid");
  check(`paměť stav ${label}: filtr Platné pro AI skryje nahrazenou`, await eventually(async () => (await list.locator('[data-search-target="memory-92"]').count()) === 0 && (await list.locator('[data-search-target="memory-93"]').count()) === 1, 3000));
  await page.getByLabel("Stav", { exact: true }).first().selectOption("superseded");
  check(`paměť stav ${label}: filtr Nahrazeno`, await eventually(async () => (await list.locator("li[data-search-target]").count()) === 1, 3000));
  await page.getByLabel("Stav", { exact: true }).first().selectOption("all");
  check(`paměť stav ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}memory-status-${label}.png`, fullPage: true });
  if (label === "desktop") {
    await consideredRow.getByRole("button", { name: "Upravit" }).click();
    const form = consideredRow.locator("form");
    check("paměť stav: úprava ukazuje aktuální stav", (await form.getByLabel("Stav").inputValue()) === "considered");
    await form.getByLabel("Stav").selectOption("cancelled");
    await form.getByRole("button", { name: "Uložit změny" }).click();
    check("paměť stav: ruční změna stavu odešle status", await eventually(() => patched.length === 1 && patched[0].url.endsWith("/memory/94") && patched[0].body.status === "cancelled", 3000), JSON.stringify(patched));
    await oldRow.getByRole("button", { name: "Upravit" }).click();
    check("paměť stav: nahrazená nemá výběr stavu", (await oldRow.locator("form select").count()) === 0 && (await oldRow.innerText()).includes("vrátíš jen zrušením nahrazení"));
  }
  check(`paměť stav ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 30) MRK-127 – World of Warcraft: alti s postupem k cíli, přidání postavy, cílový level, odebrání, bez klíčů návod
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/wow/reset`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wow", { width, height: 900 });
    const list = page.getByRole("list", { name: "WoW postavy" });
    await list.waitFor({ timeout: 5000 }).catch(() => undefined);
    check(`wow ${label}: seznam postav (nejvyšší level nahoře)`, (await list.locator("li[data-row-key]").count()) === 3 && (await list.locator("li[data-row-key]").first().innerText()).includes("Jaina"));
    const thrall = list.locator('[data-search-target="wowchar-1"]');
    check(`wow ${label}: level a zbývá do cíle`, (await thrall.locator("[data-wow-level]").innerText()) === "Level 42 / 60 · zbývá 18");
    check(`wow ${label}: progress k cíli`, (await thrall.getByRole("progressbar").getAttribute("aria-valuenow")) === "70");
    check(`wow ${label}: profese a třída`, (await thrall.innerText()).includes("Mining 150/225") && (await thrall.innerText()).includes("Shaman"));
    check(`wow ${label}: nenalezená postava je označená`, (await list.locator('[data-search-target="wowchar-3"]').innerText()).includes("postava nenalezena"));
    check(`wow ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wow-${label}.png`, fullPage: true });
    check(`wow ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/wow", { width: 1366, height: 900 });
    const list = page.getByRole("list", { name: "WoW postavy" });
    await list.waitFor({ timeout: 5000 }).catch(() => undefined);
    const form = page.locator('section[aria-labelledby="wow-add"]');
    await form.getByLabel("Jméno postavy").fill("x1");
    await form.getByRole("button", { name: "Přidat postavu" }).click();
    check("wow: neplatné jméno = chyba u pole, nic se neodešle", (await form.innerText()).includes("2–12 písmen") && (await list.locator("li[data-row-key]").count()) === 3);
    await form.getByLabel("Jméno postavy").fill("Sylvanas");
    await form.getByLabel("Realm").fill("Pyrewood Village");
    await form.getByLabel("Cílový level").fill("60");
    await form.getByRole("button", { name: "Přidat postavu" }).click();
    check("wow: přidaná postava v seznamu", await eventually(async () => (await list.locator("li[data-row-key]").count()) === 4, 4000));
    check("wow: hláška o přidání", await eventually(async () => (await page.getByRole("status").filter({ hasText: "Sylvanas přidaná" }).count()) === 1, 3000));
    // Codex review #91: Obnovit vše s nenalezenou postavou = upozornění s počty, ne „vše aktualizováno"
    await page.getByRole("button", { name: "Obnovit vše" }).click();
    check("wow: Obnovit vše hlásí i selhání", await eventually(async () => (await page.locator("main").innerText()).includes("Aktualizováno: 3 · selhalo: 1× nenalezeno."), 4000));
    // cílový level přes ⋯
    await page.getByRole("button", { name: "Další akce: Thrallík" }).click();
    await page.getByRole("menuitem", { name: "Nastavit cílový level: Thrallík" }).click();
    await page.getByLabel("Cílový level: Thrallík").fill("40");
    await page.getByLabel("Cílový level: Thrallík").press("Enter");
    check("wow: nový cíl → cíl splněn", await eventually(async () => (await list.locator('[data-search-target="wowchar-1"] [data-wow-level]').innerText()) === "Level 42 / 40 · cíl splněn", 4000));
    // odebrání s potvrzením
    await page.getByRole("button", { name: "Další akce: Rexxar" }).click();
    await page.getByRole("menuitem", { name: "Přestat sledovat: Rexxar" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Přestat sledovat" }).click();
    check("wow: odebraná postava zmizí", await eventually(async () => (await list.locator('[data-search-target="wowchar-3"]').count()) === 0, 4000));
    check("wow (akce): bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/wow/reset?configured=0`, { method: "POST" });
  {
    const { ctx, page, errors } = await open("/wow", { width: 390, height: 844 });
    const setup = page.locator("[data-wow-setup]");
    check("wow bez klíčů: návod na Blizzard API", await eventually(async () => (await setup.count()) === 1 && (await setup.innerText()).includes("BATTLENET_CLIENT_ID"), 5000));
    check("wow bez klíčů: Obnovit vypnuté", await page.getByRole("button", { name: "Obnovit vše" }).isDisabled());
    await page.screenshot({ path: `${OUT}wow-setup-mobil.png`, fullPage: true });
    check("wow bez klíčů: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  // MRK-130: WoW Forever – bez realmu, postava = jméno + příjmení
  await fetch(`${MOCK}/wow/reset?forever=1`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wow", { width, height: 900 });
    const list = page.getByRole("list", { name: "WoW postavy" });
    await list.waitFor({ timeout: 5000 }).catch(() => undefined);
    const form = page.locator('section[aria-labelledby="wow-add"]');
    check(`wow forever ${label}: bez pole Realm`, (await form.getByLabel("Realm").count()) === 0 && (await form.innerText()).includes("Jméno i příjmení"));
    if (label === "desktop") {
      await form.getByLabel("Jméno postavy").fill("Zareth M4lgrave");
      await form.getByRole("button", { name: "Přidat postavu" }).click();
      check("wow forever: neplatné příjmení = chyba, nic se neodešle", (await form.innerText()).includes("každé 2–12 písmen") && (await list.locator("li[data-row-key]").count()) === 3);
      await form.getByLabel("Jméno postavy").fill("zareth malgrave");
      await form.getByRole("button", { name: "Přidat postavu" }).click();
      const row = list.locator("li[data-row-key]").filter({ hasText: "Zareth Malgrave" });
      check("wow forever: postava jméno + příjmení v seznamu", await eventually(async () => (await row.count()) === 1 && (await row.innerText()).includes("Forever · Normal"), 4000));
    }
    check(`wow forever ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wow-forever-${label}.png`, fullPage: true });
    check(`wow forever ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/wow/reset`, { method: "POST" });
}

// 31) MRK-131 – Jarvis HUD: arc reaktor ve znaku, start systému (?boot=1), zaměřovač, skleněné panely, zaměřené menu
{
  const { ctx, page, errors } = await open("/?boot=1", { width: 1366, height: 900, delayPath: "/__hud-none" }); // bez čekání na networkidle – start trvá < 2 s
  const boot = page.locator("[data-boot-sequence]");
  check("hud: start systému se ukáže (?boot=1)", await eventually(async () => (await boot.count()) === 1, 3000));
  check("hud: start má pozdrav a stav", await eventually(async () => /Stando/.test(await boot.innerText().catch(() => "")) && (await boot.innerText().catch(() => "")).includes("Všechny systémy online"), 2000));
  check("hud: start neblokuje klikání", (await boot.evaluate((el) => getComputedStyle(el).pointerEvents).catch(() => "")) === "none");
  await page.waitForTimeout(650);
  await page.screenshot({ path: `${OUT}hud-boot-desktop.png` });
  check("hud: start se sám rozplyne", await eventually(async () => (await boot.count()) === 0, 4000));
  check("hud: arc reaktor ve znaku menu", (await page.locator("[data-desktop-sidebar] [data-arc-reactor]").count()) === 1);
  check("hud: zaměřovač na pozadí", (await page.locator(".hud-reticle").count()) === 1 && (await page.locator(".hud-reticle").evaluate((el) => getComputedStyle(el).pointerEvents)) === "none");
  check("hud: karty jsou panely HUD", await eventually(async () => (await page.locator("main .hud-panel").count()) > 3, 4000));
  // Codex review #99: sklo je opravdu průsvitné (alfa < 1), jinak blur nemá smysl
  const glassBg = await page.locator("main .hud-glass").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  check("hud: skleněná karta je průsvitná", /\/ 0\.8|, 0\.8\)|rgba?\([^)]*0\.8\)/.test(glassBg), glassBg);
  check("hud: aktivní položka menu je zaměřená", (await page.locator('[data-desktop-sidebar] a[aria-current="page"].nav-lock').count()) === 1);
  const font = await page.locator("main h1").evaluate((el) => getComputedStyle(el).fontFamily);
  check("hud: titulek v písmu Oxanium", font.includes("Oxanium"), font);
  check("hud: písmo s češtinou načtené", await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('600 24px "Oxanium"', "Řídicí centrum ěščřžýáíé"); }));
  await page.screenshot({ path: `${OUT}hud-dashboard-desktop.png` });
  check("hud: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/?boot=1", { width: 390, height: 844, delayPath: "/__hud-none" });
  check("hud mobil: start systému", await eventually(async () => (await page.locator("[data-boot-sequence]").count()) === 1, 3000));
  await page.waitForTimeout(650);
  await page.screenshot({ path: `${OUT}hud-boot-mobile.png` });
  check("hud mobil: bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  check("hud mobil: zaměřovač skrytý", (await page.locator(".hud-reticle").evaluate((el) => getComputedStyle(el).display)) === "none");
  await ctx.close();
}
{
  const { ctx, page } = await open("/?boot=1", { width: 1366, height: 900, reducedMotion: "reduce" });
  await page.waitForTimeout(400);
  check("hud reduced motion: žádný start systému", (await page.locator("[data-boot-sequence]").count()) === 0);
  const spin = await page.locator("[data-desktop-sidebar] .arc-ring-outer").evaluate((el) => getComputedStyle(el).animationName);
  check("hud reduced motion: reaktor stojí", spin === "none", spin);
  await ctx.close();
}
{
  const { ctx, page } = await open("/login", {
    width: 390, height: 844,
    setup: async (p) => p.route("**/auth/session/validate", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ valid: false, auth_disabled: false }) })),
  });
  check("hud login: arc reaktor", await eventually(async () => (await page.locator("main [data-arc-reactor]").count()) === 1, 4000));
  await page.screenshot({ path: `${OUT}hud-login-mobile.png` });
  await ctx.close();
}

// 32) MRK-132 – Jarvis HUD vlna 2: jádro dne, segmentované ukazatele, Ctrl+K terminál, hlasová vlna AI
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  await resetPrefs();
  const { ctx, page, errors } = await open("/", { width, height: width < 500 ? 844 : 900 });
  const core = page.locator("[data-jarvis-core]");
  check(`jádro dne ${label}: zobrazené`, await eventually(async () => (await core.count()) === 1, 5000));
  const line = (await core.locator("[data-jarvis-line]").innerText().catch(() => "")).trim();
  check(`jádro dne ${label}: věta od Jarvise`, /hoří|Další je|Zbývá|hotovo|volno/.test(line), line);
  check(`jádro dne ${label}: segmenty reaktoru`, (await core.locator(".day-seg").count()) >= 1);
  check(`jádro dne ${label}: odkaz na režim Dnes`, (await core.getByRole("link").getAttribute("href")) === "/today");
  check(`jádro dne ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}hud2-core-${label}.png` });
  check(`jádro dne ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/goals", { width: 1366, height: 900 });
  const bar = page.locator('[role="progressbar"]').first();
  check("ukazatele: segmentované (HUD)", await eventually(async () => (await bar.count()) === 1 && (await bar.getAttribute("class")).includes("hud-progress"), 4000));
  const mask = await bar.evaluate((el) => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage);
  check("ukazatele: dílky přes masku", mask.includes("repeating-linear-gradient"), mask);
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: 3000 }).catch(() => undefined);
  check("terminál: reaktor v poli hledání", (await dialog.locator("[data-palette-reactor] [data-arc-reactor]").count()) === 1);
  // přímo do pole (fokus po otevření je asynchronní – psaní z klávesnice mohlo přijít dřív)
  await dialog.getByRole("combobox").fill("cíl");
  check("terminál: při psaní se reaktor rozzáří", await eventually(async () => (await dialog.locator(".palette-reactor-active").count()) === 1, 2000));
  check("terminál: výsledky naskakují", await eventually(async () => (await dialog.locator('[role="option"].palette-result').count()) > 0, 4000));
  await page.screenshot({ path: `${OUT}hud2-terminal-desktop.png` });
  await page.keyboard.press("Escape");
  check("terminál: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/ai", { width: 1366, height: 900 });
  await aiSend(page, "Zapiš práci 1 h");
  check("ai: hlasová vlna při přemýšlení", await eventually(async () => (await page.locator("[data-ai-wave] .ai-wave-bar").count()) === 7, 2000));
  const anim = await page.locator(".ai-wave-bar").first().evaluate((el) => getComputedStyle(el).animationName).catch(() => "missing");
  check("ai: vlna pulzuje", anim === "ai-wave", anim);
  await page.screenshot({ path: `${OUT}hud2-ai-thinking.png` });
  await ctx.close();
}
{
  const { ctx, page } = await open("/", { width: 1366, height: 900 });
  check("postavička: arc reaktor na hrudi", await eventually(async () => (await page.locator(".jarvis-chest-reactor [data-arc-reactor]").count()) >= 1, 4000));
  await ctx.close();
}

// 32b) MRK-250 – Nastavení → Bezpečnost: přihlášené relace a spárované PC, odhlášení s potvrzením
{
  await fetch(`${MOCK_API}/__mock/sessions/reset`).catch(() => undefined);
  for (const [label, width] of [["mobile", 390], ["desktop", 1366]]) {
    const { ctx, page, errors } = await open("/settings", { width, height: 900 });
    const card = page.locator("[data-settings-security]");
    await card.waitFor({ timeout: 5000 }).catch(() => undefined);
    const list = card.locator("[data-security-sessions] li");
    check(`bezpečnost ${label}: tři relace`, await eventually(async () => (await list.count()) === 3, 4000), String(await list.count()));
    check(`bezpečnost ${label}: aktuální relace první a označená`, (await list.first().innerText()).includes("toto zařízení"));
    check(`bezpečnost ${label}: spárované PC je vidět`, await eventually(async () => (await card.locator("[data-security-devices] li").count()) >= 1, 4000));
    const text = await card.innerText();
    check(`bezpečnost ${label}: žádný token ani hash`, !/token_hash|[0-9a-f]{32}/i.test(text));
    if (label === "mobile") {
      check("bezpečnost mobil: karta se vejde na šířku", await page.evaluate(() => document.documentElement.scrollWidth <= 391));
      await card.screenshot({ path: `${OUT}security-settings-mobile.png` });
    } else {
      await card.screenshot({ path: `${OUT}security-settings-desktop.png` });
      // odhlášení cizí relace přes potvrzovací dialog
      await list.nth(1).getByRole("button", { name: "Odhlásit" }).click();
      const dialog = page.getByRole("dialog");
      check("bezpečnost: potvrzení před odhlášením", await eventually(async () => (await dialog.count()) === 1, 2000));
      await dialog.getByRole("button", { name: "Odhlásit" }).click();
      check("bezpečnost: relace zmizela", await eventually(async () => (await list.count()) === 2, 4000));
      check("bezpečnost: oznámení o odhlášení", (await card.locator("[data-security-notice]").innerText()).includes("odhlášená"));
      // aktuální relace má výslovné varování; Zrušit nic nezmění
      await list.first().getByRole("button", { name: "Odhlásit se" }).click();
      check("bezpečnost: varování u aktuální relace", await eventually(async () => (await dialog.innerText()).includes("znovu zadat PIN"), 2000));
      await dialog.getByRole("button", { name: "Zrušit" }).click();
      check("bezpečnost: zrušení nechá přihlášeno", await eventually(async () => (await dialog.count()) === 0, 2000) && new URL(page.url()).pathname === "/settings");
      // odhlásit všechny ostatní
      await card.getByRole("button", { name: /Odhlásit všechny ostatní/ }).click();
      await dialog.getByRole("button", { name: "Odhlásit" }).click();
      check("bezpečnost: zůstala jen aktuální relace", await eventually(async () => (await list.count()) === 1, 4000));
      check("bezpečnost: tlačítko „ostatní“ zmizelo", (await card.getByRole("button", { name: /Odhlásit všechny ostatní/ }).count()) === 0);
    }
    check(`bezpečnost ${label}: bez chyb v konzoli`, errors.length === 0, errors.join(" | "));
    await ctx.close();
  }
  await fetch(`${MOCK_API}/__mock/sessions/reset`).catch(() => undefined);
}

// 33) MRK-133 – Jarvis HUD vlna 3: nastavení zvuků a hlasu, denní doba, „Mise splněna"
{
  const { ctx, page, errors } = await open("/settings", { width: 1366, height: 900 });
  const card = page.locator("[data-settings-hud]");
  await card.waitFor({ timeout: 5000 }).catch(() => undefined);
  const sounds = card.getByRole("switch", { name: /Zvuky systému/ });
  const voice = card.getByRole("switch", { name: /Hlasový pozdrav/ });
  check("hud nastavení: zvuky a hlas výchozí vypnuté", (await sounds.getAttribute("aria-checked")) === "false" && (await voice.getAttribute("aria-checked")) === "false");
  await sounds.click();
  check("hud nastavení: zvuky zapnuté", await eventually(async () => (await sounds.getAttribute("aria-checked")) === "true", 2000));
  const stored = await page.evaluate(() => localStorage.getItem("sh:hud:prefs"));
  check("hud nastavení: uloženo v prohlížeči", stored === '{"sounds":true,"voice":false,"voiceLang":"cs","voiceURI":null}', String(stored));
  // MRK-136: jazyk pozdravu a výběr hlasu
  await card.getByLabel("Jazyk pozdravu").selectOption("en");
  check("hud hlas: britská angličtina uložená", await eventually(async () => JSON.parse(await page.evaluate(() => localStorage.getItem("sh:hud:prefs"))).voiceLang === "en", 2000));
  check("hud hlas: výběr hlasu je v kartě", (await card.getByLabel("Hlas Jarvise").count()) === 1);
  check("hud hlas: výchozí je studiový hlas (Piper)", (await card.getByLabel("Hlas Jarvise").inputValue()) === "piper");
  const clip = await page.evaluate(async () => { const r = await fetch("/jarvis/voice/en-afternoon.mp3"); return [r.status, r.headers.get("content-type")]; });
  check("hud hlas: studiový klip se servíruje", clip[0] === 200 && /audio/.test(String(clip[1])), JSON.stringify(clip));
  await card.getByLabel("Jazyk pozdravu").selectOption("cs");
  // Codex review #102: skutečný klik přehraje start na místě (žádná navigace) a ten sám zmizí
  await card.getByRole("button", { name: "Přehrát start systému" }).click();
  const replay = page.locator("[data-boot-sequence]");
  check("hud nastavení: Přehrát start systému – start se ukáže", await eventually(async () => (await replay.count()) === 1, 2000));
  check("hud nastavení: start zůstane na Nastavení", new URL(page.url()).pathname === "/settings", page.url());
  check("hud nastavení: přehraný start sám zmizí", await eventually(async () => (await replay.count()) === 0, 4000));
  await card.screenshot({ path: `${OUT}hud3-settings.png` });
  const daypart = await page.evaluate(() => document.documentElement.dataset.daypart);
  check("hud: denní doba na <html>", ["morning", "day", "evening", "night"].includes(daypart), String(daypart));
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("sh:hud:mission", { detail: { title: "Mise splněna", detail: "Úkol hotový" } })));
  const overlay = page.locator("[data-mission-complete]");
  check("mise: oslava se ukáže", await eventually(async () => (await overlay.count()) === 1 && (await overlay.innerText()).includes("Mise splněna"), 2000));
  check("mise: neblokuje klikání", (await overlay.evaluate((el) => getComputedStyle(el).pointerEvents)) === "none");
  await page.waitForTimeout(450);
  await page.screenshot({ path: `${OUT}hud3-mission.png` });
  check("mise: sama zmizí", await eventually(async () => (await overlay.count()) === 0, 3500));
  await page.evaluate(() => localStorage.removeItem("sh:hud:prefs"));
  check("hud nastavení: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/settings", { width: 1366, height: 900, reducedMotion: "reduce" });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("sh:hud:mission", { detail: { title: "Mise splněna", detail: "x" } })));
  await page.waitForTimeout(300);
  check("mise reduced motion: bez oslavy", (await page.locator("[data-mission-complete]").count()) === 0);
  await ctx.close();
}

// 34) MRK-134 – Jarvis HUD v modulech: jádra (reaktor + věta), AI výpis, fronta misí v Plánovači
for (const [path, module] of [["/habits", "habits"], ["/work", "work"], ["/finance", "finance"], ["/mff", "mff"], ["/wot", "wot"], ["/wow", "wow"], ["/reminders", "reminders"]]) {
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    if (label === "mobil" && !["habits", "wot", "reminders"].includes(module)) continue;
    // mock API nemá /habits (modul má vlastní browser-check) – tady stačí tvar GET /habits pro jádro
    const habitsSetup = module !== "habits" ? undefined : (p) => p.route("http://127.0.0.1:8000/habits", (route) =>
      route.request().method() !== "GET" ? route.fallback() : route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ date: "2026-11-23", active: [], archived: [],
          summary: { total: 3, done: 1, skipped: 0, open: 2, week_done: 9, week_expected: 21 } }) }));
    const { ctx, page, errors } = await open(path, { width, height: width < 500 ? 844 : 900, setup: habitsSetup });
    const core = page.locator(`[data-hud-core="${module}"]`);
    check(`hud ${module} ${label}: jádro modulu`, await eventually(async () => (await core.count()) === 1, 5000));
    const line = (await core.locator("[data-hud-line]").innerText().catch(() => "")).trim();
    check(`hud ${module} ${label}: věta stavu`, line.length > 5, line);
    if (module === "habits") check(`hud habits ${label}: věta podle dat`, line === "Dnes zbývá 2 návyky. Týden: 9/21.", line);
    check(`hud ${module} ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    if (label === "desktop" || module === "habits") await page.screenshot({ path: `${OUT}hud4-${module}-${label}.png` });
    check(`hud ${module} ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}
{
  const { ctx, page } = await open("/ai", { width: 1366, height: 900 });
  await aiSend(page, "Ahoj");
  check("ai: čerstvá odpověď se vypíše (terminál)", await eventually(async () => (await page.locator("[data-ai-answer].ai-reveal").count()) >= 1, 4000));
  await ctx.close();
}
{
  const { ctx, page } = await open("/planner", { width: 1366, height: 900 });
  check("plánovač: fronta misí", await eventually(async () => (await page.locator(".plan-step").count()) >= 1, 4000));
  check("plánovač: nejvyšší priorita zaměřená", (await page.locator(".plan-step-top").count()) >= 1);
  await page.screenshot({ path: `${OUT}hud4-planner.png` });
  await ctx.close();
}

// 35) MRK-138 – WoT hangár: zaměřený tank s národem a tierem z manifestu, pancéřové pláty, medaile, jantarový HUD
for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
  const { ctx, page, errors } = await open("/wot", { width, height: width < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
  const hangar = page.locator("[data-wot-hangar]");
  check(`wot hangár ${label}: zobrazený`, await eventually(async () => (await hangar.count()) === 1, 5000));
  // první aktivní grind v mock datech = Object 279 (e), v manifestu SSSR, tier X
  check(`wot hangár ${label}: zaměřený první aktivní grind`, (await hangar.locator("h2").innerText()).toLowerCase().includes("object 279"));
  check(`wot hangár ${label}: národ a tier z manifestu`, await eventually(async () =>
    // textContent = text v DOM; innerText vrací už po CSS `uppercase` („TIER X“)
    (await hangar.locator("[data-wot-nation]").textContent().catch(() => ""))?.trim() === "SSSR" && (await hangar.locator("[data-wot-tier]").textContent().catch(() => ""))?.trim() === "tier X", 4000));
  check(`wot hangár ${label}: pláty podle průběhu (29 % = 6 z 20)`, (await hangar.locator(".wot-plate-lit").count()) === 6);
  check(`wot hangár ${label}: 20 pancéřových plátů`, (await hangar.locator(".wot-plate").count()) === 20);
  check(`wot hangár ${label}: tier u řádku grindu`, await eventually(async () => (await page.locator("[data-search-target] .wot-tier-badge").count()) >= 1, 3000));
  const theme = await page.locator("main").evaluate((el) => getComputedStyle(el).getPropertyValue("--arc-rgb").trim());
  check(`wot hangár ${label}: jantarový HUD`, theme === "240 180 76", theme);
  check(`wot hangár ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.screenshot({ path: `${OUT}wot-hangar-${label}.png`, fullPage: label === "desktop" });
  check(`wot hangár ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// 36) MRK-139 – WoW hrdinské karty: celý render na pozadí, barva třídy, prstenec levelu s avatarem, flotila
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/wow/reset`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const renders = [];
    const { ctx, page, errors } = await open("/wow", {
      width, height: width < 500 ? 844 : 900,
      setup: (p) => p.route("https://render.worldofwarcraft.com/**", (route) => {
        renders.push(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 200, contentType: "image/png", body: stubPng(120, 160, [90, 70, 120]) });
      }),
    });
    const list = page.getByRole("list", { name: "WoW postavy" });
    await list.waitFor({ timeout: 5000 }).catch(() => undefined);
    const thrall = list.locator('[data-search-target="wowchar-1"]');
    check(`wow karty ${label}: hrdinská karta s renderem`, await eventually(async () => /wow-hero-render/.test(await thrall.getAttribute("class")), 3000));
    const bg = await thrall.evaluate((el) => getComputedStyle(el).backgroundImage);
    check(`wow karty ${label}: render jen z oficiálního hostu`, bg.includes("render.worldofwarcraft.com") && bg.includes("main-raw.png"), bg.slice(0, 160));
    const cls = await thrall.evaluate((el) => getComputedStyle(el).getPropertyValue("--class-rgb").trim());
    check(`wow karty ${label}: barva třídy (Shaman)`, cls === "0 112 221", cls);
    check(`wow karty ${label}: prstenec levelu s avatarem`, (await thrall.locator(".wow-ring img").count()) === 1 && (await thrall.locator(".wow-ring-level").innerText()) === "42");
    check(`wow karty ${label}: postava bez obrázku = iniciála`, (await list.locator('[data-search-target="wowchar-2"] .wow-ring-face').innerText()).trim() === "J");
    check(`wow karty ${label}: flotila altů`, (await page.locator("[data-wow-fleet] a").count()) === 3);
    check(`wow karty ${label}: menu ⋯ se neořízne`, (await thrall.evaluate((el) => getComputedStyle(el).overflow)) === "visible");
    check(`wow karty ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wow-heroes-${label}.png`, fullPage: label === "desktop" });
    check(`wow karty ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// 37) MRK-128 – WoW sbírka: počty s trendem za týden a sparkline, seznam „chci získat“ (přidání, už vlastněné, odebrání),
// karta WoW na Řídicím centru
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/wow/reset`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wow", {
      width, height: width < 500 ? 844 : 900,
      setup: (p) => p.route("https://render.worldofwarcraft.com/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: stubPng(120, 160, [90, 70, 120]) })),
    });
    const col = page.locator("[data-wow-collections]");
    check(`wow sbírka ${label}: zobrazená`, await eventually(async () => (await col.count()) === 1, 5000));
    const mounts = col.locator('[data-wow-count="mounts"]');
    check(`wow sbírka ${label}: počet mountů`, (await mounts.innerText()).includes("44"));
    check(`wow sbírka ${label}: trend za týden`, (await mounts.innerText()).includes("+3 za týden"));
    check(`wow sbírka ${label}: sparkline vývoje`, (await col.locator(".wow-spark polyline").count()) === 4);
    const wishes = page.getByRole("list", { name: "Chci získat" });
    check(`wow sbírka ${label}: chybějící nahoře, získané dole`, (await wishes.locator("li").first().innerText()).includes("Invincible's Reins") && (await wishes.locator("li").last().innerText()).includes("Získáno"));
    check(`wow sbírka ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await col.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}wow-collections-${label}.png`, fullPage: label === "desktop" });
    check(`wow sbírka ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    // přidání (validace, nové, už vlastněné), odebrání
    const { ctx, page, errors } = await open("/wow", { width: 1366, height: 900,
      setup: (p) => p.route("https://render.worldofwarcraft.com/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: stubPng(120, 160, [90, 70, 120]) })) });
    const card = page.locator("[data-wow-wishes]");
    await card.waitFor({ timeout: 5000 }).catch(() => undefined);
    const nameInput = card.getByLabel("Název");
    await nameInput.fill("x");
    await card.getByRole("button", { name: "Přidat" }).click();
    check("wow sbírka: krátký název = chyba u pole", await eventually(async () => (await card.innerText()).includes("2–120 znaků"), 2000));
    await card.getByLabel("Druh").selectOption("pet");
    await nameInput.fill("Mechanical  Squirrel");
    await card.getByRole("button", { name: "Přidat" }).click();
    const wishes = page.getByRole("list", { name: "Chci získat" });
    check("wow sbírka: nová položka v seznamu", await eventually(async () => (await wishes.innerText()).includes("Mechanical Squirrel"), 4000));
    check("wow sbírka: formulář se vyprázdní", (await nameInput.inputValue()) === "");
    await card.getByLabel("Druh").selectOption("mount");
    await nameInput.fill("Swift Brown Steed");
    await card.getByRole("button", { name: "Přidat" }).click();
    check("wow sbírka: už vlastněné = rovnou odškrtnuté", await eventually(async () => (await page.locator("[data-wow-collections] [role=status]").innerText().catch(() => "")).includes("už ve sbírce máš"), 4000));
    await nameInput.fill("swift brown steed");
    await card.getByRole("button", { name: "Přidat" }).click();
    check("wow sbírka: duplicita = chyba", await eventually(async () => (await page.locator("[data-wow-collections]").innerText()).includes("už v seznamu máš"), 4000));
    await wishes.getByRole("button", { name: "Odebrat: Mechanical Squirrel" }).click();
    check("wow sbírka: odebraná položka zmizí", await eventually(async () => !(await wishes.innerText()).includes("Mechanical Squirrel"), 4000));
    check("wow sbírka: Obnovit sbírku", await (async () => {
      await page.getByRole("button", { name: "Obnovit sbírku" }).click();
      return eventually(async () => (await page.locator("[data-wow-collections] [role=status]").innerText().catch(() => "")).includes("Sbírka aktualizovaná"), 4000);
    })());
    check("wow sbírka akce: bez chyb JS", errors.filter((e) => !/409|Conflict/.test(e)).length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/", { width: 1366, height: 900 });
    const wowBox = page.locator("[data-dashboard-wow]");
    check("dashboard: karta WoW ve Hrách", await eventually(async () => (await wowBox.count()) === 1, 5000));
    check("dashboard: WoW mounti s trendem", /Mounti\s*44\s*\+3/.test(await wowBox.innerText()), await wowBox.innerText().catch(() => ""));
    check("dashboard: odkaz WoW →", (await page.getByRole("link", { name: "WoW →" }).count()) === 1);
    check("dashboard WoW: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/wow/reset`, { method: "POST" });
}

// 38) MRK-106 – M-ka všech tanků z Wargaming API: souhrn, filtry (tier, národ, jen bez M, hledání), řazení,
// obnova najde nové M → milník „Čeká na replay“
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/wot/reset`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wot/mastery", { width, height: width < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
    const card = page.locator("[data-wot-mastery]");
    const rows = card.getByRole("list", { name: "Odznaky tanků" }).locator("li");
    check(`wot M-ka ${label}: tabulka zobrazená`, await eventually(async () => (await rows.count()) === 6, 5000));
    check(`wot M-ka ${label}: souhrn odznaků`, (await card.locator('[data-mastery-count="M"] dd').innerText()) === "2");
    check(`wot M-ka ${label}: nejvyšší tier nahoře`, (await rows.first().innerText()).includes("Object 279 (e)"));
    check(`wot M-ka ${label}: opakovaná M z milníků (M ×3)`, (await rows.first().innerText()).includes("M ×3"));
    await card.getByLabel("Tier").selectOption("8");
    check(`wot M-ka ${label}: filtr tier VIII`, await eventually(async () => (await rows.count()) === 3, 2000));
    await card.getByLabel("Jen bez M (co dohrát)").check();
    check(`wot M-ka ${label}: jen bez M`, await eventually(async () => (await rows.count()) === 2, 2000));
    await card.getByLabel("Národ").selectOption("ussr");
    check(`wot M-ka ${label}: národ SSSR`, await eventually(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes("IS-3"), 2000));
    check(`wot M-ka ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}wot-mastery-${label}.png` });
    check(`wot M-ka ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/wot/mastery", { width: 1366, height: 900, setup: (p) => withGameAssets(p) });
    const card = page.locator("[data-wot-mastery]");
    await card.waitFor({ timeout: 5000 }).catch(() => undefined);
    await card.getByPlaceholder("např. Tiger").fill("lowe");
    check("wot M-ka: hledání bez diakritiky", await eventually(async () => (await card.getByRole("list", { name: "Odznaky tanků" }).locator("li").count()) === 1, 2000));
    await card.getByRole("button", { name: "Obnovit" }).click();
    check("wot M-ka: obnova ohlásí nové M", await eventually(async () => (await card.getByRole("status").innerText().catch(() => "")).includes("Nová M: 1"), 4000));
    // MRK-152: milníky jsou na /wot/milestones
    await page.goto(BASE + "/wot/milestones", { waitUntil: "networkidle" });
    const pending = page.locator('[data-testid="pending-replay"]');
    check("wot M-ka: nové M v milnících čeká na replay", await eventually(async () => (await pending.count()) === 1, 4000));
    check("wot M-ka: odkaz na nahrání replaye", (await page.locator('[data-testid="milestone-upload-replay"] a').getAttribute("href")) === "/wot/replays");
    await page.locator('[data-testid="pending-replay"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}wot-mastery-pending.png` });
    check("wot M-ka akce: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/wot/reset`, { method: "POST" });
}

// 39) MRK-141 – Trading: strategie seřazené podle výnosu (SPY poslední), pojistka, obchody, signály, zdraví stacku;
// výpadek API a nenastavené API = čitelný stav
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/trading/state?mode=ok`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/trading", { width, height: width < 500 ? 844 : 900 });
    const cards = page.getByRole("list", { name: "Strategie" }).locator("li");
    check(`trading ${label}: strategie`, await eventually(async () => (await cards.count()) === 4, 5000));
    check(`trading ${label}: nejlepší nahoře`, (await cards.first().getAttribute("data-trading-strategy")) === "sma_cross" && (await cards.first().innerText()).includes("Nejlepší vs SPY"));
    check(`trading ${label}: benchmark poslední`, (await cards.last().innerText()).includes("SPY (benchmark)"));
    check(`trading ${label}: kapitál a výnos`, /10\s012\s+USD/.test(await cards.first().innerText()) && (await cards.first().innerText()).includes("+0,12"));
    check(`trading ${label}: vypnutá pojistkou`, (await page.locator('[data-trading-strategy="rsi_revert"]').innerText()).includes("Pojistka: drawdown"));
    check(`trading ${label}: obchody a signály`, (await page.getByRole("list", { name: "Obchody" }).locator("li").count()) === 2 && (await page.getByRole("list", { name: "Signály" }).innerText()).includes("prodat XOM"));
    check(`trading ${label}: HUD jádro`, (await page.locator('[data-hud-core="trading"]').innerText()).includes("2 z 3 strategií poráží SPY"));
    check(`trading ${label}: zdraví stacku`, (await page.locator("[data-trading-health]").innerText()).includes("Stack běží"));
    // MRK-141: graf kapitálu, pozice, pokyny
    const eq = page.locator("[data-trading-equity]");
    check(`trading ${label}: graf kapitálu se 3 křivkami`, (await eq.locator("path[data-series]").count()) === 3);
    check(`trading ${label}: SPY čárkovaně`, (await eq.locator('path[data-series="buy_hold_spy"]').getAttribute("stroke-dasharray")) !== null);
    check(`trading ${label}: legenda s max drawdownem`, (await eq.locator('[data-legend="sma_cross"]').innerText()).includes("max DD"));
    const box = await eq.locator("svg rect").boundingBox();
    // úplně u pravého okraje = poslední den (na mobilu je den z 90 jen ~3,7 px široký)
    if (box) await page.mouse.move(box.x + box.width - 0.5, box.y + box.height / 2);
    check(`trading ${label}: tooltip hodnot dne`, await eventually(async () => (await eq.locator("[data-equity-tooltip]").innerText().catch(() => "")).includes("24. 11."), 2000));
    // Codex review #119: ukazatel přesně nad 23. dnem 90denní řady → tooltip musí ukázat TEN den a jeho hodnotu
    if (box) await page.mouse.move(box.x + (box.width * 22) / 89, box.y + box.height / 2);
    const tip = async () => (await eq.locator("[data-equity-tooltip]").innerText().catch(() => "")).replace(/\s+/g, " ");
    check(`trading ${label}: tooltip = den pod ukazatelem (18. 9., 10 220 USD)`, await eventually(async () => (await tip()).startsWith("18. 9.") && (await tip()).includes("10 220"), 2000), await tip());
    if (box) await page.mouse.move(box.x + (box.width * 45) / 89, box.y + box.height / 2);
    check(`trading ${label}: tooltip uprostřed (den 45 = 11. 10.)`, await eventually(async () => (await tip()).startsWith("11. 10."), 2000), await tip());
    check(`trading ${label}: pozice`, (await page.getByRole("table", { name: "Pozice" }).locator("tbody tr").count()) === 3);
    check(`trading ${label}: P&L po strategiích`, (await page.locator("[data-trading-positions] dl").innerText()).includes("−12,07"));
    check(`trading ${label}: čekající pokyny a historie`, (await page.getByRole("list", { name: "Čekající pokyny" }).innerText()).includes("COST") && (await page.getByRole("list", { name: "Historie obchodů" }).innerText()).includes("157,34"));
    check(`trading ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}trading-${label}.png`, fullPage: label === "desktop" });
    check(`trading ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/trading", { width: 1366, height: 900 });
    await page.locator("[data-trading-health]").waitFor({ timeout: 5000 }).catch(() => undefined);
    await page.getByLabel("Report za den").fill("2026-11-20");
    check("trading: report za vybraný den", await eventually(async () => (await page.locator("[data-trading-health]").innerText()).includes("Report z 20. 11."), 4000));
    await page.getByRole("button", { name: "Nejnovější" }).click();
    check("trading: zpět na nejnovější report", await eventually(async () => (await page.locator("[data-trading-health]").innerText()).includes("Report z 24. 11."), 4000));
    await page.getByLabel("Report za den").fill("2026-11-22");
    check("trading: den bez reportu = čitelný stav", await eventually(async () => (await page.locator("[data-trading-down]").count()) === 1, 4000));
    await page.getByRole("button", { name: "Nejnovější report" }).click();
    check("trading: z chyby zpět na nejnovější", await eventually(async () => (await page.locator("[data-trading-health]").innerText().catch(() => "")).includes("Report z 24. 11."), 4000));
    check("trading den: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  for (const [mode, selector, text] of [["down", "[data-trading-down]", "neodpovídá"], ["setup", "[data-trading-setup]", "TRADING_API_URL"]]) {
    await fetch(`${MOCK}/trading/state?mode=${mode}`, { method: "POST" });
    const { ctx, page, errors } = await open("/trading", { width: 1366, height: 900 });
    check(`trading ${mode}: čitelný stav`, await eventually(async () => (await page.locator(selector).innerText().catch(() => "")).includes(text), 4000));
    check(`trading ${mode}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/trading/state?mode=ok`, { method: "POST" });
}

// 40) MRK-41 – Rozvrh na stránce Škola: hodiny po dnech, přidání, výjimka (zrušení / přesun / vrácení), úprava, odebrání
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/timetable/reset`, { method: "POST" });
  for (const [width, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/school", { width, height: width < 500 ? 844 : 900 });
    const tt = page.locator("[data-school-timetable]");
    check(`rozvrh ${label}: sekce na stránce Škola`, await eventually(async () => (await tt.locator("[data-timetable-entry]").count()) === 2, 5000));
    check(`rozvrh ${label}: po dnech (pondělí, středa)`, (await tt.locator("[data-timetable-day]").evaluateAll((els) => els.map((e) => e.getAttribute("data-timetable-day")))).join(",") === "0,2");
    check(`rozvrh ${label}: hodina s časem, druhem a místností`, /09:00–10:30.*Dějepis[\s\S]*Přednáška · S5/.test(await tt.locator('[data-timetable-entry="1"]').innerText()));
    check(`rozvrh ${label}: cvičení ob týden s příštím termínem`, /Cvičení · K2 · ob týden · příště 9\. 12\./.test(await tt.locator('[data-timetable-entry="2"]').innerText()));
    check(`rozvrh ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await tt.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}school-timetable-${label}.png` });
    check(`rozvrh ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/school", { width: 1366, height: 900 });
    const tt = page.locator("[data-school-timetable]");
    await tt.locator("[data-timetable-entry]").first().waitFor({ timeout: 5000 }).catch(() => undefined);
    const form = tt.locator("[data-timetable-form]");
    await form.getByLabel("Den").selectOption("3");
    await form.getByLabel("Od", { exact: true }).fill("14:00");
    await form.getByLabel("Do", { exact: true }).fill("13:00");
    await form.getByRole("button", { name: "Přidat do rozvrhu" }).click();
    check("rozvrh: konec před začátkem = chyba", await eventually(async () => (await form.innerText()).includes("Konec musí být po začátku"), 2000));
    await form.getByLabel("Do", { exact: true }).fill("15:30");
    await form.getByLabel("Místnost").fill("A1");
    await form.getByLabel("Kdy").selectOption("this");
    await form.getByRole("button", { name: "Přidat do rozvrhu" }).click();
    check("rozvrh: nová hodina ve čtvrtek", await eventually(async () => (await tt.locator('[data-timetable-day="3"]').innerText().catch(() => "")).includes("14:00–15:30"), 4000));
    check("rozvrh: nová hodina ob týden (MRK-142)", (await tt.locator('[data-timetable-day="3"]').innerText()).includes("ob týden"));
    await tt.getByRole("button", { name: /^Zrušit nebo přesunout jednu hodinu: .* Pondělí 09:00/ }).click();
    const exc = tt.locator("[data-timetable-exception]");
    await exc.getByLabel("Která hodina (datum)").fill("2026-12-07");
    await exc.getByRole("button", { name: "Zrušit hodinu" }).click();
    check("rozvrh: zrušená hodina jako výjimka", await eventually(async () => (await tt.locator('[data-timetable-entry="1"]').innerText()).includes("zrušeno 7. 12."), 4000));
    await tt.getByRole("button", { name: "Vrátit podle rozvrhu: zrušeno 7. 12." }).click();
    check("rozvrh: vrácení podle rozvrhu", await eventually(async () => !(await tt.locator('[data-timetable-entry="1"]').innerText()).includes("zrušeno"), 4000));
    await tt.getByRole("button", { name: /^Zrušit nebo přesunout jednu hodinu: .* Středa 12:20/ }).click();
    await exc.getByLabel("Která hodina (datum)").fill("2026-12-09");
    await exc.getByLabel("Co s ní").selectOption("move");
    await exc.getByLabel("Nové datum").fill("2026-12-10");
    await exc.getByLabel("Od", { exact: true }).fill("16:00");
    await exc.getByLabel("Do", { exact: true }).fill("17:30");
    await exc.getByRole("button", { name: "Přesunout hodinu" }).click();
    check("rozvrh: přesun jedné hodiny", await eventually(async () => (await tt.locator('[data-timetable-entry="2"]').innerText()).includes("9. 12. → 10. 12. 16:00"), 4000));
    // MRK-229: konec výuky hromadně – cvičení do 18. 12., přednáška zůstane do 31. 1.
    const val = tt.locator("[data-timetable-validity]");
    check("rozvrh: u hodiny je vidět konec platnosti", (await tt.locator('[data-timetable-entry="1"]').innerText()).includes("do 31. 1."));
    check("rozvrh konec výuky: výchozí výběr bez přednášek", (await val.locator("[data-timetable-validity-count]").innerText()).includes("Vybráno hodin: 1"));
    await val.getByRole("button", { name: "Nastavit konec" }).click();
    check("rozvrh konec výuky: bez data = chyba", await eventually(async () => (await val.innerText()).includes("Vyber, do kdy hodiny platí"), 2000));
    await val.getByLabel("Platí do").fill("2026-12-18");
    await val.getByRole("button", { name: "Nastavit konec" }).click();
    check("rozvrh konec výuky: cvičení končí 18. 12.", await eventually(async () => (await tt.locator('[data-timetable-entry="2"]').innerText()).includes("do 18. 12."), 4000));
    check("rozvrh konec výuky: přednáška beze změny", (await tt.locator('[data-timetable-entry="1"]').innerText()).includes("do 31. 1."));
    check("rozvrh konec výuky: potvrzení", (await tt.innerText()).includes("Platnost změněna u 1 hodiny"));
    await val.screenshot({ path: `${OUT}school-timetable-validity.png` });
    await tt.getByRole("button", { name: /^Upravit: .* Pondělí 09:00/ }).click();
    await form.getByLabel("Místnost").fill("S7");
    await form.getByRole("button", { name: "Uložit změnu" }).click();
    check("rozvrh: úprava hodiny", await eventually(async () => (await tt.locator('[data-timetable-entry="1"]').innerText()).includes("S7"), 4000));
    await tt.getByRole("button", { name: /^Upravit: .* Pondělí 09:00/ }).click();
    await form.getByRole("button", { name: "Odebrat hodinu" }).click();
    check("rozvrh: odebrání hodiny", await eventually(async () => (await tt.locator('[data-timetable-entry="1"]').count()) === 0, 4000));
    check("rozvrh akce: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/timetable/reset`, { method: "POST" });
}

// ===== 41. MRK-105: WoT zdroje z Wargamingu (propojení, návrat z přihlášení, odkud a kdy je hodnota, odpojení) =====
{
  await fetch(`${MOCK}/__mock/wot-account/reset`, { method: "POST" });
  for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobil", { width: 390, height: 844 }]]) {
    const { ctx, page, errors } = await open("/wot", viewport);
    const link = page.locator("[data-wot-wargaming]");
    check(`wot wargaming ${label}: nabídka propojení`, await eventually(async () => (await link.getAttribute("data-wot-wargaming").catch(() => null)) === "not_connected", 5000));
    check(`wot wargaming ${label}: tlačítko Propojit`, await page.getByRole("button", { name: "Propojit s Wargamingem" }).isVisible());
    check(`wot wargaming ${label}: ručně zadaná hodnota má původ`, (await page.locator("#resources").innerText()).includes("ručně"));
    await page.screenshot({ path: `${OUT}wot-wargaming-${label}.png` });
    check(`wot wargaming ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/wot", { width: 1366, height: 900 });
    await page.getByRole("button", { name: "Propojit s Wargamingem" }).click();
    // mock „Wargaming“ vrátí rovnou na /wot/connect/<state>?…access_token=… → stránka pošle connect a vrátí se na /wot
    check("wot wargaming: návrat z přihlášení → propojeno", await eventually(async () => (await page.locator("[data-wot-wargaming]").getAttribute("data-wot-wargaming").catch(() => null)) === "connected", 8000));
    check("wot wargaming: token není v adrese", !page.url().includes("access_token"), page.url());
    check("wot wargaming: hodnoty z Wargamingu", (await page.locator("#resources").innerText()).includes("z Wargamingu"));
    await page.screenshot({ path: `${OUT}wot-wargaming-connected.png` });
    // review #125: pomalá synchronizace změní částku až po rychlém /wot/resources → karta ukáže NOVOU částku
    await fetch(`${MOCK}/__mock/wot-account/bump?credits=9100000`, { method: "POST" });
    await page.reload();
    const credits = page.locator("#resources").getByText("9 100 000");
    check("wot wargaming: po synchronizaci při otevření nová částka i původ", await eventually(async () => (await credits.count()) > 0, 6000),
      (await page.locator("#resources").innerText()).slice(0, 300));
    check("wot wargaming: stará částka zmizela", !(await page.locator("#resources").innerText()).includes("8 450 000"));
    await page.getByRole("button", { name: "Odpojit" }).click();
    check("wot wargaming: odpojení", await eventually(async () => (await page.locator("[data-wot-wargaming]").getAttribute("data-wot-wargaming").catch(() => null)) === "not_connected", 4000));
    check("wot wargaming akce: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    // review #125: chyba přihlášení → tlačítko zase funguje bez obnovení stránky
    await fetch(`${MOCK}/__mock/wot-account/reset?loginFail=1`, { method: "POST" });
    const { ctx, page } = await open("/wot", { width: 1366, height: 900 });
    const btn = page.getByRole("button", { name: "Propojit s Wargamingem" });
    await btn.click();
    check("wot wargaming: chyba přihlášení je vidět", await eventually(async () => (await page.locator("[data-wot-wargaming]").innerText()).includes("neodpovídá"), 4000));
    check("wot wargaming: po chybě jde propojit znovu", await eventually(async () => await btn.isEnabled(), 2000));
    await btn.click();
    check("wot wargaming: druhý pokus propojí", await eventually(async () => (await page.locator("[data-wot-wargaming]").getAttribute("data-wot-wargaming").catch(() => null)) === "connected", 8000));
    await ctx.close();
    await fetch(`${MOCK}/__mock/wot-account/reset`, { method: "POST" });
  }
  {
    const { ctx, page } = await open("/wot/connect/bad-state-0123456789abcdef?status=ok&access_token=zzz&account_id=1&expires_at=1");
    check("wot wargaming: neplatný návrat = srozumitelná chyba", await eventually(async () => (await page.locator("main").innerText()).includes("neplatný nebo starý"), 5000));
    check("wot wargaming: neplatný návrat – token pryč z adresy", !page.url().includes("access_token"), page.url());
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/wot-account/reset`, { method: "POST" });
}

// ===== 42. MRK-152: přehled WoT – „Přidat replay“ vybere soubor a knihovna ho nahraje (stejná cesta jako její tlačítko) =====
{
  await wotReset();
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p) });
  await page.locator("[data-wot-mastery-links]").waitFor({ timeout: 5000 }).catch(() => undefined);
  await page.getByTestId("overview-replay-input").setInputFiles({ name: "20261005_2105_usa-A67_T57_58_08_ruinberg.wotreplay", mimeType: "application/octet-stream", buffer: REPLAY_FILE });
  check("wot přehled: Přidat replay → knihovna replayů", await eventually(async () => new URL(page.url()).pathname === "/wot/replays", 5000), page.url());
  check("wot přehled: replay se rovnou nahraje (kontrola údajů nebo hláška o duplikátu)", await eventually(async () =>
    (await page.getByTestId("replay-form").count()) === 1 || (await page.getByTestId("replay-notice").count()) === 1, 6000));
  check("wot přehled: ?upload=1 zmizí z adresy", await eventually(async () => !page.url().includes("upload=1"), 3000), page.url());
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    await page.setViewportSize({ width: w, height: w < 500 ? 844 : 900 });
    await page.goto(BASE + "/wot", { waitUntil: "networkidle" });
    check(`wot přehled ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wot-overview-${label}.png`, fullPage: true });
  }
  for (const path of ["/wot/mastery", "/wot/milestones"]) {
    await page.goto(BASE + path, { waitUntil: "networkidle" });
    check(`wot ${path}: odkaz zpět na přehled`, (await page.getByRole("link", { name: "← World of Tanks" }).count()) === 1);
  }
  check("wot přehled akce: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await wotReset();
}

// ===== 43. MRK-153: statistiky WoT – období, souhrn, hodnocení a zdroje v čase, bitvy po dnech, tanky, karta na přehledu =====
{
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wot/stats", { width: w, height: w < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
    await page.locator("[data-wot-stats]").waitFor({ timeout: 6000 }).catch(() => undefined);
    const periods = page.locator("[data-wot-periods] button");
    check(`wot statistiky ${label}: 6 období, výchozí týden`, (await periods.count()) === 6
      && (await page.locator('[data-wot-periods] button[aria-pressed="true"]').innerText()) === "Týden");
    check(`wot statistiky ${label}: souhrn týdne`, /24/.test(await page.locator('[aria-labelledby="wot-stats-summary"]').innerText()));
    check(`wot statistiky ${label}: hodnocení a 4 grafy zdrojů`, (await page.getByTestId("wot-rating-chart").count()) === 1
      && (await page.locator('[data-testid^="wot-resource-chart-"]').count()) === 4);
    check(`wot statistiky ${label}: bitvy po dnech (7 dní)`, (await page.getByTestId("wot-daily").count()) === 1);
    check(`wot statistiky ${label}: tabulka tanků`, (await page.locator("[data-wot-tanks] tbody tr").count()) === 3);
    check(`wot statistiky ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wot-stats-${label}.png`, fullPage: true });
    if (w > 500) {
      // najetí na graf hodnocení ukáže hodnotu a čas
      const hit = page.getByTestId("wot-rating-chart").locator("[data-chart-hit]");
      const box = await hit.boundingBox();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
      check("wot statistiky: tooltip hodnocení", await eventually(async () => (await page.getByTestId("wot-rating-chart").locator("[data-chart-tooltip]").count()) === 1, 2000));
      // přepnutí období: Celkově → bez grafu po dnech, URL ?period=all
      await page.locator("[data-wot-periods]").getByRole("button", { name: "Celkově" }).click();
      check("wot statistiky: celkově", await eventually(async () => (await page.locator('[data-wot-stats="all"]').count()) === 1, 4000)
        && page.url().includes("period=all") && (await page.getByTestId("wot-daily").count()) === 0
        && /1\s?520/.test(await page.locator('[aria-labelledby="wot-stats-summary"]').innerText()));
      await page.locator("[data-wot-periods]").getByRole("button", { name: "Půl roku" }).click();
      check("wot statistiky: půl roku přizná neúplná data", await eventually(async () => (await page.locator("[data-wot-partial]").count()) === 1, 4000));
      await page.screenshot({ path: `${OUT}wot-stats-half.png`, fullPage: true });
    }
    check(`wot statistiky ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  const { ctx, page, errors } = await open("/wot", { setup: (p) => withGameAssets(p) });
  const card = page.locator('[data-section="wot-today-stats"]');
  check("wot přehled: karta Dnes ve WoT", await eventually(async () => /6/.test(await card.innerText().catch(() => "")), 5000));
  check("wot přehled: odkaz na statistiky", (await card.getByRole("link", { name: "Statistiky a grafy" }).getAttribute("href")) === "/wot/stats");
  check("wot přehled karta: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}

// ===== 43b. Druhý WoT účet: přidání přezdívkou, přepínač na statistikách a M-kách, odebrání s potvrzením =====
{
  await wotReset();
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/wot/stats", { width: w, height: w < 500 ? 844 : 900, setup: (p) => withGameAssets(p) });
    const sw = page.locator("[data-wot-accounts]");
    await sw.waitFor({ timeout: 6000 }).catch(() => undefined);
    check(`wot účty ${label}: hlavní účet vybraný`, (await sw.locator('[data-wot-account="0"]').getAttribute("aria-pressed")) === "true");
    if (w > 500) {
      await sw.getByRole("button", { name: "+ Další účet" }).click();
      const form = page.locator("[data-wot-account-form]");
      await form.getByLabel("Přezdívka ve hře").fill("Nikdo_Takovy");
      await form.getByRole("button", { name: "Přidat" }).click();
      check("wot účty: neznámá přezdívka = chyba", await eventually(async () => /nenašel/.test(await sw.innerText()), 4000));
      await form.getByLabel("Přezdívka ve hře").fill("nicitel_tanku0330");
      await form.getByRole("button", { name: "Přidat" }).click();
      check("wot účty: přidaný účet je vybraný", await eventually(async () => page.url().includes("account=")
        && (await sw.getByRole("button", { name: "nicitel_tanku0330" }).getAttribute("aria-pressed")) === "true", 4000));
      check("wot účty: statistiky dalšího účtu bez zdrojů", await eventually(async () => (await page.locator("[data-wot-stats]").count()) === 1
        && (await page.locator('[data-testid^="wot-resource-chart-"]').count()) === 0, 4000));
      // období zachová účet
      await page.locator("[data-wot-periods]").getByRole("button", { name: "Měsíc" }).click();
      check("wot účty: období drží účet", await eventually(async () => page.url().includes("period=month") && page.url().includes("account=")
        && (await page.locator('[data-wot-stats="month"]').count()) === 1, 4000));
    } else {
      check("wot účty mobil: přidaný účet v přepínači", await eventually(async () => (await sw.getByRole("button", { name: "nicitel_tanku0330" }).count()) === 1, 4000));
      await sw.getByRole("button", { name: "nicitel_tanku0330" }).click();
      check("wot účty mobil: přepnuto", await eventually(async () => page.url().includes("account=")
        && (await page.locator("[data-wot-stats]").count()) === 1, 4000));
    }
    check(`wot účty ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}wot-accounts-stats-${label}.png`, fullPage: true });
    check(`wot účty ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  const { ctx, page, errors } = await open("/wot/mastery", { width: 1366, height: 900, setup: (p) => withGameAssets(p) });
  const sw = page.locator("[data-wot-accounts]");
  await sw.getByRole("button", { name: "nicitel_tanku0330" }).click();
  check("wot účty: M-ka dalšího účtu", await eventually(async () => (await page.locator("[data-mastery-row]").count()) === 3, 4000));
  await page.screenshot({ path: `${OUT}wot-accounts-mastery.png`, fullPage: true });
  await sw.getByRole("button", { name: "Odebrat účet" }).click();
  const dialog = page.getByRole("dialog");
  check("wot účty: odebrání se potvrzuje", await eventually(async () => (await dialog.count()) === 1, 3000));
  await dialog.getByRole("button", { name: "Odebrat" }).click();
  check("wot účty: po odebrání zpět hlavní účet", await eventually(async () => !page.url().includes("account=")
    && (await sw.getByRole("button", { name: "nicitel_tanku0330" }).count()) === 0
    && (await page.locator("[data-mastery-row]").count()) === 6, 4000));
  check("wot účty M-ka: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  await wotReset();
}

// ===== 44. MRK-157: Počítač – stav PC, spuštění aplikace, napájení s potvrzením, párovací kód, odvolání =====
{
  await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/devices", { width: w, height: w < 500 ? 844 : 900 });
    const card = page.locator("[data-device]");
    await card.first().waitFor({ timeout: 6000 }).catch(() => undefined);
    check(`počítač ${label}: karta PC online`, (await card.count()) === 1
      && (await card.locator('[data-device-online="1"]').count()) === 1 && /Herní PC/.test(await card.innerText()));
    check(`počítač ${label}: stav (procesor, běží WoT, disky)`, /15 %/.test(await card.locator("[data-device-status]").innerText())
      && /World of Tanks/.test(await card.locator("[data-device-status]").innerText()) && /C: 121 GB volno/.test(await card.innerText()));
    check(`počítač ${label}: replaye z PC (MRK-158)`, /zatím 3/.test(await card.locator("[data-device-replays]").innerText().catch(() => "")));
    check(`počítač ${label}: 4 aplikace ke spuštění`, (await card.locator("[data-launch]").count()) === 4);
    check(`počítač ${label}: napájení + časovač`, (await card.locator("[data-power]").count()) === 3 && (await card.locator("[data-power-delay] option").count()) === 6);
    check(`počítač ${label}: online PC nemá Zapnout (MRK-161)`, (await card.locator("[data-power-wake]").count()) === 0);
    // MRK-164: čas v aplikacích – dnes, týden, 7 pruhů po dnech
    const time = page.locator("[data-app-time]");
    check(`počítač ${label}: čas v aplikacích (MRK-164)`, /1 h 50 min/.test(await time.locator("[data-app-time-today]").innerText().catch(() => ""))
      && /6 h 50 min/.test(await time.locator("[data-app-time-week]").innerText().catch(() => ""))
      && (await time.locator("[data-app-time-days] li").count()) === 7
      && /World of Tanks 5 h 25 min/.test(await time.locator("[data-app-time-apps]").innerText().catch(() => "")));
    check(`počítač ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}computer-${label}.png`, fullPage: true });
    await time.screenshot({ path: `${OUT}computer-app-time-${label}.png` }).catch(() => undefined);
    if (w > 500) {
      // spuštění aplikace → odesláno, za chvíli „Hotovo“ v posledních příkazech
      await card.locator('[data-launch="steam"]').click();
      check("počítač: spuštění Steamu odesláno", await eventually(async () => /Odesláno: spustit Steam/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")), 4000));
      check("počítač: výsledek z PC v historii", await eventually(async () => {
        const first = card.locator("[data-device-recent] li").first();
        return /Spustit Steam/.test(await first.innerText().catch(() => "")) && /Hotovo/.test(await first.innerText().catch(() => ""));
      }, 9000));
      // vypnutí za hodinu – jen přes potvrzovací dialog
      await card.locator("[data-power-delay]").selectOption(String(3600));
      await card.locator('[data-power="shutdown"]').click();
      const dialog = page.getByRole("dialog");
      check("počítač: vypnutí chce potvrzení", await eventually(async () => /Vypnout počítač „Herní PC“\?/.test(await dialog.innerText().catch(() => "")), 3000));
      await page.waitForTimeout(400); // dokončení animace dialogu, ať je na snímku
      await page.screenshot({ path: `${OUT}computer-confirm.png` });
      await dialog.getByRole("button", { name: /Vypnout za hodinu/ }).click();
      check("počítač: vypnutí za 60 min odesláno", await eventually(async () => /vypnout za 60 min/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")), 4000));
      // zamknutí bez dialogu (bezpečná akce)
      await card.locator("[data-power-delay]").selectOption("0");
      await card.locator('[data-power="lock"]').click();
      check("počítač: zamknutí hned bez dialogu", await eventually(async () => /Odesláno: zamknout\./.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")), 4000));
      // párovací kód
      await page.locator("[data-pair-button]").click();
      check("počítač: párovací kód", await eventually(async () => (await page.locator("[data-pairing-code]").innerText().catch(() => "")) === "K7PX-M2QA", 4000)
        && /Platí ještě 10 min/.test(await page.locator("[data-pairing-card]").innerText()));
      await page.screenshot({ path: `${OUT}computer-pairing.png`, fullPage: true });
      // odvolání → prázdný stav s návodem
      await card.locator("[data-device-revoke]").click();
      await page.getByRole("dialog").getByRole("button", { name: "Odvolat" }).click();
      check("počítač: odvoláno → prázdný stav", await eventually(async () => /Zatím žádný spárovaný počítač/.test(await page.innerText("main")), 5000));
      await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
    }
    check(`počítač ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// ===== 44b. MRK-161: vypnuté PC – Zapnout přes Wake-on-LAN (potvrzení → budíček → PC se ohlásí) =====
{
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
    await fetch(`${MOCK}/__mock/devices/offline`).catch(() => undefined);
    const { ctx, page, errors } = await open("/devices", { width: w, height: w < 500 ? 844 : 900 });
    const card = page.locator("[data-device]");
    await card.first().waitFor({ timeout: 6000 }).catch(() => undefined);
    const wake = card.locator("[data-power-wake]");
    check(`zapnutí ${label}: offline PC má Zapnout`, (await card.locator('[data-device-online="0"]').count()) === 1
      && (await wake.count()) === 1 && await wake.isEnabled());
    check(`zapnutí ${label}: vypnutí a zamknutí offline nejdou`, await card.locator('[data-power="shutdown"]').isDisabled());
    check(`zapnutí ${label}: nápověda Wake-on-LAN`, /Wake-on-LAN/.test(await card.locator("[data-offline-hint]").innerText().catch(() => "")));
    check(`zapnutí ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await card.screenshot({ path: `${OUT}computer-wake-${label}.png` });
    await wake.click();
    const dialog = page.getByRole("dialog");
    check(`zapnutí ${label}: chce potvrzení`, await eventually(async () => /Zapnout počítač „Herní PC“\?/.test(await dialog.innerText().catch(() => "")), 3000));
    await page.waitForTimeout(400);
    if (w > 500) await page.screenshot({ path: `${OUT}computer-wake-confirm.png` });
    await dialog.getByRole("button", { name: "Zapnout" }).click();
    check(`zapnutí ${label}: budíček odeslán`, await eventually(async () => /Budíček odeslán/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")), 4000));
    check(`zapnutí ${label}: PC se ohlásilo`, await eventually(async () => (await card.locator('[data-device-online="1"]').count()) === 1, 6000));
    check(`zapnutí ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
}

// ===== 45. MRK-167: rychlé akce ze zkratek na ploše telefonu + Stav serveru (+ MRK-85 Diagnostika) =====
{
  await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
  {
    const { ctx, page, errors } = await open("/devices?akce=wot", { width: 390, height: 844 });
    const dialog = page.getByRole("dialog");
    check("zkratka Pusť WoT: potvrzení, nic se neposlalo samo", await eventually(async () => /Spustit World of Tanks na „Herní PC“\?/.test(await dialog.innerText().catch(() => "")), 6000)
      && !/Odesláno/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")));
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}shortcut-wot-mobil.png` });
    await dialog.getByRole("button", { name: "Spustit" }).click();
    check("zkratka Pusť WoT: odesláno a adresa bez ?akce", await eventually(async () => /Odesláno: spustit World of Tanks/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")), 4000)
      && await eventually(async () => !page.url().includes("akce="), 3000));
    check("zkratka Pusť WoT: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/devices?akce=zamknout", { width: 390, height: 844 });
    const dialog = page.getByRole("dialog");
    check("zkratka Zamknout PC: potvrzení", await eventually(async () => /Zamknout počítač „Herní PC“\?/.test(await dialog.innerText().catch(() => "")), 6000));
    await dialog.getByRole("button", { name: "Zrušit" }).click();
    check("zkratka Zamknout PC: zrušení nic nepošle", await eventually(async () => !page.url().includes("akce="), 3000)
      && (await page.getByRole("dialog").count()) === 0
      && !/Odesláno/.test(await page.locator("[data-computer-notice]").innerText().catch(() => "")));
    check("zkratka Zamknout PC: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/devices/reset`).catch(() => undefined);
  for (const [w, label] of [[1366, "desktop"], [390, "mobil"]]) {
    const { ctx, page, errors } = await open("/server", { width: w, height: w < 500 ? 844 : 900 });
    const card = page.locator("[data-server-status]");
    await card.waitFor({ timeout: 6000 }).catch(() => undefined);
    check(`stav serveru ${label}: řádky`, (await card.locator("[data-server-row]").count()) === 5
      && /V pořádku/.test(await card.innerText().catch(() => "")) && /Poslední záloha/.test(await card.innerText().catch(() => "")));
    check(`stav serveru ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    // MRK-85: Diagnostika – jen čísla po týdnech, poslední zálohy, otevřená upozornění
    const diag = page.locator("[data-diagnostics]");
    await diag.locator("[data-diagnostics-week]").first().waitFor({ timeout: 6000 }).catch(() => undefined);
    const diagText = await diag.innerText().catch(() => "");
    check(`diagnostika ${label}: 8 týdnů, 3 zálohy, 1 upozornění`,
      (await diag.locator("[data-diagnostics-week]").count()) === 8 && (await diag.locator("[data-diagnostics-backup]").count()) === 3
      && (await diag.locator('[data-diagnostics-ops="1"]').count()) === 1, diagText.slice(0, 200));
    check(`diagnostika ${label}: AI chat 24 h / 7 dní`, (await diag.locator("[data-diagnostics-ai-row]").count()) === 5
      && /1,8 s \/ 4,2 s/.test(diagText) && /118/.test(diagText), diagText.slice(0, 300));
    check(`diagnostika ${label}: české oblasti a velikost`, /Škola 14 · Práce 9 · Finance 6 · ostatní 5/.test(diagText) && /50 MB/.test(diagText) && /Selhala/.test(diagText), diagText.slice(0, 300));
    // MRK-273: Kontrola dat – jen na požádání, nález s id, selhaná kontrola neblokuje ostatní, Finance zvlášť
    const cons = page.locator("[data-consistency]");
    check(`kontrola dat ${label}: nic se nespustí samo`, (await cons.locator("[data-consistency-report]").count()) === 0);
    await cons.getByRole("button", { name: "Zkontrolovat data" }).click();
    await cons.locator('[data-consistency-report="core"]').waitFor({ timeout: 5000 }).catch(() => undefined);
    const consText = await cons.innerText().catch(() => "");
    check(`kontrola dat ${label}: nález, selhání a v pořádku`,
      (await cons.locator('[data-consistency-status="issues"]').count()) === 1 && (await cons.locator('[data-consistency-status="error"]').count()) === 1
      && (await cons.locator('[data-consistency-status="ok"]').count()) === 2 && /12 záznamů \(prvních 10: id 3, 5/.test(consText)
      && /Kontrola selhala \(OperationalError\) – ostatní běžely dál/.test(consText), consText.slice(0, 400));
    check(`kontrola dat ${label}: selhání nahoře`, (await cons.locator("[data-consistency-check]").first().getAttribute("data-consistency-status")) === "error");
    check(`kontrola dat ${label}: Finance zatím nespuštěné`, (await cons.locator('[data-consistency-report="finance"]').count()) === 0);
    await cons.locator("[data-consistency-finance-run]").click();
    check(`kontrola dat ${label}: Finance zvlášť`, await eventually(async () => (await cons.locator('[data-consistency-report="finance"]').count()) === 1, 4000));
    await cons.screenshot({ path: `${OUT}consistency-${label}.png` });
    // MRK-249: Provozní chyby – skupiny podle zdroje, výskyty, opakování jen povolené akce (doručení), pak zmizí
    const ops = page.locator("[data-ops-errors]");
    await ops.locator("[data-ops-issue]").first().waitFor({ timeout: 6000 }).catch(() => undefined);
    const opsText = await ops.innerText().catch(() => "");
    check(`provozní chyby ${label}: 2 zdroje, výskyty, vyřešený výpadek`,
      (await ops.locator("[data-ops-group]").count()) === 2 && /Místní záloha/.test(opsText) && /2× · poprvé/.test(opsText)
      && /odpověď služby 503/.test(opsText) && /Výpadek sítě serveru/.test(opsText), opsText.slice(0, 400));
    check(`provozní chyby ${label}: jediné tlačítko opakování`, (await ops.locator("[data-ops-retry]").count()) === 1
      && (await ops.locator('[data-ops-retry="deliveries"]').count()) === 1);
    await ops.screenshot({ path: `${OUT}ops-errors-${label}.png` });
    await ops.locator('[data-ops-retry="deliveries"]').click();
    check(`provozní chyby ${label}: po opakování doručení chyba zmizí`, await eventually(async () =>
      (await ops.locator('[data-ops-issue="delivery:webpush"]').count()) === 0
      && /hotovo \(2\)/.test(await ops.innerText().catch(() => "")), 6000), await ops.innerText().catch(() => ""));
    // MRK-247: Integrace – selhávající zdroj ukazuje stará data (ne „Aktuální“), obnovení jen u něj, pak je čerstvý
    const integ = page.locator("[data-integrations]");
    await integ.locator("[data-integration]").first().waitFor({ timeout: 6000 }).catch(() => undefined);
    const integText = await integ.innerText().catch(() => "");
    check(`integrace ${label}: 4 zdroje, stavy a stáří dat`, (await integ.locator("[data-integration]").count()) === 4
      && (await integ.locator('[data-integration-state="failing"]').count()) === 1 && /Selhává/.test(integText)
      && /data před 30 h/.test(integText) && /chyba feed_unavailable \(2× po sobě\)/.test(integText)
      && /Zastaralé/.test(integText) && /Nenastaveno/.test(integText), integText.slice(0, 500));
    check(`integrace ${label}: obnovení jen u selhávajícího zdroje`, (await integ.locator("[data-integration-retry]").count()) === 1
      && (await integ.locator('[data-integration-retry="calendar:moodle"]').count()) === 1);
    await integ.screenshot({ path: `${OUT}integrations-${label}.png` });
    await integ.locator('[data-integration-retry="calendar:moodle"]').click();
    check(`integrace ${label}: po obnovení je kalendář aktuální`, await eventually(async () =>
      (await integ.locator('[data-integration="calendar:moodle"][data-integration-state="fresh"]').count()) === 1
      && (await integ.locator("[data-integration-retry]").count()) === 0, 6000), await integ.innerText().catch(() => ""));
    await fetch(`${MOCK}/__mock/ops/reset`).catch(() => undefined);
    await page.screenshot({ path: `${OUT}server-status-${label}.png`, fullPage: true });
    await diag.screenshot({ path: `${OUT}diagnostics-${label}.png` });
    check(`stav serveru ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// Sekce po issue (ui-check-sections/*.mjs): nové kontroly patří do vlastního souboru, ne na konec tohohle – dva PR se
// pak nesrazí. Soubor exportuje `default async function (ui)`, sekce běží v pořadí názvů (README ve složce).
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("./ui-check-sections/", import.meta.url);
  const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
  const ui = { browser, BASE, OUT, MOCK, check, eventually, open, fixture };
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".mjs")).sort()) {
    try {
      await (await import(new URL(name, dir))).default(ui);
    } catch (e) {
      check(`sekce ${name}: doběhla bez výjimky`, false, String(e?.stack || e));
    }
  }
}

// MRK-64 – Finance: import výpisu (upload → náhled → potvrzení → výsledek, neplatné řádky se souhlasem, zrušení,
// už importováno, neznámý formát). Syntetické soubory z paměti; v DOM nikdy nic z obsahu souboru (CANARY).
{
  const CANARY = "CANARY64X";
  const file = (text) => ({ name: "vypis.gpc", mimeType: "", buffer: Buffer.from(text) });
  const state = async () => (await fetch(`${MOCK}/__mock/finance/state`)).json();
  const noCanary = async (page) => !(await page.content()).includes(CANARY);
  await fetch(`${MOCK}/__mock/finance/reset`);
  {
    const { ctx, page, errors } = await open("/finance/import", { width: 1366, height: 900 });
    const form = page.getByRole("form", { name: "Nový účet" });
    check("import: bez účtu nabídne založení", await eventually(() => form.isVisible(), 6000));
    check("import: formát a limit předem", /mBank – GPC \(ABO\).*nejvýš 20 MB/.test(await page.locator("main").innerText()));
    await form.getByLabel("Název účtu").fill("Běžný účet");
    await form.getByLabel("Banka (nepovinné)").fill("mBank");
    await form.getByRole("button", { name: "Založit účet" }).click();
    const input = page.getByLabel("Soubor s výpisem");
    check("import: založený účet je vybraný a soubor jde nahrát", await eventually(async () => (await input.count()) === 1 && await input.isEnabled(), 4000)
      && (await state()).accounts === 2);
    check("import: výběr souboru přijímá výpisy", (await input.getAttribute("accept"))?.includes(".gpc"));

    await input.setInputFiles(file(`UNKNOWN ${CANARY}`));
    check("import: neznámý formát → bezpečná hláška", await eventually(() => page.getByRole("alert").filter({ hasText: "nepodařilo rozpoznat" }).isVisible(), 4000)
      && await noCanary(page));

    await input.setInputFiles(file(`GPC INVALID ${CANARY}`));
    const confirm = page.getByRole("button", { name: /Importovat platné a přeskočit 2 neplatné/ });
    check("import: náhled s počty, formátem a obdobím", await eventually(() => confirm.isVisible(), 4000)
      && /mBank – GPC \(ABO\), verze 1/.test(await page.locator("main").innerText())
      && /1\. 10\. 2026 – 31\. 10\. 2026/.test(await page.locator("main").innerText()));
    const issues = page.getByRole("list", { name: "Problémy ve výpisu" });
    check("import: problémy = řádek + kategorie + sloupec", (await issues.innerText()).includes("Řádek 5: neplatná částka (částka)") && await noCanary(page));
    check("import: neplatné řádky bez souhlasu nejdou potvrdit", await confirm.isDisabled());
    await page.screenshot({ path: `${OUT}finance-import-preview.png`, fullPage: true });
    await page.getByLabel(/Neplatné řádky \(2\) přeskočit/).check();
    await confirm.click();
    check("import: výsledek s odkazem na transakce importu", await eventually(() => page.getByText("Import hotový: nové 4, už zapsané 1, přeskočené neplatné 2.").isVisible(), 4000)
      && (await page.getByRole("link", { name: "Transakce z importu" }).getAttribute("href"))?.startsWith("/finance?import_id=")
      && await page.getByText("Zdrojový soubor byl smazán; zůstal jen jeho otisk.").isVisible());
    await page.screenshot({ path: `${OUT}finance-import-result.png`, fullPage: true });
    const history = page.getByRole("list", { name: "Importy" });
    check("import: historie bez názvu souboru", await eventually(async () => /Importováno/.test(await history.innerText().catch(() => "")), 4000)
      && !(await history.innerText()).includes("vypis.gpc"));

    await page.getByRole("button", { name: "Importovat další výpis" }).click();
    await input.setInputFiles(file(`GPC INVALID ${CANARY}`));
    check("import: stejný výpis podruhé = už importováno", await eventually(() => page.getByText(/Tenhle výpis už je importovaný/).isVisible(), 4000));
    await page.getByRole("button", { name: "Nahrát jiný výpis" }).click();

    // review MRK-64: server commit dokončí, ale odpověď se ztratí → UI netvrdí „nic se nezapsalo“
    await input.setInputFiles(file(`GPC LOST ${CANARY}`));
    const lostConfirm = page.getByRole("button", { name: /^Importovat/ });
    await lostConfirm.waitFor({ timeout: 4000 }).catch(() => undefined);
    await page.route("**/finance/imports/*/commit*", async (route) => {
      await route.fetch().catch(() => undefined);
      await route.abort("failed");
    });
    await lostConfirm.click();
    const unverified = page.getByRole("alert").filter({ hasText: "výsledek importu není ověřený" });
    check("import: ztracená odpověď commitu = neověřený výsledek, ne „nic se nezapsalo“",
      await eventually(() => unverified.isVisible(), 4000)
        && !(await unverified.innerText()).includes("Nic se nezapsalo")
        && (await state()).imports.filter((s) => s === "committed").length === 2);
    await page.unroute("**/finance/imports/*/commit*");
    check("import: po neověřeném výsledku se historie načte znovu a ukáže zapsaný import",
      await eventually(async () => (await history.innerText().catch(() => "")).match(/Importováno/g)?.length === 2, 4000));
    await page.screenshot({ path: `${OUT}finance-import-unverified.png`, fullPage: true });
    // náhled zůstal; zrušení už zapsaného náhledu backend odmítne jako neaktivní → zpět na výběr souboru
    await page.getByRole("button", { name: "Zrušit import" }).click();
    await input.waitFor({ timeout: 4000 }).catch(() => undefined);

    await input.setInputFiles(file(`GPC OK ${CANARY}`));
    const cancel = page.getByRole("button", { name: "Zrušit import" });
    await cancel.waitFor({ timeout: 4000 }).catch(() => undefined);
    await cancel.click();
    check("import: zrušení vrátí výběr souboru a náhled zruší", await eventually(async () => (await input.count()) === 1
      && (await state()).imports.includes("cancelled"), 4000));
    check("import: nic ze souboru v DOM ani localStorage", await noCanary(page)
      && !(await page.evaluate(() => JSON.stringify(window.localStorage))).includes(CANARY));
    check("import 1366: bez chyb JS", errors.length === 0, errors.join("; "));

    await page.goto(`${BASE}/finance?import_id=101`, { waitUntil: "networkidle" });
    check("finance: ?import_id filtruje transakce importu", await eventually(() => page.getByText("Transakce z importu #101").isVisible(), 4000));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/finance/import", { width: 390, height: 844 });
    const input = page.getByLabel("Soubor s výpisem");
    await input.waitFor({ timeout: 6000 }).catch(() => undefined);
    await input.setInputFiles(file(`GPC MOBILE INVALID ${CANARY}`));
    await page.getByRole("list", { name: "Počty řádků" }).waitFor({ timeout: 4000 }).catch(() => undefined);
    check("import 390: náhled bez přetečení", (await page.getByRole("list", { name: "Počty řádků" }).isVisible())
      && (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await page.screenshot({ path: `${OUT}finance-import-mobile.png`, fullPage: true });
    check("import 390: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/__mock/finance/reset`);
}

// MRK-65 – Finance: transakce (filtry, hledání, stránkování, ruční kategorie, původ kategorie) a nastavení
// (účty, kategorie, pravidla). Syntetická data z mock-api; desktop + mobil, bez přetečení.
for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobil", { width: 390, height: 844 }]]) {
  await fetch(`${MOCK}/__mock/finance/reset`);
  {
    const { ctx, page, errors } = await open("/finance/transactions", viewport);
    const list = page.getByRole("list", { name: "Transakce" });
    const items = list.locator(":scope > li");
    // regrese: klientská navigace (Link / router) na stránku s jinými parametry musí převzít filtry z nové adresy
    await page.evaluate(() => window.next.router.push("/finance/transactions?review=possible_duplicate"));
    check(`transakce ${label}: filtr z adresy i při klientské navigaci`, await eventually(async () => page.url().endsWith("review=possible_duplicate")
      && (await page.getByLabel("Ke kontrole").inputValue()) === "possible_duplicate" && (await items.count()) === 1, 6000));
    await page.evaluate(() => window.next.router.push("/finance/transactions"));
    await eventually(async () => (await page.getByLabel("Ke kontrole").inputValue()) === "", 6000);
    check(`transakce ${label}: první stránka (50)`, await eventually(async () => (await items.count()) === 50, 6000), String(await items.count()));
    await page.getByRole("button", { name: "Načíst další" }).click();
    check(`transakce ${label}: Načíst další doplní zbytek`, await eventually(async () => (await items.count()) === 62, 4000)
      && (await page.getByRole("button", { name: "Načíst další" }).count()) === 0);
    check(`transakce ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    if (label === "desktop") await page.screenshot({ path: `${OUT}finance-transactions-desktop.png` });
    else await page.screenshot({ path: `${OUT}finance-transactions-mobile.png` });

    await page.getByLabel("Hledat transakce").fill("albert");
    check(`transakce ${label}: hledání`, await eventually(async () => {
      const n = await items.count();
      return n > 0 && n < 62 && (await list.innerText()).includes("ALBERT") && !(await list.innerText()).includes("Kino");
    }, 4000));
    await page.getByLabel("Hledat transakce").fill("");
    await page.getByLabel("Ke kontrole").selectOption("uncategorized");
    check(`transakce ${label}: filtr Nezařazené`, await eventually(async () => {
      const n = await items.count();
      if (n === 0 || n >= 50) return false;
      const selects = list.locator("select");
      for (let i = 0; i < Math.min(n, 5); i++) {
        if ((await selects.nth(i).locator("option:checked").innerText()) !== "Nezařazeno") return false;
      }
      return true;
    }, 4000));

    const first = items.first();
    await first.locator("select").selectOption({ label: "Zábava" });
    check(`transakce ${label}: ruční kategorie v řádku`, await eventually(() => first.getByText("ruční").isVisible(), 4000)
      || await eventually(() => list.getByText("ruční").first().isVisible(), 2000));
    await page.getByLabel("Ke kontrole").selectOption("");
    await page.getByRole("button", { name: /ALBERT/ }).first().click();
    const drawer = page.getByRole("dialog", { name: "Detail transakce" });
    check(`transakce ${label}: detail ukáže pravidlo jako původ`, await eventually(() => drawer.getByText(/Pravidlo #1 – Albert = potraviny/).isVisible(), 4000));
    await page.keyboard.press("Escape");
    const salary = page.getByRole("button", { name: /Zaměstnavatel/ }).first();
    await salary.click();
    check(`transakce ${label}: ruční volba v detailu + zrušení`, await eventually(() => drawer.getByText("Ruční volba").isVisible(), 4000)
      && await (async () => {
        await drawer.getByRole("button", { name: "Zrušit ruční volbu" }).click();
        return eventually(() => drawer.getByText(/Nezařazeno – žádné pravidlo/).isVisible(), 4000);
      })());
    if (label === "mobil") await page.screenshot({ path: `${OUT}finance-transaction-detail-mobile.png` });
    await page.keyboard.press("Escape");
    check(`transakce ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    // regrese (review #188): na záložku z adresy se jde i klientskou navigací (odkaz z „Co se změnilo“)
    const { ctx, page, errors } = await open("/finance/transactions", viewport);
    await page.evaluate(() => window.next.router.push("/finance/settings?tab=rules"));
    const rulesList = page.getByRole("list", { name: "Pravidla v pořadí, v jakém se použijí" });
    check(`nastavení financí ${label}: pravidla (klientská navigace)`, await eventually(async () => page.url().endsWith("tab=rules")
      && (await page.getByRole("tab", { name: "Pravidla" }).getAttribute("aria-selected")) === "true", 6000));
    check(`nastavení financí ${label}: pravidla`, await eventually(() => rulesList.getByText("Albert = potraviny").isVisible(), 6000));
    const form = page.getByRole("form", { name: "Nové pravidlo" });
    await form.getByRole("button", { name: "Přidat pravidlo" }).click();
    check(`nastavení financí ${label}: validace pravidla`, await form.getByText("Vyplň, podle čeho se má pravidlo řídit.").isVisible()
      && await form.getByText("Vyber kategorii.").isVisible());
    await form.getByLabel("Druh pravidla").selectOption("description_contains");
    await form.getByLabel("Text").fill("DPP");
    await form.getByLabel("Kategorie").selectOption({ label: "Doprava" });
    await form.getByLabel("Priorita").fill("10");
    await form.getByLabel("Částka do (Kč)").fill("100");
    await form.getByRole("button", { name: "Přidat pravidlo" }).click();
    const added = rulesList.locator(":scope > li").first();
    check(`nastavení financí ${label}: nové pravidlo nahoře (nižší priorita)`, await eventually(async () => /\bP10\b/.test(await added.innerText())
      && (await added.innerText()).includes("Doprava") && (await added.innerText()).includes("do 100"), 4000));
    await added.getByRole("button", { name: "Archivovat" }).click();
    check(`nastavení financí ${label}: archivace pravidla`, await eventually(async () => !/\bP10\b/.test(await rulesList.innerText()), 4000));
    check(`nastavení financí ${label}: bez přetečení (pravidla)`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    if (label === "desktop") await page.screenshot({ path: `${OUT}finance-settings-rules-desktop.png`, fullPage: true });
    else await page.screenshot({ path: `${OUT}finance-settings-rules-mobile.png`, fullPage: true });

    // změna ?tab na už otevřené stránce (klientská navigace) přepne záložku
    await page.evaluate(() => window.next.router.push("/finance/settings?tab=categories"));
    check(`nastavení financí ${label}: změna ?tab na otevřené stránce`, await eventually(async () =>
      (await page.getByRole("tab", { name: "Kategorie" }).getAttribute("aria-selected")) === "true", 6000));
    const catForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Přidat kategorii" }) });
    await catForm.getByLabel("Název").fill("Koníčky");
    await catForm.getByRole("button", { name: "Přidat kategorii" }).click();
    check(`nastavení financí ${label}: nová kategorie`, await eventually(() => page.getByRole("region", { name: "Výdaje" }).getByText("Koníčky").isVisible(), 4000));
    check(`nastavení financí ${label}: vestavěná nejde archivovat`, (await page.getByRole("region", { name: "Výdaje" }).locator("li").filter({ hasText: "Potraviny" }).getByRole("button", { name: "Archivovat" }).count()) === 0);
    await page.getByRole("tab", { name: "Účty" }).click();
    check(`nastavení financí ${label}: klik na záložku přepíše ?tab`, await eventually(() => page.url().endsWith("tab=accounts"), 4000));
    check(`nastavení financí ${label}: účty`, await eventually(() => page.getByRole("list", { name: "Účty" }).getByText("Ruční / hotovost").isVisible(), 4000));
    check(`nastavení financí ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    check(`nastavení financí ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}
await fetch(`${MOCK}/__mock/finance/reset`);

// MRK-270 – Finance: roční přehled po měsících, posun roku, vlastní období a jeho validace, prázdné období.
for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobil", { width: 390, height: 844 }]]) {
  await fetch(`${MOCK}/__mock/finance/reset`);
  const { ctx, page, errors } = await open("/finance", viewport);
  const section = page.locator("[data-finance-period]");
  check(`období financí ${label}: aktuální rok`, await eventually(() => page.getByRole("heading", { name: "Období · Rok 2026" }).isVisible(), 6000));
  const rows = section.locator("[data-period-months] tbody tr");
  check(`období financí ${label}: 12 měsíců + celkem`, await eventually(async () => (await rows.count()) === 12
    && (await section.locator("[data-period-total]").count()) === 1, 4000), String(await rows.count()));
  check(`období financí ${label}: jiné měny zvlášť`, (await section.locator("[data-period-currencies]").count()) === 1);
  check(`období financí ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await section.screenshot({ path: `${OUT}finance-period-${label === "desktop" ? "desktop" : "mobile"}.png` });
  await page.getByRole("button", { name: "Předchozí rok" }).click();
  check(`období financí ${label}: předchozí rok je prázdný`, await eventually(async () => await page.getByRole("heading", { name: "Období · Rok 2025" }).isVisible()
    && (await section.locator("[data-period-empty]").count()) === 1, 4000));
  await section.getByRole("radio", { name: "Vlastní období" }).click();
  await section.locator("[data-period-from]").fill("2026-12-01");
  await section.locator("[data-period-to]").fill("2026-11-01");
  check(`období financí ${label}: neplatné období se nehledá`, await eventually(() => section.getByText("Datum do je před datem od.").isVisible(), 3000)
    && await section.getByRole("button", { name: "Zobrazit" }).isDisabled());
  await section.locator("[data-period-from]").fill("2026-09-01");
  await section.locator("[data-period-to]").fill("2026-10-31");
  await section.getByRole("button", { name: "Zobrazit" }).click();
  check(`období financí ${label}: vlastní období po měsících`, await eventually(async () => await page.getByRole("heading", { name: "Období · 1. 9. 2026 – 31. 10. 2026" }).isVisible()
    && (await rows.count()) === 2, 4000), String(await rows.count()));
  check(`období financí ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch(`${MOCK}/__mock/finance/reset`);

// MRK-66 – Finance: měsíční přehled na /finance (součty, kategorie, největší výdaje, ke kontrole, posun měsíce).
for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobil", { width: 390, height: 844 }]]) {
  await fetch(`${MOCK}/__mock/finance/reset`);
  const { ctx, page, errors } = await open("/finance", viewport);
  const heading = page.getByRole("heading", { name: "Přehled · Říjen 2026" });
  check(`přehled financí ${label}: aktuální měsíc`, await eventually(() => heading.isVisible(), 6000));
  const cats = page.getByRole("list", { name: "Výdaje podle kategorií" }).locator(":scope > li");
  const largest = page.getByRole("list", { name: "Největší výdaje" }).locator(":scope > li");
  check(`přehled financí ${label}: kategorie a největší výdaje`, await eventually(async () => (await cats.count()) >= 2
    && (await cats.count()) <= 6 && (await largest.count()) === 5, 4000), `${await cats.count()} / ${await largest.count()}`);
  check(`přehled financí ${label}: rozdíl proti minulému měsíci`, await page.getByText("proti září").first().isVisible());
  check(`přehled financí ${label}: další měsíc zakázaný`, await page.getByRole("button", { name: "Další měsíc" }).isDisabled());
  check(`přehled financí ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  await page.getByRole("heading", { name: "Přehled · Říjen 2026" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}finance-overview-${label === "desktop" ? "desktop" : "mobile"}.png` });
  await page.getByRole("button", { name: "Předchozí měsíc" }).click();
  check(`přehled financí ${label}: předchozí měsíc`, await eventually(async () => await page.getByRole("heading", { name: "Přehled · Září 2026" }).isVisible()
    && await page.getByText("V tomhle měsíci žádné výdaje.").isVisible()
    && !(await page.getByRole("button", { name: "Další měsíc" }).isDisabled()), 4000));
  // regrese (review #189): po přidání i smazání transakce se přehled načte znovu a vybraný měsíc zůstane
  let overviewLoads = 0;
  page.on("request", (r) => { if (new URL(r.url()).pathname.endsWith("/finance/overview")) overviewLoads += 1; });
  await page.getByRole("button", { name: "+ Přidat příjem" }).click();
  await page.getByLabel("Částka (Kč)").fill("100");
  await page.getByLabel("Kategorie").fill("Výplata");
  await page.getByRole("button", { name: "Uložit příjem" }).click();
  check(`přehled financí ${label}: obnoví se po přidání transakce (měsíc zůstane)`, await eventually(async () => overviewLoads >= 1
    && await page.getByRole("heading", { name: "Přehled · Září 2026" }).isVisible(), 6000), String(overviewLoads));
  const before = overviewLoads;
  await page.getByRole("button", { name: /^Smazat transakci / }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Smazat" }).click();
  check(`přehled financí ${label}: obnoví se po smazání transakce`, await eventually(async () => overviewLoads > before, 6000), `${before} → ${overviewLoads}`);
  await page.getByRole("button", { name: "Další měsíc" }).click();
  await heading.waitFor({ timeout: 4000 }).catch(() => undefined);
  await page.getByRole("link", { name: /^Nezařazené: \d+$/ }).click();
  check(`přehled financí ${label}: odkaz Nezařazené otevře filtr`, await eventually(async () => page.url().includes("/finance/transactions?review=uncategorized")
    && (await page.getByRole("combobox", { name: "Ke kontrole" }).inputValue()) === "uncategorized", 6000));
  check(`přehled financí ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// ===== 46. MRK-228: vlastní menu – Nastavení → Menu: přesun mezi hlavním menu a Další, pořadí, uložení na server =====
{
  const MOCK = "http://127.0.0.1:8000/__mock";
  await fetch(`${MOCK}/menu-layout/reset`, { method: "POST" });
  // podle href, ne role: odkaz v zavřené skupině „Další“ není přístupný, ale v DOM je (closest řekne skupinu)
  const HREF = { "Finance": "/finance", "Cíle": "/goals" };
  const inMore = (page, name) => page.locator(`aside nav[aria-label="Hlavní navigace"] a[href="${HREF[name]}"]`)
    .evaluate((a) => !!a.closest('[data-nav-group="more"]'), undefined, { timeout: 3000 }).catch(() => null);
  const { ctx, page, errors } = await open("/settings", { width: 1366, height: 900 });
  const card = page.locator("[data-settings-menu]");
  check("menu: karta v Nastavení", await eventually(async () => (await card.locator('[data-settings-menu-group="more"] [data-settings-menu-item="/finance"]').count()) === 1, 5000));
  check("menu: Finance výchozí v Další", (await inMore(page, "Finance")) === true);
  check("menu: Řídicí centrum a Nastavení nejdou přesunout", (await card.locator('[data-settings-menu-item="/"], [data-settings-menu-item="/settings"]').count()) === 0);
  await card.getByRole("button", { name: "Do hlavního menu: Finance" }).click();
  check("menu: Finance v hlavní liště hned", await eventually(async () => (await inMore(page, "Finance")) === false, 3000));
  check("menu: Finance poslední v hlavním menu editoru", await eventually(async () =>
    (await card.locator('[data-settings-menu-group="main"] [data-settings-menu-item]').last().getAttribute("data-settings-menu-item")) === "/finance", 2000));
  await card.getByRole("button", { name: "Posunout nahoru: Finance" }).click();
  await card.getByRole("button", { name: "Do Další: Cíle" }).click();
  check("menu: Cíle v Další", await eventually(async () => (await inMore(page, "Cíle")) === true, 3000));
  const saved = async () => (await (await fetch(`${MOCK}/menu-layout`)).json()).value;
  check("menu: uloženo na server", await eventually(async () => {
    const v = await saved();
    const items = v?.items ?? [];
    const fin = items.find((x) => x.href === "/finance"), goals = items.find((x) => x.href === "/goals");
    return fin?.group === "main" && goals?.group === "more";
  }, 4000), JSON.stringify(await saved()));
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}settings-menu-desktop.png` });
  check("menu akce: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
  // nové zařízení (prázdný localStorage) dostane menu ze serveru; mobilní menu stejné
  {
    const { ctx, page, errors } = await open("/", { width: 390, height: 844 });
    await page.getByRole("button", { name: "Otevřít menu" }).click();
    const drawer = page.locator("[data-drawer-nav]");
    const drawerMore = (name) => drawer.locator(`a[href="${HREF[name]}"]`).evaluate((a) => !!a.closest('[data-nav-group="more"]'), undefined, { timeout: 3000 }).catch(() => null);
    check("menu mobil: Finance v hlavním menu ze serveru", await eventually(async () => (await drawerMore("Finance")) === false, 5000));
    check("menu mobil: Cíle v Další", (await drawerMore("Cíle")) === true);
    await page.screenshot({ path: `${OUT}menu-custom-mobil.png` });
    check("menu mobil: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open("/settings", { width: 390, height: 844 });
    const card = page.locator("[data-settings-menu]");
    await card.waitFor({ timeout: 5000 }).catch(() => undefined);
    check("menu mobil: editor bez přetečení", (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}settings-menu-mobil.png` });
    await card.getByRole("button", { name: "Obnovit výchozí menu" }).click();
    check("menu: obnovení výchozího smaže uložení", await eventually(async () => (await saved()) === null, 4000));
    check("menu: po obnovení Finance zase v Další", await eventually(async () =>
      (await card.locator('[data-settings-menu-group="more"] [data-settings-menu-item="/finance"]').count()) === 1, 3000));
    check("menu reset: bez chyb JS", errors.length === 0, errors.join("; "));
    await ctx.close();
  }
  await fetch(`${MOCK}/menu-layout/reset`, { method: "POST" });
}

// MRK-272: výběr seznamu v URL – Škola (druh / předmět / řazení) a Úkoly (pohled): reload, návrat, neplatné hodnoty, mobil
for (const width of [1366, 390]) {
  const label = width > 800 ? "desktop" : "mobil";
  await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });
  const { ctx, page, errors } = await open("/school?kind=exam&subject=1&sort=latest", { width, height: 900 });
  const filter = page.getByRole("group", { name: "Filtr termínů" });
  const rows = (prefix) => page.locator(`[data-search-target^="${prefix}-"]`).count();
  const values = async () => (await filter.locator("select").evaluateAll((els) => els.map((e) => e.value))).join("|");
  check(`url filtr ${label}: odkaz nastaví výběr`, await eventually(async () => (await values()) === "exam|1|latest", 5000), await values());
  check(`url filtr ${label}: jen zkoušky předmětu`, (await rows("assignment")) === 0 && (await rows("moodle")) === 0
    && (await rows("exam")) === 1, `${await rows("exam")} zkoušek`);
  await page.reload({ waitUntil: "networkidle" });
  check(`url filtr ${label}: reload výběr zachová`, await eventually(async () => (await values()) === "exam|1|latest", 5000));
  await filter.getByLabel("Druh").selectOption("assignment");
  check(`url filtr ${label}: změna jde do URL`, await eventually(async () => new URL(page.url()).searchParams.get("kind") === "assignment", 3000), page.url());
  await page.goto(BASE + "/reminders", { waitUntil: "networkidle" });
  await page.goBack({ waitUntil: "networkidle" });
  check(`url filtr ${label}: návrat zpět zachová výběr`, await eventually(async () => (await values()) === "assignment|1|latest", 5000), await values());
  await filter.getByRole("button", { name: "Zrušit filtr" }).click();
  check(`url filtr ${label}: zrušit filtr nechá řazení`, await eventually(async () => new URL(page.url()).search === "?sort=latest", 3000), page.url());
  await page.goto(BASE + "/school?kind=<b>&subject=999&sort=x", { waitUntil: "networkidle" });
  check(`url filtr ${label}: neplatné hodnoty = výchozí`, await eventually(async () => (await values()) === "all||soonest", 5000), await values());
  check(`url filtr ${label}: bez přetečení`, (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
  if (width < 800) {
    await filter.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}school-filter-mobile.png` });
  } else {
    await filter.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${OUT}school-filter-desktop.png` });
  }
  check(`url filtr ${label}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const views = [];
  const payload = (view) => ({ date: "2026-10-11", view, counts: { today: 1, upcoming: 1, done: 1, archived: 0 },
    tasks: view === "archived" ? [] : [{ id: { today: 1, upcoming: 2, done: 3 }[view], title: `Úkol ${view}`, status: view === "done" ? "done" : "open",
      priority: "normal", priority_label: "Normální", due_on: null, due_label: null, overdue: false, note: null, estimate_minutes: null,
      goal_id: null, goal_title: null, reminder: null, done_via_reminder: false, completed_at: null, archived: false, bucket: view, version: "v1" }] });
  const stubTasks = async (p) => {
    await p.route(/:8000\/tasks\/goals$/, (r) => r.fulfill({ json: { goals: [] } }));
    await p.route(/:8000\/tasks\/2$/, (r) => r.fulfill({ json: { task: payload("upcoming").tasks[0] } }));
    await p.route(/:8000\/tasks\?view=/, (r) => { const v = new URL(r.request().url()).searchParams.get("view"); views.push(v); return r.fulfill({ json: payload(v) }); });
  };
  const { ctx, page, errors } = await open("/tasks?view=done", { width: 390, height: 844, setup: stubTasks });
  const tab = (name) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
  check("url úkoly: ?view=done otevře Hotovo", await eventually(async () => (await tab("Hotovo").getAttribute("aria-selected")) === "true", 5000));
  await tab("Nadcházející").click();
  check("url úkoly: přepnutí jde do URL", await eventually(async () => new URL(page.url()).searchParams.get("view") === "upcoming", 3000), page.url());
  await page.reload({ waitUntil: "networkidle" });
  check("url úkoly: reload pohled zachová", await eventually(async () => (await tab("Nadcházející").getAttribute("aria-selected")) === "true", 5000));
  await tab("Dnes").click();
  check("url úkoly: výchozí pohled = čistá URL", await eventually(async () => new URL(page.url()).search === "", 3000), page.url());
  await page.goto(BASE + "/tasks?view=__proto__", { waitUntil: "networkidle" });
  check("url úkoly: neplatný pohled = Dnes", await eventually(async () => (await tab("Dnes").getAttribute("aria-selected")) === "true", 5000));
  await page.goto(BASE + "/tasks?task=2", { waitUntil: "networkidle" });
  check("url úkoly: cílový odkaz přepne na pohled úkolu", await eventually(async () => new URL(page.url()).searchParams.get("view") === "upcoming"
    && new URL(page.url()).searchParams.get("task") === "2", 5000), page.url());
  check("url úkoly: dotazy jen na povolené pohledy", views.every((v) => ["today", "upcoming", "done", "archived"].includes(v)), views.join(","));
  check("url úkoly: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/school/reset", { method: "POST" });

// MRK-267: tisknutelný týdenní plán – bez rámu aplikace, jen GET, bez financí a poznámek, A4, prázdný týden
{
  const methods = [];
  const { ctx, page, errors } = await open("/today/print?week=2026-10-05", {
    width: 1366, height: 900, setup: (p) => p.on("request", (r) => { if (r.url().startsWith("http://127.0.0.1:8000/")) methods.push(r.method()); }),
  });
  const sheet = page.locator("[data-print-sheet]");
  await page.getByTestId("print-footer").waitFor({ timeout: 5000 });
  check("tisk týdne: bez navigace a Jarvise", (await page.locator("aside, [data-jarvis-lane]").count()) === 0);
  check("tisk týdne: rozsah týdne česky", (await page.getByTestId("print-range").innerText()) === "5. 10. – 11. 10. 2026");
  check("tisk týdne: 7 dní", (await sheet.locator("[data-print-day]").count()) === 7);
  const text = await sheet.innerText();
  check("tisk týdne: práce bez sazby, výdělku a popisu", text.includes("Klient XYZ") && !/Workshop|2437|375|Kč/.test(text), text.slice(0, 300));
  check("tisk týdne: nedostupný zdroj označen", (await page.getByTestId("print-footer").innerText()).includes("Nedostupné"));
  check("tisk týdne: jen čtení (GET)", methods.length > 0 && methods.every((m) => m === "GET" || m === "OPTIONS"), methods.join(","));
  await page.emulateMedia({ media: "print" });
  check("tisk týdne: lišta se netiskne", !(await page.locator("[data-print-toolbar]").isVisible()));
  check("tisk týdne: bílé pozadí v tisku", (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === "rgb(255, 255, 255)");
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: false });
  const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
  check("tisk týdne: vejde se na 1 list A4", pages === 1, String(pages));
  await page.emulateMedia({ media: "screen" });
  await page.screenshot({ path: `${OUT}today-print-desktop.png`, fullPage: true });
  check("tisk týdne: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page, errors } = await open("/today/print?week=2031-01-06", { width: 390, height: 844 });
  await page.getByTestId("print-footer").waitFor({ timeout: 5000 });
  check("tisk týdne mobil: prázdný týden", await page.getByTestId("print-empty").isVisible());
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("tisk týdne mobil: bez vodorovného přetečení", overflow <= 1, String(overflow));
  await page.screenshot({ path: `${OUT}today-print-mobile.png`, fullPage: true });
  check("tisk týdne mobil: bez chyb JS", errors.length === 0, errors.join("; "));
  await ctx.close();
}
{
  const { ctx, page } = await open("/today", { width: 1366, height: 900 });
  check("Dnes: odkaz na tisk týdne", (await page.getByRole("link", { name: "Tisk týdne" }).getAttribute("href")) === "/today/print");
  await ctx.close();
}

// MRK-264: Kalendář – mapa vytíženosti 14 dní (desktop + mobil): dlaždice, detail dne, termíny s odkazy, odhad zvlášť
// Mock API Kalendář nemá → /calendar a jeho read endpointy se tu podstrčí jen pro tuto sekci.
async function stubCalendar(page) {
  const headers = { "Access-Control-Allow-Origin": BASE, "Access-Control-Allow-Credentials": "true" };
  await page.route(/^http:\/\/127\.0\.0\.1:8000\/calendar(\/(occurrences|free-blocks|timetable))?(\?.*)?$/, async (route) => {
    const u = new URL(route.request().url());
    const start = u.searchParams.get("start"), end = u.searchParams.get("end");
    const body = u.pathname === "/calendar"
      ? { today: "2026-10-11", events: [], history: [], sources: [], moodle_configured: false, configured: false, available_sources: [] }
      : u.pathname === "/calendar/timetable" ? { entries: [] }
      : u.pathname === "/calendar/occurrences" ? { start, end, truncated: false, occurrences: [] }
      : { start, end, truncated: false, blocks: [] };
    await route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify(body) });
  });
}
for (const width of [1366, 390]) {
  const { ctx, page, errors } = await open("/calendar", { width, height: 900, setup: stubCalendar });
  const map = page.getByTestId("load-map");
  await map.waitFor({ timeout: 5000 });
  check(`vytíženost ${width}: 14 dní`, (await map.getByTestId("load-day").count()) === 14);
  check(`vytíženost ${width}: plný den označený`, (await map.locator('[data-testid="load-day"][data-level="full"]').count()) === 1);
  await map.getByTestId("load-day").nth(2).click();
  const detail = map.getByTestId("load-day-detail");
  check(`vytíženost ${width}: odhad práce zvlášť`, (await detail.getByTestId("load-day-estimate").innerText()).includes("odhad práce 1 h 30 min · 1 bez odhadu"));
  check(`vytíženost ${width}: termíny s odkazy`, (await detail.getByRole("link", { name: "Napsat esej" }).getAttribute("href")) === "/tasks?task=5"
    && (await detail.getByRole("link", { name: "Písemka z matiky" }).getAttribute("href")) === "/school?exam=1");
  check(`vytíženost ${width}: celodenní čas neblokuje`, (await detail.innerText()).includes("Exkurze") && (await detail.getByTestId("load-day-text").innerText()) === "obsazeno 3 h · volno 12 h");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`vytíženost ${width}: bez vodorovného přetečení`, overflow <= 1, String(overflow));
  await map.screenshot({ path: `${OUT}calendar-load-map-${width}.png` });
  check(`vytíženost ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

// Ranní rituál na /today: co hoří / termíny dnes / plán, výběr nejvýš 3 priorit, priority v Denní uzávěrce.
for (const width of [1366, 390]) {
  await fetch("http://127.0.0.1:8000/__mock/today/reset", { method: "POST" });
  await fetch("http://127.0.0.1:8000/__mock/ritual/reset", { method: "POST" });
  const { ctx, page, errors } = await open("/today", { width, height: 900 });
  const card = page.locator("[data-morning-ritual]");
  await card.waitFor({ timeout: 10000 });
  const refs = (g) => card.locator(`[data-ritual-group="${g}"] [data-ritual-candidate]`).evaluateAll((els) => els.map((e) => e.getAttribute("data-ritual-candidate")));
  check(`rituál ${width}: hoří / dnes / plán`, JSON.stringify([await refs("burning"), await refs("today"), await refs("plan")])
    === JSON.stringify([["assignment:1", "exam:3", "reminder:5"], ["reminder:7", "reminder:1", "assignment:8", "exam:4"], ["assignment:5"]]));
  for (const ref of ["assignment:1", "reminder:7", "reminder:6", "assignment:8"]) {
    const btn = card.locator(`[data-ritual-candidate="${ref}"]`);
    if ((await btn.count()) && (await btn.isEnabled())) await btn.click();
  }
  check(`rituál ${width}: nejvýš 3 vybrané`, (await card.locator('[data-ritual-candidate][aria-pressed="true"]').count()) === 3
    && (await card.locator('[data-ritual-candidate="exam:4"]').isDisabled()));
  const small = await card.locator("[data-ritual-candidate]").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44).length);
  check(`rituál ${width}: volby ≥ 44 px`, small === 0, String(small));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`rituál ${width}: bez vodorovného přetečení`, overflow <= 1, String(overflow));
  await card.screenshot({ path: `${OUT}today-ritual-choose-${width}.png` });
  await card.locator("[data-ritual-save]").click();
  await page.locator('[data-morning-ritual][data-ritual-state="chosen"]').waitFor({ timeout: 5000 }).catch(() => undefined);
  const puts = (await (await fetch("http://127.0.0.1:8000/__mock/ritual")).json()).puts;
  check(`rituál ${width}: uložení výběru`, JSON.stringify(puts) === JSON.stringify([["assignment:1", "reminder:7", "assignment:8"]]), JSON.stringify(puts));
  check(`rituál ${width}: priority dne se ukážou`, (await card.locator("[data-ritual-priority]").count()) === 3
    && (await card.getByRole("heading", { name: "Priority dne" }).count()) === 1);
  await card.screenshot({ path: `${OUT}today-ritual-chosen-${width}.png` });
  await page.reload();
  const evening = page.locator('[data-evening-review] [data-evening-group="priorities"] [data-evening-priority]');
  await evening.first().waitFor({ timeout: 10000 }).catch(() => undefined);
  check(`rituál ${width}: uzávěrka vyhodnotí priority`, (await evening.count()) === 3);
  check(`rituál ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}
await fetch("http://127.0.0.1:8000/__mock/ritual/reset", { method: "POST" });

// Týdenní statistiky na /review: hodiny práce / studia / her, návyky, termíny; trend se znaménkem a slovem.
for (const width of [1366, 390]) {
  const { ctx, page, errors } = await open("/review", { width, height: 900 });
  const card = page.locator("[data-weekly-stats]");
  await card.waitFor({ timeout: 10000 });
  const keys = await card.locator("[data-weekly-stat]").evaluateAll((els) => els.map((e) => e.getAttribute("data-weekly-stat")));
  check(`statistiky ${width}: pět metrik v pořadí`, JSON.stringify(keys) === JSON.stringify(["work_hours", "study_hours", "game_hours", "habits_done", "deadlines_met"]), JSON.stringify(keys));
  const habits = await card.locator('[data-weekly-stat="habits_done"]').innerText();
  check(`statistiky ${width}: trend nese znaménko i slovo`, habits.includes("+3 · lepší") && habits.includes("minule 6") && habits.includes("vynecháno 2"), habits);
  check(`statistiky ${width}: bez peněz`, !(await card.innerText()).includes("Kč"));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(`statistiky ${width}: bez vodorovného přetečení`, overflow <= 1, String(overflow));
  await card.screenshot({ path: `${OUT}review-stats-${width}.png` });
  check(`statistiky ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} kontrol prošlo. Screenshoty: ${OUT}`);
process.exit(failed.length ? 1 : 0);

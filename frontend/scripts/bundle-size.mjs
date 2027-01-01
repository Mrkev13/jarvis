// MRK-275: velikost frontend bundlu po `npm run build` – celkový klientský JS a JS potřebný pro první načtení
// klíčových stránek (skripty z předrenderovaného HTML). Velikosti gzip (stabilní a blízké tomu, co jde po síti).
//
//   node scripts/bundle-size.mjs            # report + kontrola proti scripts/bundle-baseline.json
//   node scripts/bundle-size.mjs --update   # přepíše baseline (změnu zdůvodni v PR)
// Report: scripts/.ui-check/bundle-report.json (CI ho nahraje s artefaktem perf-report).
// Selže jen při zjevné regresi: víc než +15 % proti baseline (variabilita cloudu se velikosti netýká).
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NEXT = join(ROOT, ".next");
const BASELINE = join(ROOT, "scripts", "bundle-baseline.json");
const OUT = join(ROOT, "scripts", ".ui-check");
const SLACK = 0.15;
export const ROUTES = ["/", "/today", "/tasks", "/calendar", "/school", "/finance", "/settings", "/server"];

if (!existsSync(join(NEXT, "BUILD_ID"))) {
  console.error("bundle-size: chybí .next – nejdřív npm run build");
  process.exit(2);
}

const gz = new Map();
function gzipSize(rel) {
  if (!gz.has(rel)) gz.set(rel, gzipSync(readFileSync(join(NEXT, rel)), { level: 9 }).length);
  return gz.get(rel);
}

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const chunkDir = join(NEXT, "static", "chunks");
const allJs = walk(chunkDir).filter((p) => p.endsWith(".js")).map((p) => p.slice(NEXT.length + 1));
const total = allJs.reduce((s, rel) => s + gzipSize(rel), 0);
const largest = Math.max(...allJs.map(gzipSize));

const routes = {};
for (const route of ROUTES) {
  const html = join(NEXT, "server", "app", route === "/" ? "index.html" : `${route.slice(1)}.html`);
  if (!existsSync(html)) {
    console.error(`bundle-size: ${route} nemá předrenderované HTML (${html})`);
    process.exit(2);
  }
  const files = [...new Set([...readFileSync(html, "utf8").matchAll(/\/_next\/(static\/chunks\/[^"'\\?]+\.js)/g)].map((m) => m[1]))];
  routes[route] = { scripts: files.length, first_load_gzip: files.reduce((s, rel) => s + gzipSize(rel), 0) };
}

const report = {
  generated_by: "frontend/scripts/bundle-size.mjs",
  total_js_gzip: total, largest_chunk_gzip: largest, chunks: allJs.length, routes,
};
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "bundle-report.json"), JSON.stringify(report, null, 2));

const kb = (n) => `${(n / 1024).toFixed(1)} kB`;
console.log(`bundle: celkem ${kb(total)} gzip v ${allJs.length} chunkách, největší ${kb(largest)}`);
for (const [r, v] of Object.entries(routes)) console.log(`  ${r.padEnd(10)} první načtení ${kb(v.first_load_gzip)} (${v.scripts} skriptů)`);

if (process.argv.includes("--update")) {
  const baseline = {
    _comment: "MRK-275: baseline velikosti bundlu (gzip bajty). Přepiš přes node scripts/bundle-size.mjs --update a zdůvodni v PR.",
    total_js_gzip: total, largest_chunk_gzip: largest,
    routes: Object.fromEntries(Object.entries(routes).map(([r, v]) => [r, v.first_load_gzip])),
  };
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`bundle-size: baseline přepsána (${BASELINE})`);
  process.exit(0);
}

const base = JSON.parse(readFileSync(BASELINE, "utf8"));
const over = [];
const cmp = (name, got, was) => {
  if (was === undefined) over.push(`${name}: chybí v baseline`);
  else if (got > was * (1 + SLACK)) over.push(`${name}: ${kb(got)} (baseline ${kb(was)}, limit +${SLACK * 100} %)`);
};
cmp("celkový JS", total, base.total_js_gzip);
cmp("největší chunk", largest, base.largest_chunk_gzip);
for (const [r, v] of Object.entries(routes)) cmp(`první načtení ${r}`, v.first_load_gzip, base.routes?.[r]);
if (over.length) {
  console.error(`bundle-size: zjevná regrese velikosti:\n  ${over.join("\n  ")}\nPokud je záměrná: node scripts/bundle-size.mjs --update a zdůvodni v PR.`);
  process.exit(1);
}
console.log("bundle-size: v limitu baseline");

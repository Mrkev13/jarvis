// MRK-178: sestaví model draka (scripts/dragon/) a exportuje ho do GLB.
// Výstup: ui/vendor/jarvis-dragon.glb (pro kontrolu v libovolném prohlížeči glTF) a ui/vendor/jarvis-dragon.glb.js –
// totéž jako ES modul s base64 (CSP okna nepovoluje fetch, model se proto načítá jako skript).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportDragonGlb } from "./dragon/export.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dest = join(root, "ui", "vendor");
mkdirSync(dest, { recursive: true });

const { glb, triangles, clips } = await exportDragonGlb();
writeFileSync(join(dest, "jarvis-dragon.glb"), glb);
writeFileSync(
  join(dest, "jarvis-dragon.glb.js"),
  `// Vygenerováno scripts/build-dragon.mjs (MRK-178) – neupravovat ručně.\nexport default "${glb.toString("base64")}";\n`,
);
console.log(`drak: ${triangles} trojúhelníků, ${(glb.length / 1024).toFixed(0)} kB, klipy: ${clips.join(", ") || "–"}`);

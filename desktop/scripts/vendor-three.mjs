// MRK-175: three.js pro 3D postavičku. CSP okna povoluje jen místní skripty, takže knihovnu před buildem
// zkopírujeme z node_modules do ui/vendor/ (není v gitu; verzi drží package-lock.json).
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "three", "build");
const dest = join(root, "ui", "vendor");
mkdirSync(dest, { recursive: true });
// three.module.min.js importuje ./three.core.min.js – kopírujeme oba
for (const file of ["three.module.min.js", "three.core.min.js"]) {
  copyFileSync(join(src, file), join(dest, file));
}
copyFileSync(join(root, "node_modules", "three", "LICENSE"), join(dest, "three-LICENSE.txt"));
console.log("three.js zkopírováno do ui/vendor/");

// MRK-175: three.js pro 3D postavičku. CSP okna povoluje jen místní skripty, takže knihovnu před buildem
// zkopírujeme z node_modules do ui/vendor/ (není v gitu; verzi drží package-lock.json).
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
// MRK-178: GLTFLoader pro model draka. Okno nemá import map, takže holé `from 'three'` přepíšeme na místní soubor.
const jsm = join(root, "node_modules", "three", "examples", "jsm");
for (const [from, to] of [["loaders/GLTFLoader.js", "GLTFLoader.js"], ["utils/BufferGeometryUtils.js", "BufferGeometryUtils.js"]]) {
  const code = readFileSync(join(jsm, from), "utf8")
    .replace(/from 'three';/g, "from './three.module.min.js';")
    .replace("from '../utils/BufferGeometryUtils.js';", "from './BufferGeometryUtils.js';");
  if (/from 'three'|from '\.\.\//.test(code)) throw new Error(`${from}: nepřepsaný import`);
  writeFileSync(join(dest, to), code);
}
console.log("three.js + GLTFLoader zkopírováno do ui/vendor/");

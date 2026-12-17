// MRK-174: z podepsaného instalátoru (tauri build) připraví soubory pro GitHub Release a latest.json pro updater.
// Použití: node scripts/release-manifest.mjs <verze> <složka bundle/nsis> <výstupní složka> <owner/repo>
// Výstup: Jarvis-pro-PC_<verze>_x64-setup.exe (+ .sig) a latest.json, který ukazuje na release desktop-v<verze>.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function manifest({ version, signature, repo, now = new Date() }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`neplatná verze: ${version}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`neplatné repo: ${repo}`);
  if (!signature.trim()) throw new Error("prázdný podpis");
  return {
    version,
    notes: `Jarvis pro PC ${version}`,
    pub_date: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: {
      "windows-x86_64": {
        signature: signature.trim(),
        url: `https://github.com/${repo}/releases/download/desktop-v${version}/${installerName(version)}`,
      },
    },
  };
}

// bez mezer – GitHub by je v názvu souboru nahradil tečkami a odkaz by nesouhlasil
export function installerName(version) {
  return `Jarvis-pro-PC_${version}_x64-setup.exe`;
}

function main([version, bundleDir, outDir, repo]) {
  if (!version || !bundleDir || !outDir || !repo) {
    throw new Error("použití: release-manifest.mjs <verze> <bundle/nsis> <výstup> <owner/repo>");
  }
  const exe = readdirSync(bundleDir).find((f) => f.endsWith("-setup.exe") && f.includes(`_${version}_`));
  if (!exe) throw new Error(`v ${bundleDir} chybí instalátor verze ${version}`);
  const signature = readFileSync(join(bundleDir, `${exe}.sig`), "utf8"); // bez .sig = nepodepsaný build → chyba
  mkdirSync(outDir, { recursive: true });
  const name = installerName(version);
  copyFileSync(join(bundleDir, exe), join(outDir, name));
  writeFileSync(join(outDir, `${name}.sig`), signature);
  writeFileSync(join(outDir, "latest.json"), `${JSON.stringify(manifest({ version, signature, repo }), null, 2)}\n`);
  console.log(`latest.json → ${name}`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("release-manifest.mjs")) {
  main(process.argv.slice(2));
}

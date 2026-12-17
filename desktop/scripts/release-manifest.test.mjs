// MRK-174: latest.json pro updater – tvar, odkaz na release a ochrana proti nepodepsanému buildu.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installerName, manifest } from "./release-manifest.mjs";

const script = new URL("./release-manifest.mjs", import.meta.url).pathname;

test("manifest points to the versioned release asset without spaces", () => {
  const m = manifest({ version: "0.2.15", signature: "c2ln\n", repo: "Mrkev13/jarvis", now: new Date("2026-12-17T12:00:00.123Z") });
  assert.equal(m.version, "0.2.15");
  assert.equal(m.pub_date, "2026-12-17T12:00:00Z");
  assert.deepEqual(m.platforms["windows-x86_64"], {
    signature: "c2ln",
    url: "https://github.com/Mrkev13/jarvis/releases/download/desktop-v0.2.15/Jarvis-pro-PC_0.2.15_x64-setup.exe",
  });
  assert.ok(!installerName("1.2.3").includes(" "));
});

test("rejects bad version, repo or empty signature", () => {
  assert.throws(() => manifest({ version: "0.2", signature: "x", repo: "a/b" }));
  assert.throws(() => manifest({ version: "0.2.1", signature: "x", repo: "a/b c" }));
  assert.throws(() => manifest({ version: "0.2.1", signature: "  ", repo: "a/b" }));
});

test("cli copies signed installer and writes latest.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "rm-"));
  const bundle = join(dir, "nsis");
  execFileSync("mkdir", ["-p", bundle]);
  writeFileSync(join(bundle, "Jarvis pro PC_0.2.9_x64-setup.exe"), "EXE");
  writeFileSync(join(bundle, "Jarvis pro PC_0.2.9_x64-setup.exe.sig"), "U0lH");
  execFileSync(process.execPath, [script, "0.2.9", bundle, join(dir, "out"), "o/r"]);
  const latest = JSON.parse(readFileSync(join(dir, "out", "latest.json"), "utf8"));
  assert.equal(latest.platforms["windows-x86_64"].signature, "U0lH");
  assert.equal(readFileSync(join(dir, "out", "Jarvis-pro-PC_0.2.9_x64-setup.exe"), "utf8"), "EXE");
  assert.ok(existsSync(join(dir, "out", "Jarvis-pro-PC_0.2.9_x64-setup.exe.sig")));
});

test("cli fails for an unsigned build", () => {
  const dir = mkdtempSync(join(tmpdir(), "rm-"));
  writeFileSync(join(dir, "Jarvis pro PC_0.2.9_x64-setup.exe"), "EXE");
  assert.throws(() => execFileSync(process.execPath, [script, "0.2.9", dir, join(dir, "out"), "o/r"], { stdio: "pipe" }));
});

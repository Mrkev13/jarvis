// MRK-178: model draka – rig, klipy, rozpočet geometrie a export do GLB, který umí načíst three.js.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CLIP_FOR_MOOD, buildClips } from "./animations.mjs";
import { countTriangles, exportDragonGlb } from "./export.mjs";
import { COLORS, RIG_NODES, buildDragon } from "./model.mjs";

const MOODS = ["idle", "thinking", "success", "warning", "error", "sleep"]; // agent-core/src/mascot.rs

test("rig má všechny ovládané uzly (hlava, oči, křídla, ocas, reaktor)", () => {
  const { root } = buildDragon();
  for (const name of RIG_NODES) assert.ok(root.getObjectByName(name), `chybí uzel ${name}`);
  assert.equal(root.getObjectByName("Head").parent.name, "Neck");
  assert.equal(root.getObjectByName("Tail_10").parent.name, "Tail_09");
});

test("materiály podle zadání: grafit, titan, klouby, tyrkysová záře", () => {
  const { mats } = buildDragon();
  assert.equal(mats.graphite.color.getHex(), COLORS.graphite);
  assert.equal(mats.titanium.color.getHex(), COLORS.titanium);
  assert.equal(mats.joint.color.getHex(), COLORS.joint);
  assert.equal(mats.glow.emissive.getHex(), COLORS.glow);
  assert.ok(mats.graphite.roughness > mats.titanium.roughness, "grafit je matnější než titan");
});

test("rozpočet geometrie: malý desktopový model", () => {
  const { root } = buildDragon();
  const tris = countTriangles(root);
  assert.ok(tris > 8000 && tris < 30000, `trojúhelníků: ${tris}`);
  let meshes = 0;
  root.traverse((o) => {
    if (o.isMesh) meshes += 1;
  });
  assert.ok(meshes < 90, `meshů (≈ draw callů): ${meshes}`);
});

test("každý výraz má vlastní klip a klipy hýbou jen existujícími uzly", () => {
  const { root } = buildDragon();
  const clips = buildClips(root);
  assert.deepEqual(Object.keys(CLIP_FOR_MOOD).sort(), [...MOODS].sort());
  for (const mood of MOODS) {
    const clip = clips.find((c) => c.name === CLIP_FOR_MOOD[mood]);
    assert.ok(clip, `chybí klip pro ${mood}`);
    assert.ok(clip.validate(), `klip ${clip.name} je neplatný`);
    for (const track of clip.tracks) {
      const nodeName = track.name.split(".")[0];
      assert.ok(root.getObjectByName(nodeName), `${clip.name}: stopa na neexistující uzel ${nodeName}`);
    }
  }
});

test("klipy jsou bezešvá smyčka (konec = začátek)", () => {
  const { root } = buildDragon();
  for (const clip of buildClips(root)) {
    for (const track of clip.tracks) {
      const n = track.getValueSize();
      const first = track.values.slice(0, n);
      const last = track.values.slice(-n);
      first.forEach((v, k) => assert.ok(Math.abs(v - last[k]) < 1e-4, `${clip.name} ${track.name}: smyčka skáče`));
    }
  }
});

test("stavy se liší postojem, ne jen barvou", () => {
  const { root } = buildDragon();
  const clips = buildClips(root);
  const pose = (clip) => {
    const mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(clip).play();
    mixer.setTime(0);
    root.updateMatrixWorld(true);
    const at = (name) => root.getObjectByName(name).getWorldPosition(new THREE.Vector3());
    const out = { head: at("Head"), wing: at("Wing_R_Hand") };
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    return out;
  };
  const poses = Object.fromEntries(clips.map((c) => [c.name, pose(c)]));
  const idle = poses.Idle;
  for (const name of ["Thinking", "Success", "Warning", "Error", "Sleep"]) {
    const d = poses[name].head.distanceTo(idle.head) + poses[name].wing.distanceTo(idle.wing);
    assert.ok(d > 0.02, `${name} se postojem neliší od Idle (${d.toFixed(3)})`);
  }
  assert.ok(poses.Warning.head.y > idle.head.y + 0.05, "pozor: hlava nahoře");
  assert.ok(poses.Warning.wing.distanceTo(idle.wing) > 0.1, "pozor: křídla roztažená");
  assert.ok(poses.Sleep.head.y < idle.head.y - 0.1, "spánek: hlava dole");
  assert.ok(poses.Error.head.y < idle.head.y, "chyba: přikrčený postoj");
});

test("GLB se načte zpět s uzly i klipy", async () => {
  const { glb, clips } = await exportDragonGlb();
  assert.ok(glb.length < 1.5 * 1024 * 1024, `GLB má ${glb.length} B`);
  const buf = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength);
  const gltf = await new GLTFLoader().parseAsync(buf, "");
  for (const name of RIG_NODES) assert.ok(gltf.scene.getObjectByName(name), `GLB bez uzlu ${name}`);
  assert.deepEqual(gltf.animations.map((c) => c.name).sort(), [...clips].sort());
  let glow = false;
  gltf.scene.traverse((o) => {
    if (o.isMesh && o.material.name === "Glow") glow = true;
  });
  assert.ok(glow, "GLB bez materiálu Glow (runtime podle něj barví výraz)");
});

// MRK-178: model draka – rig, klipy, rozpočet geometrie a export do GLB, který umí načíst three.js.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CLIP_FOR_MOOD, IDLE_VARIANTS, ONE_SHOTS, buildClips } from "./animations.mjs";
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
  const transitions = [ONE_SHOTS.sleepEnter, ONE_SHOTS.sleepExit]; // přechody končí v jiné póze, než začínají
  for (const clip of buildClips(root).filter((c) => !transitions.includes(c.name))) {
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

test("varianty idle navazují na Idle bez skoku a viditelně se od něj liší (MRK-179)", () => {
  const { root } = buildDragon();
  const clips = buildClips(root);
  const idle = clips.find((c) => c.name === "Idle");
  const sample = (clip, t) => {
    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1); // jinak se čas = délka klipu přetočí na začátek
    action.clampWhenFinished = true;
    action.play();
    mixer.setTime(t);
    root.updateMatrixWorld(true);
    const out = {};
    for (const track of idle.tracks) {
      const name = track.name.split(".")[0];
      const o = root.getObjectByName(name);
      out[name] = [...o.quaternion.toArray(), ...o.position.toArray(), ...o.scale.toArray()];
    }
    out.head = root.getObjectByName("Head").getWorldPosition(new THREE.Vector3());
    out.wing = root.getObjectByName("Wing_L_Hand").getWorldPosition(new THREE.Vector3());
    out.tail = root.getObjectByName("Tail_10").getWorldPosition(new THREE.Vector3());
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    return out;
  };
  const start = sample(idle, 0);
  assert.ok(IDLE_VARIANTS.length >= 5, "aspoň pět variant");
  for (const name of IDLE_VARIANTS) {
    const clip = clips.find((c) => c.name === name);
    assert.ok(clip?.validate(), `chybí nebo neplatný klip ${name}`);
    assert.ok(clip.duration >= 2 && clip.duration <= 6, `${name}: krátká akce (${clip.duration} s)`);
    assert.deepEqual(clip.tracks.map((t) => t.name).sort(), idle.tracks.map((t) => t.name).sort(), `${name}: stejné stopy jako Idle`);
    for (const t of [0, clip.duration]) {
      const pose = sample(clip, t);
      for (const [node, v] of Object.entries(start)) {
        if (node === "head" || node === "wing" || node === "tail") continue;
        v.forEach((x, k) => assert.ok(Math.abs(x - pose[node][k]) < 1e-3, `${name} t=${t}: ${node} neodpovídá Idle`));
      }
    }
    let peak = 0;
    for (let k = 1; k < 20; k += 1) {
      const pose = sample(clip, (clip.duration * k) / 20);
      peak = Math.max(peak, pose.head.distanceTo(start.head) + pose.wing.distanceTo(start.wing) + pose.tail.distanceTo(start.tail));
    }
    assert.ok(peak > 0.05, `${name} je skoro nehybná (${peak.toFixed(3)})`);
  }
});

test("usínání a probouzení navazují na Idle a Sleep, reakce na klik na Idle (MRK-179)", () => {
  const { root } = buildDragon();
  const clips = buildClips(root);
  const byName = (n) => clips.find((c) => c.name === n);
  const pose = (clip, t) => {
    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1); // jinak se čas = délka klipu přetočí na začátek
    action.clampWhenFinished = true;
    action.play();
    mixer.setTime(t);
    root.updateMatrixWorld(true);
    const out = clip.tracks.map((tr) => {
      const [name, prop] = tr.name.split(".");
      return [tr.name, root.getObjectByName(name)[prop].toArray()];
    });
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    return Object.fromEntries(out);
  };
  const same = (a, b, label) => {
    for (const [k, v] of Object.entries(a)) v.forEach((x, i) => assert.ok(Math.abs(x - b[k][i]) < 2e-3, `${label}: ${k}`));
  };
  const idle0 = pose(byName("Idle"), 0);
  const sleep0 = pose(byName("Sleep"), 0);
  const enter = byName(ONE_SHOTS.sleepEnter);
  const exit = byName(ONE_SHOTS.sleepExit);
  const click = byName(ONE_SHOTS.click);
  for (const c of [enter, exit, click]) assert.ok(c?.validate(), `chybí klip ${c?.name}`);
  same(pose(enter, 0), idle0, "usínání začíná v Idle");
  same(pose(enter, enter.duration), sleep0, "usínání končí ve Sleep");
  same(pose(exit, 0), sleep0, "probouzení začíná ve Sleep");
  same(pose(exit, exit.duration), idle0, "probouzení končí v Idle");
  same(pose(click, 0), idle0, "klik začíná v Idle");
  same(pose(click, click.duration), idle0, "klik končí v Idle");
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

test("záběr kamery drží celého draka po celou dobu každé akce (MRK-179)", async () => {
  // stejný postup jako runtime (mascot3d.js): GLB → pivot s 3/4 natočením → fit z dragon-fit.js
  const fit = await import("../../ui/dragon-fit.js");
  const { glb } = await exportDragonGlb();
  const gltf = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), "");
  const scene = new THREE.Scene();
  const pivot = new THREE.Group();
  pivot.rotation.y = fit.VIEW_YAW;
  pivot.add(gltf.scene);
  scene.add(pivot);
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const all = gltf.animations.map((clip) => {
    const a = mixer.clipAction(clip);
    if (clip.name.startsWith("Idle_") || Object.values(ONE_SHOTS).includes(clip.name)) {
      a.setLoop(THREE.LoopOnce, 1);
      a.clampWhenFinished = true;
    }
    return a;
  });
  const box = new THREE.Box3();
  const points = fit.collectFitPoints(THREE, {
    scene, mixer, model: pivot, actions: all,
    onPose: (_a, t) => { if (t === 0) box.union(new THREE.Box3().setFromObject(pivot)); },
  });
  const camera = new THREE.PerspectiveCamera(fit.CAMERA_FOV, 1, 0.1, 50); // okno je čtvercové
  fit.fitCamera(THREE, camera, points, {
    center: box.getCenter(new THREE.Vector3()),
    dist: box.getSize(new THREE.Vector3()).length() * 2,
    dir: new THREE.Vector3(...fit.CAMERA_DIR).normalize(),
  });
  // hustší vzorkování a všechny vrcholy: nic nesmí vyjet z plátna (NDC ±1)
  for (const action of all) {
    const dense = fit.collectFitPoints(THREE, { scene, mixer, model: pivot, actions: [action], step: 1, samples: 40 });
    const [minX, maxX, minY, maxY] = fit.projectBounds(THREE, camera, dense);
    const name = action.getClip().name;
    assert.ok(minX >= -1 && maxX <= 1, `${name}: x ${minX.toFixed(3)}…${maxX.toFixed(3)} mimo plátno`);
    assert.ok(minY >= -1 && maxY <= 1, `${name}: y ${minY.toFixed(3)}…${maxY.toFixed(3)} mimo plátno`);
  }
});

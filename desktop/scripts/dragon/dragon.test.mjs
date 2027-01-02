// MRK-178: model draka – rig, klipy, rozpočet geometrie a export do GLB, který umí načíst three.js.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CLIP_FOR_MOOD, IDLE_VARIANTS, MOVES, ONE_SHOTS, WALK, buildClips, walkStance } from "./animations.mjs";
import { countTriangles, exportDragonGlb } from "./export.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BASE_RIG_NODES, COLORS, EXPRESSION_NODES, FEET, LEG_NODES, RIG_NODES, buildDragon } from "./model.mjs";

const MOODS = ["idle", "thinking", "success", "warning", "error", "sleep"]; // agent-core/src/mascot.rs

// Testy po issue (tests/*.test.mjs): nové testy patří do vlastního souboru, ne na konec tohohle – dva PR se pak
// nesrazí. Načtou se tady, takže CI i `node --test scripts/dragon/dragon.test.mjs` je spustí (README ve složce).
for (const name of (await import("node:fs")).readdirSync(new URL("./tests/", import.meta.url)).filter((n) => n.endsWith(".test.mjs")).sort()) {
  await import(new URL(`./tests/${name}`, import.meta.url));
}

test("rig má všechny ovládané uzly (hlava, oči, křídla, ocas, reaktor)", () => {
  const { root } = buildDragon();
  for (const name of RIG_NODES) assert.ok(root.getObjectByName(name), `chybí uzel ${name}`);
  assert.equal(root.getObjectByName("Head").parent.name, "Neck");
  assert.equal(root.getObjectByName("Tail_10").parent.name, "Tail_09");
});

test("vzhled 2 nemění kostru: otisk původních 33 uzlů sedí, nové uzly jen přibyly (MRK-199)", () => {
  const { root } = buildDragon();
  const r = (x) => x.toFixed(5);
  const lines = BASE_RIG_NODES.map((n) => {
    const o = root.getObjectByName(n);
    return [n, o.parent.name, ...o.position.toArray().map(r), ...o.quaternion.toArray().map(r), ...o.scale.toArray().map(r)].join(",");
  });
  assert.equal(BASE_RIG_NODES.length, 33);
  // otisk spočítaný před MRK-199 – když se změní, klipy z MRK-178/179/188 by se musely přepočítat
  assert.equal(createHash("sha256").update(lines.join("\n")).digest("hex"), "b30778402b21ccc87c774fab13c9f7068aa18e00a31ee65164eb7478f0a9fd01");
  for (const name of EXPRESSION_NODES) {
    const o = root.getObjectByName(name);
    assert.ok(o, `chybí uzel ${name}`);
    assert.match(o.parent.name, /^Eye_[LR]$/, `${name} visí pod okem`);
    if (!name.endsWith("Pupil")) assert.ok(o.scale.x < 0.001, `${name} je ve výchozím stavu skrytý`);
  }
  for (const clip of buildClips(root)) {
    for (const t of clip.tracks) assert.ok(!EXPRESSION_NODES.some((n) => t.name.startsWith(`${n}.`)), `klip ${clip.name} sahá na výraz ${t.name}`);
  }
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
  // MRK-200: zadní nohy jsou samostatné uzly (+3 meshe), proto limit 96
  assert.ok(meshes < 102, `meshů (≈ draw callů): ${meshes}`); // MRK-200: zadní nohy a tlapy jsou zvlášť (+9)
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
  // přechody končí v jiné póze, než začínají
  const transitions = [ONE_SHOTS.sleepEnter, ONE_SHOTS.sleepExit, MOVES.takeOff, MOVES.land];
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
  // klip bez stopy pro uzel (např. tlapy v Idle) = klidová póza uzlu
  const restRoot = buildDragon().root;
  const restOf = (k) => {
    const [name, prop] = k.split(".");
    return restRoot.getObjectByName(name)[prop].toArray();
  };
  const same = (a, b, label) => {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const [u, w] = [a[k] ?? restOf(k), b[k] ?? restOf(k)];
      u.forEach((x, i) => assert.ok(Math.abs(x - w[i]) < 2e-3, `${label}: ${k}`));
    }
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

test("pohyb po ploše: chůze a let ve smyčce, vzlet z Idle do letu a přistání zpět (MRK-188)", () => {
  const { root } = buildDragon();
  const clips = buildClips(root);
  const byName = (n) => clips.find((c) => c.name === n);
  const pose = (clip, t) => {
    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    mixer.setTime(t);
    root.updateMatrixWorld(true);
    const out = Object.fromEntries(
      clip.tracks.map((tr) => {
        const [name, prop] = tr.name.split(".");
        return [tr.name, root.getObjectByName(name)[prop].toArray()];
      }),
    );
    out.body = root.getObjectByName("Body").getWorldPosition(new THREE.Vector3());
    out.arm = root.getObjectByName("Arm_L").getWorldQuaternion(new THREE.Quaternion());
    out.wing = root.getObjectByName("Wing_L_Hand").getWorldPosition(new THREE.Vector3());
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    return out;
  };
  // stopa, kterou druhý klip nemá (zadní nohy jen v letu – MRK-200), se porovná s klidovou pózou uzlu
  const restOf = (k) => {
    const [name, prop] = k.split(".");
    return buildDragon().root.getObjectByName(name)[prop].toArray();
  };
  const same = (a, b, label) => {
    for (const [k, v] of Object.entries(a)) {
      if (!Array.isArray(v)) continue;
      const ref = b[k] ?? restOf(k);
      v.forEach((x, i) => assert.ok(Math.abs(x - ref[i]) < 2e-3, `${label}: ${k}`));
    }
  };
  for (const name of Object.values(MOVES)) assert.ok(byName(name)?.validate(), `chybí klip ${name}`);
  const walk = byName(MOVES.walk);
  const fly = byName(MOVES.fly);
  const takeOff = byName(MOVES.takeOff);
  const land = byName(MOVES.land);
  // délky vzletu a přistání = TAKEOFF / LANDING v agent-core/src/roam.rs (okno mezitím stojí)
  assert.equal(takeOff.duration, 0.7);
  assert.equal(land.duration, 0.7);
  const idle0 = pose(byName("Idle"), 0);
  const fly0 = pose(fly, 0);
  same(pose(takeOff, 0), idle0, "vzlet začíná v Idle");
  same(pose(takeOff, takeOff.duration), fly0, "vzlet končí v letu");
  same(pose(land, 0), fly0, "přistání začíná v letu");
  same(pose(land, land.duration), idle0, "přistání končí v Idle");
  // let: trup výš než v klidu a křídla mávají
  assert.ok(fly0.body.y > idle0.body.y + 0.05, "v letu se vznáší");
  const wingY = [0, 0.25, 0.5, 0.75].map((k) => pose(fly, fly.duration * k).wing.y);
  assert.ok(Math.max(...wingY) - Math.min(...wingY) > 0.08, "křídla mávají");
  // chůze: přední tlapy vykračují (rozsah krokového cyklu; přesný došlap hlídá test MRK-200)
  const arms = [0, 0.2, 0.4, 0.6, 0.8].map((k) => pose(walk, walk.duration * k).arm);
  assert.ok(Math.max(...arms.flatMap((a) => arms.map((b) => a.angleTo(b)))) > 0.25, "tlapy vykračují");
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
    if (clip.name.startsWith("Idle_") || [...Object.values(ONE_SHOTS), MOVES.takeOff, MOVES.land].includes(clip.name)) {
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
  // hustší vzorkování a všechny vrcholy: nic nesmí vyjet z plátna (NDC ±1). Klipy pohybu (MRK-188) i v zrcadlovém
  // natočení – při cestě doleva se drak otočí na -VIEW_YAW.
  const moving = all.filter((a) => Object.values(MOVES).includes(a.getClip().name));
  for (const [yaw, list] of [[fit.VIEW_YAW, all], [-fit.VIEW_YAW, moving]]) {
    pivot.rotation.y = yaw;
    for (const action of list) {
      const dense = fit.collectFitPoints(THREE, { scene, mixer, model: pivot, actions: [action], step: 1, samples: 40 });
      const [minX, maxX, minY, maxY] = fit.projectBounds(THREE, camera, dense);
      const name = `${action.getClip().name} (natočení ${yaw})`;
      assert.ok(minX >= -1 && maxX <= 1, `${name}: x ${minX.toFixed(3)}…${maxX.toFixed(3)} mimo plátno`);
      assert.ok(minY >= -1 && maxY <= 1, `${name}: y ${minY.toFixed(3)}…${maxY.toFixed(3)} mimo plátno`);
    }
  }
});

// ---------- MRK-185: osobnost v řeči těla ----------
const behavior = await import("../../ui/dragon-behavior.js");
const seq = (...xs) => {
  let i = 0;
  return () => xs[i++ % xs.length];
};
const draws = (traits, n = 4000) => {
  // deterministický „náhodný“ los rovnoměrně přes 0..1, s pamětí posledních akcí jako v runtime
  let history = [];
  const counts = Object.fromEntries(IDLE_VARIANTS.map((v) => [v, 0]));
  for (let i = 0; i < n; i += 1) {
    const name = behavior.pickVariant(IDLE_VARIANTS, traits, history, () => ((i * 0.618034) % 1));
    counts[name] += 1;
    history = behavior.remember(history, name);
  }
  return counts;
};

test("osobnost: každá klidová akce modelu má v chování váhu a výchozí profil = Hub (MRK-185)", () => {
  assert.deepEqual(Object.keys(behavior.VARIANTS).sort(), [...IDLE_VARIANTS].sort());
  assert.deepEqual(behavior.DEFAULT_TRAITS, {
    curiosity: 70, playfulness: 65, sarcasm: 45, talkativeness: 30, autonomy: 85, expressiveness: 45,
  });
  assert.deepEqual(behavior.normalizeTraits(null), behavior.DEFAULT_TRAITS, "bez profilu výchozí");
  const t = behavior.normalizeTraits({ curiosity: 250, playfulness: -3, sarcasm: "x", autonomy: 12.6 });
  assert.equal(t.curiosity, 100);
  assert.equal(t.playfulness, 0);
  assert.equal(t.sarcasm, 45, "nesmysl = výchozí");
  assert.equal(t.autonomy, 13);
});

test("osobnost: neopakuje žádnou z posledních tří akcí", () => {
  let history = [];
  const rand = seq(0.01, 0.99, 0.5, 0.2, 0.8, 0.35);
  for (let i = 0; i < 300; i += 1) {
    const name = behavior.pickVariant(IDLE_VARIANTS, behavior.DEFAULT_TRAITS, history, rand);
    assert.ok(!history.includes(name), `${name} se opakuje po ${history.join(", ")}`);
    history = behavior.remember(history, name);
  }
  assert.equal(history.length, behavior.HISTORY);
  // málo klipů: vynechá aspoň tu poslední
  assert.equal(behavior.pickVariant(["A", "B"], {}, ["A", "B"], () => 0), "A");
  assert.equal(behavior.pickVariant(["A"], {}, ["A"], () => 0), "A");
  assert.equal(behavior.pickVariant([], {}, [], () => 0), null);
});

test("osobnost: zvědavost a hravost mění, co drak dělá; vzácné akce zůstávají vzácné", () => {
  const curious = draws({ ...behavior.DEFAULT_TRAITS, curiosity: 100, playfulness: 0 });
  const playful = draws({ ...behavior.DEFAULT_TRAITS, curiosity: 0, playfulness: 100 });
  const look = (c) => c.Idle_Look + c.Idle_WingCheck;
  const play = (c) => c.Idle_TailWag + c.Idle_Stretch + c.Idle_Shake;
  assert.ok(look(curious) > look(playful) * 1.4, `zvědavý ${look(curious)} vs hravý ${look(playful)}`);
  assert.ok(play(playful) > play(curious) * 1.4, `hravý ${play(playful)} vs zvědavý ${play(curious)}`);
  const def = draws(behavior.DEFAULT_TRAITS);
  const total = Object.values(def).reduce((a, b) => a + b, 0);
  assert.ok(def.Idle_Shake / total < 0.12, `otřepání ${def.Idle_Shake}/${total} není vzácné`);
  for (const v of IDLE_VARIANTS) assert.ok(def[v] > 0, `${v} se ve výchozím profilu nikdy neukáže`);
});

test("osobnost: samostatnost řídí pauzy, výchozí profil drží původních 20–60 s", () => {
  const gap = (autonomy, r) => behavior.variantGap({ autonomy }, () => r);
  assert.equal(gap(85, 0), 20);
  assert.equal(gap(85, 1), 60);
  assert.equal(gap(0, 0), 80);
  assert.equal(gap(0, 1), 240);
  assert.equal(gap(100, 0), 15);
  for (let a = 0; a < 100; a += 5) assert.ok(gap(a, 0.5) >= gap(a + 5, 0.5), `pauza roste se samostatností u ${a}`);
});

test("osobnost: expresivita, sledování kurzoru, klik a náhled", () => {
  const w = (expressiveness) => behavior.motionWeight({ expressiveness });
  assert.equal(w(0), 0.55);
  assert.ok(Math.abs(w(45) - 0.9) < 1e-9);
  assert.equal(w(100), 1);
  for (let e = 0; e < 100; e += 5) assert.ok(w(e) <= w(e + 5));
  assert.ok(Math.abs(behavior.lookGain(behavior.DEFAULT_TRAITS) - 0.452) < 1e-9, "výchozí ≈ původních 0,45");
  assert.ok(behavior.lookGain({ curiosity: 0 }) < behavior.lookGain({ curiosity: 100 }));

  assert.equal(behavior.clickFollowUp({ playfulness: 50 }, () => 0), null, "do 50 nikdy");
  assert.equal(behavior.clickFollowUp({ playfulness: 100 }, () => 0.59), "Idle_TailWag");
  assert.equal(behavior.clickFollowUp({ playfulness: 100 }, () => 0.61), null, "max 60 %");

  assert.equal(behavior.previewVariant(IDLE_VARIANTS, { curiosity: 100, playfulness: 0 }), "Idle_Look");
  assert.equal(behavior.previewVariant(IDLE_VARIANTS, { curiosity: 0, playfulness: 100 }), "Idle_TailWag");
  assert.notEqual(behavior.previewVariant(IDLE_VARIANTS, { curiosity: 0, playfulness: 100 }), "Idle_Shake");

  assert.equal(behavior.blend(0, 4, 0.5), 0);
  assert.equal(behavior.blend(0.25, 4, 0.5), 0.5);
  assert.equal(behavior.blend(2, 4, 0.5), 1);
  assert.equal(behavior.blend(3.75, 4, 0.5), 0.5);
  assert.equal(behavior.blend(4, 4, 0.5), 0);
});

// ---------- MRK-180: drak žije s PC ----------
const lifeDraws = (life, n = 4000) => {
  // seedovaný generátor (LCG): opakovatelné jako test, ale bez rytmu, který by se potkal s pamětí posledních akcí
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  let history = [];
  const counts = Object.fromEntries(IDLE_VARIANTS.map((v) => [v, 0]));
  for (let i = 0; i < n; i += 1) {
    const name = behavior.pickVariant(IDLE_VARIANTS, behavior.DEFAULT_TRAITS, history, rand, life);
    counts[name] += 1;
    history = behavior.remember(history, name);
  }
  return counts;
};

test("život: stav z agenta se čte bezpečně, bez něj den bez únavy (MRK-180)", () => {
  assert.deepEqual(behavior.normalizeLife(null), { daypart: "day", fatigue: 0, away: false, returnRev: 0 });
  assert.deepEqual(behavior.normalizeLife({ daypart: "night", fatigue: 140, away: true, return_rev: 3 }), {
    daypart: "night", fatigue: 100, away: true, returnRev: 3,
  });
  assert.equal(behavior.normalizeLife({ daypart: "brunch", fatigue: "x" }).daypart, "day");
  assert.equal(behavior.normalizeLife({ fatigue: -5 }).fatigue, 0);
  // bez `life` zůstávají váhy MRK-185 beze změny; den bez únavy je taky nemění
  const plain = behavior.variantWeights(IDLE_VARIANTS, behavior.DEFAULT_TRAITS);
  assert.deepEqual(behavior.variantWeights(IDLE_VARIANTS, behavior.DEFAULT_TRAITS, { daypart: "day", fatigue: 0 }), plain);
});

test("život: ráno se protahuje, večer a v noci zívá, unavený míň dovádí", () => {
  const w = (life) => behavior.variantWeights(IDLE_VARIANTS, behavior.DEFAULT_TRAITS, life);
  const share = (c, name) => c[name] / Object.values(c).reduce((a, b) => a + b, 0);
  const day = w({ daypart: "day" });
  assert.ok(w({ daypart: "morning" }).Idle_Stretch > day.Idle_Stretch * 2, "ráno víc protahování");
  assert.ok(w({ daypart: "evening" }).Idle_Yawn > day.Idle_Yawn * 1.5, "večer víc zívání");
  assert.ok(w({ daypart: "night" }).Idle_Yawn > w({ daypart: "evening" }).Idle_Yawn, "v noci ještě víc");
  assert.ok(w({ daypart: "night" }).Idle_TailWag < day.Idle_TailWag, "v noci míň dovádí");
  const tired = w({ daypart: "day", fatigue: 100 });
  assert.ok(tired.Idle_Yawn > day.Idle_Yawn * 2, "unavený víc zívá");
  assert.ok(tired.Idle_TailWag < day.Idle_TailWag && tired.Idle_Shake < day.Idle_Shake, "a míň dovádí");
  // ve skutečném losu (s pamětí posledních akcí) se to projeví a nic úplně nezmizí
  const dayDraws = lifeDraws({ daypart: "day" });
  assert.ok(share(lifeDraws({ daypart: "morning" }), "Idle_Stretch") > share(dayDraws, "Idle_Stretch") * 1.2);
  assert.ok(share(lifeDraws({ daypart: "night" }), "Idle_Yawn") > share(dayDraws, "Idle_Yawn") * 1.2);
  for (const part of behavior.DAYPARTS) {
    const c = lifeDraws({ daypart: part, fatigue: 100 });
    for (const v of IDLE_VARIANTS) assert.ok(c[v] > 0, `${v} (${part}, unavený) úplně nezmizí`);
  }
});

test("život: pauzy, rychlost a jas podle denní doby a únavy", () => {
  assert.equal(behavior.lifeGapFactor({ daypart: "day", fatigue: 0 }), 1, "den bez únavy = pauzy MRK-185");
  assert.ok(behavior.lifeGapFactor({ daypart: "night" }) > behavior.lifeGapFactor({ daypart: "evening" }));
  assert.ok(behavior.lifeGapFactor({ fatigue: 100 }) > behavior.lifeGapFactor({ fatigue: 0 }));
  assert.equal(behavior.lifeGapFactor({ away: true }), 4, "bez uživatele u PC skoro nic nedělá");
  assert.equal(behavior.lifeSpeed({ daypart: "day", fatigue: 0 }), 1);
  assert.ok(behavior.lifeSpeed({ fatigue: 100 }) < 1);
  assert.equal(behavior.lifeSpeed({ daypart: "night", fatigue: 100 }), 0.75, "nejpomaleji 0,75");
  assert.equal(behavior.lifeGlow({ daypart: "day" }), 1);
  assert.ok(behavior.lifeGlow({ daypart: "night" }) < behavior.lifeGlow({ daypart: "evening" }));
  assert.equal(behavior.welcomeVariant(IDLE_VARIANTS), "Idle_WingCheck", "přivítání = mávnutí křídlem");
  assert.equal(behavior.welcomeVariant(["Idle_Look", "X"]), "Idle_Look");
  assert.equal(behavior.welcomeVariant([]), null);
  assert.equal(behavior.celebrationVariant(IDLE_VARIANTS), "Idle_Shake", "oslava milníku = vzácné oklepání");
  assert.equal(behavior.celebrationVariant(["Idle_TailWag"]), "Idle_TailWag");
  assert.equal(behavior.celebrationVariant(["Idle_Look"]), null);
  // oslava milníku přežije přepnutí výrazu na „success“, které milník sám vyvolá (review MRK-191)
  let c = behavior.startCelebration(100);
  let st0 = behavior.celebrationStep(c, 100, "success", false, true);
  assert.deepEqual([st0.play, st0.c], [null, c], "běží přechod výrazu → počká");
  st0 = behavior.celebrationStep(c, 100.2, "success", true, true);
  assert.equal(st0.play, "click", "v radosti nejdřív reakce");
  c = st0.c;
  assert.equal(behavior.celebrationStep(c, 101, "success", false, true).play, null, "reakce ještě běží");
  st0 = behavior.celebrationStep(c, 101.5, "idle", true, true);
  assert.deepEqual([st0.play, st0.c], ["variant", null], "po reakci oklepání, i když se mezitím vrátil klid");
  c = behavior.startCelebration(0);
  assert.equal(behavior.celebrationStep(c, 5, "thinking", true, true).c, c, "přemýšlí → počká");
  assert.equal(behavior.celebrationStep(c, 5, "sleep", true, true).c, null, "spánek oslavu zruší");
  assert.equal(behavior.celebrationStep(c, 5, "warning", true, true).c, null, "varování oslavu zruší");
  assert.equal(behavior.celebrationStep(c, behavior.CELEBRATE_WINDOW + 1, "idle", true, true).c, null, "vyprší");
  assert.equal(behavior.celebrationStep(c, 1, "idle", true, false).play, "variant", "model bez reakce → rovnou oklepání");
  // hlazení se počítá jednou na pohlazení: hrana nahoru při 0,6, uvolnění až pod 0,1
  let st = { petting: false };
  const starts = [0.2, 0.65, 0.9, 0.4, 0.7, 0.05, 0.8].map((k) => (st = behavior.petEdge(st.petting, k)).started);
  assert.deepEqual(starts, [false, true, false, false, false, false, true]);
  assert.equal(behavior.WELCOME_WINDOW, 20, "= agent-core WELCOME_SECONDS");
});

test("kurzor: stojí nad drakem → naklonění hlavy, pomalý tah → hlazení, rychlý přejezd nic", () => {
  const move = (points) => points.reduce((tr, [x, y, t]) => behavior.trackPointer(tr, { x, y }, t), null);
  // stojí: po 2 s naklonění, dřív ne
  const still = move([[0, 0, 0], [0.001, 0, 0.5]]);
  assert.equal(behavior.pointerGesture(still, 1.5), null);
  assert.equal(behavior.pointerGesture(still, 2.1), "tilt");
  // pomalé hlazení: 0,4 poloviny okna za s po krocích 50 ms
  const slow = move(Array.from({ length: 20 }, (_, i) => [-0.4 + i * 0.02, 0, i * 0.05]));
  assert.equal(behavior.pointerGesture(slow, 0.97), "pet");
  assert.equal(behavior.pointerGesture(slow, 1.5), null, "tah skončil – hlazení dozní");
  // rychlý přejezd přes okno není hlazení
  const fast = move(Array.from({ length: 20 }, (_, i) => [-1 + i * 0.1, 0, i * 0.05]));
  assert.equal(behavior.pointerGesture(fast, 0.97), null);
  // dlouhá mezera přeruší tah
  const broken = move([[0, 0, 0], [0.02, 0, 0.05], [0.04, 0, 0.1], [0.06, 0, 0.9], [0.08, 0, 0.95]]);
  assert.ok(broken.stroke < behavior.PET_AFTER);
  assert.equal(behavior.trackPointer(still, null, 3), null, "kurzor odešel");
  assert.equal(behavior.pointerGesture(null, 3), null);
});

test("zpomalená klidová akce se dohraje celá – konec podle času klipu, ne hodin (MRK-180, Codex P2)", () => {
  const { root } = buildDragon();
  const clip = buildClips(root).find((c) => c.name === "Idle_Look");
  const dt = 1 / 15; // snímky jako runtime v klidu
  const run = (scale) => {
    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1); // stejně jako runtime (mascot3d.js `once`)
    action.clampWhenFinished = true;
    action.reset().setEffectiveWeight(0).play();
    mixer.timeScale = scale;
    let frames = 0;
    let maxTime = 0;
    let peak = 0;
    for (;;) {
      const step = behavior.mixStep(action.time, clip.duration, 1, 0.5);
      if (step.done) break;
      peak = Math.max(peak, step.k);
      action.setEffectiveWeight(step.k);
      mixer.update(dt);
      maxTime = Math.max(maxTime, action.time);
      frames += 1;
      assert.ok(frames < 10000, "akce nikdy neskončila");
    }
    return { frames, maxTime, peak };
  };
  const normal = run(1);
  const slow = run(behavior.lifeSpeed({ daypart: "night", fatigue: 100 })); // 0,75
  assert.equal(slow.maxTime, clip.duration, "dohraje celý klip");
  assert.equal(normal.maxTime, clip.duration);
  assert.equal(slow.peak, 1, "plná váha uprostřed");
  const ratio = slow.frames / normal.frames;
  assert.ok(Math.abs(ratio - 1 / 0.75) < 0.05, `zpomalená trvá 1/0,75× déle (poměr ${ratio})`);
  // změna rychlosti během akce nic nepřeskočí: konec je vždy až na konci klipu
  assert.deepEqual(behavior.mixStep(clip.duration - 0.001, clip.duration, 0.9, 0.5).done, false);
  assert.deepEqual(behavior.mixStep(clip.duration, clip.duration, 0.9, 0.5), { k: 0, done: true });
});

test("pohyb po ploše: drak se natočí směrem cesty a v klidu zpět k divákovi (MRK-188)", () => {
  const V = 0.62;
  assert.equal(behavior.roamFacing(-1, V, V, "walk"), -V, "doleva zrcadlově");
  assert.equal(behavior.roamFacing(1, -V, V, "fly"), V, "doprava výchozí 3/4 pohled");
  assert.equal(behavior.roamFacing(0, -V, V, "take_off"), -V, "vzlet na místě natočení nemění");
  assert.equal(behavior.roamFacing(-1, -V, V, "rest"), V, "v klidu zpět");
  assert.equal(behavior.roamFacing(undefined, -V, V, undefined), V, "neznámá fáze = klid");
  // MRK-200: náklon do směru letu (doleva = kladný), přistání a klid srovnají
  assert.ok(behavior.roamBank("fly", -1) > 0.1 && behavior.roamBank("fly", 1) < -0.1, "let: náklon do směru");
  assert.equal(behavior.roamBank("fly", -1), -behavior.roamBank("fly", 1), "zrcadlově");
  assert.ok(Math.abs(behavior.roamBank("walk", -1)) < Math.abs(behavior.roamBank("fly", -1)), "chůze jen nepatrně");
  for (const phase of ["land", "rest", undefined]) assert.equal(behavior.roamBank(phase, -1), 0, `${phase}: rovně`);
  assert.equal(behavior.roamBank("fly", 0), 0, "bez směru rovně");
  // MRK-201: plachtění (fáze z roam.rs) se naklání jako let – kamera je ověřená na náklon letu
  assert.equal(behavior.roamBank("glide", -1), behavior.roamBank("fly", -1));
});

test("vzhled 2: výraz očí pro každou náladu má uzly v modelu, zornice jen u otevřených očí (MRK-199)", () => {
  const { root } = buildDragon();
  const node = { open: "Open", happy: "Happy", closed: "Closed", focus: "Focus", wide: "Wide", stern: "Stern" };
  for (const mood of MOODS) {
    const expr = behavior.eyeExpr(mood);
    for (const s of ["L", "R"]) assert.ok(root.getObjectByName(`Eye_${s}_${node[expr]}`), `${mood} → ${expr}`);
  }
  assert.equal(new Set(MOODS.map(behavior.eyeExpr)).size, MOODS.length, "každá nálada má vlastní oči");
  assert.equal(behavior.eyeExpr("cokoli"), "open");
  assert.ok(!behavior.pupilVisible("happy") && !behavior.pupilVisible("closed"));
  assert.ok(behavior.pupilVisible("open") && behavior.pupilVisible("focus"));
});

test("vzhled 2: únava přivírá víčka jen v klidu a při přemýšlení, zornice drží v oku (MRK-199)", () => {
  assert.equal(behavior.eyeOpenness(null, "idle"), 1);
  const tired = { daypart: "night", fatigue: 100 };
  assert.ok(Math.abs(behavior.eyeOpenness(tired, "idle") - 0.62) < 1e-9);
  assert.ok(Math.abs(behavior.eyeOpenness(tired, "thinking") - 0.7) < 1e-9);
  assert.equal(behavior.eyeOpenness(tired, "warning"), 1, "upozornění: oči dokořán i unavený");
  assert.deepEqual(behavior.pupilOffset(null), { x: 0, y: 0 });
  const far = behavior.pupilOffset({ x: 9, y: -9 });
  assert.ok(far.x === 0.012 && far.y === 0.008, "mimo okno se zornice zastaví na okraji; kurzor nahoře = pohled nahoru");
});

test("vzhled 2: barvy reaktoru souhlasí s agentem, neznámá = tyrkysová (MRK-199)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rs = await readFile(new URL("../../agent-core/src/look.rs", import.meta.url), "utf8");
  const names = JSON.parse(`[${rs.match(/REACTOR_COLORS: \[&str; \d+\] = \[([^\]]+)\]/)[1]}]`);
  assert.deepEqual(names, Object.keys(behavior.REACTOR_COLORS));
  assert.equal(behavior.reactorHex(undefined), COLORS.glow);
  assert.equal(behavior.reactorHex("violet"), 0xa855f7);
  const html = await readFile(new URL("../../ui/index.html", import.meta.url), "utf8");
  const reactorSelect = html.match(/<select id="dragon-reactor">([\s\S]*?)<\/select>/)[1];
  const opts = [...reactorSelect.matchAll(/<option value="([a-z]+)">/g)].map((m) => m[1]);
  assert.deepEqual(opts, names, "nabídka v nastavení = povolené barvy");
});

/** Scéna jako v runtime: GLB v pivotu natočeném na 3/4, kamera z dragon-fit.js přes všechny akce. */
async function runtimeScene() {
  const fit = await import("../../ui/dragon-fit.js");
  const { glb } = await exportDragonGlb();
  const gltf = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), "");
  const scene = new THREE.Scene();
  const pivot = new THREE.Group();
  pivot.rotation.y = fit.VIEW_YAW;
  pivot.add(gltf.scene);
  scene.add(pivot);
  scene.updateMatrixWorld(true);
  const rest = {}; // klidové matice uzlů (před přehráním klipu)
  gltf.scene.traverse((o) => { if (o.name) rest[o.name] = o.matrixWorld.clone(); });
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const all = gltf.animations.map((clip) => {
    const a = mixer.clipAction(clip);
    if (clip.name.startsWith("Idle_") || [...Object.values(ONE_SHOTS), MOVES.takeOff, MOVES.land].includes(clip.name)) {
      a.setLoop(THREE.LoopOnce, 1);
      a.clampWhenFinished = true;
    }
    return a;
  });
  const box = new THREE.Box3();
  const points = fit.collectFitPoints(THREE, { scene, mixer, model: pivot, actions: all,
    onPose: (_a, t) => { if (t === 0) box.union(new THREE.Box3().setFromObject(pivot)); } });
  const camera = new THREE.PerspectiveCamera(fit.CAMERA_FOV, 1, 0.1, 50);
  fit.fitCamera(THREE, camera, points, { center: box.getCenter(new THREE.Vector3()), dist: box.getSize(new THREE.Vector3()).length() * 2,
    dir: new THREE.Vector3(...fit.CAMERA_DIR).normalize() });
  return { fit, gltf, scene, pivot, mixer, all, camera, rest };
}

test("chůze: všechny čtyři nohy kráčí a tlapa na zemi stojí – délka kroku sedí s rychlostí okna (MRK-200)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rs = await readFile(new URL("../../agent-core/src/roam.rs", import.meta.url), "utf8");
  const walkSpeedPx = Number(rs.match(/const WALK_SPEED: f64 = ([\d.]+);/)[1]);
  const { gltf, scene, pivot, mixer, all, camera, rest } = await runtimeScene();
  const walk = all.find((a) => a.getClip().name === MOVES.walk);
  const canvasPx = 160; // mascot.css: .jarvis.has-3d
  const T = WALK.cycle;
  const N = 168;
  for (const leg of ["Arm_L", "Arm_R", ...LEG_NODES]) {
    // přední noha: chodidlo nese tlapa (kloub v zápěstí)
    const node = gltf.scene.getObjectByName(leg.startsWith("Arm") ? `Paw_${leg.slice(-1)}` : leg);
    // opěrný bod tlapy v souřadnicích nohy (z klidové pózy) → sleduje se s animací
    const local = new THREE.Vector3(...FEET[leg]).applyMatrix4(pivot.matrixWorld).applyMatrix4(rest[node.name].clone().invert());
    const samples = [];
    for (let i = 0; i <= N; i += 1) {
      const t = (i / N) * T * 0.999;
      mixer.stopAllAction();
      walk.reset().play();
      mixer.setTime(t);
      scene.updateMatrixWorld(true);
      const w = local.clone().applyMatrix4(node.matrixWorld);
      const inModel = w.clone().applyMatrix4(pivot.matrixWorld.clone().invert());
      const ndc = w.clone().project(camera);
      samples.push({ t, x: (ndc.x * canvasPx) / 2, y: inModel.y, z: inModel.z, onGround: [-0.03, 0, 0.03].every((d) => walkStance(leg, t / T + d)) }); // okraj = jeden klíč klipu kolem přechodu
    }
    const zs = samples.map((s) => s.z);
    assert.ok(Math.max(...zs) - Math.min(...zs) > 0.2, `${leg}: noha musí kráčet (rozsah ${(Math.max(...zs) - Math.min(...zs)).toFixed(2)})`);
    const lifted = Math.max(...samples.map((s) => s.y)) - FEET[leg][1];
    assert.ok(lifted > 0.03, `${leg}: ve vzduchu se tlapa zvedne (${lifted.toFixed(3)})`);
    const speeds = [];
    for (let i = 1; i < samples.length; i += 1) {
      const [a, b] = [samples[i - 1], samples[i]];
      if (!a.onGround || !b.onGround) continue;
      assert.ok(Math.abs(b.y - FEET[leg][1]) < 0.012, `${leg}: na zemi tlapa nezajede pod zem ani nevisí (${b.y.toFixed(3)})`);
      speeds.push((b.x - a.x) / (b.t - a.t));
    }
    const mean = speeds.reduce((x, y) => x + y, 0) / speeds.length;
    console.log(`${leg}: tlapa na zemi ${mean.toFixed(1)} px/s v okně (okno ${walkSpeedPx} px/s)`);
    // okno jede doprava rychlostí walkSpeedPx → tlapa na zemi se v okně posouvá doleva stejně rychle (vůči ploše stojí)
    assert.ok(Math.abs(mean + walkSpeedPx) < walkSpeedPx * 0.12, `${leg}: tlapa klouže – ${mean.toFixed(1)} px/s v okně, okno ${walkSpeedPx} px/s`);
    for (const v of speeds) assert.ok(Math.abs(v + walkSpeedPx) < walkSpeedPx * 0.35, `${leg}: nerovnoměrný došlap ${v.toFixed(1)} px/s`);
  }
});

// MRK-198: maska „kde je drak“ pro průchozí kliknutí (ui/hit-mask.js)
const hit = await import("../../ui/hit-mask.js");

test("maska z průhlednosti: jen buňky s viditelným drakem, readPixels odspodu, s okrajem", () => {
  // plátno 60 × 60 CSS px v okně na (0, 0), buffer 120 × 120 (DPI 2); neprůhledný čtverec vpravo nahoře
  const bw = 120;
  const bh = 120;
  const px = new Uint8Array(bw * bh * 4);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const top = bh - 1 - y; // řádek bufferu → řádek obrazu shora
      if (x >= 72 && x < 108 && top >= 12 && top < 48) px[(y * bw + x) * 4 + 3] = 255;
    }
  }
  const m = hit.markAlpha(hit.emptyMask(60, 60, 6), px, bw, bh, 0, 0, 60, 60);
  const on = (c, r) => m.bits[r * m.cols + c] === 1;
  assert.ok(on(7, 2) && on(6, 1), "drak vpravo nahoře (CSS x 36–54, y 6–24)");
  assert.ok(!on(1, 8) && !on(0, 0), "průhledná místa propadnou");
  const d = hit.dilate(m);
  assert.ok(d.bits[1 * d.cols + 5] === 1, "okraj o buňku širší");
  assert.ok(d.bits[8 * d.cols + 1] === 0);
  const enc = hit.encode(d);
  assert.equal(enc.bits.length, enc.cols * enc.rows);
  assert.match(enc.bits, /^[01]+$/);
});

test("maska: obdélník (bublina, SVG) a posunuté plátno", () => {
  const m = hit.markRect(hit.emptyMask(170, 250), 10, 5, 150, 30);
  assert.equal(m.cols, 29);
  assert.equal(m.rows, 42);
  assert.equal(m.bits[0 * m.cols + 1], 1);
  assert.equal(m.bits[0 * m.cols + 0], 0);
  assert.equal(m.bits[6 * m.cols + 3], 0, "pod bublinou nic");
  // plátno 160 × 160 posunuté v okně o (5, 90), buffer 10 × 10: levý horní pixel bufferu = CSS 16 × 16 px,
  // v okně x 5–21, y 90–106 → buňky sloupců 0–3, řádků 15–17
  const px = new Uint8Array(10 * 10 * 4);
  px[((10 - 1) * 10 + 0) * 4 + 3] = 255;
  const a = hit.markAlpha(hit.emptyMask(170, 250), px, 10, 10, 5, 90, 160, 160);
  const at = (c, r) => a.bits[r * a.cols + c];
  assert.equal(at(1, 15), 1);
  assert.equal(at(3, 17), 1);
  assert.equal(at(4, 15), 0, "vpravo od pixelu");
  assert.equal(at(1, 14), 0, "nad plátnem");
  assert.equal(at(1, 18), 0, "pod pixelem");
});

test("pohyb: každá fáze a důvod z agenta (roam.rs) má obsluhu v postavičce (MRK-201)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rs = await readFile(new URL("../../agent-core/src/roam.rs", import.meta.url), "utf8");
  const variants = (name) => {
    const body = rs.match(new RegExp(`pub enum ${name} \\{([\\s\\S]*?)\\n\\}`))[1];
    return [...body.matchAll(/^\s{4}([A-Z][A-Za-z]+),/gm)].map((m) => m[1].replace(/(?!^)[A-Z]/g, (c) => `_${c}`).toLowerCase());
  };
  const phases = variants("Phase");
  assert.deepEqual(phases, ["rest", "walk", "take_off", "fly", "glide", "land"]);
  const js = await readFile(new URL("../../ui/mascot3d.js", import.meta.url), "utf8");
  for (const p of phases.filter((p) => p !== "rest")) assert.ok(js.includes(`phase === "${p}"`), `fáze ${p} nemá obsluhu`);
  assert.deepEqual(variants("Reason"), ["boredom", "curiosity", "tired", "event", "home", "dodge"]);
});

test("výkon: režim plynulý drží dosavadní limit snímků, úsporný kreslí méně a v nižším rozlišení (MRK-205)", () => {
  assert.equal(behavior.frameRate(true, "idle", "smooth"), 30);
  assert.equal(behavior.frameRate(false, "idle", "smooth"), 15);
  assert.equal(behavior.frameRate(false, "sleep", "smooth"), 8);
  assert.equal(behavior.frameRate(true, "idle", "saver"), 20);
  assert.equal(behavior.frameRate(false, "idle", "saver"), 10);
  assert.equal(behavior.frameRate(false, "sleep", "saver"), 6);
  assert.equal(behavior.frameRate(false, "idle", "neznámý"), 15, "neznámý režim = plynulý");
  assert.equal(behavior.pixelRatio(2.5, "smooth"), 2);
  assert.equal(behavior.pixelRatio(1.5, "saver"), 1);
  assert.equal(behavior.pixelRatio(undefined, "smooth"), 1);
});

test("výkon: FPS počítá všechna vykreslení, i snímky pro masku klikání (MRK-205, Codex P2)", async () => {
  const { readFile } = await import("node:fs/promises");
  const js = await readFile(new URL("../../ui/mascot3d.js", import.meta.url), "utf8");
  // čítač three.js roste v každém renderer.render – i v obsluze jarvis-alpha-request mimo hlavní smyčku
  assert.match(js, /renderer\.info\.render\.frame/);
  assert.doesNotMatch(js, /drawn\+\+/, "ruční čítač jen v draw() přehlížel snímky masky");
  const renders = js.match(/renderer\.render\(/g) || [];
  assert.ok(renders.length >= 2, "hlavní smyčka i snímek pro masku");
});

test("výkon: volby velikosti a režimu v okně nastavení souhlasí s agentem (MRK-205)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rs = await readFile(new URL("../../agent-core/src/look.rs", import.meta.url), "utf8");
  const html = await readFile(new URL("../../ui/index.html", import.meta.url), "utf8");
  const num = (re) => Number(rs.match(re)[1]);
  const [min, max, def] = [num(/SIZE_MIN: u16 = (\d+)/), num(/SIZE_MAX: u16 = (\d+)/), num(/fn default_size\(\) -> u16 \{\s*(\d+)/)];
  const select = (id) => html.match(new RegExp(`<select id="${id}">([\\s\\S]*?)</select>`))[1];
  const sizes = [...select("dragon-size").matchAll(/value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length >= 3 && sizes.every((v) => v >= min && v <= max), `velikosti ${sizes} v rozsahu ${min}–${max}`);
  assert.ok(sizes.includes(def) && sizes.includes(100));
  const modes = [...select("dragon-power").matchAll(/value="(\w+)"/g)].map((m) => m[1]);
  const agentModes = [...rs.match(/POWER_MODES: \[&str; \d\] = \[([^\]]*)\]/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(modes, agentModes);
  assert.deepEqual(Object.keys(behavior.POWER_MODES), agentModes);
});

// MRK-203: tlačítka bubliny (ui/bubble-actions.js) a jejich napojení na agenta
const bubbleActions = await import("../../ui/bubble-actions.js");

test("bublina nabízí jen tlačítka, která poslal agent; Odložit rozbalí volby z Hubu (MRK-203)", () => {
  const { buttonsFor, actionsKey } = bubbleActions;
  const snooze = [{ id: "15m", label: "+15 min" }, { id: "tomorrow", label: "Zítra 8:00" }];
  assert.deepEqual(buttonsFor(null, false), []);
  assert.deepEqual(buttonsFor({ done: true, snooze }, false).map((b) => [b.label, b.action]),
    [["Hotovo", "done"], ["Odložit", "expand"]]);
  assert.deepEqual(buttonsFor({ done: true, snooze }, true).map((b) => [b.action, b.option]),
    [["snooze", "15m"], ["snooze", "tomorrow"], ["back", null]]);
  assert.deepEqual(buttonsFor({ done: true, snooze: [] }, true).map((b) => b.action), ["done"], "úkol se neodkládá");
  assert.deepEqual(buttonsFor({ done: false, snooze: [{ id: "", label: "x" }] }, false), []);
  assert.equal(actionsKey({ done: true, snooze }), actionsKey({ done: true, snooze }));
  assert.notEqual(actionsKey(null), actionsKey({ done: true, snooze: [] }));
});

test("okno postavičky má místo pro tlačítka a agent zná příkaz notice_action (MRK-203)", async () => {
  const { readFile } = await import("node:fs/promises");
  const readFileSync = (url) => readFile(url, "utf8");
  const html = await readFileSync(new URL("../../ui/mascot.html", import.meta.url));
  assert.match(html, /id="bubble-actions"/);
  assert.match(html, /src="bubble-actions\.js"/);
  const main = await readFileSync(new URL("../../src-tauri/src/main.rs", import.meta.url));
  assert.match(main, /fn notice_action\(/);
  assert.match(main, /^\s+notice_action,$/m);
  const js = await readFileSync(new URL("../../ui/bubble-actions.js", import.meta.url));
  assert.match(js, /invoke\("notice_action", \{ notice: current\?\.notice \?\? "", action: b\.action, option: b\.option \}\)/,
    "okno posílá jen identitu bubliny, akci a volbu – odkaz na položku drží agent");
  assert.match(main, /agent_core::events::claim_action\(/, "kliknutí se ověří proti ukázané bublině");
});

// MRK-204: chat s Jarvisem u draka (ui/chat.js) – jen zobrazení, AI je v Hubu
const chatUi = await import("../../ui/chat.js");

test("chat u draka ukazuje zprávy, karty návrhů a přemýšlení (MRK-204)", () => {
  const { entries, sendsOnKey } = chatUi;
  const msgs = [{ role: "user", content: "ahoj" }, { role: "assistant", content: "Ahoj!" },
    { role: "system", content: "skryté" }, { role: "assistant", content: "   " }];
  const card = { id: "7", title: "Nová připomínka", lines: ["Zavolat: Kdy → zítra"] };
  assert.deepEqual(entries(msgs, [card], true).map((e) => [e.kind, e.role ?? null, e.text ?? e.action.id]),
    [["msg", "user", "ahoj"], ["msg", "assistant", "Ahoj!"], ["action", null, "7"],
      ["msg", "assistant", "Jarvis přemýšlí…"]]);
  assert.deepEqual(entries(null, null, false), []);
  assert.equal(sendsOnKey({ key: "Enter", shiftKey: false, isComposing: false }), true);
  assert.equal(sendsOnKey({ key: "Enter", shiftKey: true, isComposing: false }), false, "Shift+Enter = nový řádek");
  assert.equal(sendsOnKey({ key: "Enter", shiftKey: false, isComposing: true }), false);
});

test("chat po ztracené odpovědi nic netvrdí bez důkazu – ověří historii (Codex review #220)", () => {
  const { errorOf, sendMark, afterLostSend } = chatUi;
  assert.deepEqual(errorOf({ text: "Hub neodpověděl", unsure: true }), { text: "Hub neodpověděl", unsure: true });
  assert.deepEqual(errorOf("PC není spárované"), { text: "PC není spárované", unsure: false });
  const known = [{ id: 1, role: "user", content: "ahoj" }, { id: 2, role: "assistant", content: "Ahoj!" }];
  const mark = sendMark(4, known);
  assert.deepEqual(mark, { conversationId: 4, maxId: 2 });
  const view = (messages, id = 4) => ({ conversation_id: id, messages });
  // nový zápis v historii → dorazila, znovu se neposílá
  const arrived = afterLostSend(mark, view([...known, { id: 7, role: "user", content: "připomeň mi babičku" }]),
    " připomeň mi babičku ");
  assert.deepEqual([arrived.arrived, arrived.keepText], [true, false]);
  // stejný text jen ve starší zprávě (id1), nový požadavek se nezapsal → NEdorazila
  const repeat = afterLostSend(sendMark(4, known), view(known), "ahoj");
  assert.deepEqual([repeat.arrived, repeat.keepText], [false, true], "starší stejný text není důkaz");
  // mezitím přišla jiná zpráva z Hubu, naše je mezi novými, ale ne poslední → dorazila
  const between = afterLostSend(mark, view([...known, { id: 7, role: "user", content: "ahoj" },
    { id: 8, role: "user", content: "z Hubu" }]), "ahoj");
  assert.equal(between.arrived, true);
  // mezi novými zprávami není → nedorazila
  assert.equal(afterLostSend(mark, view([...known, { id: 8, role: "user", content: "z Hubu" }]), "ahoj").arrived, false);
  // nejde rozhodnout: bez historie, jiná konverzace, bez konverzace předem, zprávy bez id
  for (const r of [afterLostSend(mark, null, "ahoj"), afterLostSend(mark, view(known, 5), "ahoj"),
    afterLostSend(sendMark(null, []), view(known), "ahoj"),
    afterLostSend(sendMark(4, [{ role: "user", content: "x" }]), view(known), "ahoj"),
    afterLostSend(mark, view([{ role: "user", content: "ahoj" }]), "ahoj")]) {
    assert.deepEqual([r.arrived, r.keepText], [null, true]);
    assert.doesNotMatch(r.text, /neodeslal|dorazila,/, "bez důkazu nic netvrdí");
  }
});

test("chat je napojený: okno v oprávněních, příkazy v agentovi, položka v menu (MRK-204)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const caps = JSON.parse(await read("../../src-tauri/capabilities/default.json"));
  assert.ok(caps.windows.includes("chat"));
  const main = await read("../../src-tauri/src/main.rs");
  for (const cmd of ["chat_load", "chat_new", "chat_send", "chat_confirm", "chat_reject", "chat_draft"]) {
    assert.match(main, new RegExp(`chat_window::${cmd},`), cmd);
  }
  assert.match(await read("../../src-tauri/src/dragon_menu.rs"), /"dragon_chat" => Action::Chat/);
  const js = await read("../../ui/chat.js");
  assert.doesNotMatch(js, /innerHTML/, "text jen přes textContent");
  assert.match(js, /invoke\(cmd, \{ actionId: a\.id \}\)/);
});

// MRK-189: zvuky draka (ui/dragon-sounds.js) – pravidla a syntéza bez skutečného zvukového zařízení
const sounds = await import("../../ui/dragon-sounds.js");

test("zvuky: hrají jen zapnuté, ne v tichu, ve skrytém okně, přes sebe ani hned znovu (MRK-189)", () => {
  const { decide, initialState } = sounds;
  const on = { on: true, volume: 60, quiet: false };
  const s0 = initialState();
  assert.equal(decide(s0, "pet", 0, { ...on, on: false }, false, 0).why, "off");
  assert.equal(decide(s0, "pet", 0, { ...on, volume: 0 }, false, 0).why, "off");
  assert.equal(decide(s0, "pet", 0, null, false, 0).why, "off", "bez nastavení z agenta ticho");
  assert.equal(decide(s0, "pet", 0, { ...on, quiet: true }, false, 0).why, "quiet");
  assert.equal(decide(s0, "pet", 0, on, true, 0).why, "hidden");
  assert.equal(decide(s0, "neznamy", 0, on, false, 0).why, "unknown");
  const a = decide(s0, "pet", 10, on, false, 0);
  assert.equal(a.play, true);
  assert.equal(a.sound, "purr");
  assert.ok(a.gain > 0 && a.gain <= 0.35, "nikdy hlasitě");
  assert.equal(decide(a.state, "take_off", 10.5, on, false, 0).why, "overlap", "zvuky se nepřekrývají");
  assert.equal(decide(a.state, "pet", 12, on, false, 0).why, "cooldown");
  const b = decide(a.state, "pet", 18.5, on, false, 0);
  assert.equal(b.play, true, "po prodlevě zase");
  assert.notDeepEqual(b.variant, a.variant, "stejná varianta nikdy dvakrát po sobě");
  assert.equal(decide(b.state, "take_off", 30, on, false, 0.99).sound, "wings");
});

test("zvuky: každý zvuk se postaví a spustí i zastaví (falešný Web Audio kontext, MRK-189)", () => {
  const { synth, CUES, VARIANTS } = sounds;
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = (extra = {}) => ({ connect: (n) => n, ...extra });
  const started = [];
  const stopped = [];
  const playable = () => ({ start: (t) => started.push(t), stop: (t) => stopped.push(t) });
  const ctx = {
    currentTime: 1,
    sampleRate: 8000,
    createGain: () => node({ gain: param() }),
    createOscillator: () => node({ frequency: param(), type: "", ...playable() }),
    createBiquadFilter: () => node({ frequency: param(), Q: param(), type: "" }),
    createBufferSource: () => node({ buffer: null, ...playable() }),
    createBuffer: (_c, n) => ({ getChannelData: () => new Float32Array(n) }),
  };
  const all = new Set(Object.values(CUES).map((c) => c.sound));
  assert.deepEqual([...all].sort(), Object.keys(VARIANTS).sort(), "každý podnět má varianty");
  for (const sound of all) {
    started.length = stopped.length = 0;
    const v = VARIANTS[sound][0];
    synth(ctx, node(), sound, v, 0.2);
    assert.ok(started.length > 0, `${sound} hraje`);
    assert.equal(stopped.length, started.length, `${sound} se sám zastaví`);
    for (const t of stopped) assert.ok(t <= 1 + v.len + 0.1, `${sound} nehraje déle než varianta`);
  }
});

test("zvuky jsou napojené: podněty z klipů, nastavení z agenta, výchozí vypnuto (MRK-189)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const rt = (await read("../../ui/mascot3d.js")) + (await read("../../ui/dragon-cosmetics.js"));
  for (const cue of Object.keys(sounds.CUES)) assert.match(rt, new RegExp(`cue\\("${cue}"\\)`), cue);
  assert.match(await read("../../ui/mascot.html"), /src="dragon-sounds\.js"/);
  assert.match(await read("../../ui/mascot.js"), /jarvis\.dataset\.sound = snd/);
  const main = await read("../../src-tauri/src/main.rs");
  assert.match(main, /set_dragon_sound,/);
  const cfg = await read("../../agent-core/src/config.rs");
  assert.match(cfg, /mascot_sound: false/, "zvuky jsou ve výchozím stavu vypnuté");
  const js = await read("../../ui/dragon-sounds.js");
  assert.doesNotMatch(js, /getUserMedia|fetch\(|new Audio\(/, "žádný mikrofon ani stahované soubory");
});

// MRK-215: odznaky za úspěšný týden (ui/dragon-rewards.js)
const badges = await import("../../ui/dragon-rewards.js");

test("odznaky: z data-rewards jen známé druhy bez opakování (MRK-215)", () => {
  assert.deepEqual(badges.parseRewards("games,habits"), ["habits", "games"]);
  assert.deepEqual(badges.parseRewards("habits, habits,unicorn"), ["habits"]);
  assert.deepEqual(badges.parseRewards(""), []);
  assert.deepEqual(badges.parseRewards(undefined), []);
});

test("odznaky: malý model u reaktoru, jde uvolnit (MRK-215)", () => {
  for (const kind of badges.BADGE_KINDS) {
    const g = badges.buildBadge(THREE, kind);
    const box = new THREE.Box3().setFromObject(g);
    const size = box.getSize(new THREE.Vector3());
    assert.ok(size.x < 0.4 && size.y < 0.4, `${kind}: drobný (${size.x.toFixed(3)} × ${size.y.toFixed(3)})`);
    assert.ok(box.max.length() < 0.35, `${kind}: drží se u reaktoru`);
    badges.disposeBadge(g);
  }
  assert.throws(() => badges.buildBadge(THREE, "unicorn"));
});

test("odznaky jsou napojené: Hub → agent → okno → reaktor, vypínač v nastavení (MRK-215)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  assert.match(await read("../../ui/mascot.js"), /jarvis\.dataset\.rewards = rewards/);
  const rt = (await read("../../ui/mascot3d.js")) + (await read("../../ui/dragon-cosmetics.js"));
  assert.match(rt, /s\.reactor\.add\(group\)/);
  assert.match(rt, /disposeBadge\(group\)/);
  const main = await read("../../src-tauri/src/main.rs");
  assert.match(main, /set_dragon_rewards,/);
  assert.match(main, /st\.rewards = tracker\.rewards\(/);
  assert.match(await read("../../agent-core/src/config.rs"), /mascot_rewards: true/);
  assert.match(await read("../../ui/index.html"), /id="dragon-rewards"/);
});

test("odznaky se překreslí i při omezeném pohybu (Codex review #231)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rt = (await readFile(new URL("../../ui/mascot3d.js", import.meta.url), "utf8")) + (await readFile(new URL("../../ui/dragon-cosmetics.js", import.meta.url), "utf8"));
  const i = rt.indexOf('attributeFilter: ["data-rewards"]');
  assert.ok(i > 0, "observer na data-rewards");
  const body = rt.slice(rt.lastIndexOf("new MutationObserver", i), i);
  assert.match(body, /reduceMotion\.matches/);
  assert.match(body, /!== badgeKey/);
});

// MRK-214: sezónní doplňky (ui/dragon-season.js) – datum v Praze → doplněk, stavba a úklid modelu
const season = await import("../../ui/dragon-season.js");

test("sezóna: čepice v prosinci, ohňostroj na Silvestra a Nový rok, dýně 25.–31. 10., jinak nic (MRK-214)", () => {
  const cases = {
    "2026-12-01": "hat", "2026-12-24": "hat", "2026-12-30": "hat", "2026-12-31": "fireworks", "2027-01-01": "fireworks",
    "2027-01-02": null, "2026-11-30": null, "2026-10-24": null, "2026-10-25": "pumpkin", "2026-10-31": "pumpkin",
    "2026-11-01": null, "2026-06-15": null, "": null, "31.12.2026": null,
  };
  for (const [day, want] of Object.entries(cases)) assert.equal(season.seasonFor(day), want, day);
  assert.equal(season.seasonWanted("off", "2026-12-24"), null, "vypnuto v nastavení");
  assert.equal(season.seasonWanted("on", "2026-12-24"), "hat");
});

test("sezóna: datum se bere v Praze, ne v zóně PC (MRK-214)", () => {
  // 31. 12. 23:30 UTC = už 1. 1. v Praze; 30. 11. 23:30 UTC = už 1. 12. v Praze
  assert.equal(season.pragueDate(new Date("2026-12-31T23:30:00Z")), "2027-01-01");
  assert.equal(season.pragueDate(new Date("2026-11-30T23:30:00Z")), "2026-12-01");
  assert.equal(season.pragueDate(new Date("2026-07-01T21:59:00Z")), "2026-07-01", "letní čas: UTC+2");
  assert.equal(season.pragueDate(new Date("2026-07-01T22:00:00Z")), "2026-07-02");
});

test("sezóna: každý doplněk je malý model, ohňostroj se animuje a vše jde uvolnit (MRK-214)", () => {
  for (const kind of ["hat", "pumpkin", "fireworks"]) {
    const acc = season.buildAccessory(THREE, kind, 0.4);
    assert.equal(acc.kind, kind);
    let tris = 0;
    let meshes = 0;
    acc.group.traverse((o) => {
      if (o.isMesh) {
        meshes += 1;
        const g = o.geometry;
        tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
      }
    });
    assert.ok(tris < 3000, `${kind}: ${tris} trojúhelníků – doplněk nesmí zatížit vykreslování`);
    if (kind === "fireworks") {
      const pts = acc.group.children[0];
      const before = Array.from(pts.geometry.attributes.position.array);
      acc.update(0.9);
      assert.notDeepEqual(Array.from(pts.geometry.attributes.position.array), before, "ohňostroj se hýbe");
    } else {
      assert.ok(meshes > 0);
      const box = new THREE.Box3().setFromObject(acc.group);
      assert.ok(box.min.y >= -0.4 * 0.1, `${kind}: sedí na temeni (dno u y=0)`);
      assert.ok(box.getSize(new THREE.Vector3()).x < 0.4 * 1.2, `${kind}: není širší než hlava`);
    }
    season.disposeAccessory(acc);
  }
  assert.throws(() => season.buildAccessory(THREE, "unicorn", 1));
});

test("sezóna je napojená: nastavení z agenta (výchozí zapnuto), runtime připíná doplněk k hlavě (MRK-214)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  assert.match(await read("../../ui/mascot.js"), /jarvis\.dataset\.season = season/);
  const rt = (await read("../../ui/mascot3d.js")) + (await read("../../ui/dragon-cosmetics.js"));
  assert.match(rt, /from "\.\/dragon-season\.js"/);
  assert.match(rt, /s\.head\.add\(accessory\.group\)/);
  assert.match(rt, /disposeAccessory\(accessory\)/);
  assert.match(await read("../../src-tauri/src/main.rs"), /set_dragon_season,/);
  assert.match(await read("../../agent-core/src/config.rs"), /mascot_season: true/);
  assert.match(await read("../../ui/index.html"), /id="dragon-season"/);
});

test("sezónní doplněk se překreslí i při omezeném pohybu (Codex review #230)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rt = (await readFile(new URL("../../ui/mascot3d.js", import.meta.url), "utf8")) + (await readFile(new URL("../../ui/dragon-cosmetics.js", import.meta.url), "utf8"));
  assert.match(rt, /new MutationObserver\(seasonStill\)\.observe\(jarvis, \{ attributes: true, attributeFilter: \["data-season", "data-accessory"\] \}\)/);
  assert.match(rt, /setInterval\(seasonStill, 60000\)/);
  const body = rt.slice(rt.indexOf("const seasonStill"), rt.indexOf("new MutationObserver(seasonStill)"));
  assert.match(body, /reduceMotion\.matches/);
  assert.match(body, /seasonTarget\(\) === seasonKey/);
  assert.match(body, /seasonCheckedAt = -Infinity/);
  assert.match(body, /still\(\)/);
});

// ---------- MRK-246: vrstvené reakce – jedna hlavní póza, slučitelné jemné vrstvy ----------
test("MRK-246: hlavní póza – priority a přechody výrazu", () => {
  const T = behavior.moodTransition;
  assert.equal(T({ was: null, next: "idle" }), "instant");
  assert.equal(T({ was: "idle", next: "warning", instant: true }), "instant", "omezený pohyb: rovnou cílový postoj");
  // upozornění při odpočinku: nejdřív zvedne hlavu (vstávání), pak teprve postoj výrazu
  assert.equal(T({ was: "sleep", next: "warning" }), "exit");
  // nový výraz během vstávání: vstávání se dohraje a skončí rovnou v novém postoji (žádné utnutí v půlce)
  assert.equal(T({ was: "idle", next: "success", onceClip: "Sleep_Exit" }), "finish");
  assert.equal(T({ was: "idle", next: "warning", onceClip: "Move_Land" }), "finish", "přistání se dohraje");
  // výraz během ulehání: zvednout se z rozpracovaného ulehnutí
  assert.equal(T({ was: "sleep", next: "idle", onceClip: "Sleep_Enter" }), "exit");
  assert.equal(T({ was: "idle", next: "sleep" }), "enter");
  assert.equal(T({ was: "idle", next: "sleep", onceClip: "Sleep_Exit" }), "enter", "znovu usnout i při vstávání");
  assert.equal(T({ was: "idle", next: "thinking" }), "blend");
  assert.equal(T({ was: "idle", next: "success", onceClip: "React_Click" }), "blend", "reakce na klik se prolne");
  // starší model bez klipů ulehání a vstávání: prolnutí
  assert.equal(T({ was: "sleep", next: "idle", hasExit: false }), "blend");
  assert.equal(T({ was: "idle", next: "sleep", hasEnter: false }), "blend");
});

test("MRK-246: druh pózy podle priorit (přechod > pohyb > reakce > spánek > klid)", () => {
  const K = behavior.poseKind;
  assert.equal(K({ mood: "warning", clip: "Sleep_Exit" }), "transition");
  assert.equal(K({ mood: "idle", clip: "Move_Land", roaming: true }), "transition");
  assert.equal(K({ mood: "success", roaming: true }), "move");
  assert.equal(K({ mood: "idle", clip: "React_Click" }), "reaction");
  assert.equal(K({ mood: "error" }), "reaction");
  assert.equal(K({ mood: "sleep" }), "sleep");
  assert.equal(K({ mood: "thinking" }), "rest");
  const p = behavior.POSE_PRIORITY;
  assert.ok(p.transition > p.move && p.move > p.reaction && p.reaction > p.sleep && p.sleep > p.rest);
});

test("MRK-246: jemné vrstvy jen slučitelné s hlavní pózou", () => {
  const L = behavior.poseLayers;
  assert.deepEqual(L({ mood: "idle" }), { kind: "rest", look: 1, blink: true, gestures: true });
  // přechod: hlava ani víčka nebojují s ulehnutím / vstáváním / přistáním
  for (const clip of behavior.TRANSITION_CLIPS) {
    const l = L({ mood: "warning", clip, roaming: clip.startsWith("Move") });
    assert.equal(l.look, 0, clip);
    assert.equal(l.blink, false, clip);
    assert.equal(l.gestures, false, clip);
  }
  assert.deepEqual(L({ mood: "sleep" }), { kind: "sleep", look: 0, blink: false, gestures: false });
  const r = L({ mood: "warning" });
  assert.ok(r.look > 0 && r.look < 1 && r.blink && !r.gestures, "reakce: hlava sleduje jen zlehka, žádná gesta");
  assert.equal(L({ mood: "idle", clip: "React_Click" }).look, 0, "reakce na klik sama řídí hlavu");
  assert.ok(L({ mood: "idle", roaming: true }).look < r.look, "za letu / chůze se kurzor sleduje nejméně");
  // klidová akce, která sama hýbe hlavou, stáhne sledování kurzoru podle své váhy; ocas hlavu nechá být
  assert.ok(Math.abs(L({ mood: "idle", mixClip: "Idle_Look", mixK: 1 }).look - 0.15) < 1e-9);
  assert.equal(L({ mood: "idle", mixClip: "Idle_Look", mixK: 0 }).look, 1);
  assert.equal(L({ mood: "idle", mixClip: "Idle_TailWag", mixK: 1 }).look, 1);
  assert.equal(L({ mood: "idle", mixClip: "Idle_TailWag", mixK: 1 }).gestures, false, "naklonění ne přes běžící akci");
  // každý klip modelu, který řídí pohled, existuje (překlep by vrstvu potichu nevypnul)
  const names = new Set([...IDLE_VARIANTS, ...Object.values(ONE_SHOTS), ...Object.values(MOVES)]);
  for (const clip of behavior.GAZE_CLIPS) assert.ok(names.has(clip), `${clip} v modelu chybí`);
});

test("MRK-246: přerušená akce dobíhá plynule (žádné trhnutí)", () => {
  const fade = 0.5;
  let prev = behavior.releaseStep(0.8, 0, fade);
  assert.deepEqual(prev, { k: 0.8, done: false }, "začíná z aktuální váhy, ne z 1 ani z 0");
  for (let t = 0.05; t <= 0.6; t += 0.05) {
    const s = behavior.releaseStep(0.8, t, fade);
    assert.ok(s.k <= prev.k && prev.k - s.k <= 0.8 * (0.05 / fade) + 1e-9, `t=${t.toFixed(2)}: skok ${prev.k - s.k}`);
    prev = s;
  }
  assert.equal(prev.done, true);
  assert.deepEqual(behavior.releaseStep(0.5, 0, 0), { k: 0, done: true });
});

test("MRK-246: testovací sekvence – upozornění při spánku, klik při akci, úspěch při vstávání", () => {
  // zjednodušený řadič jako v mascot3d.js: jen rozhodnutí (bez three.js); v každém kroku kontroluje vrstvy
  const run = (steps) => {
    let mood = "idle";
    let once = null;
    let roaming = false;
    const seen = [];
    for (const [kind, value] of steps) {
      if (kind === "mood") {
        const plan = behavior.moodTransition({ was: mood, next: value, onceClip: once });
        if (plan === "enter") once = "Sleep_Enter";
        else if (plan === "exit") once = "Sleep_Exit";
        else if (plan === "blend" || plan === "instant") once = null;
        mood = value;
        seen.push(plan);
      } else if (kind === "click") once = "React_Click";
      else if (kind === "done") once = null;
      else if (kind === "roam") roaming = value;
      const l = behavior.poseLayers({ mood, clip: once, roaming });
      if (l.kind === "transition") assert.ok(l.look === 0 && !l.blink, `${kind}:${value}: vrstva přes přechod`);
      if (once === "React_Click") assert.equal(l.look, 0, "kurzor nepřebíjí reakci na klik");
      if (mood === "sleep" && !once) assert.ok(l.look === 0 && !l.blink, "spánek bez sledování a mrkání");
    }
    return seen;
  };
  assert.deepEqual(run([["mood", "sleep"], ["done"], ["mood", "warning"], ["done"]]), ["enter", "exit"]);
  assert.deepEqual(run([["mood", "sleep"], ["done"], ["mood", "idle"], ["mood", "success"], ["done"]]), ["enter", "exit", "finish"]);
  assert.deepEqual(run([["click"], ["mood", "success"], ["done"], ["roam", true], ["mood", "warning"], ["roam", false]]), ["blend", "blend"]);
});

test("MRK-246: klidová akce (dragon-mix.js) – sama dohraje, přerušená dobíhá z aktuální váhy", async () => {
  const { createIdleMix } = await import("../../ui/dragon-mix.js");
  const fake = (name, duration = 2) => ({ w: 1, time: 0, stopped: false, getClip: () => ({ name, duration }),
    reset() { this.time = 0; return this; }, setEffectiveWeight(w) { this.w = w; return this; },
    getEffectiveWeight() { return this.w; }, play() { this.stopped = false; return this; }, stop() { this.stopped = true; } });
  const ended = [];
  const mix = createIdleMix(0.5, (a) => ended.push(a.getClip().name));
  const base = fake("Idle");
  const look = fake("Idle_Look");
  mix.play(look, base, 1);
  assert.equal(mix.playing, look);
  look.time = 1;
  assert.equal(mix.step(0, false), false);
  assert.ok(look.w > 0.99 && base.w < 0.01, "uprostřed klipu plná váha");
  mix.release(10);
  assert.equal(mix.playing, null, "dobíhající akce už nehraje pro vrstvy");
  assert.ok(mix.busy, "ale klidová akce se zatím nespustí");
  mix.release(10.1); // druhé přerušení nic nemění
  assert.equal(mix.step(10.25, false), false);
  assert.ok(look.w > 0.4 && look.w < 0.6, `doběh půlí: ${look.w}`);
  assert.equal(mix.step(10.6, false), false, "přerušená akce se nehlásí jako dohraná");
  assert.ok(!mix.busy && look.stopped && base.w === 1);
  assert.deepEqual(ended, ["Idle_Look"]);
  const yawn = fake("Idle_Yawn", 1);
  mix.play(yawn, base, 1);
  yawn.time = 1;
  assert.equal(mix.step(20, false), true, "sama dohraná akce → naplánovat další");
  assert.ok(!mix.busy);
});

// MRK-242: profily akcí – editor v okně nastavení (ui/profiles-lib.js) a napojení
const profilesLib = await import("../../ui/profiles-lib.js");

test("profily: kroky jen z výčtu, popisy sedí s agentem (MRK-242)", () => {
  const opts = { apps: [{ id: "wot", name: "World of Tanks" }], pages: [["/school", "Škola"]], minutes: [25, 50, 90] };
  const { makeStep, stepLabel, canAdd } = profilesLib;
  assert.deepEqual(makeStep("launch_app", "wot", opts), { kind: "launch_app", app_id: "wot" });
  assert.equal(makeStep("launch_app", "cmd.exe", opts), null);
  assert.deepEqual(makeStep("open_hub", "/school", opts), { kind: "open_hub", page: "/school" });
  assert.equal(makeStep("open_hub", "/admin", opts), null);
  assert.deepEqual(makeStep("open_link", " https://moodle.example.cz/my ", opts), { kind: "open_link", url: "https://moodle.example.cz/my" });
  for (const bad of ["http://x.cz", "file:///C:/x", "javascript:alert(1)", "https://a b", "https://u@evil.cz", "https://"]) {
    assert.equal(makeStep("open_link", bad, opts), null, bad);
  }
  assert.deepEqual(makeStep("focus", "50", opts), { kind: "focus", minutes: 50 });
  assert.equal(makeStep("focus", "600", opts), null);
  assert.equal(makeStep("shell", "del *", opts), null, "neznámý druh");
  assert.equal(stepLabel({ kind: "launch_app", app_id: "wot" }, opts.apps), "Spustit World of Tanks");
  assert.equal(stepLabel({ kind: "open_hub", page: "/school" }, [], opts.pages), "Otevřít v Hubu: Škola");
  assert.equal(stepLabel({ kind: "open_link", url: "https://moodle.example.cz/x?y" }), "Otevřít odkaz: moodle.example.cz");
  assert.equal(stepLabel({ kind: "focus", minutes: 25 }), "Soustředění na 25 min");
  const p = { steps: [{ kind: "focus", minutes: 25 }] };
  assert.equal(canAdd(p, { kind: "focus", minutes: 50 }), false, "soustředění jen jednou");
  assert.equal(canAdd(p, { kind: "open_hub", page: "/school" }), true);
  assert.equal(canAdd({ steps: Array(8).fill({ kind: "open_hub", page: "/school" }) }, { kind: "open_hub", page: "/school" }), false);
  assert.equal(canAdd(p, null), false);
});

test("profily: shrnutí běhu (MRK-242)", () => {
  const ok = { label: "a", ok: true }, bad = { label: "b", ok: false, error: "x" };
  assert.equal(profilesLib.runSummary(null), "");
  assert.equal(profilesLib.runSummary({ name: "Studium", active: true, results: [ok, ok] }), "Běží profil Studium – všechny kroky hotové");
  assert.equal(profilesLib.runSummary({ name: "Hraní", active: false, results: [ok, bad] }), "Profil Hraní ukončen – 1 z 2 kroků selhalo");
});

test("profily jsou napojené: menu jen náhled, spouští potvrzení v okně, Rust a JS sedí (MRK-242)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const rs = await read("../../agent-core/src/profiles.rs");
  for (const k of profilesLib.STEP_KINDS) {
    const variant = k.kind.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
    assert.match(rs, new RegExp(`\\b${variant} \\{`), `krok ${k.kind} v Rustu`);
  }
  const menu = await read("../../src-tauri/src/dragon_menu.rs");
  assert.match(menu, /Action::Profile\(index\) => crate::profiles_cmd::preview\(app, index\)/, "menu jen otevře náhled");
  const cmd = await read("../../src-tauri/src/profiles_cmd.rs");
  assert.doesNotMatch(cmd, /power|Command::new/, "profil nesahá na napájení ani příkazy");
  const ui = await read("../../ui/profiles.js");
  assert.match(ui, /command\(\{ action: "run", id: button\.dataset\.id \}\)/);
  assert.match(ui, /tauri\.event\.listen\("jarvis-profile-preview", \(e\) => openPreview\(e\.payload\)\)/);
  assert.doesNotMatch(ui, /innerHTML/);
  const html = await read("../../ui/index.html");
  assert.match(html, /<script type="module" src="profiles\.js"><\/script>/);
  assert.match(html, /<dialog id="profile-preview"/);
});

// MRK-243: inventář doplňků a bidýlko (ui/dragon-wardrobe.js)
const wardrobe = await import("../../ui/dragon-wardrobe.js");

const meshStats = (group) => {
  let tris = 0;
  let meshes = 0;
  group.traverse((o) => {
    if (o.isMesh) {
      meshes += 1;
      const g = o.geometry;
      tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    }
  });
  return { tris, meshes };
};

test("inventář: volba doplňku – auto = sezóna, none = základní model, předmět přebíjí sezónu (MRK-243)", () => {
  assert.equal(wardrobe.accessoryWanted("auto", "on", "2026-12-24"), "hat");
  assert.equal(wardrobe.accessoryWanted("auto", "off", "2026-12-24"), null, "sezóna vypnutá");
  assert.equal(wardrobe.accessoryWanted("none", "on", "2026-12-24"), null, "vypnutí vrátí základní model");
  assert.equal(wardrobe.accessoryWanted("crown", "on", "2026-12-24"), "crown");
  assert.equal(wardrobe.accessoryWanted("headset", "off", "2026-07-01"), "headset", "předmět nezávisí na sezóně");
  assert.equal(wardrobe.accessoryWanted("fireworks", "on", "2026-07-01"), null, "ohňostroj jen sezónně");
  assert.equal(wardrobe.accessoryWanted("bogus", "on", "2026-10-30"), "pumpkin", "neznámé = auto");
  assert.equal(wardrobe.accessoryWanted(undefined, "on", "2026-07-01"), null);
});

test("bidýlko: jen známé vzhledy, vidět jen doma v klidu (MRK-243)", () => {
  assert.equal(wardrobe.perchKind("ring"), "ring");
  assert.equal(wardrobe.perchKind("none"), null);
  assert.equal(wardrobe.perchKind("throne"), null);
  assert.equal(wardrobe.perchKind(undefined), null);
  assert.equal(wardrobe.perchVisible(undefined, undefined), true, "po startu sedí doma");
  assert.equal(wardrobe.perchVisible("rest", undefined), true);
  assert.equal(wardrobe.perchVisible("rest", "curious"), false, "odpočinek na výletě");
  for (const phase of ["walk", "fly", "glide", "take_off", "land"]) assert.equal(wardrobe.perchVisible(phase, undefined), false, phase);
});

test("inventář: předměty a bidýlka jsou malé modely v mezích a jdou uvolnit (MRK-243)", () => {
  for (const kind of wardrobe.HEAD_ITEMS) {
    const acc = wardrobe.buildWearable(THREE, kind, 0.4);
    assert.equal(acc.kind, kind);
    const { tris, meshes } = meshStats(acc.group);
    assert.ok(meshes > 0 && tris < 3000, `${kind}: ${tris} trojúhelníků`);
    const box = new THREE.Box3().setFromObject(acc.group);
    assert.ok(box.getSize(new THREE.Vector3()).x < 0.4 * 1.2, `${kind}: není širší než hlava`);
    season.disposeAccessory(acc);
  }
  for (const kind of wardrobe.PERCHES.filter((k) => k !== "none")) {
    const perch = wardrobe.buildPerch(THREE, kind, 1);
    const { tris, meshes } = meshStats(perch.group);
    assert.ok(meshes > 0 && tris < 3000, `${kind}: ${tris} trojúhelníků`);
    const box = new THREE.Box3().setFromObject(perch.group);
    assert.ok(box.max.y <= 0.25 && box.min.y >= -0.2, `${kind}: leží pod nohama (y ${box.min.y.toFixed(2)}…${box.max.y.toFixed(2)})`);
    assert.ok(box.getSize(new THREE.Vector3()).x <= 1.25, `${kind}: nepřesahuje šířku draka`);
    perch.update(1.3);
    wardrobe.disposePerch(perch);
  }
  assert.throws(() => wardrobe.buildPerch(THREE, "throne", 1));
  assert.throws(() => wardrobe.buildHeadItem(THREE, "lootbox", 1));
});

test("inventář je napojený: seznamy sedí s agentem, kosmetika mimo masku kliknutí, omezený pohyb (MRK-243)", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const rs = await read("../../agent-core/src/wardrobe.rs");
  const list = (name) => JSON.parse(rs.match(new RegExp(`${name}: \\[&str; \\d+\\] =\\s*(\\[[^\\]]*\\])`))[1]);
  assert.deepEqual(list("ACCESSORY_CHOICES"), wardrobe.ACCESSORY_CHOICES);
  assert.deepEqual(list("PERCHES"), wardrobe.PERCHES);
  const html = await read("../../ui/index.html");
  for (const p of wardrobe.PERCHES) assert.match(html, new RegExp(`<option value="${p}"`), `bidýlko ${p} v nastavení`);
  assert.match(html, /id="dragon-accessory"/);
  const ui = await read("../../ui/main.js");
  assert.match(ui, /invoke\("set_dragon_wardrobe"/);
  assert.match(await read("../../src-tauri/src/main.rs"), /set_dragon_wardrobe,/);
  const m = await read("../../ui/mascot.js");
  assert.match(m, /jarvis\.dataset\.accessory = accessory/);
  assert.match(m, /jarvis\.dataset\.perch = perch/);
  const rt = (await read("../../ui/mascot3d.js")) + (await read("../../ui/dragon-cosmetics.js"));
  const alpha = rt.slice(rt.indexOf("const sendAlpha"), rt.indexOf("let alphaRaf"));
  assert.match(alpha, /const hidden = cosmetics\.visible\(\);/, "maska kliknutí bez kosmetiky (hitbox se nemění)");
  assert.ok(alpha.indexOf("g.visible = false") < alpha.indexOf("gl.readPixels"), "skrýt před čtením masky");
  assert.ok(alpha.indexOf("g.visible = true") > alpha.indexOf("gl.readPixels"), "po čtení vrátit");
  assert.match(rt, /visible: \(\) => \[accessory\?\.group, perch\?\.group, \.\.\.badges\.values\(\)\]/);
  assert.match(rt, /cosmetics\.watch\(reduceMotion, still\);/);
  assert.match(rt, /attributeFilter: \["data-perch", "data-roam", "data-roam-reason"\]/);
  assert.match(rt, /cosmetics\.update\(now, t\);\n    renderer\.render/);
  assert.match(rt, /updatePerch\(t\);\n    \},/);
});

// MRK-244: malé okno časovače u draka (ui/timer.js) – stopky a odpočet v agentovi, směna je stav Hubu
const timerUi = await import("../../ui/timer.js");

test("časovač u draka: formát času a délka odpočtu (MRK-244)", () => {
  const { clock, parseCountdown } = timerUi;
  assert.equal(clock(0), "0:00");
  assert.equal(clock(65_400), "1:05");
  assert.equal(clock(3_725_000), "1:02:05");
  assert.equal(clock(-5), "0:00");
  assert.equal(parseCountdown("10"), 600);
  assert.equal(parseCountdown("1:30"), 5400);
  assert.equal(parseCountdown("90s"), 90);
  assert.equal(parseCountdown("2 h"), 7200);
  assert.equal(parseCountdown("2,5"), 150);
  for (const bad of ["", "0", "abc", "25:00", "1:75", "1441", "-5"]) assert.equal(parseCountdown(bad), null, bad);
});

test("časovač u draka: běžící čas se dopočítá mezi dotazy na agenta (MRK-244)", () => {
  const { liveMs } = timerUi;
  assert.equal(liveMs(5000, true, 1000, 3000, 1), 7000, "stopky přičítají");
  assert.equal(liveMs(5000, true, 1000, 3000, -1), 3000, "odpočet odečítá");
  assert.equal(liveMs(1000, true, 0, 9000, -1), 0, "odpočet nejde pod nulu");
  assert.equal(liveMs(5000, false, 0, 9000, 1), 5000, "v pauze stojí");
});

test("časovač u draka: směna z Hubu jen start / pauza / pokračovat (MRK-244)", () => {
  const { workView } = timerUi;
  assert.deepEqual(workView({ status: "idle", timer: null }), { status: "Neběží.", ms: null, action: "start", label: "Začít směnu" });
  const running = workView({ status: "running", timer: { elapsed_seconds: 60 } }, 1000, 4000);
  assert.deepEqual([running.ms, running.action], [63_000, "pause"]);
  const paused = workView({ status: "paused", timer: { elapsed_seconds: 60 } }, 1000, 99_000);
  assert.deepEqual([paused.ms, paused.action, paused.label], [60_000, "resume", "Pokračovat"]);
  // ukončení a zahození směny okno nenabízí – v Hubu je náhled a formulář
  const js = readFileSync(new URL("../../ui/timer.js", import.meta.url), "utf8");
  assert.doesNotMatch(js, /"finish"|"discard"/);
  assert.doesNotMatch(js, /innerHTML/, "text jen přes textContent");
});

test("časovač u draka je zapojený v aplikaci (MRK-244)", () => {
  const main = readFileSync(new URL("../../src-tauri/src/main.rs", import.meta.url), "utf8");
  for (const cmd of ["timers_state", "timers_action", "work_timer_state", "work_timer_action"]) {
    assert.match(main, new RegExp(`timer_window::${cmd},`), cmd);
  }
  assert.match(main, /timer_window::tick\(&shared, &app\);/, "odpočet hlídá hlavní smyčka, ne okno");
  const caps = JSON.parse(readFileSync(new URL("../../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
  assert.ok(caps.windows.includes("timer"));
  const menu = readFileSync(new URL("../../src-tauri/src/dragon_menu.rs", import.meta.url), "utf8");
  assert.match(menu, /"dragon_timer" => Action::Timer/);
});

test("Ukázat Jarvisovi: návrh připomínky jen jako věta do chatu (MRK-212)", () => {
  const { visionPayload } = chatUi;
  assert.deepEqual(visionPayload(4), { conversationId: 4, suggestion: null });
  const sg = { title: "Odevzdat úkol", due: "2027-01-15", due_label: "pá 15. 1. 2027", message: "Vytvoř připomínku „Odevzdat úkol“ na pá 15. 1. 2027." };
  const v = visionPayload({ conversation_id: 4, suggestion: sg });
  assert.equal(v.suggestion.message, sg.message);
  assert.equal(v.suggestion.label, "pá 15. 1. 2027");
  assert.equal(visionPayload({ conversation_id: 4, suggestion: { title: "x" } }).suggestion, null);
  assert.equal(visionPayload({ suggestion: sg }), null);
  assert.equal(visionPayload({ conversation_id: 4, suggestion: { ...sg, message: "x".repeat(301) } }).suggestion, null);
});

test("kouč soustředění: věta o bloku nepřepíše ani neztratí rozepsanou zprávu (Codex review #326)", () => {
  const { withDraft } = chatUi;
  const draft = "Zapiš do Hubu můj blok soustředění: dnes 14:05–14:30, 25 min. Šlo o: ";
  assert.equal(withDraft("", draft), draft);
  assert.equal(withDraft("  \n", draft), draft);
  assert.equal(withDraft("Already typed unfinished question  ", draft), `Already typed unfinished question\n${draft}`);
});

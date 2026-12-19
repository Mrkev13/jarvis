// MRK-178: model Jarvise – malý kybernetický drak. Sedí, dívá se dopředu (+Z), země je y = 0.
// Rig = pojmenované uzly (bez kostí/skinningu): Body, Chest, Reactor(_Core/_Ring), Neck, Head, Jaw, Eye_L/R
// (+ výrazy _Open/_Happy/_Closed), Wing_L/R(_Hand), Arm_L/R, Hips, Tail_01…Tail_10. Animace hýbou jen těmito uzly.
import * as THREE from "three";
import {
  v3, taperTube, armorBand, plate, plateBetween, shapedPlate, smoothOutline, lathe, shell, orient, mirrorX, merge,
} from "./geometry.mjs";

export const COLORS = { graphite: 0x20262e, titanium: 0x46515d, joint: 0x101419, glow: 0x00d9ff };

export function materials() {
  return {
    graphite: new THREE.MeshStandardMaterial({ name: "Armor_Graphite", color: COLORS.graphite, metalness: 0.3, roughness: 0.62 }),
    titanium: new THREE.MeshStandardMaterial({ name: "Armor_Titanium", color: COLORS.titanium, metalness: 0.6, roughness: 0.36, side: THREE.DoubleSide }),
    joint: new THREE.MeshStandardMaterial({ name: "Joint_Black", color: COLORS.joint, metalness: 0.4, roughness: 0.8 }),
    glow: new THREE.MeshStandardMaterial({
      name: "Glow", color: 0x06131a, emissive: COLORS.glow, emissiveIntensity: 2, metalness: 0, roughness: 0.4,
    }),
  };
}

// ---------- uzly a připojování geometrie ----------
function node(name, parent, pos = [0, 0, 0], rot = [0, 0, 0]) {
  const n = new THREE.Group();
  n.name = name;
  n.position.set(...pos);
  n.rotation.set(...rot);
  parent.add(n);
  n.updateMatrixWorld(true);
  return n;
}

// díly zadané ve světových souřadnicích → do lokálních souřadnic uzlu, sloučené po materiálu
function attachWorld(n, mat, geos, label) {
  if (!geos.length) return null;
  n.updateMatrixWorld(true);
  const inv = n.matrixWorld.clone().invert();
  const g = merge(geos.map((x) => x.clone().applyMatrix4(inv)));
  const m = new THREE.Mesh(g, mat);
  m.name = `${n.name}_${label}`;
  n.add(m);
  return m;
}

function attachLocal(n, mat, geos, label) {
  if (!geos.length) return null;
  const m = new THREE.Mesh(merge(geos), mat);
  m.name = `${n.name}_${label}`;
  n.add(m);
  return m;
}

// sbírá díly podle materiálu, pak je připojí najednou
function bucket() {
  const b = { graphite: [], titanium: [], joint: [], glow: [] };
  b.flush = (n, mats, world = true) => {
    for (const key of ["graphite", "titanium", "joint", "glow"]) {
      (world ? attachWorld : attachLocal)(n, mats[key], b[key], key);
      b[key] = [];
    }
  };
  return b;
}

const sphere = (r, scale, at, segs = 20) => {
  const g = new THREE.SphereGeometry(r, segs, Math.ceil(segs * 0.7));
  g.scale(...scale);
  g.translate(at.x, at.y, at.z);
  return g;
};
const cone = (at, dir, len, r, radial = 10) => orient(new THREE.ConeGeometry(r, len, radial), dir, at.clone().addScaledVector(dir.clone().normalize(), len / 2));
const torusAlong = (r, tube, at, dir) => {
  const g = new THREE.TorusGeometry(r, tube, 6, 20);
  g.rotateX(Math.PI / 2); // osa torusu = Y
  return orient(g, dir, at);
};
const both = (fn) => [fn(1), fn(-1)].flat();
const mirrorIf = (g, side) => (side < 0 ? mirrorX(g) : g);

// ---------- páteř trupu: z ní se počítá povrch, na který sedí pláty ----------
const SPINE = [v3(0, 0.42, -0.3), v3(0, 0.6, -0.3), v3(0, 0.84, -0.2), v3(0, 1.13, 0.0), v3(0, 1.38, 0.1), v3(0, 1.52, 0.14)];
const spineCurve = new THREE.CatmullRomCurve3(SPINE, false, "centripetal");
const torsoRadius = (t) => 0.37 + 0.06 * Math.sin(Math.PI * Math.min(1, t * 1.3)) - 0.15 * Math.max(0, t - 0.66) / 0.34;
const DEPTH = 0.9;
// bod na přední (+1) / zadní (-1) straně trupu ve výšce y
function torsoSurface(y, dir = 1) {
  let best = 0;
  for (let i = 0; i <= 200; i += 1) {
    const t = i / 200;
    if (Math.abs(spineCurve.getPointAt(t).y - y) < Math.abs(spineCurve.getPointAt(best).y - y)) best = t;
  }
  const c = spineCurve.getPointAt(best);
  return v3(0, y, c.z + dir * torsoRadius(best) * DEPTH);
}

const DROP = 0.12;
const HIP = [0.22, 0.56, -0.24]; // kyčelní kloub (pravá strana; levá zrcadlově)
/** MRK-200: opěrný bod každé nohy na zemi v klidové póze (světové souřadnice) – z něj chůze počítá došlap. */
export const FEET = {
  Arm_L: [-0.34, 0.015, 0.47], Arm_R: [0.34, 0.015, 0.47],
  Leg_L: [-0.42, 0.005, 0.05], Leg_R: [0.42, 0.005, 0.05],
};
// MRK-199: tlapa – shora tvar s náznakem tří prstů (dřív kvádr), ležící na zemi; počátek = zadní střed chodidla
const PAW = () => {
  const g = shapedPlate(smoothOutline([[-0.06, -0.09], [0.06, -0.09], [0.085, 0.0], [0.075, 0.07], [0.04, 0.1], [0.0, 0.085],
    [-0.04, 0.1], [-0.075, 0.07], [-0.085, 0.0]], 16), 0.05, 0.02);
  g.rotateX(Math.PI / 2); // prsty dopředu (+Z), výška ±0,045
  return g;
};

export function buildDragon() {
  const mats = materials();
  const root = new THREE.Group();
  root.name = "Jarvis_Dragon";
  root.updateMatrixWorld(true);

  // ================= Body (trup, přední nohy, křídla, krk s hlavou) =================
  const body = node("Body", root, [0, 0.55, -0.3]);
  const chest = node("Chest", body, [0, 0.55, 0.3]); // „dýchá“ (škálování) – světově (0, 1.1, 0)
  let b = bucket();

  // trup: jeden hladký tvar po páteři
  b.graphite.push(taperTube(SPINE, torsoRadius, { radial: 16, segments: 18, width: 1.0, depth: DEPTH }));
  // hrudní štít
  const shieldAt = torsoSurface(1.12, 1).add(v3(0, 0, 0.005));
  const shield = shapedPlate(smoothOutline([[-0.25, 0.2], [-0.21, -0.12], [0, -0.32], [0.21, -0.12], [0.25, 0.2], [0.13, 0.29], [-0.13, 0.29]], 28), 0.04, 0.014);
  shield.rotateX(-0.22);
  shield.translate(shieldAt.x, shieldAt.y, shieldAt.z);
  b.titanium.push(shield);
  // segmentované břišní pláty
  [0.86, 0.74, 0.63].forEach((y, i) => {
    const p = torsoSurface(y, 1);
    const g = plate(0.42 - i * 0.03, 0.085, 0.06, 0.025);
    g.rotateX(-0.35 - i * 0.12);
    g.translate(p.x, p.y, p.z - 0.01);
    b.titanium.push(g);
  });
  // hřbet: souvislý hřeben překrývajících se zakřivených plátů po páteři (šupinový sled shora dolů)
  const spinePts = (t0, t1) => [0, 0.5, 1].map((k) => spineCurve.getPointAt(t0 + (t1 - t0) * k));
  // jeden souvislý hřbetní hřeben (titan) s tmavými spárami – čistá „hero“ silueta zezadu
  b.titanium.push(armorBand(spinePts(0.95, 0.12), (t) => torsoRadius(0.95 - 0.83 * t) + 0.014,
    { a0: -Math.PI / 2 - 0.2, a1: -Math.PI / 2 + 0.2, thick: 0.024, depth: DEPTH, arcSeg: 6, segments: 18 }));
  for (const t of [0.8, 0.66, 0.52, 0.38, 0.24]) {
    b.joint.push(armorBand(spinePts(t + 0.012, t - 0.012), () => torsoRadius(t) + 0.02,
      { a0: -Math.PI / 2 - 0.21, a1: -Math.PI / 2 + 0.21, thick: 0.012, depth: DEPTH, arcSeg: 6, segments: 1 }));
  }
  // spáry pod štítem (střídmě)
  for (const s of [1, -1]) {
    b.glow.push(plateBetween(v3(s * 0.17, 0.99, shieldAt.z + 0.035), v3(s * 0.035, 0.88, shieldAt.z + 0.055), 0.022, 0.012, 0.006));
  }
  b.flush(chest, mats);

  // --- reaktor: objímka, vnitřní jádro, vnější prstenec ---
  const reactorAt = torsoSurface(1.13, 1).add(v3(0, 0, 0.045));
  const reactor = node("Reactor", chest, [reactorAt.x - chest.getWorldPosition(v3(0, 0, 0)).x, reactorAt.y - 1.1, reactorAt.z], [-0.22, 0, 0]);
  b = bucket();
  const housing = lathe([[0.085, -0.03], [0.13, -0.03], [0.148, -0.012], [0.148, 0.012], [0.132, 0.03], [0.108, 0.026], [0.1, 0.012]], 30);
  housing.rotateX(Math.PI / 2);
  b.titanium.push(housing);
  const recess = new THREE.CylinderGeometry(0.1, 0.1, 0.02, 30);
  recess.rotateX(Math.PI / 2);
  recess.translate(0, 0, -0.004);
  b.joint.push(recess);
  for (let k = 0; k < 6; k += 1) {
    const a = (k / 6) * Math.PI * 2 + Math.PI / 6;
    b.joint.push(sphere(0.013, [1, 1, 0.6], v3(Math.cos(a) * 0.14, Math.sin(a) * 0.14, 0.022), 6));
  }
  b.flush(reactor, mats, false);
  const ring = node("Reactor_Ring", reactor);
  attachLocal(ring, mats.glow, [new THREE.TorusGeometry(0.097, 0.011, 6, 32).translate(0, 0, 0.008)], "glow");
  const core = node("Reactor_Core", reactor, [0, 0, 0.01]);
  attachLocal(core, mats.glow, [sphere(0.05, [1, 1, 0.55], v3(0, 0, 0), 14)], "glow");

  // --- přední nohy: loket lehce dozadu, zápěstí dopředu (živější postoj než rovné sloupky) ---
  for (const side of [1, -1]) {
    const L = side > 0 ? "R" : "L";
    const arc = (a0, a1) => (side > 0 ? { a0, a1 } : { a0: -a1, a1: -a0 }); // úhly vztažené k vnější straně a předku
    const sideDir = v3(side, 0, 0);
    const sh = v3(side * 0.3, 1.27, 0.2);
    const arm = node(`Arm_${L}`, body, sh.clone().sub(v3(0, 0.55, -0.3)).toArray());
    b = bucket();
    const el = v3(side * 0.365, 0.88, 0.075); // MRK-199: loket víc vzadu – noha se lomí jako u zvířete
    const wr = v3(side * 0.34, 0.17 + DROP, 0.4);
    const upper = [sh, v3(side * 0.35, 1.07, 0.13), el];
    const fore = [el, v3(side * 0.355, 0.6, 0.2), wr];
    // MRK-199: paže jako sval (nahoře silná, k lokti štíhlá), předloktí plynule do zápěstí; klouby zapuštěné
    b.graphite.push(taperTube(upper, (t) => 0.115 - 0.045 * t + 0.018 * Math.sin(Math.PI * t), { radial: 11, segments: 7, depth: 1.2, side: sideDir }));
    b.graphite.push(taperTube(fore, (t) => 0.074 - 0.016 * t + 0.008 * Math.sin(Math.PI * t), { radial: 10, segments: 6, depth: 1.1, side: sideDir }));
    b.joint.push(sphere(0.06, [0.9, 1, 1.05], el.clone().add(v3(0, 0, -0.01)), 10));
    b.joint.push(sphere(0.05, [1, 0.9, 1.05], wr, 10));
    // loket: titanový chránič přes zadní stranu kloubu (místo holé koule)
    b.titanium.push(armorBand([el.clone().add(v3(0, 0.07, -0.01)), el.clone().add(v3(0, 0, -0.025)), el.clone().add(v3(0, -0.07, 0.01))],
      (t) => 0.072 - 0.006 * t, { ...arc(1.6, 4.4), thick: 0.016, side: sideDir, arcSeg: 7, segments: 4 }));
    // rameno: překrývající se lamely po horní části paže (jako pancíř, ne kovová koule)
    const pauldron = (dy, r, k) => armorBand([sh.clone().add(v3(-side * 0.01, 0.06 - dy, 0)), v3(side * 0.335, 1.2 - dy, 0.18), v3(side * 0.35, 1.1 - dy, 0.16)],
      (t) => r - 0.035 * t * t, { ...arc(-0.7 - 0.15 * k, 1.9 + 0.15 * k), thick: 0.018, side: sideDir, arcSeg: 7, segments: 4 });
    b.titanium.push(pauldron(0, 0.13, 0));
    b.graphite.push(pauldron(0.085, 0.128, 1));
    b.titanium.push(armorBand([v3(side * 0.358, 0.72, 0.146), v3(side * 0.355, 0.6, 0.2), v3(side * 0.349, 0.47, 0.284)],
      (t) => 0.093 - 0.012 * t, { ...arc(-0.5, 2.1), thick: 0.016, side: sideDir, arcSeg: 8, segments: 6 }));
    b.glow.push(plateBetween(v3(side * 0.43, 0.68, 0.172), v3(side * 0.425, 0.55, 0.243), 0.014, 0.012, 0.005));
    b.flush(arm, mats);
    // tlapa: zaoblená (dřív kvádr), titanový kryt prstů; MRK-200: vlastní uzel s kloubem v zápěstí, aby mohla zůstat
    // naplocho na zemi, i když je noha natočená (chůze, ležení)
    const paw = node(`Paw_${L}`, arm, wr.clone().sub(sh).toArray());
    b.graphite.push(PAW().translate(side * 0.34, 0.06 + DROP, 0.47));
    b.titanium.push(shell(1, [0.07, 0.035, 0.075], 0, Math.PI * 2, 0, Math.PI * 0.45, 8).translate(side * 0.34, 0.08 + DROP, 0.47));
    for (const dx of [-0.06, 0, 0.06]) {
      b.joint.push(cone(v3(side * 0.34 + dx, 0.05 + DROP, 0.59), v3(dx * 0.4, -0.25, 1), 0.11, 0.024, 8));
    }
    b.flush(paw, mats);
  }

  // --- krk (o ~20 % kratší než dřív) a hlava ---
  const neckBase = v3(0, 1.48, 0.13);
  const neck = node("Neck", body, neckBase.clone().sub(v3(0, 0.55, -0.3)).toArray());
  b = bucket();
  // krk vychází z trupu širší a do hlavy se zužuje; místo prstenců překrývající se hřbetní pláty a hrdelní lamely
  const NECK = [v3(0, 1.34, 0.06), v3(0, 1.58, 0.17), v3(0, 1.8, 0.33)];
  const neckR = (t) => 0.285 - 0.105 * t; // MRK-199: silnější krk (uzly Neck/Head beze změny)
  b.graphite.push(taperTube(NECK, neckR, { radial: 14, segments: 10, depth: 0.95 }));
  const neckCurve = new THREE.CatmullRomCurve3(NECK, false, "centripetal");
  const neckPts = (t0, t1) => [0, 0.5, 1].map((k) => neckCurve.getPointAt(t0 + (t1 - t0) * k));
  [[0.98, 0.66], [0.72, 0.4], [0.46, 0.14]].forEach(([t0, t1], i) => {
    b.titanium.push(armorBand(neckPts(t0, t1), (t) => neckR(t0 + (t1 - t0) * t) + 0.014 + 0.018 * t,
      { a0: Math.PI / 2 - 0.8 - i * 0.06, a1: Math.PI / 2 + 0.8 + i * 0.06, thick: 0.02, depth: 0.95, arcSeg: 10, segments: 5 }));
  });
  [0.2, 0.42, 0.64, 0.84].forEach((t, i) => {
    b.graphite.push(armorBand(neckPts(t + 0.13, t - 0.06), (k) => neckR(t) + 0.008 + 0.012 * k,
      { a0: -Math.PI / 2 - 0.7, a1: -Math.PI / 2 + 0.7, thick: 0.016, depth: 0.95, arcSeg: 6, segments: 3 }));
    if (i === 1 || i === 2) b.glow.push(plateBetween(neckCurve.getPointAt(t).add(v3(0, -0.02, neckR(t) * 0.95 + 0.02)), neckCurve.getPointAt(t + 0.1).add(v3(0, -0.02, neckR(t) * 0.95 + 0.02)), 0.02, 0.01, 0.004));
  });
  // MRK-199: límec u trupu opticky zkrátí krk – spodní třetina zmizí pod pancířem
  b.titanium.push(armorBand(neckPts(0, 0.3), (t) => neckR(0.3 * t) + 0.045 - 0.02 * t,
    { a0: -Math.PI, a1: Math.PI, thick: 0.03, depth: 0.98, arcSeg: 14, segments: 3 }));
  b.graphite.push(armorBand(neckPts(0.28, 0.33), () => neckR(0.3) + 0.012, { a0: -Math.PI, a1: Math.PI, thick: 0.012, depth: 0.97, arcSeg: 12, segments: 1 }));
  b.flush(neck, mats);

  const headAt = v3(0, 1.86, 0.36);
  const head = node("Head", neck, headAt.clone().sub(neckBase).toArray());
  head.scale.setScalar(1.15); // větší hlava = čitelný výraz i ve 120 px
  buildHead(head, mats);

  // --- křídla: složená podél těla, uchycená v titanových lopatkách na zádech ---
  b = bucket();
  for (const side of [1, -1]) {
    const at = v3(side * WING_ROOT[0], WING_ROOT[1], WING_ROOT[2]);
    const sc = plate(0.2, 0.26, 0.05, 0.02, 2);
    sc.rotateX(0.38);
    sc.rotateZ(side * 0.5);
    sc.rotateY(side * -0.35);
    sc.translate(side * 0.2, 1.33, -0.13);
    b.titanium.push(sc);
    b.joint.push(orient(new THREE.CylinderGeometry(0.06, 0.07, 0.12, 14), v3(side, 0.25, -0.2), at.clone().add(v3(-side * 0.05, -0.01, 0.0))));
    // MRK-199: závěs křídla – vidlice ze dvou titanových čelistí kolem čepu a píst ukotvený v lopatce
    for (const dz of [0.075, -0.075]) {
      const jawPlate = plate(0.1, 0.13, 0.022, 0.008);
      jawPlate.rotateY(side * 0.2);
      jawPlate.translate(at.x - side * 0.06, at.y - 0.02, at.z + dz);
      b.titanium.push(jawPlate);
    }
    b.joint.push(orient(new THREE.CylinderGeometry(0.022, 0.022, 0.2, 8), v3(side * 0.6, 0.8, -0.1), v3(side * 0.17, 1.28, -0.12)));
    b.titanium.push(orient(new THREE.CylinderGeometry(0.032, 0.032, 0.11, 10), v3(side * 0.6, 0.8, -0.1), v3(side * 0.13, 1.22, -0.11)));
  }
  b.flush(body, mats);
  for (const side of [1, -1]) buildWing(body, side, mats);

  // ================= Hips (stehna a zadní tlapy – stojí na zemi) =================
  // MRK-200: každá zadní noha je vlastní uzel Leg_L/R s kloubem v kyčli (chůze); Hips zůstává jako dřív
  const hips = node("Hips", root);
  for (const side of [1, -1]) {
    const sideDir = v3(side, 0, 0);
    const leg = node(`Leg_${side > 0 ? "R" : "L"}`, hips, [side * HIP[0], HIP[1], HIP[2]]);
    b = bucket();
    // tři logické segmenty: stehno (kloub v pánvi) → bérec → chodidlo; stehno je zploštělé a kryté tvarovaným plátem
    const hip = v3(side * HIP[0], HIP[1], HIP[2]);
    const knee = v3(side * 0.37, 0.36, 0.06);
    const heel = v3(side * 0.41, 0.1, -0.15);
    const thigh = [hip, v3(side * 0.33, 0.5, -0.1), knee];
    const thighR = (t) => (t < 0.2 ? 0.13 + 0.35 * t : 0.2 - 0.1 * (t - 0.2) / 0.8);
    b.graphite.push(taperTube(thigh, thighR, { radial: 14, segments: 10, width: 0.72, depth: 1.05, side: sideDir }));
    b.titanium.push(armorBand([hip.clone().add(v3(side * 0.04, 0.0, 0.03)), v3(side * 0.34, 0.52, -0.1), knee.clone().add(v3(0, 0.02, -0.02))],
      (t) => thighR(0.12 + 0.88 * t) + 0.01, { a0: -0.95, a1: 0.95, thick: 0.02, width: 0.74, depth: 1.07, side: sideDir, arcSeg: 10, segments: 8 }));
    b.joint.push(sphere(0.07, [1, 1, 1], knee, 10));
    b.graphite.push(taperTube([knee, v3(side * 0.4, 0.22, -0.06), heel], (t) => 0.085 - 0.02 * t, { radial: 10, segments: 6, side: sideDir }));
    b.titanium.push(armorBand([knee.clone().add(v3(0, -0.03, 0.02)), v3(side * 0.405, 0.2, -0.05)], () => 0.095,
      { a0: -0.4, a1: 1.6, thick: 0.016, side: sideDir, arcSeg: 6, segments: 3 }));
    const foot = PAW().scale(1.05, 1.1, 1.8);
    foot.translate(side * 0.42, 0.054, 0.05);
    b.graphite.push(foot);
    for (const dx of [-0.055, 0, 0.055]) {
      b.joint.push(cone(v3(side * 0.42 + dx, 0.04, 0.22), v3(dx * 0.4, -0.25, 1), 0.1, 0.022, 8));
    }
    b.flush(leg, mats);
  }

  // trup níž (kompaktnější sed, kratší přední nohy) – tlapy výše počítají s DROP, takže stojí na zemi
  body.position.y -= DROP;

  // ================= ocas: 10 článků, stočený kolem tlap =================
  buildTail(root, mats);

  root.updateMatrixWorld(true);
  return { root, mats };
}

// ---------- hlava: kratší čenich, výrazná čelist, oči pod obočím, aerodynamické rohy ----------
function buildHead(head, mats) {
  const b = bucket();
  b.graphite.push(sphere(0.25, [1.0, 0.8, 1.0], v3(0, 0.05, -0.01), 20)); // lebka
  const SNOUT = [v3(0, 0.02, 0.08), v3(0, -0.0, 0.26), v3(0, -0.03, 0.38), v3(0, -0.045, 0.43)];
  const snoutR = (t) => 0.18 - 0.125 * t ** 1.7; // MRK-199: čenich se k nosu zužuje do špičky (dřív plochý ovál)
  b.graphite.push(taperTube(SNOUT, snoutR, { radial: 18, segments: 10, width: 1.08, depth: 0.7 })); // čenich
  // MRK-199: čenich už není hladký černý ovál – titanové líce po stranách horní čelisti, nozdry na špičce
  const snoutCurve = new THREE.CatmullRomCurve3(SNOUT, false, "centripetal");
  const snoutPts = [0.2, 0.55, 0.88].map((t) => snoutCurve.getPointAt(t));
  const cheek = armorBand(snoutPts, (t) => snoutR(0.2 + 0.68 * t) + 0.01,
    { a0: -0.6, a1: 0.5, thick: 0.016, width: 1.08, depth: 0.7, arcSeg: 6, segments: 6 });
  b.titanium.push(cheek, mirrorX(cheek.clone()));
  for (const side of [1, -1]) {
    const nostril = shapedPlate(smoothOutline([[-0.012, 0], [0, 0.007], [0.016, 0.003], [0.012, -0.005], [-0.004, -0.006]], 12), 0.008, 0.002);
    nostril.rotateX(-0.9);
    nostril.rotateY(side * 0.5);
    nostril.translate(side * 0.035, 0.0, 0.405);
    b.joint.push(side < 0 ? mirrorX(nostril) : nostril);
  }
  // helma: titanová skořepina přes temeno + hřbet čenichu (souvislý pancíř místo plochých dílů)
  b.titanium.push(shell(0.258, [1.0, 0.82, 1.02], 0, Math.PI * 2, 0, 0.95, 20).rotateX(0.12).translate(0, 0.055, -0.015));
  b.titanium.push(taperTube([v3(0, 0.19, 0.1), v3(0, 0.135, 0.25), v3(0, 0.07, 0.385)], (t) => 0.07 - 0.03 * t, { radial: 14, segments: 8, width: 1.25, depth: 0.45 }));
  // obočí: lišta vyrůstá z okraje helmy a sleduje její zakřivení (MRK-199: dřív samostatná krabička)
  const onHelmet = (r, theta, phi) => v3(-r * Math.cos(phi) * Math.sin(theta), r * Math.cos(theta), r * Math.sin(phi) * Math.sin(theta))
    .multiply(v3(1.0, 0.82, 1.02)).applyEuler(new THREE.Euler(0.12, 0, 0)).add(v3(0, 0.055, -0.015));
  for (const side of [1, -1]) {
    const eyePhi = side > 0 ? 2.155 : Math.PI - 2.155; // směr oka od středu helmy
    const inward = -side; // k nosu = menší / větší φ
    const brow = [-0.42, -0.1, 0.22, 0.5].map((d, k) => onHelmet(0.262, 1.17 - 0.05 * k, eyePhi + inward * d));
    b.titanium.push(taperTube(brow, (t) => 0.03 - 0.016 * t, { radial: 8, segments: 7, width: 1.0, depth: 0.55, side: v3(0, 1, 0) }));
    // tmavá oční jamka – kontrast pro oči i v malé velikosti
    const sock = shapedPlate(smoothOutline([[-0.07, 0], [-0.03, 0.032], [0.04, 0.028], [0.072, 0.0], [0.03, -0.026], [-0.04, -0.028]], 24), 0.01, 0.004);
    sock.rotateZ(side * 0.18);
    sock.rotateY(side * 0.62);
    sock.translate(side * 0.142, 0.083, 0.192);
    b.joint.push(sock);
  }
  // rohy: hladce dozadu, aerodynamické
  for (const side of [1, -1]) {
    b.titanium.push(taperTube([v3(side * 0.1, 0.16, -0.04), v3(side * 0.13, 0.22, -0.2), v3(side * 0.17, 0.25, -0.38), v3(side * 0.19, 0.23, -0.55)],
      (t) => 0.05 * (1 - t) ** 0.85 + 0.004, { radial: 9, segments: 11, width: 0.75 }));
    b.titanium.push(taperTube([v3(side * 0.2, 0.05, -0.06), v3(side * 0.26, 0.06, -0.2), v3(side * 0.3, 0.03, -0.33)],
      (t) => 0.032 * (1 - t) ** 0.85 + 0.003, { radial: 8, segments: 7, width: 0.75 }));
  }
  b.flush(head, mats, false);

  // čelist (samostatně ovladatelná)
  const jaw = node("Jaw", head, [0, -0.085, 0.06]);
  const j = bucket();
  // MRK-199: čelist sahá až pod špičku čenichu a v klidu na něj dosedá (zavřená tlama, žádná mezera)
  const JAW = [v3(0, 0.004, -0.02), v3(0, -0.012, 0.16), v3(0, -0.014, 0.33)];
  const jawR = (t) => 0.135 - 0.085 * t;
  j.graphite.push(taperTube(JAW, jawR, { radial: 16, segments: 10, width: 1.0, depth: 0.5 }));
  // čelist kryjí tvarované pláty po stranách a pod bradou místo plochých destiček
  const jawSide = armorBand(JAW, (t) => jawR(t) + 0.01, { a0: -1.05, a1: 0.25, thick: 0.016, width: 1.0, depth: 0.5, arcSeg: 6, segments: 7 });
  j.titanium.push(jawSide, mirrorX(jawSide.clone()));
  j.graphite.push(armorBand(JAW.slice(1).concat([v3(0, -0.016, 0.35)]), (t) => jawR(0.5 + 0.5 * t) + 0.018,
    { a0: -Math.PI / 2 - 0.45, a1: -Math.PI / 2 + 0.45, thick: 0.014, width: 1.0, depth: 0.5, arcSeg: 5, segments: 4 }));
  j.flush(jaw, mats, false);

  // oči: uzel Eye_L/R (mrkání = scale Y), uvnitř výrazy jako samostatné uzly (animace je přepíná scale 0/1)
  const almond = smoothOutline([[-0.055, 0], [-0.022, 0.021], [0.03, 0.019], [0.056, 0.0], [0.022, -0.015], [-0.03, -0.017]], 24);
  const arc = [];
  for (let k = 0; k <= 10; k += 1) arc.push([Math.cos(Math.PI * (k / 10)) * 0.05, Math.sin(Math.PI * (k / 10)) * 0.03 - 0.008]);
  for (let k = 10; k >= 0; k -= 1) arc.push([Math.cos(Math.PI * (k / 10)) * 0.034, Math.sin(Math.PI * (k / 10)) * 0.014 - 0.008]);
  // MRK-199: další výrazy (jen přidané uzly – kostra a animace beze změny): soustředěný (přemýšlí), vykulený
  // (pozor), zamračený (chyba); x roste ven od nosu, pravé oko se zrcadlí
  const focus = smoothOutline([[-0.052, -0.002], [-0.02, 0.009], [0.03, 0.01], [0.054, 0.002], [0.022, -0.008], [-0.03, -0.009]], 24);
  const wide = smoothOutline([[-0.05, 0.002], [-0.028, 0.031], [0.022, 0.034], [0.054, 0.008], [0.03, -0.024], [-0.026, -0.026]], 24);
  const stern = smoothOutline([[-0.05, -0.008], [-0.02, 0.002], [0.03, 0.02], [0.057, 0.006], [0.024, -0.015], [-0.03, -0.018]], 24);
  // zornice: tmavá svislá štěrbina před svítícím okem, posouvá se za kurzorem (mascot3d.js)
  const slit = smoothOutline([[0, 0.022], [0.0075, 0.004], [0.006, -0.012], [0, -0.022], [-0.006, -0.012], [-0.0075, 0.004]], 18);
  for (const side of [1, -1]) {
    const L = side > 0 ? "R" : "L";
    const eye = node(`Eye_${L}`, head, [side * 0.142, 0.083, 0.2], [0, side * 0.62, side * 0.18]);
    const variants = {
      Open: [shapedPlate(almond, 0.01, 0.004)],
      Happy: [shapedPlate(arc, 0.01, 0.003)],
      Closed: [plate(0.1, 0.01, 0.01, 0.004).translate(0, -0.008, 0)],
      Focus: [shapedPlate(focus, 0.01, 0.003)],
      Wide: [shapedPlate(wide, 0.01, 0.004)],
      Stern: [shapedPlate(stern, 0.01, 0.004)],
    };
    for (const [name, geos] of Object.entries(variants)) {
      const v = node(`Eye_${L}_${name}`, eye, [0, 0, 0.004]);
      attachLocal(v, mats.glow, geos.map((g) => (side < 0 ? mirrorX(g) : g)), "glow");
      if (name !== "Open") v.scale.setScalar(0.0001); // výchozí: otevřené oči
    }
    const pupil = node(`Eye_${L}_Pupil`, eye, [side * 0.006, 0.001, 0.016]);
    attachLocal(pupil, mats.joint, [shapedPlate(slit, 0.004, 0.0015)], "joint");
  }
}

// ---------- křídlo: kosti, segmentovaná membrána, kloub ruky; klidová póza = složené podél těla ----------
// křídlo = rovina XY v kanonické poloze; póza = natočení dozadu (yaw), zvednutí paže v rovině křídla (lift),
// odklon spodní hrany od těla (roll); ruka se sklápí v rovině křídla (hand).
export const WING_ROOT = [0.3, 1.43, -0.08];
export const WING_POSES = {
  folded: { yaw: Math.PI / 2 - 0.1, lift: -0.36, roll: 0.17, hand: -0.8 },
  half: { yaw: 0.95, lift: 0.42, roll: 0.3, hand: -0.15 },
  spread: { yaw: 0.45, lift: 0.5, roll: 0.25, hand: 0.1 },
};
const Z = v3(0, 0, 1);
const Y = v3(0, 1, 0);
export function wingQuat(side, { yaw, lift, roll }) {
  const q = new THREE.Quaternion().setFromAxisAngle(Z, side * roll);
  q.multiply(new THREE.Quaternion().setFromAxisAngle(Y, side * yaw));
  q.multiply(new THREE.Quaternion().setFromAxisAngle(Z, side * lift));
  return q;
}
export const handQuat = (side, { hand }) => new THREE.Quaternion().setFromAxisAngle(Z, side * hand);

function buildWing(body, side, mats) {
  const L = side > 0 ? "R" : "L";
  const [px, py, pz] = WING_ROOT;
  const wing = node(`Wing_${L}`, body, [side * px, py - 0.55, pz + 0.3]);
  wing.quaternion.copy(wingQuat(side, WING_POSES.folded));
  // kanonická poloha: x = ven, y = nahoru, rovina XY
  const S = v3(0, 0, 0);
  const E = v3(0.36, 0.3, 0);
  const W = v3(0.7, 0.46, 0);
  const B = v3(0.1, -0.32, 0);
  const M = v3(0.45, -0.1, 0);
  const F = [v3(0.55, -0.12, 0), v3(0.46, -0.48, 0), v3(0.12, -0.68, 0)]; // prsty relativně k zápěstí
  const V = [v3(0.36, -0.12, 0), v3(0.2, -0.42, 0)]; // „údolí“ membrány mezi prsty
  const panel = (pts, inset = 0.022) => {
    const c = pts.reduce((a, p) => a.add(p.clone()), v3(0, 0, 0)).multiplyScalar(1 / pts.length);
    const out = pts.map((p) => p.clone().lerp(c, inset / p.distanceTo(c)));
    return shapedPlate(out.map((p) => [p.x, p.y]), 0.012, 0.005);
  };
  const m = (g) => (side < 0 ? mirrorX(g) : g);
  const tube = (pts, r0, r1, radial = 10) => taperTube(pts, (t) => r0 + (r1 - r0) * t, { radial, segments: 8, side: v3(0, 0, 1) });

  const b = bucket();
  // nosná konstrukce: kloub v zádech, zploštělá „čepel“ paže (široká v rovině křídla), titanová náběžná hrana
  const blade = (pts, r0, r1) => taperTube(pts, (t) => r0 + (r1 - r0) * t, { radial: 10, segments: 8, side: v3(0, 0, 1), width: 0.55, depth: 1.35 });
  b.joint.push(m(new THREE.CylinderGeometry(0.075, 0.075, 0.09, 16).rotateX(Math.PI / 2)));
  b.titanium.push(m(new THREE.CylinderGeometry(0.052, 0.052, 0.1, 16).rotateX(Math.PI / 2)));
  b.graphite.push(m(blade([S, v3(0.18, 0.17, 0.0), E], 0.062, 0.045)));
  b.titanium.push(m(armorBand([S.clone().add(v3(0.04, 0.03, 0)), v3(0.18, 0.18, 0), E], (t) => 0.066 - 0.016 * t,
    { a0: Math.PI / 2 - 0.9, a1: Math.PI / 2 + 0.9, thick: 0.014, side: v3(0, 0, 1), width: 0.6, depth: 1.38, arcSeg: 6, segments: 6 })));
  b.graphite.push(m(blade([E, v3(0.53, 0.4, 0.0), W], 0.045, 0.034)));
  b.titanium.push(m(armorBand([E, v3(0.53, 0.4, 0), W], (t) => 0.048 - 0.012 * t,
    { a0: Math.PI / 2 - 0.9, a1: Math.PI / 2 + 0.9, thick: 0.012, side: v3(0, 0, 1), width: 0.6, depth: 1.38, arcSeg: 6, segments: 6 })));
  b.joint.push(m(sphere(0.05, [1, 1, 0.8], E, 12)));
  b.graphite.push(m(panel([S, E, M, B])));
  b.graphite.push(m(panel([E, W, W.clone().addScaledVector(F[2], 0.45), M])));
  b.glow.push(m(tube([E.clone().add(v3(0.01, -0.045, 0.03)), W.clone().add(v3(-0.02, -0.04, 0.03))], 0.008, 0.008, 6)));
  b.flush(wing, mats, false);

  const hand = node(`Wing_${L}_Hand`, wing, [side * W.x, W.y, 0]);
  hand.quaternion.copy(handQuat(side, WING_POSES.folded));
  const h = bucket();
  // ruka leží o kousek vně membrány paže – složené křídlo se nepřekrývá (žádné probliknutí ploch)
  const out = (g) => g.translate(0, 0, 0.018);
  const O = v3(0, 0, 0);
  h.joint.push(m(sphere(0.04, [1, 1, 1], O, 12)));
  h.titanium.push(m(new THREE.ConeGeometry(0.03, 0.12, 10).translate(0, 0.06, 0).rotateZ(0.3).translate(0, 0.03, 0))); // dráp na zápěstí
  for (const f of F) h.titanium.push(m(out(tube([O, f.clone().multiplyScalar(0.5).add(v3(0, 0, 0.01)), f], 0.026, 0.007, 8))));
  h.graphite.push(m(out(panel([O, F[0], V[0]]))));
  h.graphite.push(m(out(panel([O, V[0], F[1], V[1]]))));
  h.graphite.push(m(out(panel([O, V[1], F[2]]))));
  h.flush(hand, mats, false);
}

// ---------- ocas: řetěz článků (každý uzel = kloub), na konci plochá čepel ----------
export const TAIL = {
  start: [0, 0.4, -0.58],
  len: [0.28, 0.27, 0.26, 0.24, 0.22, 0.2, 0.18, 0.16, 0.14, 0.12],
  rad: [0.16, 0.15, 0.137, 0.124, 0.11, 0.097, 0.084, 0.072, 0.061, 0.05],
  // klidová póza: dolů k zemi a stočit doprava kolem tlap
  rest: [[-0.55, 0, 0], [0.25, 0.22, 0], [0.12, 0.34, 0], [0.06, 0.38, 0], [0.04, 0.4, 0], [0.02, 0.42, 0], [0, 0.42, 0], [0, 0.4, 0], [0, 0.38, 0], [0, 0.34, 0]],
};
function buildTail(root, mats) {
  let parent = root;
  for (let i = 0; i < TAIL.len.length; i += 1) {
    const name = `Tail_${String(i + 1).padStart(2, "0")}`;
    const pos = i === 0 ? TAIL.start : [0, 0, -TAIL.len[i - 1]];
    const n = node(name, parent, pos, TAIL.rest[i]);
    const r = TAIL.rad[i];
    const l = TAIL.len[i];
    const b = bucket();
    // článek: soudek se zkosenými konci, osa −Z
    const rn = TAIL.rad[i + 1] ?? r * 0.8;
    const seg = lathe([[r * 0.9, -l * 0.06], [r, l * 0.12], [r * 0.99, l * 0.55], [(r + rn) / 2 * 1.02, l * 0.92], [rn * 0.9, l * 1.04]], 18);
    seg.rotateX(-Math.PI / 2);
    b.graphite.push(seg);
    b.joint.push(new THREE.TorusGeometry(rn * 0.96, r * 0.05, 6, 18).translate(0, 0, -l * 0.97));
    // hřbetní plát
    // hřbetní plát navazuje na hřeben trupu: zakřivený, přesahuje do dalšího článku
    b.titanium.push(armorBand([v3(0, 0, l * 0.02), v3(0, 0, -l * 0.5), v3(0, 0, -l * 1.0)], (t) => r * (1.04 + 0.06 * t) + 0.004,
      { a0: -Math.PI / 2 - 0.55, a1: -Math.PI / 2 + 0.55, thick: 0.016, arcSeg: 6, segments: 4 }));
    if (i === 3 || i === 6) {
      for (const s of [1, -1]) b.glow.push(plate(0.012, 0.018, l * 0.5, 0.004).translate(s * r * 1.0, r * 0.15, -l * 0.5));
    }
    if (i === TAIL.len.length - 1) {
      const blade = shapedPlate(smoothOutline([[0, 0], [0.09, 0.08], [0.06, 0.24], [0, 0.36], [-0.06, 0.24], [-0.09, 0.08]], 18), 0.03, 0.01);
      blade.rotateX(-Math.PI / 2);
      blade.translate(0, 0, -l * 0.9);
      b.titanium.push(blade);
    }
    b.flush(n, mats, false);
    parent = n;
  }
}

/** Kostra z MRK-178 – na ní stojí všechny klipy; MRK-199 ji nesmí změnit (otisk v testu). */
export const BASE_RIG_NODES = [
  "Body", "Chest", "Reactor", "Reactor_Core", "Reactor_Ring", "Neck", "Head", "Jaw", "Eye_L", "Eye_R",
  "Eye_L_Open", "Eye_L_Happy", "Eye_L_Closed", "Eye_R_Open", "Eye_R_Happy", "Eye_R_Closed",
  "Wing_L", "Wing_R", "Wing_L_Hand", "Wing_R_Hand", "Arm_L", "Arm_R", "Hips",
  ...TAIL.len.map((_, i) => `Tail_${String(i + 1).padStart(2, "0")}`),
];

/** MRK-199: přidané výrazy očí a zornice (jen přepínání / posun v mascot3d.js, klipy na ně nesahají). */
export const EXPRESSION_NODES = ["L", "R"].flatMap((s) => ["Focus", "Wide", "Stern", "Pupil"].map((n) => `Eye_${s}_${n}`));

/** MRK-200: zadní nohy s kloubem v kyčli (jen přidané uzly pod Hips). */
export const LEG_NODES = ["Leg_L", "Leg_R"];
/** MRK-200: přední tlapy s kloubem v zápěstí (pod Arm_L/R). */
export const PAW_NODES = ["Paw_L", "Paw_R"];

/** Všechny uzly, které animace a postavička smí ovládat (kontrolováno v testu). */
export const RIG_NODES = [...BASE_RIG_NODES, ...EXPRESSION_NODES, ...LEG_NODES, ...PAW_NODES];

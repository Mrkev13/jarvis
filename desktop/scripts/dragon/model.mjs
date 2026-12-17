// MRK-178: model Jarvise – malý kybernetický drak. Sedí, dívá se dopředu (+Z), země je y = 0.
// Rig = pojmenované uzly (bez kostí/skinningu): Body, Chest, Reactor(_Core/_Ring), Neck, Head, Jaw, Eye_L/R
// (+ výrazy _Open/_Happy/_Closed), Wing_L/R(_Hand), Arm_L/R, Hips, Tail_01…Tail_10. Animace hýbou jen těmito uzly.
import * as THREE from "three";
import {
  v3, taperTube, plate, plateBetween, shapedPlate, smoothOutline, lathe, shell, orient, mirrorX, merge,
} from "./geometry.mjs";

export const COLORS = { graphite: 0x20262e, titanium: 0x46515d, joint: 0x101419, glow: 0x00d9ff };

export function materials() {
  return {
    graphite: new THREE.MeshStandardMaterial({ name: "Armor_Graphite", color: COLORS.graphite, metalness: 0.35, roughness: 0.72 }),
    titanium: new THREE.MeshStandardMaterial({ name: "Armor_Titanium", color: COLORS.titanium, metalness: 0.8, roughness: 0.42, side: THREE.DoubleSide }),
    joint: new THREE.MeshStandardMaterial({ name: "Joint_Black", color: COLORS.joint, metalness: 0.45, roughness: 0.72 }),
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
  b.graphite.push(taperTube(SPINE, torsoRadius, { radial: 18, segments: 20, width: 1.0, depth: DEPTH }));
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
  // hřbetní pláty
  [1.36, 1.2, 1.03, 0.86].forEach((y, i) => {
    const p = torsoSurface(y, -1);
    const g = plate(0.2 - i * 0.015, 0.11, 0.07, 0.03);
    g.rotateX(0.35 + i * 0.1);
    g.translate(p.x, p.y, p.z + 0.01);
    b.titanium.push(g);
  });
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

  // --- přední nohy ---
  for (const side of [1, -1]) {
    const L = side > 0 ? "R" : "L";
    const sh = v3(side * 0.3, 1.27, 0.2);
    const arm = node(`Arm_${L}`, body, sh.clone().sub(v3(0, 0.55, -0.3)).toArray());
    b = bucket();
    const el = v3(side * 0.35, 0.74, 0.32);
    const wr = v3(side * 0.33, 0.16, 0.41);
    b.graphite.push(taperTube([sh, v3(side * 0.345, 1.0, 0.3), el], (t) => 0.115 - 0.03 * t, { radial: 11, segments: 8 }));
    b.graphite.push(taperTube([el, v3(side * 0.345, 0.44, 0.36), wr], (t) => 0.082 - 0.02 * t, { radial: 11, segments: 8 }));
    b.joint.push(sphere(0.075, [1, 1, 1], el, 10));
    b.joint.push(sphere(0.058, [1, 1, 1], wr, 10));
    b.titanium.push(mirrorIf(shell(0.16, [1.05, 1.0, 1.15], Math.PI / 2 + 0.35, Math.PI - 0.7, 0.15, Math.PI * 0.6, 16).translate(0.33, 1.28, 0.22), side));
    b.titanium.push(plateBetween(v3(side * 0.365, 0.64, 0.385), v3(side * 0.352, 0.3, 0.428), 0.13, 0.085, 0.03));
    b.glow.push(plateBetween(v3(side * 0.367, 0.6, 0.434), v3(side * 0.355, 0.34, 0.47), 0.018, 0.012, 0.005));
    const paw = plate(0.16, 0.08, 0.22, 0.03);
    paw.translate(side * 0.33, 0.055, 0.5);
    b.graphite.push(paw);
    for (const dx of [-0.06, 0, 0.06]) {
      b.joint.push(cone(v3(side * 0.33 + dx, 0.05, 0.6), v3(dx * 0.4, -0.25, 1), 0.11, 0.024, 8));
    }
    b.flush(arm, mats);
  }

  // --- krk (o ~20 % kratší než dřív) a hlava ---
  const neckBase = v3(0, 1.48, 0.13);
  const neck = node("Neck", body, neckBase.clone().sub(v3(0, 0.55, -0.3)).toArray());
  b = bucket();
  const NECK = [v3(0, 1.42, 0.1), v3(0, 1.6, 0.18), v3(0, 1.76, 0.3)];
  b.graphite.push(taperTube(NECK, (t) => 0.22 - 0.05 * t, { radial: 18, segments: 12, depth: 0.95 }));
  const neckCurve = new THREE.CatmullRomCurve3(NECK);
  for (const t of [0.42, 0.78]) {
    b.joint.push(torusAlong(0.205 - 0.05 * t, 0.018, neckCurve.getPointAt(t), neckCurve.getTangentAt(t)));
  }
  for (const t of [0.25, 0.62]) {
    const c = neckCurve.getPointAt(t);
    const g = plate(0.13, 0.09, 0.06, 0.025);
    g.rotateX(0.5);
    g.translate(0, c.y + 0.02, c.z - 0.19 + 0.04 * t);
    b.titanium.push(g);
  }
  b.glow.push(plateBetween(v3(0, 1.55, 0.355), v3(0, 1.7, 0.44), 0.022, 0.012, 0.005));
  b.flush(neck, mats);

  const headAt = v3(0, 1.86, 0.36);
  const head = node("Head", neck, headAt.clone().sub(neckBase).toArray());
  head.scale.setScalar(1.15); // větší hlava = čitelný výraz i ve 120 px
  buildHead(head, mats);

  // --- křídla: složená podél těla ---
  for (const side of [1, -1]) buildWing(body, side, mats);

  // ================= Hips (stehna a zadní tlapy – stojí na zemi) =================
  const hips = node("Hips", root);
  b = bucket();
  for (const side of [1, -1]) {
    const th = v3(side * 0.335, 0.39, -0.19);
    b.graphite.push(sphere(1, [0.17, 0.235, 0.31], th, 15)); // stehno
    b.titanium.push(mirrorIf(shell(1, [0.18, 0.248, 0.325], Math.PI / 2 + 0.2, Math.PI - 0.4, 0.2, Math.PI * 0.62, 15).translate(0.35, 0.405, -0.19), side));
    b.graphite.push(taperTube([v3(side * 0.4, 0.26, 0.0), v3(side * 0.42, 0.12, 0.08)], () => 0.085, { radial: 12, segments: 4 }));
    const foot = plate(0.2, 0.09, 0.32, 0.035);
    foot.translate(side * 0.43, 0.05, 0.16);
    b.graphite.push(foot);
    for (const dx of [-0.065, 0, 0.065]) {
      b.joint.push(cone(v3(side * 0.43 + dx, 0.045, 0.31), v3(dx * 0.4, -0.25, 1), 0.1, 0.022, 8));
    }
  }
  b.flush(hips, mats);

  // ================= ocas: 10 článků, stočený kolem tlap =================
  buildTail(root, mats);

  root.updateMatrixWorld(true);
  return { root, mats };
}

// ---------- hlava: kratší čenich, výrazná čelist, oči pod obočím, aerodynamické rohy ----------
function buildHead(head, mats) {
  const b = bucket();
  b.graphite.push(sphere(0.25, [1.0, 0.8, 1.0], v3(0, 0.05, -0.01), 20)); // lebka
  b.graphite.push(taperTube([v3(0, 0.02, 0.08), v3(0, -0.0, 0.26), v3(0, -0.03, 0.38)], (t) => 0.18 - 0.07 * t, { radial: 18, segments: 10, width: 1.08, depth: 0.7 })); // čenich
  // helma: titanová skořepina přes temeno + hřbet čenichu (souvislý pancíř místo plochých dílů)
  b.titanium.push(shell(0.258, [1.0, 0.82, 1.02], 0, Math.PI * 2, 0, 0.95, 20).rotateX(0.12).translate(0, 0.055, -0.015));
  b.titanium.push(taperTube([v3(0, 0.19, 0.1), v3(0, 0.135, 0.25), v3(0, 0.07, 0.385)], (t) => 0.07 - 0.03 * t, { radial: 14, segments: 8, width: 1.25, depth: 0.45 }));
  // obočí: šikmé ochranné lišty nad očima (vnější konec výš)
  for (const side of [1, -1]) {
    const g = plate(0.17, 0.045, 0.12, 0.018);
    g.rotateY(side * 0.45);
    g.rotateZ(side * 0.32);
    g.translate(side * 0.135, 0.145, 0.15);
    b.titanium.push(g);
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
  j.graphite.push(taperTube([v3(0, 0, -0.02), v3(0, -0.025, 0.15), v3(0, -0.035, 0.28)], (t) => 0.135 - 0.06 * t, { radial: 16, segments: 10, width: 1.0, depth: 0.5 }));
  for (const side of [1, -1]) {
    const g = plate(0.05, 0.1, 0.19, 0.02);
    g.rotateY(side * 0.28);
    g.translate(side * 0.15, 0.02, 0.04);
    j.titanium.push(g);
  }
  j.flush(jaw, mats, false);

  // oči: uzel Eye_L/R (mrkání = scale Y), uvnitř výrazy jako samostatné uzly (animace je přepíná scale 0/1)
  const almond = smoothOutline([[-0.055, 0], [-0.022, 0.021], [0.03, 0.019], [0.056, 0.0], [0.022, -0.015], [-0.03, -0.017]], 24);
  const arc = [];
  for (let k = 0; k <= 10; k += 1) arc.push([Math.cos(Math.PI * (k / 10)) * 0.05, Math.sin(Math.PI * (k / 10)) * 0.03 - 0.008]);
  for (let k = 10; k >= 0; k -= 1) arc.push([Math.cos(Math.PI * (k / 10)) * 0.034, Math.sin(Math.PI * (k / 10)) * 0.014 - 0.008]);
  for (const side of [1, -1]) {
    const L = side > 0 ? "R" : "L";
    const eye = node(`Eye_${L}`, head, [side * 0.142, 0.083, 0.2], [0, side * 0.62, side * 0.18]);
    const variants = {
      Open: [shapedPlate(almond, 0.01, 0.004)],
      Happy: [shapedPlate(arc, 0.01, 0.003)],
      Closed: [plate(0.1, 0.01, 0.01, 0.004).translate(0, -0.008, 0)],
    };
    for (const [name, geos] of Object.entries(variants)) {
      const v = node(`Eye_${L}_${name}`, eye, [0, 0, 0.004]);
      attachLocal(v, mats.glow, geos.map((g) => (side < 0 ? mirrorX(g) : g)), "glow");
      if (name !== "Open") v.scale.setScalar(0.0001); // výchozí: otevřené oči
    }
  }
}

// ---------- křídlo: kosti, segmentovaná membrána, kloub ruky; klidová póza = složené podél těla ----------
// křídlo = rovina XY v kanonické poloze; póza = natočení dozadu (yaw), zvednutí paže v rovině křídla (lift),
// odklon spodní hrany od těla (roll); ruka se sklápí v rovině křídla (hand).
export const WING_ROOT = [0.3, 1.43, -0.08];
export const WING_POSES = {
  folded: { yaw: Math.PI / 2 - 0.15, lift: -0.42, roll: 0.2, hand: -0.6 },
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
  b.titanium.push(m(tube([S, v3(0.18, 0.18, 0.01), E], 0.05, 0.04)));
  b.titanium.push(m(tube([E, v3(0.53, 0.4, 0.01), W], 0.04, 0.032)));
  b.joint.push(m(sphere(0.045, [1, 1, 1], E, 12)));
  b.graphite.push(m(panel([S, E, M, B])));
  b.graphite.push(m(panel([E, W, W.clone().add(F[2]), M])));
  b.glow.push(m(tube([E.clone().add(v3(0.01, -0.045, 0.03)), W.clone().add(v3(-0.02, -0.04, 0.03))], 0.008, 0.008, 6)));
  b.flush(wing, mats, false);

  const hand = node(`Wing_${L}_Hand`, wing, [side * W.x, W.y, 0]);
  hand.quaternion.copy(handQuat(side, WING_POSES.folded));
  const h = bucket();
  const O = v3(0, 0, 0);
  h.joint.push(m(sphere(0.04, [1, 1, 1], O, 12)));
  h.titanium.push(m(new THREE.ConeGeometry(0.03, 0.12, 10).translate(0, 0.06, 0).rotateZ(0.3).translate(0, 0.03, 0))); // dráp na zápěstí
  for (const f of F) h.titanium.push(m(tube([O, f.clone().multiplyScalar(0.5).add(v3(0, 0, 0.01)), f], 0.026, 0.007, 8)));
  h.graphite.push(m(panel([O, F[0], V[0]])));
  h.graphite.push(m(panel([O, V[0], F[1], V[1]])));
  h.graphite.push(m(panel([O, V[1], F[2]])));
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
    const fin = plate(r * 0.62, r * 0.3, l * 0.7, r * 0.1);
    fin.translate(0, r * 0.93, -l * 0.5);
    b.titanium.push(fin);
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

/** Všechny uzly, které animace smí ovládat (kontrolováno v testu). */
export const RIG_NODES = [
  "Body", "Chest", "Reactor", "Reactor_Core", "Reactor_Ring", "Neck", "Head", "Jaw", "Eye_L", "Eye_R",
  "Eye_L_Open", "Eye_L_Happy", "Eye_L_Closed", "Eye_R_Open", "Eye_R_Happy", "Eye_R_Closed",
  "Wing_L", "Wing_R", "Wing_L_Hand", "Wing_R_Hand", "Arm_L", "Arm_R", "Hips",
  ...TAIL.len.map((_, i) => `Tail_${String(i + 1).padStart(2, "0")}`),
];

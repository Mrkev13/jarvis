// MRK-178: pojmenované animační klipy draka (exportují se do GLB spolu s modelem).
// Každý stav = vlastní postoj (řeč těla) + klidný pohyb ve smyčce. Klipy hýbou jen uzly rigu (model.mjs → RIG_NODES)
// a jsou bezešvé: všechny periody dělí délku klipu. Přechody mezi stavy dělá runtime (prolnutí klipů v mascot3d.js),
// mrkání, výraz očí, barvu světel a sledování kurzoru také runtime.
import * as THREE from "three";
import { WING_POSES, handQuat, wingQuat } from "./model.mjs";

const TAU = Math.PI * 2;
const FPS = 10; // vzorků za sekundu – mezi nimi lineární interpolace / slerp, pohyby jsou pomalé
export const TAIL = Array.from({ length: 10 }, (_, i) => `Tail_${String(i + 1).padStart(2, "0")}`);

const zero = () => [0, 0, 0];
const one = () => [1, 1, 1];

/**
 * Klip ze specifikace: { rot: {uzel: (p) => [x,y,z] odchylka}, pos: {uzel: (p) => posun}, scale: {uzel: (p) => násobek},
 * wings: (p) => póza křídel {yaw, lift, roll, hand} }. `p` = fáze smyčky 0..1.
 */
function makeClip(root, name, duration, spec) {
  const n = Math.round(duration * FPS);
  const times = Array.from({ length: n + 1 }, (_, i) => (i / n) * duration);
  const phases = times.map((t) => t / duration);
  const get = (nodeName) => {
    const node = root.getObjectByName(nodeName);
    if (!node) throw new Error(`animace ${name}: chybí uzel ${nodeName}`);
    return node;
  };
  const tracks = [];
  const e = new THREE.Euler();
  const q = new THREE.Quaternion();
  for (const [nodeName, fn] of Object.entries(spec.rot ?? {})) {
    const rest = get(nodeName).quaternion.clone();
    const values = phases.flatMap((p) => q.copy(rest).multiply(new THREE.Quaternion().setFromEuler(e.set(...fn(p)))).toArray());
    tracks.push(new THREE.QuaternionKeyframeTrack(`${nodeName}.quaternion`, times, values));
  }
  for (const [nodeName, fn] of Object.entries(spec.pos ?? {})) {
    const rest = get(nodeName).position;
    const values = phases.flatMap((p) => fn(p).map((d, k) => rest.getComponent(k) + d));
    tracks.push(new THREE.VectorKeyframeTrack(`${nodeName}.position`, times, values));
  }
  for (const [nodeName, fn] of Object.entries(spec.scale ?? {})) {
    const rest = get(nodeName).scale;
    const values = phases.flatMap((p) => fn(p).map((s, k) => rest.getComponent(k) * s));
    tracks.push(new THREE.VectorKeyframeTrack(`${nodeName}.scale`, times, values));
  }
  if (spec.wings) {
    for (const [L, side] of [["L", -1], ["R", 1]]) {
      const w = phases.flatMap((p) => wingQuat(side, spec.wings(p)).toArray());
      const h = phases.flatMap((p) => handQuat(side, spec.wings(p)).toArray());
      tracks.push(new THREE.QuaternionKeyframeTrack(`Wing_${L}.quaternion`, times, w));
      tracks.push(new THREE.QuaternionKeyframeTrack(`Wing_${L}_Hand.quaternion`, times, h));
    }
  }
  return new THREE.AnimationClip(name, duration, tracks);
}

/** Póza křídel mezi dvěma pojmenovanými pózami (k = 0..1) + drobný „dech“. */
function wingPose(from, to, k, breath = 0) {
  const a = WING_POSES[from];
  const b = WING_POSES[to];
  const mix = (key) => a[key] + (b[key] - a[key]) * k;
  return { yaw: mix("yaw"), lift: mix("lift") + breath, roll: mix("roll"), hand: mix("hand") + breath * 0.6 };
}

/**
 * Společná kostra postoje: trup (náklon a výška), přední nohy kompenzují náklon trupu, aby tlapy zůstaly na zemi,
 * krk a hlava, ocas jako vlna od kořene. Všechny funkce dostanou fázi p.
 */
function posture({ body = zero, lift = () => 0, slide = () => 0, arms = () => 0, plant = true, neck = zero, head = zero, jaw = () => 0, tail = () => [0, 0, 0], chest = one, core = one, extra = {} }) {
  const rot = {
    Body: (p) => body(p),
    Arm_L: (p) => [-body(p)[0] + arms(p), 0, 0],
    Arm_R: (p) => [-body(p)[0] + arms(p), 0, 0],
    Neck: neck,
    Head: head,
    Jaw: (p) => [jaw(p), 0, 0],
    ...extra,
  };
  TAIL.forEach((name, i) => {
    rot[name] = (p) => tail(p, i);
  });
  return {
    rot,
    // trup se zvedá/sesouvá, přední nohy to vyrovnají, aby tlapy zůstaly na zemi
    pos: {
      Body: (p) => [0, lift(p), slide(p)],
      Arm_L: (p) => [0, plant ? -Math.min(0, lift(p)) : 0, 0],
      Arm_R: (p) => [0, plant ? -Math.min(0, lift(p)) : 0, 0],
    },
    scale: { Chest: chest, Reactor_Core: core },
  };
}

const breathScale = (b, amp = 1) => [1 + 0.014 * amp * b, 1 + 0.02 * amp * b, 1 + 0.018 * amp * b];
const pulse = (k) => [k, k, k];

/** Idle: sedí uvolněně, klidně dýchá, hlava se jemně pohupuje, ocas se líně vlní, reaktor pomalu pulzuje. */
function idle(root) {
  const br = (p) => Math.sin(p * TAU * 2); // 3 s na nádech
  return makeClip(root, "Idle", 6, {
    ...posture({
      lift: (p) => 0.008 * br(p),
      neck: (p) => [-0.025 * br(p), 0.04 * Math.sin(p * TAU), 0],
      head: (p) => [0.03 * Math.sin(p * TAU + 1.2), 0.1 * Math.sin(p * TAU), 0.025 * Math.sin(p * TAU + 0.4)],
      jaw: (p) => 0.015 * (0.5 + 0.5 * br(p)),
      tail: (p, i) => [0.012 * Math.sin(p * TAU - i * 0.5), (0.035 + i * 0.009) * Math.sin(p * TAU - i * 0.55), 0],
      chest: (p) => breathScale(br(p)),
      core: (p) => pulse(1 + 0.08 * br(p)),
    }),
    wings: (p) => wingPose("folded", "folded", 0, 0.03 * br(p)),
  });
}

/** Thinking: hlava výrazně nakloněná na stranu a vzhůru, bližší přední tlapa zvednutá („hmm“), krk vpřed, ocas ťuká špičkou, reaktor pulzuje rychleji. */
function thinking(root) {
  const br = (p) => Math.sin(p * TAU * 2); // 2 s na nádech
  const tap = (p) => Math.max(0, Math.sin(p * TAU * 2)) ** 2; // tlapa u brady lehce poklepává
  return makeClip(root, "Thinking", 4, {
    ...posture({
      body: () => [0.05, 0, 0],
      lift: (p) => 0.006 * br(p),
      neck: (p) => [0.1, 0.2 + 0.04 * Math.sin(p * TAU), 0.08],
      head: (p) => [-0.2 + 0.03 * Math.sin(p * TAU), 0.22 + 0.06 * Math.sin(p * TAU), 0.45 + 0.05 * Math.sin(p * TAU * 2)],
      tail: (p, i) => [i >= 7 ? -0.12 * Math.max(0, Math.sin(p * TAU * 4)) : 0, 0.03 + i * 0.006 + 0.02 * Math.sin(p * TAU - i * 0.5), 0],
      chest: (p) => breathScale(br(p), 0.8),
      core: (p) => pulse(1 + 0.16 * Math.sin(p * TAU * 4)), // 1 Hz – zřetelně rychlejší než v klidu
      // bližší přední tlapa zvednutá nad zem a lehce poklepává („hmm“)
      extra: { Arm_L: (p) => [-0.05 - 0.32 - 0.06 * tap(p), 0.08, -0.04] },
    }),
    wings: (p) => wingPose("folded", "half", 0.08, 0.02 * br(p)),
  });
}

/** Success: narovná se, hruď ven, hlava nahoru a spokojeně se pohupuje, křídla se lehce pootevřou, ocas se vlní výš. */
function success(root) {
  const br = (p) => Math.sin(p * TAU * 2);
  return makeClip(root, "Success", 4, {
    ...posture({
      body: () => [-0.07, 0, 0],
      lift: (p) => 0.035 + 0.01 * br(p),
      neck: (p) => [-0.18, 0.04 * Math.sin(p * TAU), 0],
      head: (p) => [-0.12 + 0.04 * Math.sin(p * TAU * 2), 0.06 * Math.sin(p * TAU), 0.07 * Math.sin(p * TAU)],
      tail: (p, i) => [-0.03 - (i < 3 ? 0.04 : 0), (0.05 + i * 0.012) * Math.sin(p * TAU * 2 - i * 0.6), 0],
      chest: (p) => breathScale(br(p), 1.2).map((s, k) => s * (k === 2 ? 1.03 : 1.02)),
      core: (p) => pulse(1.06 + 0.06 * br(p)),
    }),
    wings: (p) => wingPose("folded", "half", 0.3 + 0.08 * Math.sin(p * TAU * 2), 0),
  });
}

/** Warning: zbystří – hlava vysoko a vpřed, křídla napůl roztažená, ocas napjatě zvednutý, jen drobné pohyby. */
function warning(root) {
  const br = (p) => Math.sin(p * TAU * 2);
  return makeClip(root, "Warning", 4, {
    ...posture({
      body: () => [-0.05, 0, 0],
      lift: (p) => 0.045 + 0.006 * br(p),
      neck: (p) => [-0.32, 0.05 * Math.sin(p * TAU), 0],
      head: (p) => [0.12, 0.12 * Math.sin(p * TAU), 0],
      jaw: () => 0.02,
      tail: (p, i) => [i < 4 ? -0.1 : -0.02, (i > 6 ? 0.03 : 0.01) * Math.sin(p * TAU * 2 - i * 0.4), 0],
      chest: (p) => breathScale(br(p), 0.7),
      core: (p) => pulse(1.05 + 0.08 * br(p)),
    }),
    wings: (p) => wingPose("folded", "half", 0.85 + 0.05 * Math.sin(p * TAU), 0),
  });
}

/** Error: napjatý, přikrčený postoj – trup vpřed a níž, hlava sklopená a předsunutá, křídla přitažená, ocas se cuká. */
function error(root) {
  const br = (p) => Math.sin(p * TAU * 2); // rychlejší, mělčí dech
  return makeClip(root, "Error", 3, {
    ...posture({
      body: () => [0.1, 0, 0],
      lift: (p) => -0.04 + 0.004 * br(p),
      neck: () => [0.16, 0, 0],
      head: (p) => [0.08, 0.03 * Math.sin(p * TAU * 3), 0],
      jaw: (p) => 0.06 + 0.01 * br(p),
      tail: (p, i) => [0.04, (i > 5 ? 0.05 : 0.02) * Math.sin(p * TAU * 3 - i * 0.7), 0],
      chest: (p) => breathScale(br(p), 0.6),
      core: (p) => pulse(1 + 0.05 * Math.sin(p * TAU * 6)),
    }),
    wings: () => ({ ...WING_POSES.folded, roll: WING_POSES.folded.roll - 0.08, hand: WING_POSES.folded.hand - 0.1 }),
  });
}

/** Sleep: lehne si jako sfinga – trup k zemi, přední tlapy natažené vpřed, hlava položená na nich, křídla pevně
 *  složená, ocas stočený kolem těla; pomalý hluboký dech. */
function sleep(root) {
  const br = (p) => Math.sin(p * TAU * 2); // 5 s na nádech
  const P = SLEEP_POSE;
  return makeClip(root, "Sleep", 10, {
    ...posture({
      body: () => [P.body, 0, 0],
      lift: (p) => P.lift + 0.008 * br(p),
      arms: () => P.arms,
      slide: () => P.slide,
      plant: false,
      neck: (p) => [P.neck + 0.015 * br(p), -0.08, 0],
      head: (p) => [P.head + 0.01 * br(p), -0.2, 0.12],
      tail: (p, i) => [0, P.tail + 0.008 * Math.sin(p * TAU - i * 0.4), 0],
      chest: (p) => breathScale(br(p), 1.4),
      core: (p) => pulse(0.9 + 0.08 * br(p)),
    }),
    // trup je nakloněný vpřed – křídla se o stejný úhel sklopí, aby dál ležela podél zad
    wings: (p) => ({ ...WING_POSES.folded, roll: WING_POSES.folded.roll - 0.06, hand: WING_POSES.folded.hand - 0.15, lift: WING_POSES.folded.lift - P.body + 0.012 * br(p) }),
  });
}
export const SLEEP_POSE = { body: 0.72, lift: -0.12, slide: -0.3, arms: -1.25, neck: 1.1, head: -1.45, tail: 0.1 };

/** Názvy klipů podle výrazu z mascot.rs (data-mood). */
export const CLIP_FOR_MOOD = { idle: "Idle", thinking: "Thinking", success: "Success", warning: "Warning", error: "Error", sleep: "Sleep" };

export function buildClips(root) {
  root.updateMatrixWorld(true);
  return [idle(root), thinking(root), success(root), warning(root), error(root), sleep(root)];
}

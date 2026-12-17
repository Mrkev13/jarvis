// MRK-178: pojmenované animační klipy draka (exportují se do GLB spolu s modelem).
// Klipy hýbou jen uzly rigu (model.mjs → RIG_NODES) a jsou bezešvé ve smyčce: všechny periody dělí délku klipu.
// Mrkání a sledování kurzoru přidává runtime (mascot3d.js) – náhodné mrknutí působí živěji než pevně v klipu.
import * as THREE from "three";

const TAU = Math.PI * 2;

/** Vzorkuje funkci času do stop klipu. `fn(phase)` dostane fázi 0..1 (konec = začátek smyčky). */
function sample(duration, fps, fn) {
  const n = Math.round(duration * fps);
  const times = [];
  const values = [];
  for (let i = 0; i <= n; i += 1) {
    const t = (i / n) * duration;
    times.push(t);
    values.push(...fn(i / n));
  }
  return { times, values };
}

/** Rotace uzlu = klidová rotace × odchylka (Euler XYZ v radiánech). */
function rotTrack(root, name, duration, fps, euler) {
  const node = root.getObjectByName(name);
  if (!node) throw new Error(`animace: chybí uzel ${name}`);
  const rest = node.quaternion.clone();
  const e = new THREE.Euler();
  const q = new THREE.Quaternion();
  const { times, values } = sample(duration, fps, (p) => {
    e.set(...euler(p));
    q.copy(rest).multiply(new THREE.Quaternion().setFromEuler(e));
    return q.toArray();
  });
  return new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, times, values);
}

function scaleTrack(root, name, duration, fps, scale) {
  const node = root.getObjectByName(name);
  if (!node) throw new Error(`animace: chybí uzel ${name}`);
  const rest = node.scale.clone();
  const { times, values } = sample(duration, fps, (p) => {
    const [x, y, z] = scale(p);
    return [rest.x * x, rest.y * y, rest.z * z];
  });
  return new THREE.VectorKeyframeTrack(`${name}.scale`, times, values);
}

function posTrack(root, name, duration, fps, offset) {
  const node = root.getObjectByName(name);
  if (!node) throw new Error(`animace: chybí uzel ${name}`);
  const rest = node.position.clone();
  const { times, values } = sample(duration, fps, (p) => {
    const [x, y, z] = offset(p);
    return [rest.x + x, rest.y + y, rest.z + z];
  });
  return new THREE.VectorKeyframeTrack(`${name}.position`, times, values);
}

const TAIL = Array.from({ length: 10 }, (_, i) => `Tail_${String(i + 1).padStart(2, "0")}`);

/** Idle: klidné dýchání, jemné pohupování hlavy, líné vlnění ocasu, „dech“ křídel, pomalý pulz reaktoru. */
function idle(root) {
  const D = 6; // s – dva nádechy, jedna vlna ocasu a hlavy
  const F = 10; // vzorků za sekundu (interpolace mezi nimi je lineární/slerp)
  const breath = (p) => Math.sin(p * TAU * 2); // 3 s na nádech
  const tracks = [
    scaleTrack(root, "Chest", D, F, (p) => [1 + 0.014 * breath(p), 1 + 0.02 * breath(p), 1 + 0.018 * breath(p)]),
    posTrack(root, "Body", D, F, (p) => [0, 0.008 * breath(p), 0]),
    rotTrack(root, "Neck", D, F, (p) => [-0.025 * breath(p), 0.04 * Math.sin(p * TAU), 0]),
    rotTrack(root, "Head", D, F, (p) => [0.03 * Math.sin(p * TAU + 1.2), 0.1 * Math.sin(p * TAU), 0.025 * Math.sin(p * TAU + 0.4)]),
    rotTrack(root, "Jaw", D, F, (p) => [0.015 * (0.5 + 0.5 * breath(p)), 0, 0]),
    scaleTrack(root, "Reactor_Core", D, F, (p) => {
      const k = 1 + 0.08 * breath(p);
      return [k, k, k];
    }),
  ];
  for (const [i, name] of TAIL.entries()) {
    // vlna běží od kořene ke špičce, amplituda ke špičce roste
    const amp = 0.035 + i * 0.009;
    tracks.push(rotTrack(root, name, D, F, (p) => [0.012 * Math.sin(p * TAU - i * 0.5), amp * Math.sin(p * TAU - i * 0.55), 0]));
  }
  for (const side of ["L", "R"]) {
    const s = side === "R" ? 1 : -1;
    tracks.push(rotTrack(root, `Wing_${side}`, D, F, (p) => [0, 0, s * 0.03 * breath(p)]));
    tracks.push(rotTrack(root, `Wing_${side}_Hand`, D, F, (p) => [0, 0, s * 0.02 * breath(p)]));
  }
  return new THREE.AnimationClip("Idle", D, tracks);
}

export function buildClips(root) {
  root.updateMatrixWorld(true);
  return [idle(root)];
}

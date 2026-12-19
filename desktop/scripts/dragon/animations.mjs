// MRK-178: pojmenované animační klipy draka (exportují se do GLB spolu s modelem).
// Každý stav = vlastní postoj (řeč těla) + klidný pohyb ve smyčce. Klipy hýbou jen uzly rigu (model.mjs → RIG_NODES)
// a jsou bezešvé: všechny periody dělí délku klipu. Přechody mezi stavy dělá runtime (prolnutí klipů v mascot3d.js),
// mrkání, výraz očí, barvu světel a sledování kurzoru také runtime.
import * as THREE from "three";
import { FEET, TAIL as TAIL_SHAPE, WING_POSES, handQuat, wingQuat } from "./model.mjs";

const TAU = Math.PI * 2;
const FPS = 10; // vzorků za sekundu – mezi nimi lineární interpolace / slerp, pohyby jsou pomalé
export const TAIL = Array.from({ length: 10 }, (_, i) => `Tail_${String(i + 1).padStart(2, "0")}`);

const zero = () => [0, 0, 0];
const one = () => [1, 1, 1];

/**
 * Klip ze specifikace: { rot: {uzel: (p) => [x,y,z] odchylka}, pos: {uzel: (p) => posun}, scale: {uzel: (p) => násobek},
 * wings: (p, strana "L"|"R") => póza křídel {yaw, lift, roll, hand} }. `p` = fáze smyčky 0..1.
 */
function makeClip(root, name, duration, spec) {
  const n = Math.round(duration * (spec.fps ?? FPS));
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
      const w = phases.flatMap((p) => wingQuat(side, spec.wings(p, L)).toArray());
      const h = phases.flatMap((p) => handQuat(side, spec.wings(p, L)).toArray());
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
function posture({ body = zero, lift = () => 0, slide = () => 0, arms = () => 0, plant = true, neck = zero, head = zero, jaw = () => 0, tail = () => [0, 0, 0], chest = one, core = one, legs = null, paws = null, extra = {} }) {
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
  // MRK-200: přední tlapy (Paw_L/R, kloub v zápěstí) jen u klipů, které je ovládají
  if (paws) {
    rot.Paw_L = paws;
    rot.Paw_R = paws;
  }
  // MRK-200: zadní nohy (Leg_L/R) jen u klipů, které je ovládají: [natočení v kyčli, zvednutí]
  const legPos = {};
  if (legs) {
    for (const L of ["Leg_L", "Leg_R"]) {
      rot[L] = (p) => [legs(p)[0], 0, 0];
      legPos[L] = (p) => [0, legs(p)[1], 0];
    }
  }
  return {
    rot,
    // trup se zvedá/sesouvá, přední nohy to vyrovnají, aby tlapy zůstaly na zemi
    pos: {
      Body: (p) => [0, lift(p), slide(p)],
      Arm_L: (p) => [0, plant ? -Math.min(0, lift(p)) : 0, 0],
      Arm_R: (p) => [0, plant ? -Math.min(0, lift(p)) : 0, 0],
      ...legPos,
    },
    scale: { Chest: chest, Reactor_Core: core },
  };
}

const breathScale = (b, amp = 1) => [1 + 0.014 * amp * b, 1 + 0.02 * amp * b, 1 + 0.018 * amp * b];
const pulse = (k) => [k, k, k];

/** Idle: sedí uvolněně, klidně dýchá, hlava se jemně pohupuje, ocas se líně vlní, reaktor pomalu pulzuje.
 *  Funkce jsou sdílené s variantami idle (ty startují i končí v Idle v čase 0). */
const idleBr = (p) => Math.sin(p * TAU * 2); // 3 s na nádech
const IDLE = {
  lift: (p) => 0.008 * idleBr(p),
  neck: (p) => [-0.025 * idleBr(p), 0.04 * Math.sin(p * TAU), 0],
  head: (p) => [0.03 * Math.sin(p * TAU + 1.2), 0.1 * Math.sin(p * TAU), 0.025 * Math.sin(p * TAU + 0.4)],
  jaw: (p) => 0.015 * (0.5 + 0.5 * idleBr(p)),
  tail: (p, i) => [0.012 * Math.sin(p * TAU - i * 0.5), (0.035 + i * 0.009) * Math.sin(p * TAU - i * 0.55), 0],
  chest: (p) => breathScale(idleBr(p)),
  core: (p) => pulse(1 + 0.08 * idleBr(p)),
  wings: (p) => wingPose("folded", "folded", 0, 0.03 * idleBr(p)),
};

function idle(root) {
  const { wings, ...rest } = IDLE;
  return makeClip(root, "Idle", 6, { ...posture(rest), wings });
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
 *  složená, ocas stočený kolem těla; pomalý hluboký dech. Funkce sdílí i přechody usínání/probouzení. */
export const SLEEP_POSE = {
  body: 0.75, lift: -0.15, slide: -0.3, arms: -1.1, neck: 1.2, neckYaw: -0.3, head: -1.78, headYaw: -0.5, headRoll: 0.25,
  tail: 0.22, curl: 0.085, wingRoll: 0.1, wingHand: 0.1, wingDroop: 0.25, paw: 0,
};
const sleepBr = (p) => Math.sin(p * TAU * 2); // 5 s na nádech
const SLEEP = {
  body: () => [SLEEP_POSE.body, 0, 0],
  lift: (p) => SLEEP_POSE.lift + 0.012 * sleepBr(p),
  arms: () => SLEEP_POSE.arms,
  // tlapy naplocho na zemi (zápěstí vyrovná natočení nohy)
  paws: () => [-SLEEP_POSE.arms + SLEEP_POSE.paw, 0, 0],
  slide: () => SLEEP_POSE.slide,
  neck: (p) => [SLEEP_POSE.neck + 0.015 * sleepBr(p), SLEEP_POSE.neckYaw, 0],
  head: (p) => [SLEEP_POSE.head + 0.01 * sleepBr(p), SLEEP_POSE.headYaw, SLEEP_POSE.headRoll],
  // ocas se ke špičce stáčí víc – obtočí se kolem těla
  // MRK-200: jednou za smyčku (10 s) špička ocasu ve snu cukne
  tail: (p, i) => [0, SLEEP_POSE.tail + SLEEP_POSE.curl * i + 0.008 * Math.sin(p * TAU - i * 0.4) + (i > 5 ? 0.1 * ((i - 5) / 4) * wiggle(p, 0.58, 0.68, 1.5) : 0), 0],
  chest: (p) => breathScale(sleepBr(p), 1.8),
  core: (p) => pulse(0.9 + 0.08 * sleepBr(p)),
  // trup je nakloněný vpřed – křídla se o stejný úhel sklopí, aby dál ležela podél zad
  // MRK-199: křídla volně spuštěná podél boků (spodní hrana odkloněná od těla, ruka povolená)
  wings: (p) => ({ ...WING_POSES.folded, roll: WING_POSES.folded.roll + SLEEP_POSE.wingRoll, hand: WING_POSES.folded.hand + SLEEP_POSE.wingHand, lift: WING_POSES.folded.lift - SLEEP_POSE.body - SLEEP_POSE.wingDroop + 0.012 * sleepBr(p) }),
};

function sleep(root) {
  const { wings, ...rest } = SLEEP;
  return makeClip(root, "Sleep", 10, { ...posture({ ...rest, plant: false }), wings });
}

// ——— Varianty idle (MRK-179): krátké jednorázové akce. Každá začíná i končí přesně v póze Idle v čase 0,
// takže runtime je prolne z Idle a po skončení vrátí do Idle od začátku bez skoku. ———

const smooth = (x) => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};
/** Obálka 0 → 1 → 0: náběh `a`, výdrž, doběh `b` (podíly délky klipu); na krajích nulová i se svou derivací. */
const hold = (p, a = 0.25, b = a) => smooth(p / a) * smooth((1 - p) / b);
const add = (u, v) => u.map((x, k) => x + v[k]);
const mul = (u, v) => u.map((x, k) => x * v[k]);
const I0 = (fn) => fn(0); // Idle v čase 0 (statická výchozí póza variant)

/**
 * Varianta = Idle(0) + odchylky. Odchylky musí být na začátku i konci nulové (násobit obálkou `hold`).
 * spec: { lift, neck, head, jaw, body, tail(p,i), chest (násobek), wings(p, strana) → odchylka pózy, extra }.
 */
function variant(root, name, duration, d) {
  const base = { neck: I0(IDLE.neck), head: I0(IDLE.head), lift: I0(IDLE.lift), jaw: I0(IDLE.jaw), chest: I0(IDLE.chest), core: I0(IDLE.core) };
  const w0 = I0(IDLE.wings);
  const z = () => [0, 0, 0];
  return makeClip(root, name, duration, {
    ...posture({
      body: d.body ?? z,
      lift: (p) => base.lift + (d.lift?.(p) ?? 0),
      neck: (p) => add(base.neck, d.neck?.(p) ?? [0, 0, 0]),
      head: (p) => add(base.head, d.head?.(p) ?? [0, 0, 0]),
      jaw: (p) => base.jaw + (d.jaw?.(p) ?? 0),
      tail: (p, i) => add(IDLE.tail(0, i), d.tail?.(p, i) ?? [0, 0, 0]),
      chest: (p) => mul(base.chest, d.chest?.(p) ?? [1, 1, 1]),
      core: () => base.core,
      extra: d.extra ?? {},
    }),
    wings: (p, side) => {
      const o = d.wings?.(p, side) ?? {};
      return { yaw: w0.yaw + (o.yaw ?? 0), lift: w0.lift + (o.lift ?? 0), roll: w0.roll + (o.roll ?? 0), hand: w0.hand + (o.hand ?? 0) };
    },
  });
}

/** Rozhlédne se: hlava pomalu doleva, chvíli se dívá, pak doprava a zpět. */
function idleLook(root) {
  return variant(root, "Idle_Look", 5, {
    neck: (p) => [0, 0.25 * Math.sin(p * TAU) * hold(p, 0.15), 0],
    head: (p) => [-0.08 * hold(p, 0.2), 0.6 * Math.sin(p * TAU) * hold(p, 0.15), 0.12 * Math.sin(p * TAU) * hold(p, 0.15)],
  });
}

/** Protáhne se: narovná se, hlava a krk nahoru, křídla se rozevřou, ocas se napne; pak povolí. */
function idleStretch(root) {
  const k = (p) => hold(p, 0.3, 0.35);
  const half = WING_POSES.half;
  const folded = WING_POSES.folded;
  return variant(root, "Idle_Stretch", 4.5, {
    body: (p) => [-0.12 * k(p), 0, 0],
    lift: (p) => 0.06 * k(p),
    neck: (p) => [-0.4 * k(p), 0, 0],
    head: (p) => [-0.25 * k(p), 0, 0],
    jaw: (p) => 0.12 * hold(p, 0.4, 0.3),
    tail: (p, i) => [-0.05 * k(p), -(0.035 + i * 0.009) * Math.sin(-i * 0.55) * k(p) + 0.01 * Math.sin(p * TAU * 2 - i) * k(p), 0],
    chest: (p) => [1 + 0.03 * k(p), 1 + 0.04 * k(p), 1 + 0.04 * k(p)],
    wings: (p) => ({ yaw: (half.yaw - folded.yaw) * 0.9 * k(p), lift: (half.lift - folded.lift) * 0.9 * k(p), roll: (half.roll - folded.roll) * 0.9 * k(p), hand: (half.hand - folded.hand) * k(p) }),
  });
}

/** Zívne: zvedne hlavu, pomalu otevře tlamu, hluboký nádech; pak se lehce otřese hlavou. */
function idleYawn(root) {
  const k = (p) => hold(p, 0.3, 0.3);
  const shake = (p) => (p > 0.68 && p < 0.9 ? Math.sin((p - 0.68) / 0.22 * Math.PI * 3) * Math.sin((p - 0.68) / 0.22 * Math.PI) : 0);
  return variant(root, "Idle_Yawn", 4, {
    neck: (p) => [-0.3 * k(p), 0, 0],
    head: (p) => [-0.5 * hold(p, 0.3, 0.45), 0, 0.12 * shake(p)],
    jaw: (p) => 0.75 * hold(p, 0.3, 0.4),
    chest: (p) => [1 + 0.04 * k(p), 1 + 0.05 * k(p), 1 + 0.05 * k(p)],
  });
}

/** Zavrtí ocasem: rychlá vlna od kořene ke špičce, hlava se spokojeně pohupuje do rytmu. */
function idleTailWag(root) {
  const k = (p) => hold(p, 0.2);
  return variant(root, "Idle_TailWag", 3, {
    tail: (p, i) => [-0.04 * k(p), (0.06 + i * 0.022) * Math.sin(p * TAU * 4 - i * 0.6) * k(p), 0],
    head: (p) => [0, 0, 0.08 * Math.sin(p * TAU * 2) * k(p)],
    lift: (p) => 0.01 * Math.max(0, Math.sin(p * TAU * 4)) * k(p),
  });
}

/** Zkontroluje křídlo: otočí hlavu k bližšímu křídlu, to se rozevře a zase složí, dvakrát ho „protáhne“. */
function idleWingCheck(root) {
  const k = (p) => hold(p, 0.25);
  const half = WING_POSES.half;
  const folded = WING_POSES.folded;
  const flex = (p) => 0.75 + 0.25 * Math.sin(p * TAU * 2 - Math.PI / 2);
  return variant(root, "Idle_WingCheck", 4.5, {
    neck: (p) => [0.05 * k(p), 0.45 * k(p), 0],
    head: (p) => [0.15 * k(p), 0.75 * k(p), 0.12 * k(p)],
    wings: (p, side) =>
      side === "L"
        ? { yaw: (half.yaw - folded.yaw) * flex(p) * k(p), lift: (half.lift - folded.lift) * flex(p) * k(p), roll: (half.roll - folded.roll) * k(p), hand: (half.hand - folded.hand) * flex(p) * k(p) }
        : {},
  });
}

/** Otřese se: krátké rychlé kmitání trupu, hlavy a křídel jako pes po vodě. */
function idleShake(root) {
  const k = (p) => hold(p, 0.2, 0.3);
  const s = (p, ph = 0) => Math.sin(p * TAU * 6 + ph) * k(p);
  return variant(root, "Idle_Shake", 2.5, {
    body: (p) => [0, 0, 0.07 * s(p)],
    neck: (p) => [0, 0.12 * s(p, 0.6), 0],
    head: (p) => [0, 0.2 * s(p, 1.2), -0.12 * s(p, 1)],
    tail: (p, i) => [0, 0.08 * s(p, -i * 0.5), 0],
    wings: (p) => ({ lift: 0.12 * Math.abs(s(p, 0.3)), hand: 0.1 * s(p, 0.8) }),
  });
}

/** Názvy klipů variant idle (runtime je přehrává náhodně v náladě idle). */
export const IDLE_VARIANTS = ["Idle_Look", "Idle_Stretch", "Idle_Yawn", "Idle_TailWag", "Idle_WingCheck", "Idle_Shake"];

// ——— Přechody a reakce (MRK-179): jednorázové klipy mezi dvěma pózami (vždy v čase 0 obou smyček). ———

/** Hodnoty všech kanálů postoje ve fázi p (chybějící = klid). */
function channels(spec, p) {
  const z = [0, 0, 0];
  return {
    body: spec.body?.(p) ?? z,
    lift: spec.lift?.(p) ?? 0,
    slide: spec.slide?.(p) ?? 0,
    arms: spec.arms?.(p) ?? 0,
    neck: spec.neck?.(p) ?? z,
    head: spec.head?.(p) ?? z,
    jaw: spec.jaw?.(p) ?? 0,
    tail: TAIL.map((_, i) => spec.tail?.(p, i) ?? z),
    chest: spec.chest?.(p) ?? [1, 1, 1],
    core: spec.core?.(p) ?? [1, 1, 1],
    wings: spec.wings?.(p) ?? WING_POSES.folded,
    legs: spec.legs?.(p) ?? [0, 0],
    paws: spec.paws?.(p) ?? [0, 0, 0],
  };
}
const lerp = (a, b, k) => a + (b - a) * k;
const lerp3 = (a, b, k) => a.map((x, i) => lerp(x, b[i], k));
/** Okno v rámci klipu: 0 mimo [a, b], uvnitř obálka hold. */
const win = (p, a, b, r = 0.3) => (p <= a || p >= b ? 0 : hold((p - a) / (b - a), r));
/** Kmitání uvnitř okna [a, b] (n period), na krajích okna nulové. */
const wiggle = (p, a, b, n) => (p <= a || p >= b ? 0 : Math.sin(((p - a) / (b - a)) * TAU * n) * win(p, a, b, 0.25));

/**
 * Přechod z pózy `from` (v čase 0) do pózy `to` (v čase 0) podle průběhu k(p) 0 → 1, plus gesta navíc (`over`,
 * odchylky, na krajích nulové). Přední tlapy se nekompenzují (plant=false): Idle má v čase 0 lift 0, Sleep bez opory.
 */
function transition(root, name, duration, from, to, k, over = {}) {
  const A = channels(from, 0);
  const B = channels(to, 0);
  const o = (key, p, fallback) => over[key]?.(p) ?? fallback;
  const z = [0, 0, 0];
  return makeClip(root, name, duration, {
    ...posture({
      plant: false,
      body: (p) => add(lerp3(A.body, B.body, k(p)), o("body", p, z)),
      lift: (p) => lerp(A.lift, B.lift, k(p)) + o("lift", p, 0),
      slide: (p) => lerp(A.slide, B.slide, k(p)),
      arms: (p) => lerp(A.arms, B.arms, k(p)) + o("arms", p, 0),
      neck: (p) => add(lerp3(A.neck, B.neck, k(p)), o("neck", p, z)),
      head: (p) => add(lerp3(A.head, B.head, k(p)), o("head", p, z)),
      jaw: (p) => lerp(A.jaw, B.jaw, k(p)) + o("jaw", p, 0),
      tail: (p, i) => add(lerp3(A.tail[i], B.tail[i], k(p)), over.tail?.(p, i) ?? z),
      chest: (p) => lerp3(A.chest, B.chest, k(p)),
      core: (p) => lerp3(A.core, B.core, k(p)),
      // zadní nohy jen v přechodech, které s nimi hýbou (let); jinde zůstávají v klidové póze
      legs: from.legs || to.legs || over.legs ? (p) => add(A.legs.map((v, i) => lerp(v, B.legs[i], k(p))), over.legs?.(p) ?? [0, 0]) : null,
      paws: from.paws || to.paws ? (p) => lerp3(A.paws, B.paws, k(p)) : null,
    }),
    wings: (p, side) => {
      const w = Object.fromEntries(["yaw", "lift", "roll", "hand"].map((key) => [key, lerp(A.wings[key], B.wings[key], k(p))]));
      const d = over.wings?.(p, side) ?? {};
      for (const key of Object.keys(d)) w[key] += d[key];
      return w;
    },
  });
}

/** Usínání: zívne (hlava nahoru, tlama dokořán), pak se pomalu položí – tlapy vpřed, hlava na ně, ocas se stočí. */
function sleepEnter(root) {
  return transition(root, "Sleep_Enter", 4, IDLE, SLEEP, (p) => smooth((p - 0.35) / 0.6), {
    neck: (p) => [-0.25 * win(p, 0, 0.45), 0, 0],
    head: (p) => [-0.4 * win(p, 0, 0.45), 0, 0.06 * win(p, 0.25, 0.5)],
    jaw: (p) => 0.75 * win(p, 0.02, 0.42, 0.35),
    lift: (p) => 0.02 * win(p, 0, 0.42),
  });
}

/** Probouzení: zvedne hlavu a rozhlédne se, posadí se, protáhne se s roztaženými křídly a otřepe se. */
function sleepExit(root) {
  const half = WING_POSES.half;
  const f = WING_POSES.folded;
  const st = (p) => win(p, 0.5, 0.84, 0.35);
  return transition(root, "Sleep_Exit", 4.5, SLEEP, IDLE, (p) => smooth((p - 0.1) / 0.4), {
    head: (p) => [-0.25 * win(p, 0, 0.32), 0.35 * wiggle(p, 0.04, 0.34, 1), 0.15 * wiggle(p, 0.84, 1, 3)],
    neck: (p) => [-0.35 * st(p), 0, 0],
    body: (p) => [-0.1 * st(p), 0, 0.05 * wiggle(p, 0.84, 1, 3)],
    lift: (p) => 0.05 * st(p),
    jaw: (p) => 0.12 * st(p),
    wings: (p) => ({ yaw: (half.yaw - f.yaw) * 0.85 * st(p), lift: (half.lift - f.lift) * 0.85 * st(p), roll: (half.roll - f.roll) * 0.85 * st(p), hand: (half.hand - f.hand) * st(p) }),
  });
}

/** Reakce na klik: zbystří – poskočí, hlava se zvědavě nakloní k divákovi, křídla cuknou, ocas zavrtí. */
function reactClick(root) {
  const k = (p) => hold(p, 0.15, 0.45);
  const hop = (p) => Math.sin(Math.min(1, p / 0.4) * Math.PI);
  const flick = (p) => Math.sin(Math.min(1, p / 0.5) * Math.PI);
  return variant(root, "React_Click", 1.8, {
    body: (p) => [-0.08 * k(p), 0, 0],
    lift: (p) => 0.08 * hop(p),
    neck: (p) => [-0.3 * k(p), -0.15 * k(p), 0],
    head: (p) => [-0.2 * k(p), -0.35 * k(p), -0.55 * k(p)],
    wings: (p) => ({ lift: 0.3 * flick(p), hand: 0.25 * flick(p), yaw: -0.25 * flick(p) }),
    tail: (p, i) => [0, (0.04 + i * 0.01) * Math.sin(p * TAU * 2 - i * 0.5) * k(p), 0],
  });
}

// ——— Pohyb po ploše (MRK-188): chůze a let ve smyčce, vzlet a přistání jako přechody Idle ↔ Fly. Okno postavičky
// posouvá agent (agent-core/src/roam.rs); klip jen předvádí pohyb na místě. Vzlet a přistání trvají stejně jako
// TAKEOFF / LANDING v roam.rs. Křídla nejvýš v póze „half“ (jako Warning), aby drak zůstal v záběru kamery. ———

const flap = (p) => Math.sin(p * TAU); // jeden mávnutí za smyčku letu
// MRK-200: v letu trup skloněný ve směru letu, hlava drží pohled vpřed, přední tlapy přitažené pod hruď, zadní
// zastrčené dozadu, ocas natažený za tělem; křídla mávají s velkým zdvihem (rozpětí hlídá test záběru kamery).
// MRK-200 (2. kolo): v letu ho nesou křídla – trup skoro vodorovně, krk a hlava míří vpřed, přední tlapy přitažené
// pod hruď, zadní natažené dozadu podél ocasu, ocas narovnaný za tělem (napůl rozvine klidové stočení), křídla
// rozevřená mezi „half“ a „spread“ a mávají s velkým zdvihem
export const FLY_POSE = { body: 0.9, uncurl: 0.16 };
const FLY = {
  body: (p) => [FLY_POSE.body + 0.03 * flap(p - 0.3), 0, 0],
  lift: (p) => 0.32 + 0.03 * flap(p - 0.2),
  arms: () => 1.4,
  neck: (p) => [-0.62 + 0.02 * flap(p), 0, 0],
  head: (p) => [-0.12 + 0.03 * flap(p - 0.1), 0, 0],
  jaw: () => 0.02,
  tail: (p, i) => [
    (i === 0 ? 0.9 : -0.6 * TAIL_SHAPE.rest[i][0] - 0.06) + (i > 0 ? 0.025 * Math.sin(p * TAU - i * 0.5) : 0),
    -FLY_POSE.uncurl * TAIL_SHAPE.rest[i][1] + 0.02 * Math.sin(p * TAU - i * 0.6),
    0,
  ],
  chest: (p) => breathScale(flap(p), 0.6),
  core: (p) => pulse(1.08 + 0.06 * flap(p)),
  legs: () => [1.6, 0.18],
  // MRK-200: silnější záběr dolů než nahoru; konce (ruka) se ohýbají se zpožděním za paží
  wings: (p) => ({ yaw: 0.8, lift: -0.3 + (flap(p) > 0 ? 0.45 : 0.62) * flap(p), roll: 0.6, hand: 0.05 + 0.32 * flap(p - 0.16) }),
};

/**
 * MRK-200: chůze bez klouzání. Čtyři nohy v krokovém sledu (levá zadní, levá přední, pravá zadní, pravá přední);
 * tlapa na zemi ujíždí dozadu přesně rychlostí `WALK.speed`, ve vzduchu se zvedne a přenese dopředu. Úhel nohy
 * (a drobný posun kloubu, aby tlapa nezajela pod zem) se dopočítá z cílové polohy tlapy – jednoduchá IK v rovině YZ.
 * `WALK.speed` × měřítko kamery (~31 px na jednotku při natočení 3/4) = WALK_SPEED v agent-core/src/roam.rs (hlídá test).
 */
export const WALK = { cycle: 0.56, duty: 0.62, speed: 1.45, lift: { Arm: 0.06, Leg: 0.055 }, pitch: 0.58 };
const WALK_PHASE = { Leg_L: 0, Arm_L: 0.25, Leg_R: 0.5, Arm_R: 0.75 };
/**
 * MRK-200: postoj při chůzi – drak se zvedne ze sedu na všechny čtyři: trup předkloněný kolem pánve (pitch), pánev
 * a hrudník výš, přední tlapy došlapují před ramena, zadní pod pánev (z = posun vůči klidové poloze tlapy).
 */
export const WALK_STANCE = { lift: 0.06, hip: 0.06, front: 0.2, hind: -0.2 };
const rotX = (v, a) => new THREE.Vector3(v.x, v.y * Math.cos(a) - v.z * Math.sin(a), v.y * Math.sin(a) + v.z * Math.cos(a));

/** Je noha v čase p (0..1) na zemi? */
export function walkStance(leg, p) {
  return (((p + WALK_PHASE[leg]) % 1) + 1) % 1 < WALK.duty;
}

/** Posun tlapy vůči klidové poloze v čase p (0..1): [dy, dz]. */
export function walkFoot(leg, p) {
  const stride = WALK.speed * WALK.duty * WALK.cycle;
  const base = leg.startsWith("Arm") ? WALK_STANCE.front : WALK_STANCE.hind;
  const q = (((p + WALK_PHASE[leg]) % 1) + 1) % 1;
  if (q < WALK.duty) return [0, base + stride / 2 - (stride * q) / WALK.duty]; // na zemi: dozadu konstantní rychlostí
  const k = (q - WALK.duty) / (1 - WALK.duty);
  return [WALK.lift[leg.slice(0, 3)] * Math.sin(Math.PI * k), base - stride / 2 + stride * smooth(k)]; // ve vzduchu: zvednout a přenést
}

function moveWalk(root) {
  // dva došlapy za půl cyklu: trup při každém klesne (váha) a zase se zvedne
  const bob = (p) => -0.014 * (0.5 + 0.5 * Math.cos(p * TAU * 4));
  // přenos váhy: ramena a pánev se houpou ze strany na stranu, trup se lehce stáčí za krokem
  const roll = (p) => 0.045 * Math.sin(p * TAU + 0.6);
  const yaw = (p) => 0.05 * Math.sin(p * TAU - 0.9);
  const pitch = (p) => WALK.pitch + 0.02 * Math.cos(p * TAU * 2);
  const hipLift = (p) => WALK_STANCE.hip + 0.6 * bob(p + 0.06);
  const body = root.getObjectByName("Body");
  const bodyMatrix = (p) => new THREE.Matrix4().compose(
    body.position.clone().add(new THREE.Vector3(0, WALK_STANCE.lift + bob(p), 0)),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch(p), yaw(p), roll(p))),
    new THREE.Vector3(1, 1, 1),
  );
  const solve = (nodeName, p) => {
    const n = root.getObjectByName(nodeName);
    const onBody = nodeName.startsWith("Arm");
    const restPivot = n.getWorldPosition(new THREE.Vector3());
    // přední noha: tlapa drží rovinu (kloub v zápěstí), takže se míří zápěstím – chodidlo je od něj stále stejně
    const end = onBody ? root.getObjectByName(`Paw_${nodeName.slice(-1)}`).getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(...FEET[nodeName]);
    const d0 = end.clone().sub(restPivot); // kloub → zápěstí / tlapa v klidu
    const [dy, dz] = walkFoot(nodeName, p);
    const target = end.clone().add(new THREE.Vector3(0, dy, dz));
    // přední noha visí na trupu (náklon, houpání), zadní na pánvi zvednuté o hipLift
    const M = onBody ? bodyMatrix(p) : new THREE.Matrix4().makeTranslation(0, hipLift(p), 0);
    // noha se natáčí v kloubu dopředu/dozadu (a) i do strany (b): trup se kývá, tlapa na zemi ale stojí
    const foot = (a, b) => n.position.clone().add(d0.clone().applyEuler(new THREE.Euler(a, 0, b))).applyMatrix4(M);
    const bisect = (f, goal, lo, hi) => {
      for (let k = 0; k < 40; k += 1) {
        const mid = (lo + hi) / 2;
        if (f(mid) > goal) lo = mid;
        else hi = mid;
      }
      return (lo + hi) / 2;
    };
    let a = 0;
    let b = 0;
    for (let round = 0; round < 4; round += 1) {
      a = bisect((v) => foot(v, b).z, target.z, -1.6, 1.6); // z tlapy klesá s úhlem a (noha míří dolů)
      b = bisect((v) => -foot(a, v).x, -target.x, -0.6, 0.6); // x tlapy roste s úhlem b
    }
    const err = new THREE.Vector3(0, target.y - foot(a, b).y, 0);
    // výškové dorovnání v souřadnicích rodiče (trup je natočený)
    const local = onBody ? err.applyQuaternion(new THREE.Quaternion().setFromRotationMatrix(M).invert()) : err.add(new THREE.Vector3(0, hipLift(p), 0));
    // tlapa vůči světu vodorovně: zruší natočení trupu i nohy
    const level = new THREE.Quaternion().setFromRotationMatrix(M).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(a, 0, b))).invert();
    return { rot: [a, 0, b], pos: local.toArray(), paw: new THREE.Euler().setFromQuaternion(level).toArray().slice(0, 3) };
  };
  const base = posture({
    body: (p) => [pitch(p), yaw(p), roll(p)],
    lift: (p) => WALK_STANCE.lift + bob(p),
    // krk se zvedá proti předklonu, hlava drží pohled vpřed a výšku (tlumí pohupování)
    neck: (p) => [-0.42 - bob(p) * 2, -0.5 * yaw(p), -0.4 * roll(p)],
    head: (p) => [-0.08 + bob(p) * 2, -0.3 * yaw(p), -0.3 * roll(p)],
    // ocas zvednutý od země a natažený dozadu, vlní se proti stáčení trupu (protipohyb), špička se zpožděním
    tail: (p, i) => [i === 0 ? 0.7 : i < 4 ? -0.04 : -0.08, -(0.03 + i * 0.008) * Math.sin(p * TAU - 0.9 - i * 0.45), 0.02 * Math.sin(p * TAU * 2 - i * 0.4)],
    core: (p) => pulse(1 + 0.05 * Math.sin(p * TAU * 2)),
  });
  for (const leg of Object.keys(WALK_PHASE)) {
    base.rot[leg] = (p) => solve(leg, p).rot;
    base.pos[leg] = (p) => solve(leg, p).pos;
    if (leg.startsWith("Arm")) base.rot[`Paw_${leg.slice(-1)}`] = (p) => solve(leg, p).paw;
  }
  return makeClip(root, "Move_Walk", WALK.cycle, {
    ...base,
    fps: 60, // přechody došlap ↔ zvednutí jsou krátké; při 10 fps by tlapa na hraně kroku klouzala
    wings: (p) => ({ ...WING_POSES.folded, lift: WING_POSES.folded.lift - 0.25 + 0.02 * Math.cos(p * TAU * 4) }),
  });
}

/** Let: trup se vznáší výš, tlapy přitažené, křídla mávají (do pózy „half“), ocas vlaje za tělem. */
function moveFly(root) {
  const { wings, ...rest } = FLY;
  return makeClip(root, "Move_Fly", 0.8, { ...posture({ ...rest, plant: false }), wings });
}

/** Vzlet: přikrčí se, odrazí a roztáhne křídla – končí v póze letu (Move_Fly v čase 0). */
function moveTakeOff(root) {
  return transition(root, "Move_TakeOff", 0.7, IDLE, FLY, (p) => smooth((p - 0.3) / 0.6), {
    lift: (p) => -0.06 * win(p, 0, 0.4) + 0.03 * win(p, 0.32, 0.6),
    body: (p) => [0.1 * win(p, 0, 0.4), 0, 0],
    neck: (p) => [0.1 * win(p, 0, 0.38), 0, 0],
    legs: (p) => [-0.25 * win(p, 0.05, 0.42), 0], // odraz: zadní nohy se zapřou
    wings: (p) => ({ lift: -0.2 * win(p, 0.0, 0.35) }), // nápřah křídel před prvním mávnutím
  });
}

/** Přistání: přistane, krátce se přikrčí (doskok), složí křídla – končí v póze Idle (čas 0). */
function moveLand(root) {
  // MRK-200: před dosednutím se trup napřímí (brzdí tělem), křídla se roztáhnou dopředu proti směru letu, přední tlapy
  // se vysunou vpřed k zemi; při dopadu se trup propadne a pruží zpět, hlava a ocas se setrvačností dohoupnou
  return transition(root, "Move_Land", 0.7, FLY, IDLE, (p) => smooth(p / 0.62), {
    lift: (p) => 0.06 * win(p, 0, 0.4) - 0.05 * win(p, 0.45, 0.88, 0.22) + 0.014 * win(p, 0.8, 1, 0.4) - 0.012 * wiggle(p, 0.6, 1, 1.5),
    // po dopadu se hrudník setrvačností zhoupne dopředu a zpět (tlumeně)
    body: (p) => [-0.22 * win(p, 0.05, 0.5) + 0.08 * win(p, 0.45, 0.9, 0.25) + 0.05 * wiggle(p, 0.55, 1, 1.5), 0, 0],
    arms: (p) => -0.75 * win(p, 0.08, 0.6),
    neck: (p) => [0.12 * win(p, 0.05, 0.45) + 0.14 * win(p, 0.45, 0.85, 0.3), 0, 0],
    head: (p) => [-0.1 * win(p, 0.5, 0.95, 0.3), 0, 0],
    tail: (p, i) => [(i === 0 ? 0.12 : 0.015) * win(p, 0.3, 0.95, 0.3), 0, 0], // ocas při dopadu nad zemí, pak se položí
    legs: (p) => [-0.5 * win(p, 0.1, 0.6) - 0.12 * win(p, 0.5, 0.85), 0],
    wings: (p) => ({ yaw: -0.4 * win(p, 0.0, 0.55), lift: 0.3 * win(p, 0.0, 0.5), roll: 0.15 * win(p, 0, 0.5) }),
  });
}

/** Klipy pohybu po ploše podle fáze z agenta (roam.rs → Phase). */
export const MOVES = { walk: "Move_Walk", fly: "Move_Fly", takeOff: "Move_TakeOff", land: "Move_Land" };

/** Jednorázové klipy, které runtime spouští sám (ne náhodně): usínání, probouzení, reakce na klik. */
export const ONE_SHOTS = { sleepEnter: "Sleep_Enter", sleepExit: "Sleep_Exit", click: "React_Click" };

/** Názvy klipů podle výrazu z mascot.rs (data-mood). */
export const CLIP_FOR_MOOD = { idle: "Idle", thinking: "Thinking", success: "Success", warning: "Warning", error: "Error", sleep: "Sleep" };

export function buildClips(root) {
  root.updateMatrixWorld(true);
  return [
    idle(root), thinking(root), success(root), warning(root), error(root), sleep(root),
    idleLook(root), idleStretch(root), idleYawn(root), idleTailWag(root), idleWingCheck(root), idleShake(root),
    sleepEnter(root), sleepExit(root), reactClick(root),
    moveWalk(root), moveFly(root), moveTakeOff(root), moveLand(root),
  ];
}

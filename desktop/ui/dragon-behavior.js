// MRK-185: osobnost v řeči těla draka. Čisté funkce bez DOM a bez three.js – runtime (mascot3d.js) i test
// (scripts/dragon/behavior.test.mjs) počítají stejně. Osobnost řídí jen klidové akce (co, jak často, jak výrazně);
// výraz (přemýšlí, varování, chyba, spánek) má vždy přednost a osobnost ho nemění.

/** Výchozí profil = backend/jarvis_personality.py (DEFAULTS). */
export const DEFAULT_TRAITS = Object.freeze({
  curiosity: 70,
  playfulness: 65,
  sarcasm: 45,
  talkativeness: 30,
  autonomy: 85,
  expressiveness: 45,
});

/** Kolik posledních akcí se nesmí hned opakovat. */
export const HISTORY = 3;

/**
 * Váha klidové akce = základ + vliv rysu. Vzácné akce mají malý základ i strop, aby se neomrzely.
 * `trait` = který rys akci zvýhodňuje (zvědavost: rozhlížení a křídlo; hravost: ocas, protažení, otřepání).
 */
export const VARIANTS = Object.freeze({
  Idle_Look: { trait: "curiosity", base: 1, gain: 2 },
  Idle_WingCheck: { trait: "curiosity", base: 0.6, gain: 1.4 },
  Idle_TailWag: { trait: "playfulness", base: 0.5, gain: 2 },
  Idle_Stretch: { trait: "playfulness", base: 0.8, gain: 0.8 },
  Idle_Yawn: { trait: null, base: 0.7, gain: 0 },
  Idle_Shake: { trait: "playfulness", base: 0.1, gain: 0.5, rare: true },
});

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const lerp = (a, b, k) => a + (b - a) * k;

/** Profil z agenta → bezpečné rysy 0–100 (chybějící/poškozené = výchozí). */
export function normalizeTraits(raw) {
  const out = { ...DEFAULT_TRAITS };
  if (raw && typeof raw === "object") {
    for (const k of Object.keys(DEFAULT_TRAITS)) {
      const v = Number(raw[k]);
      if (Number.isFinite(v)) out[k] = Math.min(100, Math.max(0, Math.round(v)));
    }
  }
  return out;
}

/**
 * Váhy akcí pro profil. Neznámé klipy (starší/novější model) mají neutrální váhu 1. Volitelný `life` (MRK-180)
 * váhy ještě násobí podle denní doby a únavy.
 */
export function variantWeights(names, traits, life = null) {
  const t = normalizeTraits(traits);
  return Object.fromEntries(
    names.map((n) => {
      const v = VARIANTS[n];
      const w = v ? v.base + (v.trait ? (v.gain * t[v.trait]) / 100 : 0) : 1;
      return [n, life ? w * lifeFactor(n, life) : w];
    }),
  );
}

/**
 * Další klidová akce: vážený los mimo posledních `HISTORY` akcí (ochrana před opakováním). Když by nic nezbylo
 * (málo klipů), vynechá jen tu úplně poslední. `rand` = 0..1 (testy dosazují pevnou hodnotu).
 */
export function pickVariant(names, traits, history = [], rand = Math.random, life = null) {
  if (!names.length) return null;
  const recent = history.slice(-HISTORY);
  let pool = names.filter((n) => !recent.includes(n));
  if (!pool.length) pool = names.filter((n) => n !== history[history.length - 1]);
  if (!pool.length) pool = names;
  const w = variantWeights(pool, traits, life);
  const total = pool.reduce((sum, n) => sum + w[n], 0);
  let r = rand() * total;
  for (const n of pool) {
    r -= w[n];
    if (r < 0) return n;
  }
  return pool[pool.length - 1];
}

/** Paměť posledních akcí (nová na konec, drží `HISTORY` položek). */
export function remember(history, name) {
  return [...history, name].slice(-HISTORY);
}

/**
 * Pauza mezi klidovými akcemi (s) podle samostatnosti. Výchozí 85 = původních 20–60 s; 0 = drak skoro jen
 * sedí (80–240 s), 100 = nejživější (15–45 s).
 */
export function variantGap(traits, rand = Math.random) {
  const a = normalizeTraits(traits).autonomy;
  const f = a <= 85 ? lerp(4, 1, a / 85) : lerp(1, 0.75, (a - 85) / 15);
  return (20 + rand() * 40) * f;
}

/**
 * Velikost pohybu klidové akce (váha klipu proti klidové póze) podle expresivity: 0 = jen naznačí (0,55),
 * výchozí 45 = 0,9, 100 = plný pohyb. Výrazy a spánek se nemíchají – jen klidové akce a reakce na klik.
 */
export function motionWeight(traits) {
  const e = normalizeTraits(traits).expressiveness;
  return e <= 45 ? lerp(0.55, 0.9, e / 45) : lerp(0.9, 1, (e - 45) / 55);
}

/** Jak moc hlava sleduje kurzor (zvědavost): 0 → 0,2, výchozí 70 → ~0,45 (původní), 100 → 0,56. */
export function lookGain(traits) {
  return 0.2 + (0.36 * normalizeTraits(traits).curiosity) / 100;
}

/** Po reakci na klik občas ještě zavrtí ocasem (hravost nad 50; výchozí 65 → 18 %). */
export function clickFollowUp(traits, rand = Math.random) {
  const p = clamp01((normalizeTraits(traits).playfulness - 50) / 50) * 0.6;
  return rand() < p ? "Idle_TailWag" : null;
}

/** Ukázková reakce po změně profilu: akce, kterou nový profil zvýhodňuje nejvíc (bez náhody). */
export function previewVariant(names, traits) {
  const w = variantWeights(names, traits);
  let best = null;
  for (const n of names) {
    if (VARIANTS[n]?.rare) continue; // vzácná akce není typická ukázka
    if (best === null || w[n] > w[best]) best = n;
  }
  return best;
}

/**
 * MRK-180: průběh klidové akce smíchané s klidovou smyčkou podle času klipu (ne hodin). Klip je LoopOnce se
 * zastavením na konci, takže zpomalený mixer (noc, únava) akci prodlouží a dohraje celou: `k` = váha akce
 * (expresivita × náběh/doběh), `done` = klip dohrál.
 */
export function mixStep(clipTime, duration, weight, fade) {
  if (clipTime >= duration) return { k: 0, done: true };
  return { k: weight * blend(clipTime, duration, fade), done: false };
}

/** Plynulé prolnutí váhy během akce: náběh a doběh `fade` s, mezi tím plná váha. */
export function blend(elapsed, duration, fade) {
  if (elapsed <= 0 || elapsed >= duration) return 0;
  return clamp01(Math.min(elapsed / fade, (duration - elapsed) / fade, 1));
}

// ---------- MRK-180: drak žije s PC (denní doba, únava, návrat, kurzor) ----------
// `life` posílá agent v mascot_state (agent-core/src/life.rs): { daypart, fatigue 0–100, away, return_rev }.
// Mění jen klidové chování; výraz (přemýšlí, varování, chyba, spánek) má dál přednost.

export const DAYPARTS = Object.freeze(["morning", "day", "evening", "night"]);
/** Jak dlouho po návratu k PC drak ještě stihne přivítat (= agent-core WELCOME_SECONDS). */
export const WELCOME_WINDOW = 20;
/** Kurzor stojí nad drakem tak dlouho (s) → zvědavě nakloní hlavu. */
export const TILT_AFTER = 2;
/** Pomalé přejíždění aspoň tak dlouho (s) → „hlazení“. */
export const PET_AFTER = 0.6;
// rychlost kurzoru v polovinách okna za sekundu: pod STILL stojí, mezi STILL a PET_MAX hladí, nad tím jen přejíždí
const STILL_SPEED = 0.08;
const PET_MAX = 1.6;
// pohyby od sebe dál než tohle (s) nejsou jeden tah
const STROKE_BREAK = 0.3;

/** Stav z agenta → bezpečný tvar (chybějící/poškozený = den, bez únavy). */
export function normalizeLife(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const f = Number(r.fatigue);
  const rev = Number(r.return_rev);
  return {
    daypart: DAYPARTS.includes(r.daypart) ? r.daypart : "day",
    fatigue: Number.isFinite(f) ? Math.min(100, Math.max(0, Math.round(f))) : 0,
    away: r.away === true,
    returnRev: Number.isFinite(rev) ? rev : 0,
  };
}

// násobky vah klidových akcí podle denní doby: ráno se protahuje, večer a v noci zívá a míň dovádí
const DAYPART_WEIGHTS = {
  morning: { Idle_Stretch: 2.5, Idle_Yawn: 0.8 },
  day: {},
  evening: { Idle_Yawn: 2, Idle_Shake: 0.6 },
  night: { Idle_Yawn: 3, Idle_TailWag: 0.5, Idle_Shake: 0.3, Idle_Stretch: 0.7 },
};

/** Násobek váhy akce podle života kolem PC (denní doba × únava). */
export function lifeFactor(name, life) {
  const l = normalizeLife(life);
  const f = l.fatigue / 100;
  let k = DAYPART_WEIGHTS[l.daypart][name] ?? 1;
  if (name === "Idle_Yawn") k *= 1 + 2 * f; // unavený víc zívá
  if (name === "Idle_TailWag" || name === "Idle_Shake") k *= 1 - 0.6 * f; // a míň dovádí
  return k;
}

/** Pauza mezi klidovými akcemi × tohle: v noci a s únavou delší, když uživatel není u PC, skoro nic nedělá. */
export function lifeGapFactor(life) {
  const l = normalizeLife(life);
  if (l.away) return 4;
  const part = { morning: 0.9, day: 1, evening: 1.15, night: 1.6 }[l.daypart];
  return part * (1 + (0.8 * l.fatigue) / 100);
}

/** Rychlost klidových pohybů (timeScale mixeru): unavený a v noci línější, nejpomaleji 0,75. */
export function lifeSpeed(life) {
  const l = normalizeLife(life);
  return Math.max(0.75, 1 - (0.15 * l.fatigue) / 100 - (l.daypart === "night" ? 0.12 : 0));
}

/** Jas reaktoru v klidu: v noci tlumený, večer o kousek méně. */
export function lifeGlow(life) {
  return { morning: 1, day: 1, evening: 0.92, night: 0.72 }[normalizeLife(life).daypart];
}

/** Přivítání po návratu k PC: zvedne hlavu a zamává křídlem (Idle_WingCheck), u jiného modelu rozhlédnutí. */
export function welcomeVariant(names) {
  for (const n of ["Idle_WingCheck", "Idle_Look"]) if (names.includes(n)) return n;
  return names[0] ?? null;
}

/** Oslava milníku (MRK-191): vzácné oklepání, u jiného modelu zavrtění ocasem. */
export function celebrationVariant(names) {
  for (const n of ["Idle_Shake", "Idle_TailWag"]) if (names.includes(n)) return n;
  return null;
}

/** Jak dlouho oslava milníku počká na volnou chvíli (výraz „přemýšlí“, běžící animace), v s. */
export const CELEBRATE_WINDOW = 30;

/** Nová oslava milníku: nejdřív radostná reakce, pak vzácná animace. */
export function startCelebration(t) {
  return { step: 0, until: t + CELEBRATE_WINDOW };
}

/**
 * Krok oslavy milníku (MRK-191). Oslava přežije změnu výrazu – milník sám přepne náladu na „success“.
 * Hraje se v klidu i v radosti, jen když neběží jiný klip (`free`); spánek, varování a vypršení ji zruší.
 * Vrací { c, play }: play = "click" (radostná reakce), "variant" (oklepání) nebo null (počkat / konec).
 */
export function celebrationStep(c, t, mood, free, hasClick) {
  if (!c) return { c: null, play: null };
  if (t > c.until || mood === "sleep" || mood === "warning") return { c: null, play: null };
  if (!free || (mood !== "idle" && mood !== "success")) return { c, play: null };
  if (c.step === 0 && hasClick) return { c: { ...c, step: 1 }, play: "click" };
  return { c: null, play: "variant" };
}

/**
 * Hlazení jako jedna interakce (MRK-191): hystereze nad plynulou mírou hlazení `k` (0..1), aby
 * jedno pohlazení nezapočítalo víckrát. Vrací { petting, started } – `started` jen na náběžné hraně.
 */
export function petEdge(petting, k) {
  if (!petting && k >= 0.6) return { petting: true, started: true };
  if (petting && k <= 0.1) return { petting: false, started: false };
  return { petting, started: false };
}

/**
 * Sledování kurzoru nad drakem. `p` = {x, y} v -1..1 (null = kurzor odešel), `t` v s. Vrací nový stav:
 * kdy se naposledy pohnul (`moved`) a jak dlouho trvá souvislý pomalý tah (`stroke`).
 */
export function trackPointer(prev, p, t) {
  if (!p) return null;
  if (!prev) return { x: p.x, y: p.y, at: t, moved: t, stroke: 0 };
  const dt = t - prev.at;
  if (dt <= 0) return { ...prev, x: p.x, y: p.y };
  const speed = Math.hypot(p.x - prev.x, p.y - prev.y) / dt;
  let stroke = prev.stroke;
  if (speed > PET_MAX || dt > STROKE_BREAK) stroke = 0;
  else if (speed >= STILL_SPEED) stroke += dt;
  return { x: p.x, y: p.y, at: t, moved: speed >= STILL_SPEED ? t : prev.moved, stroke };
}

/** Co kurzor právě dělá: "pet" (pomalé hlazení), "tilt" (stojí nad drakem ≥ 2 s) nebo null. */
export function pointerGesture(track, t) {
  if (!track) return null;
  if (track.stroke >= PET_AFTER && t - track.at < STROKE_BREAK) return "pet";
  if (t - track.moved >= TILT_AFTER) return "tilt";
  return null;
}

// ---------- MRK-188: pohyb po ploše ----------

/**
 * Natočení draka podle cesty (agent posílá směr -1 vlevo / 1 vpravo): doleva zrcadlově (-viewYaw), doprava a
 * v klidu výchozí 3/4 pohled. Směr 0 během cesty (vzlet na místě) natočení nemění.
 */
export function roamFacing(dir, currentYaw, viewYaw, phase) {
  if (!phase || phase === "rest") return viewYaw;
  if (dir < 0) return -viewYaw;
  if (dir > 0) return viewYaw;
  return currentYaw;
}

/**
 * MRK-200: náklon v letu – v rovině obrazovky se drak nakloní do směru letu (vršek napřed), při chůzi jen
 * nepatrně; přistání a klid ho srovnají. MRK-201: plachtění stejně jako let (větší náklon by vytlačil křídla z výřezu kamery). Kladné = proti směru hodinových ručiček (doleva).
 */
export const ROAM_BANK = { fly: 0.16, glide: 0.16, take_off: 0.1, walk: 0.03 };
export function roamBank(phase, dir) {
  const k = ROAM_BANK[phase] || 0;
  return dir < 0 ? k : dir > 0 ? -k : 0;
}

// ── MRK-199: vzhled 2 – výrazy očí, víčka podle únavy, barva reaktoru ──

/** Výraz očí pro náladu z agenta (uzly Eye_*_<Výraz> v modelu); neznámá nálada = otevřené oči. */
export const EYE_FOR_MOOD = {
  idle: "open", thinking: "focus", success: "happy", warning: "wide", error: "stern", sleep: "closed",
};
export function eyeExpr(mood) {
  return EYE_FOR_MOOD[mood] || "open";
}

/** Zornice jsou vidět jen u výrazů s otevřeným okem (ne u úsměvu ani zavřených očí). */
export function pupilVisible(expr) {
  return expr === "open" || expr === "focus" || expr === "wide" || expr === "stern";
}

/** Horní mez otevření očí: unavený drak má víčka přivřená (až o 30 %), v klidu v noci o kousek víc. */
export function eyeOpenness(life, mood) {
  if (mood !== "idle" && mood !== "thinking") return 1;
  const l = normalizeLife(life);
  return 1 - (0.3 * l.fatigue) / 100 - (mood === "idle" && l.daypart === "night" ? 0.08 : 0);
}

/** Posun zornice (v jednotkách modelu) za kurzorem; ukazatel x, y v rozsahu −1..1 jako v mascot3d.js, mimo okno střed. */
export function pupilOffset(pointer) {
  if (!pointer) return { x: 0, y: 0 };
  const c = (v) => Math.max(-1, Math.min(1, Number(v) || 0));
  return { x: 0.012 * c(pointer.x), y: -0.008 * c(pointer.y) }; // y obrazovky roste dolů
}

/** Barvy reaktoru, které si uživatel může vybrat (klidová barva; výrazy úspěch/pozor/chyba zůstávají). */
export const REACTOR_COLORS = {
  cyan: 0x00d9ff, blue: 0x3b82f6, violet: 0xa855f7, green: 0x22c55e, amber: 0xf59e0b, red: 0xef4444, white: 0xe5f0ff,
};
export function reactorHex(name) {
  return REACTOR_COLORS[name] ?? REACTOR_COLORS.cyan;
}

// MRK-205: režim výkonu z nastavení draka. Plynulý = dosavadní limit (30 při pohybu a přechodech, 15 v klidu,
// 8 ve spánku), úsporný kreslí méně snímků a v nižším rozlišení (bez dvojnásobku na displejích s vysokým DPI).
export const POWER_MODES = Object.freeze({
  smooth: Object.freeze({ active: 30, idle: 15, sleep: 8, maxPixelRatio: 2 }),
  saver: Object.freeze({ active: 20, idle: 10, sleep: 6, maxPixelRatio: 1 }),
});
export function powerMode(name) {
  return POWER_MODES[name] || POWER_MODES.smooth;
}
export function frameRate(busy, mood, power) {
  const m = powerMode(power);
  return busy ? m.active : mood === "sleep" ? m.sleep : m.idle;
}
export function pixelRatio(devicePixelRatio, power) {
  return Math.min(devicePixelRatio || 1, powerMode(power).maxPixelRatio);
}

// ── MRK-246: vrstvené reakce – jeden řadič hlavní pózy a slučitelných jemných vrstev ──
// Hlavní pózu volí `moodTransition` podle priorit (přechod > pohyb > reakce > spánek > klid); jemné vrstvy nad klipem
// (sledování kurzoru hlavou a zornicemi, mrkání, gesta naklonění/hlazení) povolí `poseLayers` jen tam, kde nebojují
// s tím, co právě dělá hlavní póza. Žádný paralelní engine: mascot3d.js dál hraje klipy, tady se jen rozhoduje.

/** Přechodové klipy: mají začátek a konec v jiné póze (ulehnutí, vstávání, vzlet, přistání) – nepřerušují se. */
export const TRANSITION_CLIPS = Object.freeze(["Sleep_Enter", "Sleep_Exit", "Move_TakeOff", "Move_Land"]);
/** Klipy, které samy řídí pohled hlavy (rozhlédnutí, zívnutí, protažení…): sledování kurzoru se nad nimi stáhne. */
export const GAZE_CLIPS = Object.freeze([
  "Idle_Look", "Idle_Yawn", "Idle_Stretch", "Idle_Shake", "React_Click", ...TRANSITION_CLIPS,
]);
export const POSE_PRIORITY = Object.freeze({ transition: 4, move: 3, reaction: 2, sleep: 1, rest: 0 });
const REACTION_MOODS = new Set(["success", "warning", "error"]);

/** Druh hlavní pózy podle výrazu a toho, co právě hraje (jednorázový klip `clip`, cesta `roaming`). */
export function poseKind({ mood, clip = null, roaming = false }) {
  if (clip && TRANSITION_CLIPS.includes(clip)) return "transition";
  if (roaming) return "move";
  if (clip === "React_Click" || REACTION_MOODS.has(mood)) return "reaction";
  if (mood === "sleep") return "sleep";
  return "rest";
}

/**
 * Jak hlavní póza přejde na nový výraz. `onceClip` = právě běžící jednorázový klip (nebo null).
 * - "instant": první snímek / omezený pohyb – rovnou cílový postoj;
 * - "enter" / "exit": ulehnout / nejdřív zvednout hlavu a posadit se, pak teprve postoj nového výrazu;
 * - "finish": běží přechod (vstávání, přistání) – dohraje se a skončí rovnou v postoji nového výrazu;
 * - "blend": prolnutí ze stávajícího klipu.
 */
export function moodTransition({ was, next, onceClip = null, instant = false, hasEnter = true, hasExit = true }) {
  if (instant || !was) return "instant";
  if (next === "sleep" && hasEnter) return onceClip === "Sleep_Enter" ? "finish" : "enter";
  if (was === "sleep" && hasExit && onceClip !== "Sleep_Exit") return "exit";
  if (onceClip === "Sleep_Exit" || onceClip === "Move_Land") return "finish";
  return "blend";
}

/**
 * Cílové váhy jemných vrstev pro hlavní pózu (0..1, mascot3d.js k nim plynule dojíždí):
 * - `look`: hlava a zornice za kurzorem – plně v klidu, méně v reakci a za letu, nic při přechodu a ve spánku; nad
 *   klidovou akcí, která sama hýbe hlavou (`mixClip` s vahou `mixK`), se stáhne;
 * - `blink`: mrkání jen u otevřených očí a mimo přechod (víčka řídí ulehání/vstávání);
 * - `gestures`: naklonění hlavy a hlazení jen v čistém klidu bez běžící akce.
 */
export const LOOK_FOR_POSE = Object.freeze({ rest: 1, reaction: 0.6, move: 0.35, sleep: 0, transition: 0 });
export function poseLayers({ mood, clip = null, roaming = false, mixClip = null, mixK = 0 }) {
  const kind = poseKind({ mood, clip, roaming });
  let look = LOOK_FOR_POSE[kind];
  if (clip && GAZE_CLIPS.includes(clip)) look = 0;
  if (mixClip && GAZE_CLIPS.includes(mixClip)) look *= 1 - 0.85 * Math.min(1, Math.max(0, mixK));
  const blink = kind !== "transition" && kind !== "sleep" && (mood === "idle" || mood === "thinking" || mood === "warning");
  return { kind, look, blink, gestures: kind === "rest" && mood === "idle" && !clip && !mixClip };
}

/**
 * Plynulý doběh klidové akce, kterou přerušil výraz, klik nebo cesta: z její aktuální váhy `from` k nule za `fade` s
 * (místo okamžitého zastavení, které by pózu trhlo). Vrací váhu a jestli už doběhla.
 */
export function releaseStep(from, elapsed, fade) {
  const k = fade > 0 ? Math.max(0, from * (1 - elapsed / fade)) : 0;
  return { k, done: k <= 0 };
}

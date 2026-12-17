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

/** Váhy akcí pro profil. Neznámé klipy (starší/novější model) mají neutrální váhu 1. */
export function variantWeights(names, traits) {
  const t = normalizeTraits(traits);
  return Object.fromEntries(
    names.map((n) => {
      const v = VARIANTS[n];
      if (!v) return [n, 1];
      return [n, v.base + (v.trait ? (v.gain * t[v.trait]) / 100 : 0)];
    }),
  );
}

/**
 * Další klidová akce: vážený los mimo posledních `HISTORY` akcí (ochrana před opakováním). Když by nic nezbylo
 * (málo klipů), vynechá jen tu úplně poslední. `rand` = 0..1 (testy dosazují pevnou hodnotu).
 */
export function pickVariant(names, traits, history = [], rand = Math.random) {
  if (!names.length) return null;
  const recent = history.slice(-HISTORY);
  let pool = names.filter((n) => !recent.includes(n));
  if (!pool.length) pool = names.filter((n) => n !== history[history.length - 1]);
  if (!pool.length) pool = names;
  const w = variantWeights(pool, traits);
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

/** Plynulé prolnutí váhy během akce: náběh a doběh `fade` s, mezi tím plná váha. */
export function blend(elapsed, duration, fade) {
  if (elapsed <= 0 || elapsed >= duration) return 0;
  return clamp01(Math.min(elapsed / fade, (duration - elapsed) / fade, 1));
}

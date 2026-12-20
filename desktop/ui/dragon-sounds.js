// MRK-189: neverbální zvuky draka – mechanické zavrnění při pohlazení, zívnutí, křídla, radost a probuzení.
// Žádné soubory ani mikrofon: krátké zvuky se syntetizují za běhu přes Web Audio (vlastní kód, bez licencí třetích
// stran). Spouští je runtime klipů v mascot3d.js (událost jarvis-sound s názvem podnětu) – druhý plánovač tu není.
// Pravidla (čistá funkce `decide`): jen se zapnutými zvuky a nenulovou hlasitostí, ne v tichu (noc / Nerušit /
// celá obrazovka podle volby), ne ve skrytém okně, nikdy přes sebe a každý podnět s vlastní prodlevou.

/** Podnět z klipu → zvuk. Prodleva (s) brání opakování při rychlých změnách stavu. */
export const CUES = {
  pet: { sound: "purr", cooldown: 8 },
  yawn: { sound: "yawn", cooldown: 20 },
  sleep: { sound: "yawn", cooldown: 20 },
  wake: { sound: "wake", cooldown: 20 },
  take_off: { sound: "wings", cooldown: 3 },
  land: { sound: "land", cooldown: 3 },
  success: { sound: "chirp", cooldown: 5 },
};

/** Varianty každého zvuku (výška, délka) – po sobě nikdy stejná. */
export const VARIANTS = {
  purr: [{ pitch: 1, len: 1.3 }, { pitch: 0.92, len: 1.6 }, { pitch: 1.08, len: 1.1 }],
  yawn: [{ pitch: 1, len: 1.2 }, { pitch: 0.9, len: 1.4 }, { pitch: 1.1, len: 1.0 }],
  wake: [{ pitch: 1, len: 0.45 }, { pitch: 1.12, len: 0.4 }, { pitch: 0.94, len: 0.5 }],
  wings: [{ pitch: 1, len: 0.6 }, { pitch: 0.9, len: 0.7 }, { pitch: 1.1, len: 0.55 }],
  land: [{ pitch: 1, len: 0.35 }, { pitch: 0.88, len: 0.4 }],
  chirp: [{ pitch: 1, len: 0.32 }, { pitch: 1.12, len: 0.28 }, { pitch: 0.9, len: 0.36 }],
};

/** Stav pravidel: kdy naposledy který podnět, do kdy hraje zvuk a poslední varianta každého zvuku. */
export const initialState = () => ({ lastCue: {}, busyUntil: 0, lastVariant: {} });

/**
 * Zahrát? Vrací { play: false, why } nebo { play: true, sound, variant, gain, state } (nový stav).
 * `settings` = { on, volume 0–100, quiet } z agenta, `hidden` = okno schované, `rand` = 0..1.
 */
export function decide(state, cue, now, settings, hidden, rand) {
  const c = CUES[cue];
  if (!c) return { play: false, why: "unknown" };
  if (!settings?.on || !(settings.volume > 0)) return { play: false, why: "off" };
  if (settings.quiet) return { play: false, why: "quiet" };
  if (hidden) return { play: false, why: "hidden" };
  if (now < state.busyUntil) return { play: false, why: "overlap" };
  const last = state.lastCue[cue];
  if (last !== undefined && now - last < c.cooldown) return { play: false, why: "cooldown" };
  const variants = VARIANTS[c.sound];
  const prev = state.lastVariant[c.sound];
  let i = Math.min(variants.length - 1, Math.floor(rand * variants.length));
  if (variants.length > 1 && i === prev) i = (i + 1) % variants.length;
  const variant = variants[i];
  return {
    play: true,
    sound: c.sound,
    variant,
    gain: Math.min(1, settings.volume / 100) * 0.35, // nikdy hlasitě: drak je na ploše, ne v reproduktorech hry
    state: {
      lastCue: { ...state.lastCue, [cue]: now },
      busyUntil: now + variant.len + 0.1,
      lastVariant: { ...state.lastVariant, [c.sound]: i },
    },
  };
}

// ---------- syntéza ----------

function noiseBuffer(ctx, seconds) {
  const buf = ctx.createBuffer(1, Math.max(1, Math.floor(ctx.sampleRate * seconds)), ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

function envelope(ctx, gain, t0, len, attack = 0.04, release = 0.12) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + attack);
  g.gain.setValueAtTime(gain, Math.max(t0 + attack, t0 + len - release));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
  return g;
}

/** Postaví a spustí jeden zvuk. Vrací uzly k úklidu (testy volají s falešným kontextem). */
export function synth(ctx, out, sound, v, gain) {
  const t0 = ctx.currentTime + 0.01;
  const len = v.len;
  const env = envelope(ctx, gain, t0, len);
  env.connect(out);
  const nodes = [env];
  const osc = (type, freq) => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    nodes.push(o);
    return o;
  };
  if (sound === "purr") {
    // mechanické předení: nízký pila-tón modulovaný ~22 Hz, jemně filtrovaný
    const base = osc("sawtooth", 55 * v.pitch);
    const lfo = osc("sine", 22 * v.pitch);
    const depth = ctx.createGain();
    depth.gain.value = 0.5;
    const am = ctx.createGain();
    am.gain.value = 0.5;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 420;
    lfo.connect(depth).connect(am.gain);
    base.connect(am).connect(lp).connect(env);
    nodes.push(depth, am, lp);
  } else if (sound === "yawn") {
    // zívnutí: klesající tón přes „samohláskový“ filtr
    const o = osc("triangle", 420 * v.pitch);
    o.frequency.exponentialRampToValueAtTime(150 * v.pitch, t0 + len);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(900, t0);
    bp.frequency.linearRampToValueAtTime(500, t0 + len);
    bp.Q.value = 2;
    o.connect(bp).connect(env);
    nodes.push(bp);
  } else if (sound === "wake" || sound === "chirp") {
    // probuzení / radost: krátké stoupající cvrnknutí (radost dvoutónově)
    const o = osc("sine", (sound === "wake" ? 330 : 660) * v.pitch);
    o.frequency.exponentialRampToValueAtTime((sound === "wake" ? 620 : 990) * v.pitch, t0 + len * 0.6);
    if (sound === "chirp") o.frequency.setValueAtTime(1320 * v.pitch, t0 + len * 0.6);
    o.connect(env);
  } else {
    // křídla / dosednutí: filtrovaný šum v rázech (máchnutí), dosednutí jedním tlumeným rázem
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer(ctx, len);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = (sound === "land" ? 380 : 900) * v.pitch;
    const beats = ctx.createGain();
    const flaps = sound === "land" ? 1 : 3;
    beats.gain.setValueAtTime(0, t0);
    for (let k = 0; k < flaps; k++) {
      const at = t0 + (k * len) / flaps;
      beats.gain.linearRampToValueAtTime(1, at + 0.05);
      beats.gain.linearRampToValueAtTime(0.05, at + len / flaps);
    }
    src.connect(lp).connect(beats).connect(env);
    nodes.push(src, lp, beats);
  }
  for (const n of nodes) if (typeof n.start === "function") n.start(t0);
  for (const n of nodes) if (typeof n.stop === "function") n.stop(t0 + len + 0.05);
  return nodes;
}

// ---------- napojení na postavičku ----------

function mount() {
  const jarvis = document.getElementById("jarvis");
  if (!jarvis) return;
  let ctx = null;
  let broken = false; // bez zvukového zařízení / bez Web Audio: tiše nic, drak žije dál
  let state = initialState();
  const settings = () => {
    try {
      return JSON.parse(jarvis.dataset.sound || "null");
    } catch {
      return null;
    }
  };
  const audio = () => {
    if (ctx || broken) return ctx;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = AC ? new AC() : null;
      if (!ctx) broken = true;
    } catch {
      broken = true;
    }
    return ctx;
  };
  jarvis.addEventListener("jarvis-sound", (e) => {
    const cue = e.detail?.cue;
    const now = performance.now() / 1000;
    const d = decide(state, cue, now, settings(), document.hidden, Math.random());
    if (!d.play) return;
    const c = audio();
    if (!c) return;
    state = d.state;
    try {
      if (c.state === "suspended") c.resume().catch(() => {});
      synth(c, c.destination, d.sound, d.variant, d.gain);
    } catch {
      broken = true; // zařízení zmizelo: dál nic nehraje (zkusí se po restartu postavičky)
    }
  });
  // WebView může zvuk pustit až po první interakci – kliknutí / pohlazení draka kontext probudí
  jarvis.addEventListener("pointerdown", () => {
    if (settings()?.on) audio()?.resume?.().catch(() => {});
  });
}

if (typeof document !== "undefined") mount();

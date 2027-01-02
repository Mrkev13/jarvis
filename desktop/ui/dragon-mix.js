// MRK-246: klidová akce smíchaná s klidovou smyčkou (rozhlédnutí, zívnutí…) – vyčleněno z mascot3d.js (P16).
// Váha akce podle expresivity, smyčka pod ní dál dýchá (MRK-185). Přerušená akce (nový výraz, klik, cesta) se
// nezastaví naráz: doběhne z aktuální váhy k nule (`release`), zatímco hlavní póza už prolíná do nového klipu.
import { mixStep, releaseStep } from "./dragon-behavior.js";

/** `onEnd(action)` se volá při ukončení (i přerušení), `fade` = délka prolnutí v s. */
export function createIdleMix(fade, onEnd = () => {}) {
  let mix = null; // { action, base, weight, release?: { from, at } }
  const end = () => {
    if (!mix) return;
    mix.action.stop();
    mix.base.setEffectiveWeight(1);
    const { action } = mix;
    mix = null;
    onEnd(action);
  };
  return {
    /** Běží (i doběhem po přerušení) – klidové akce, oslava ani „nuda“ se nespouští. */
    get busy() {
      return !!mix;
    },
    /** Akce, která právě opravdu hraje (ne dobíhající po přerušení) – pro vrstvy a přivření očí. */
    get playing() {
      return mix && !mix.release ? mix.action : null;
    },
    get weight() {
      return mix ? mix.action.getEffectiveWeight() : 0;
    },
    play(action, base, weight) {
      action.reset().setEffectiveWeight(0).play();
      mix = { action, base, weight }; // konec podle času klipu (mixStep), ne hodin
    },
    end,
    release(t) {
      if (!mix || mix.release) return;
      mix.release = { from: mix.action.getEffectiveWeight(), at: t };
    },
    /** Každý snímek. Vrací true, když akce právě sama dohrála (ne po přerušení). */
    step(t, force) {
      if (!mix) return false;
      // čas klipu, ne hodiny: zpomalený mixer (noc, únava) akci prodlouží, ale dohraje ji celou
      const step = mix.release
        ? releaseStep(mix.release.from, t - mix.release.at, fade)
        : mixStep(mix.action.time, mix.action.getClip().duration, mix.weight, fade);
      const natural = !mix.release;
      if (force || step.done) {
        end();
        return natural;
      }
      mix.action.setEffectiveWeight(step.k);
      mix.base.setEffectiveWeight(1 - step.k);
      return false;
    },
  };
}

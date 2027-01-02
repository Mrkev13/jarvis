// MRK-242: čisté funkce editoru profilů akcí (okno nastavení). Kontrolu, která platí, dělá agent
// (agent-core/src/profiles.rs) – tady jen popisy a úpravy rozpracovaného seznamu. Testy: scripts/dragon/dragon.test.mjs.

export const STEP_KINDS = [
  { kind: "launch_app", label: "Spustit aplikaci" },
  { kind: "open_hub", label: "Otevřít stránku Hubu" },
  { kind: "open_link", label: "Otevřít odkaz (https)" },
  { kind: "focus", label: "Zapnout soustředění" },
];

/** Popis kroku – stejný text jako výsledek z agenta. */
export function stepLabel(step, apps = [], pages = []) {
  switch (step?.kind) {
    case "launch_app": {
      const app = apps.find((a) => a.id === step.app_id);
      return `Spustit ${app ? app.name : step.app_id}`;
    }
    case "open_hub": {
      const page = pages.find(([p]) => p === step.page);
      return `Otevřít v Hubu: ${page ? page[1] : step.page}`;
    }
    case "open_link": {
      const host = String(step.url || "").replace(/^https:\/\//, "").split(/[/?#]/)[0];
      return `Otevřít odkaz: ${host}`;
    }
    case "focus":
      return `Soustředění na ${step.minutes} min`;
    default:
      return "Neznámý krok";
  }
}

/** Nový krok z formuláře „přidat krok“; null = neplatný vstup (nic se nepřidá). */
export function makeStep(kind, value, { apps = [], pages = [], minutes = [] } = {}) {
  const v = String(value ?? "").trim();
  if (kind === "launch_app") return apps.some((a) => a.id === v) ? { kind, app_id: v } : null;
  if (kind === "open_hub") return pages.some(([p]) => p === v) ? { kind, page: v } : null;
  if (kind === "open_link") return /^https:\/\/[^\s@/?#]+(?:[/?#]\S*)?$/.test(v) && v.length <= 300 ? { kind, url: v } : null;
  if (kind === "focus") return minutes.includes(Number(v)) ? { kind, minutes: Number(v) } : null;
  return null;
}

/** Profil může zapnout soustředění jen jednou (agent by druhé odmítl). */
export function canAdd(profile, step) {
  if (!step) return false;
  if (profile.steps.length >= 8) return false;
  return !(step.kind === "focus" && profile.steps.some((s) => s.kind === "focus"));
}

/** Kopie seznamu (rozpracované úpravy nemění data z agenta). */
export const cloneProfiles = (profiles) => JSON.parse(JSON.stringify(profiles || []));

/** Shrnutí výsledku běhu pro řádek stavu. */
export function runSummary(run) {
  if (!run) return "";
  const failed = run.results.filter((r) => !r.ok).length;
  const head = run.active ? `Běží profil ${run.name}` : `Profil ${run.name} ukončen`;
  return failed ? `${head} – ${failed} z ${run.results.length} kroků selhalo` : `${head} – všechny kroky hotové`;
}

/**
 * Synchronizace uživatelské preference (localStorage ↔ `/preferences/{key}`) bez Reactu, aby šla testovat
 * s falešným API a časovačem. Používá ji menu (MRK-228) i rozložení Řídicího centra (MRK-231).
 *
 * Pravidla:
 * - lokální úprava se hned zapíše do lokální kopie a s krátkým zpožděním odešle (PUT, reset = DELETE);
 * - dokud server úpravu nepotvrdí, je „neodeslaná" – načtení ze serveru (i opakované po výpadku) ji nepřepíše,
 *   místo toho ji odešle znovu (Codex review #241: GET fail → PUT fail → retry GET nesmí vrátit staré menu);
 * - zápisy na server jdou po jednom; úprava během běžícího zápisu se odešle hned po něm (poslední verze vyhrává).
 */
export type PreferenceSyncDeps = {
  readRaw: () => string | null;
  writeRaw: (raw: string | null) => void;
  fetchRemote: () => Promise<unknown>;
  putRemote: (value: unknown) => Promise<unknown>;
  deleteRemote: () => Promise<unknown>;
  normalize: (value: unknown) => string | null;
  onError: (failed: boolean) => void;
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  delayMs?: number;
  /**
   * Server nic nemá, ale zařízení má lokální kopii → vrátí její normalizovanou podobu, která se převezme
   * a odešle na server (první načtení po zavedení serverové preference). Bez funkce = výchozí stav i lokálně.
   */
  adoptLocal?: (localRaw: string) => string | null;
  /** Načtení ze serveru skončilo (úspěchem i chybou) – stránka už nemusí čekat na server. */
  onSettled?: () => void;
};

export type PreferenceSync = {
  pull: () => Promise<void>;
  save: (raw: string | null) => void;
  retry: () => Promise<void>;
  pushNow: () => Promise<void>;
  hasUnsent: () => boolean;
};

export function createPreferenceSync(deps: PreferenceSyncDeps): PreferenceSync {
  const delay = deps.delayMs ?? 300;
  let pullState: "idle" | "running" | "done" | "failed" = "idle";
  let version = 0; // zvýší se při každé lokální úpravě
  let confirmed = 0; // verze, kterou server naposledy potvrdil
  let timer: unknown = null;

  const hasUnsent = () => version !== confirmed;

  // Zápisy na server jdou po jednom (Codex review #241): běží-li PUT/DELETE, další volání se jen připojí a smyčka
  // po dokončení odešle poslední lokální verzi – starší požadavek tak nikdy nedoběhne až po novějším.
  let inFlight: Promise<void> | null = null;

  async function sendLoop() {
    while (hasUnsent()) {
      const sending = version;
      const raw = deps.readRaw();
      try {
        if (raw) await deps.putRemote(JSON.parse(raw));
        else await deps.deleteRemote();
        confirmed = sending;
        deps.onError(false);
      } catch {
        deps.onError(true);
        return; // neodeslané zůstane neodeslané – „Zkusit znovu“ / další úprava to zkusí znovu
      }
    }
  }

  function pushNow(): Promise<void> {
    if (timer !== null) {
      deps.cancel(timer);
      timer = null;
    }
    if (!inFlight) {
      inFlight = sendLoop().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  function schedulePush() {
    if (timer !== null) deps.cancel(timer);
    timer = deps.schedule(() => {
      timer = null;
      void pushNow();
    }, delay);
  }

  async function pull() {
    if (pullState === "running" || pullState === "done") return;
    pullState = "running";
    try {
      const value = await deps.fetchRemote();
      pullState = "done";
      if (hasUnsent()) {
        // neodeslaná lokální úprava má přednost před (starším) stavem serveru
        schedulePush();
        deps.onSettled?.();
        return;
      }
      const raw = deps.normalize(value);
      const local = deps.readRaw();
      if (raw === null && local !== null && deps.adoptLocal) {
        const adopted = deps.adoptLocal(local);
        if (adopted !== null) {
          // rozložení z tohoto zařízení se převezme na server (jako neodeslaná úprava → přežije i výpadek)
          version += 1;
          if (adopted !== local) deps.writeRaw(adopted);
          schedulePush();
          deps.onError(false);
          deps.onSettled?.();
          return;
        }
      }
      if (raw !== local) deps.writeRaw(raw); // server nic nemá = výchozí stav i na tomhle zařízení
      deps.onError(false);
    } catch {
      pullState = "failed";
      deps.onError(true);
    }
    deps.onSettled?.();
  }

  function save(raw: string | null) {
    version += 1;
    deps.writeRaw(raw);
    if (pullState !== "running") schedulePush(); // běžící pull ji po dokončení odešle sám (hasUnsent)
  }

  async function retry() {
    if (pullState === "failed") {
      pullState = "idle";
      await pull();
    } else {
      await pushNow();
    }
  }

  return { pull, save, retry, pushNow, hasUnsent };
}

/**
 * Sdílení do Inboxu z telefonu (MRK-236) – čistá logika bez Reactu (testy: share.test.mjs).
 *
 * Web Share Target (manifest `share_target`, GET /inbox/share?title=&text=&url=) umí Chrome na Androidu po instalaci
 * PWA. iOS Safari ho nepodporuje → stejná stránka bez parametrů slouží jako ruční alternativa (vložit / schránka).
 * Nic se neukládá samo: stránka ukáže náhled a uloží se až tlačítkem. Do AI se nic neposílá.
 *
 * Bezpečnost: odkaz bereme jen http(s) (žádné javascript:, data:, file: …), řídicí znaky se zahodí, text se
 * zobrazuje jako text (React escapuje). Idempotence: klíč pro jedno sdílení (query) drží sessionStorage, takže
 * obnovení stránky ani dvojklik nezaloží druhou položku (server: unikátní `client_key`).
 */

export const MAX_TEXT = 2000;
export const MAX_PARAM = 4000; // delší vstup se ořízne ještě před zpracováním (ochrana před obřími URL)

export interface SharedInput {
  title?: string | null;
  text?: string | null;
  url?: string | null;
}

export interface SharedDraft {
  text: string;          // co se uloží (název, text a odkaz – každý jen jednou)
  url: string | null;    // bezpečný odkaz (http/https) nebo null
  warnings: string[];    // viditelně v náhledu (zahozený odkaz, zkrácení)
  empty: boolean;
}

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;
const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/i;

function clean(value: string | null | undefined): string {
  return String(value ?? "").slice(0, MAX_PARAM).replace(/\r\n?/g, "\n").replace(CONTROL, "").trim();
}

/** Bezpečný odkaz: jen absolutní http(s) bez přihlašovacích údajů; jinak null. */
export function safeUrl(raw: string | null | undefined): string | null {
  const value = clean(raw);
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const href = parsed.href;
  return href.length <= 1000 ? href : null;
}

/** Sdílený obsah → text položky. Android často dává odkaz do `text` – nic se neopakuje dvakrát. */
export function composeShared(input: SharedInput): SharedDraft {
  const warnings: string[] = [];
  const title = clean(input.title).replace(/\s+/g, " ");
  const text = clean(input.text);
  const rawUrl = clean(input.url);
  let url = safeUrl(rawUrl);
  if (rawUrl && !url) warnings.push("Odkaz nemá adresu http(s) – uložím jen text.");
  if (!url) {
    const inText = text.match(URL_IN_TEXT)?.[0];
    url = inText ? safeUrl(inText.replace(/[.,;:)!?]+$/, "")) : null;
  }
  const parts: string[] = [];
  if (title && !text.includes(title) && title !== url) parts.push(title);
  if (text) parts.push(text);
  if (url && !parts.some((p) => p.includes(url!))) parts.push(url);
  let body = parts.join("\n").trim();
  if (body.length > MAX_TEXT) {
    body = body.slice(0, MAX_TEXT - 1).trimEnd() + "…";
    warnings.push("Text je delší než 2000 znaků – uložím zkrácený.");
  }
  return { text: body, url, warnings, empty: body.length < 2 };
}

/** Klíč idempotence pro jedno sdílení: stejná query v téže relaci = tentýž klíč. */
export function shareKey(storage: Pick<Storage, "getItem" | "setItem"> | null, query: string,
                         rand: () => string = () => globalThis.crypto.randomUUID()): string {
  const slot = `inbox-share:${query}`;
  const existing = safeGet(storage, slot) ?? memoryKeys.get(slot);
  if (existing && /^share-[A-Za-z0-9-]{8,58}$/.test(existing)) return existing;
  const key = `share-${rand().replace(/[^A-Za-z0-9-]/g, "").slice(0, 56)}`;
  // Review #285: plný (QuotaExceededError) nebo zakázaný storage nesmí uložení shodit – klíč drží paměť stránky.
  memoryKeys.set(slot, key);
  safeSet(storage, slot, key);
  return key;
}

const memoryKeys = new Map<string, string>();

/** getItem, který při nedostupném storage vrátí null místo výjimky. */
export function safeGet(storage: Pick<Storage, "getItem"> | null, slot: string): string | null {
  try {
    return storage?.getItem(slot) ?? null;
  } catch {
    return null;
  }
}

/** setItem, který chybu storage (kvóta, zákaz) tiše spolkne. */
export function safeSet(storage: Pick<Storage, "setItem"> | null, slot: string, value: string): void {
  try {
    storage?.setItem(slot, value);
  } catch {
    /* paměťový fallback stačí */
  }
}

/** Bylo už sdílení s touto query uložené (obnovení stránky po uložení)? */
export const savedSlot = (query: string) => `inbox-share-saved:${query}`;

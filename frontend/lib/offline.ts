/**
 * Offline režim pro Dnes a Inbox (varianta bez service workeru – MRK-24: SW dál nic necachuje ani nezachytává).
 *
 * - Snímek: poslední úspěšná odpověď GET /today (TTL 24 h) a GET /inbox?view=… (7 dní) v localStorage zařízení, s verzí
 *   tvaru; Dnes bez položek Financí a bez částek (`sanitizeForDevice`). Když
 *   spojení vypadne, stránka ukáže snímek s časem „data z …“. Odhlášení / vypršené přihlášení snímky i frontu smaže.
 * - Fronta zápisů: jen operace, které backend umí bezpečně zopakovat – zachycení do Inboxu (`client_key` → opakované
 *   odeslání vrátí tutéž položku) a hotovo / archivace / vrácení (`expected_updated_at` → po úspěchu by opakování
 *   skončilo 409 = už provedeno). Po návratu sítě se odešlou postupně v pořadí; žádná operace nevznikne dvakrát.
 *
 * Čistá logika bez Reactu (úložiště a odeslání se předávají) – testy: offline.test.mjs.
 */

export const OFFLINE_PREFIX = "standa-hub:offline:";
export const QUEUE_KEY = `${OFFLINE_PREFIX}queue`;
/** Verze tvaru snímku – jiná verze (starší build) se nečte, jen zahodí. */
export const SNAPSHOT_VERSION = 1;
/** TTL: Dnes je po dni bezcenný (24 h), Inbox se mění pomalu (7 dní). */
export const SNAPSHOT_TTL_MS = { today: 24 * 3600 * 1000, inbox: 7 * 24 * 3600 * 1000 } as const;
export const SNAPSHOT_MAX_AGE_MS = SNAPSHOT_TTL_MS.inbox;

export function ttlFor(key: string): number {
  return key === "today" || key.startsWith("today:") ? SNAPSHOT_TTL_MS.today : SNAPSHOT_TTL_MS.inbox;
}

// Částka s měnou („199 Kč“, „1 299,50 CZK“, „9,99 EUR“, „€5“) – do zařízení se neukládá (MRK-60 duch: Finance mimo).
const MONEY_RE = /(\d[\d\s\u00a0.,]*\s?(Kč|CZK|EUR|USD|€|\$))|([€$]\s?\d)/i;

/** Snímek Dnes bez Financí: vyhodí položky oblasti `finance` a z textů části s částkou (podtitul „Předplatné · 199 Kč · …“). */
export function sanitizeForDevice(value: unknown): unknown {
  if (typeof value === "string") {
    if (!MONEY_RE.test(value)) return value;
    const parts = value.split(" · ").filter((p) => !MONEY_RE.test(p));
    return parts.length ? parts.join(" · ") : "";
  }
  if (Array.isArray(value)) {
    return value.filter((v) => !(v && typeof v === "object" && (v as { area?: unknown }).area === "finance")).map(sanitizeForDevice);
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (o.area === "finance") return null;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sanitizeForDevice(v)]));
  }
  return value;
}
export const QUEUE_MAX = 50;

export type KV = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export type Snapshot<T> = { data: T; saved_at: string };

export type QueuedOp = {
  id: string;
  kind: "inbox_capture" | "inbox_action";
  path: string;
  body: Record<string, unknown>;
  label: string;
  created_at: string;
};

export type SendResult = "ok" | "conflict" | "rejected" | "retry";

function storage(): KV | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null; // zakázané úložiště (soukromý režim) → offline režim prostě není
  }
}

const snapshotKey = (key: string) => `${OFFLINE_PREFIX}snap:${key}`;

export function saveSnapshot<T>(key: string, data: T, now: Date = new Date(), kv: KV | null = storage()): void {
  if (!kv) return;
  try {
    kv.setItem(snapshotKey(key), JSON.stringify({ v: SNAPSHOT_VERSION, data: ttlFor(key) === SNAPSHOT_TTL_MS.today ? sanitizeForDevice(data) : data, saved_at: now.toISOString() }));
  } catch {
    // plné úložiště – snímek je jen pohodlí
  }
}

export function loadSnapshot<T>(key: string, now: Date = new Date(), kv: KV | null = storage()): Snapshot<T> | null {
  if (!kv) return null;
  try {
    const raw = JSON.parse(kv.getItem(snapshotKey(key)) ?? "null") as (Snapshot<T> & { v?: unknown }) | null;
    const age = raw && typeof raw.saved_at === "string" ? now.getTime() - Date.parse(raw.saved_at) : NaN;
    if (!raw || raw.v !== SNAPSHOT_VERSION || raw.data === undefined || !Number.isFinite(age) || age < 0 || age > ttlFor(key)) {
      kv.removeItem(snapshotKey(key)); // zastaralý / cizí verze / poškozený → pryč ze zařízení
      return null;
    }
    return { data: raw.data, saved_at: raw.saved_at };
  } catch {
    return null;
  }
}

/** Smaže všechny offline snímky i frontu (odhlášení, vypršené přihlášení). */
export function clearOffline(kv: KV | null = storage()): void {
  if (!kv) return;
  const keys: string[] = [];
  for (let i = 0; i < kv.length; i += 1) {
    const k = kv.key(i);
    if (k && k.startsWith(OFFLINE_PREFIX)) keys.push(k);
  }
  for (const k of keys) kv.removeItem(k);
}

export function readQueue(kv: KV | null = storage()): QueuedOp[] {
  if (!kv) return [];
  try {
    const raw = JSON.parse(kv.getItem(QUEUE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter(isOp) : [];
  } catch {
    return [];
  }
}

function isOp(v: unknown): v is QueuedOp {
  const o = v as QueuedOp;
  return Boolean(o) && typeof o.id === "string" && (o.kind === "inbox_capture" || o.kind === "inbox_action")
    && typeof o.path === "string" && o.path.startsWith("/inbox") && typeof o.body === "object" && o.body !== null;
}

function writeQueue(ops: QueuedOp[], kv: KV | null): void {
  if (!kv) return;
  if (ops.length) kv.setItem(QUEUE_KEY, JSON.stringify(ops));
  else kv.removeItem(QUEUE_KEY);
}

/** Přidá operaci do fronty. Stejné `id` (klíč zachycení / položka+akce) se nepřidá dvakrát. false = nejde uložit. */
export function enqueue(op: QueuedOp, kv: KV | null = storage()): boolean {
  if (!kv || !isOp(op)) return false;
  const ops = readQueue(kv);
  if (ops.some((o) => o.id === op.id)) return true;
  if (ops.length >= QUEUE_MAX) return false;
  try {
    writeQueue([...ops, op], kv);
    return true;
  } catch {
    return false;
  }
}

export function captureOp(body: Record<string, unknown>, now: Date = new Date()): QueuedOp {
  const key = String(body.client_key ?? "");
  const text = String(body.text ?? "");
  return { id: `capture:${key}`, kind: "inbox_capture", path: "/inbox", body, label: text.slice(0, 80), created_at: now.toISOString() };
}

const ACTION_LABELS = { done: "vyřízeno", archive: "archivace", restore: "vrácení" } as const;

export function actionOp(item: { id: number; text: string; version: string }, action: keyof typeof ACTION_LABELS,
  now: Date = new Date()): QueuedOp {
  return {
    id: `action:${item.id}:${action}:${item.version}`, kind: "inbox_action", path: `/inbox/${item.id}/${action}`,
    body: { expected_updated_at: item.version }, label: `${ACTION_LABELS[action]}: ${item.text.slice(0, 60)}`,
    created_at: now.toISOString(),
  };
}

/** HTTP stav → co s operací: 2xx hotovo, 409 už provedeno/změněno jinde (zahodit), jiné 4xx zamítnuto (zahodit),
 *  401 / 5xx / síť = zkusit znovu později (zůstává ve frontě). */
export function classifyStatus(status: number | null): SendResult {
  if (status === null) return "retry";
  if (status >= 200 && status < 300) return "ok";
  if (status === 409) return "conflict";
  if (status === 401 || status === 408 || status === 429 || status >= 500) return "retry";
  return "rejected";
}

export type FlushSummary = { sent: number; conflicts: number; rejected: number; remaining: number };

/** Odešle frontu v pořadí. První „retry“ zastaví (síť pořád nejde) – zbytek počká na příští pokus. */
export async function flushQueue(send: (op: QueuedOp) => Promise<SendResult>, kv: KV | null = storage()): Promise<FlushSummary> {
  const summary: FlushSummary = { sent: 0, conflicts: 0, rejected: 0, remaining: 0 };
  let ops = readQueue(kv);
  while (ops.length) {
    const op = ops[0];
    let result: SendResult;
    try {
      result = await send(op);
    } catch {
      result = "retry";
    }
    if (result === "retry") break;
    summary[result === "ok" ? "sent" : result === "conflict" ? "conflicts" : "rejected"] += 1;
    // znovu přečíst: mezitím mohla přibýt další operace (jiná záložka / nové zachycení)
    ops = readQueue(kv).filter((o) => o.id !== op.id);
    writeQueue(ops, kv);
  }
  summary.remaining = readQueue(kv).length;
  return summary;
}

/** Chyba fetch = síť (offline, server nedostupný), ne odpověď serveru. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

export function savedAtLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const sameDay = d.toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" }) === now.toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" });
  const time = d.toLocaleTimeString("cs-CZ", { timeZone: "Europe/Prague", hour: "2-digit", minute: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric" })} ${time}`;
}

export function flushMessage(s: FlushSummary): string | null {
  const parts: string[] = [];
  if (s.sent) parts.push(`odesláno ${s.sent}`);
  if (s.conflicts) parts.push(`${s.conflicts} už provedeno nebo změněno jinde`);
  if (s.rejected) parts.push(`${s.rejected} server odmítl`);
  if (!parts.length) return null;
  return `Offline změny: ${parts.join(", ")}${s.remaining ? ` · čeká ještě ${s.remaining}` : ""}.`;
}

// ---------- rozhodnutí hooku useOfflineSnapshot (čisté, testovatelné) ----------

/** Stav zdroje, jak ho vidí hook: data, stav, chyba a „základ“ = data, která byla vidět, když se změnil klíč. */
export type ResourceView<T> = {
  key: string;
  data: T | null;
  status: string;
  error: string | null;
  /** Data zobrazená v okamžiku změny klíče (patří ještě k předchozí cestě); null = nic. */
  baseline: T | null;
  belongs?: (data: T) => boolean;
};

/** Čerstvá úspěšná odpověď pro AKTUÁLNÍ klíč – jen tu smí hook uložit jako snímek. */
export function freshData<T>(r: ResourceView<T>): T | null {
  if (r.status !== "success" || r.error || r.data === null) return null;
  if (r.baseline !== null && r.data === r.baseline) return null; // pořád data předchozí cesty (nový GET ještě neskončil)
  if (r.belongs && !r.belongs(r.data)) return null;
  return r.data;
}

/** Co stránka zobrazí: bez chyby data zdroje; při chybě (i nad ponechanými daty) snímek AKTUÁLNÍHO klíče s časem. */
export function offlineView<T>(r: ResourceView<T>, snap: { key: string; data: T; saved_at: string } | null):
  { data: T | null; offline: boolean; savedAt: string | null } {
  if (!r.error) return { data: r.data, offline: false, savedAt: null };
  if (snap && snap.key === r.key) return { data: snap.data, offline: true, savedAt: snap.saved_at };
  // bez snímku: ponechaná data jen pokud patří k aktuálnímu klíči (jinak by se ukázal jiný pohled)
  return { data: freshData({ ...r, status: "success", error: null }), offline: false, savedAt: null };
}

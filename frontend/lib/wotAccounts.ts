/**
 * Další WoT účty (druhý účet hráče) – backend `GET/POST /wot/accounts`, `DELETE /wot/accounts/{id}`.
 * Hlavní účet má id 0 (přezdívka je jen v env serveru); odznaky i statistiky se přepínají přes `?account=`.
 */
export type WotAccountOption = {
  id: number;
  label: string;
  nickname: string | null;
  primary: boolean;
  last_sync_at: string | null;
  last_result: string | null;
  message?: string | null;
};

export const NICKNAME_RE = /^[A-Za-z0-9_]{3,24}$/;

/** `?account=` z adresy → id; prázdné / neplatné → hlavní účet (0). */
export function parseAccount(raw: string | null | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Přidá `account=` k cestě API jen pro další účet (hlavní = beze změny adresy i cache). */
export function withAccount(path: string, account: number): string {
  if (!account) return path;
  return `${path}${path.includes("?") ? "&" : "?"}account=${account}`;
}

/** Vybraný účet, který mezitím zmizel (odebraný jinde) → hlavní. */
export function currentAccount(accounts: WotAccountOption[], account: number): WotAccountOption | null {
  return accounts.find((a) => a.id === account) ?? accounts.find((a) => a.primary) ?? null;
}

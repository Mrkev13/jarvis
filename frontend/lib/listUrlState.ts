/**
 * MRK-272: výběr seznamu (pohled, filtr, řazení, stránka) v URL – přežije reload, návrat ze záznamu, back/forward
 * i sdílený odkaz. Do URL patří jen bezpečné hodnoty: enum z povoleného seznamu, kladné celé id, stránka.
 * Žádný volný text, finanční údaje ani tokeny. Neplatná hodnota = výchozí (nic se nehlásí, nic se neukládá).
 * Čisté funkce, testy: listUrlState.test.mjs.
 */

type Params = { get(key: string): string | null; toString(): string };

/** Hodnota z povoleného seznamu, jinak `fallback`. */
export function enumParam<T extends string>(raw: string | null | undefined, allowed: readonly T[], fallback: T): T {
  return raw != null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

const MAX_ID = 2_147_483_647;

/** Kladné celé id (jen číslice, bez znaménka a mezer), jinak null. */
export function idParam(raw: string | null | undefined): number | null {
  if (raw == null || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= MAX_ID ? n : null;
}

/** Stránka 1…max, jinak 1. */
export function pageParam(raw: string | null | undefined, max = 1000): number {
  const n = idParam(raw);
  return n !== null && n <= max ? n : 1;
}

/**
 * Nová adresa: `updates` přepíšou klíče (null / výchozí hodnota z `defaults` = klíč pryč, ať je URL krátká),
 * ostatní parametry zůstanou. Pořadí: zachované klíče, pak nové.
 */
export function withParams(
  pathname: string,
  current: Params | string,
  updates: Record<string, string | number | null | undefined>,
  defaults: Record<string, string> = {},
): string {
  const qs = new URLSearchParams(typeof current === "string" ? current : current.toString());
  for (const [key, value] of Object.entries(updates)) {
    if (value == null || String(value) === defaults[key]) qs.delete(key);
    else qs.set(key, String(value));
  }
  const s = qs.toString();
  return s ? `${pathname}?${s}` : pathname;
}

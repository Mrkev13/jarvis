// MRK-250: Nastavení → Bezpečnost – přihlášené relace (backend: auth_sessions.py) a spárované PC (modul Počítač).

export type AuthSessionRow = {
  id: number;
  device: string;
  ip_address: string | null;
  created_at: string | null;
  last_seen_at: string | null;
  expires_at: string | null;
  current: boolean;
};

export type SessionsResponse = { auth_disabled: boolean; sessions: AuthSessionRow[] };

/** Jen to, co karta Bezpečnost potřebuje z `GET /devices` (modul Počítač). */
export type PairedDevice = { id: number; name: string; platform: string; last_seen_at: string | null; revoked: boolean; online: boolean };

/** „právě teď“ / „před 12 min“ / „před 3 h“ / „28. 12. 14:05“ (pražský čas). */
export function activityLabel(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "bez aktivity";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "bez aktivity";
  const secs = Math.max(0, Math.round((now - t) / 1000));
  if (secs < 60) return "právě teď";
  if (secs < 3600) return `před ${Math.floor(secs / 60)} min`;
  if (secs < 24 * 3600) return `před ${Math.floor(secs / 3600)} h`;
  return new Date(t).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Aktuální relace první, pak podle poslední aktivity (backend už řadí, tady pojistka po lokální úpravě). */
export function sortSessions(rows: AuthSessionRow[]): AuthSessionRow[] {
  return [...rows].sort((a, b) => Number(b.current) - Number(a.current) || (Date.parse(b.last_seen_at ?? "") || 0) - (Date.parse(a.last_seen_at ?? "") || 0));
}

export function activeDevices(devices: PairedDevice[]): PairedDevice[] {
  return devices.filter((d) => !d.revoked);
}

/** Text potvrzení odhlášení – u aktuální relace výslovně varuje. */
export function revokeMessage(row: Pick<AuthSessionRow, "current" | "device">): string {
  return row.current
    ? `Odhlásíš se i tady (${row.device}) a budeš muset znovu zadat PIN.`
    : `Relace „${row.device}“ přestane platit hned; zařízení se bude muset znovu přihlásit PINem.`;
}

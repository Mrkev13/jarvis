/**
 * MRK-167: stránka Stav serveru (zkratka na ploše telefonu) – čte veřejné `GET /health` (backend/health_service.py:
 * žádná business data) a převede ho na pár řádků pro člověka. Čisté funkce, testy: serverStatus.test.mjs.
 */
import type { Tone } from "./ui.ts";

export type Health = {
  status: "healthy" | "degraded" | "unhealthy" | string;
  checked_at?: string;
  version?: { version: string | null; commit: string | null };
  database?: { status: string };
  migrations?: { status: string };
  scheduler?: { status: string };
  backup?: { state: string; last_success_at: string | null; last_attempt_status: string | null };
};

export type StatusRow = { key: string; label: string; value: string; tone: Tone };

const OVERALL: Record<string, { value: string; tone: Tone }> = {
  healthy: { value: "V pořádku", tone: "success" },
  degraded: { value: "Běží s omezením", tone: "warning" },
  unhealthy: { value: "Nefunguje správně", tone: "danger" },
};

/** „před 5 min“, „před 3 h“, „před 2 dny“. */
export function agoLabel(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "nikdy";
  const secs = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (secs < 60) return "právě teď";
  if (secs < 3600) return `před ${Math.floor(secs / 60)} min`;
  if (secs < 48 * 3600) return `před ${Math.floor(secs / 3600)} h`;
  return `před ${Math.floor(secs / 86400)} dny`;
}

export function statusRows(h: Health, now: number = Date.now()): StatusRow[] {
  const overall = OVERALL[h.status] ?? { value: h.status, tone: "neutral" as Tone };
  const rows: StatusRow[] = [{ key: "overall", label: "Server", ...overall }];
  const db = h.database?.status === "reachable";
  rows.push({ key: "db", label: "Databáze", value: db ? "Dostupná" : "Nedostupná", tone: db ? "success" : "danger" });
  if (h.migrations) {
    const m = h.migrations.status;
    rows.push(m === "current" ? { key: "migrations", label: "Migrace", value: "Aktuální", tone: "success" }
      : m === "mismatch" ? { key: "migrations", label: "Migrace", value: "Nesedí s kódem", tone: "danger" }
        : { key: "migrations", label: "Migrace", value: "Nezjištěno", tone: "neutral" });
  }
  if (h.scheduler) {
    const s = h.scheduler.status;
    const meta: Record<string, { value: string; tone: Tone }> = {
      running: { value: "Běží", tone: "success" }, disabled: { value: "Vypnutý", tone: "neutral" },
      degraded: { value: "Běží s chybami", tone: "warning" }, stopped: { value: "Zastavený", tone: "danger" },
    };
    rows.push({ key: "scheduler", label: "Plánovač", ...(meta[s] ?? { value: s, tone: "neutral" as Tone }) });
  }
  const b = h.backup;
  if (b && b.state !== "disabled") {
    const tone: Tone = b.state === "ok" ? "success" : b.state === "unknown" ? "neutral" : "warning";
    const failed = b.last_attempt_status === "failed" ? " · poslední pokus selhal" : "";
    rows.push({ key: "backup", label: "Poslední záloha", value: `${agoLabel(b.last_success_at, now)}${failed}`, tone: failed ? "danger" : tone });
  } else if (b) {
    rows.push({ key: "backup", label: "Zálohy", value: "Vypnuté", tone: "neutral" });
  }
  return rows;
}

export function versionLabel(h: Health): string | null {
  const v = h.version;
  if (!v?.version && !v?.commit) return null;
  return [v.version, v.commit ? v.commit.slice(0, 7) : null].filter(Boolean).join(" · ");
}

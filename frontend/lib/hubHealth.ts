/**
 * Systém → Zdraví Hubu: `GET /system/hub-health` (backend/hub_health.py) převedený na řádky pro člověka.
 * Jen stavy, čísla a časy – žádné secrets ani business data. Čisté funkce, testy: hubHealth.test.mjs.
 */
import { agoLabel } from "./serverStatus.ts";
import type { Tone } from "./ui.ts";

export type Level = "ok" | "warning" | "critical" | "unknown";

export type HubJob = {
  id: string; label: string; enabled: boolean; status: string; running: boolean;
  last_success_at: string | null; last_failure_at: string | null; last_finished_at: string | null;
  consecutive_failures: number;
};

export type HubHealth = {
  checked_at: string;
  status: Level;
  levels: Record<"database" | "backup" | "scheduler" | "errors", Level>;
  database: { status: string; migrations: string; size_bytes: number | null };
  backup: {
    local: { state: string | null; last_success_at: string | null; last_attempt_at: string | null;
      last_attempt_status: string | null; age_seconds: number | null };
    recent: { started_at: string | null; status: string; size_bytes: number | null; duration_seconds: number | null }[];
    offsite: { configured: boolean | null; status: string | null; last_success_at: string | null;
      last_attempt_at: string | null; last_attempt_outcome: string | null; last_check_at: string | null;
      last_check_status: string | null; age_seconds: number | null };
    restore: { tracked: boolean; last_verified_at: string | null };
  };
  scheduler: { status: string; jobs: HubJob[] };
  errors: { status: string; total: number | null; critical: number | null;
    groups: { source: string; label: string; count: number }[] };
};

export type Row = { key: string; label: string; value: string; tone: Tone; hint?: string };

const LEVEL: Record<string, { label: string; tone: Tone }> = {
  ok: { label: "V pořádku", tone: "success" },
  warning: { label: "Pozor", tone: "warning" },
  critical: { label: "Problém", tone: "danger" },
  unknown: { label: "Nezjištěno", tone: "neutral" },
};

export function levelMeta(level: string | null | undefined): { label: string; tone: Tone } {
  return LEVEL[level ?? "unknown"] ?? LEVEL.unknown;
}

export function backupRows(h: HubHealth, now: number = Date.now()): Row[] {
  const rows: Row[] = [];
  const l = h.backup.local;
  if (l.state === "disabled") {
    rows.push({ key: "local", label: "Místní záloha", value: "Vypnutá", tone: "neutral" });
  } else {
    const failed = l.last_attempt_status === "failed";
    rows.push({
      key: "local", label: "Místní záloha", value: `${agoLabel(l.last_success_at, now)}${failed ? " · poslední pokus selhal" : ""}`,
      tone: failed ? "danger" : l.state === "ok" ? "success" : l.state === "unknown" || !l.state ? "neutral" : "warning",
    });
  }
  const o = h.backup.offsite;
  if (!o.configured) {
    rows.push({ key: "offsite", label: "Kopie mimo server", value: "Nenastavená", tone: "neutral" });
  } else {
    const tone: Tone = o.status === "fresh" ? "success" : o.status === "check_failed" ? "danger" : "warning";
    rows.push({ key: "offsite", label: "Kopie mimo server", value: agoLabel(o.last_success_at, now), tone });
    const check = o.last_check_status;
    rows.push({
      key: "check", label: "Kontrola kopie",
      value: o.last_check_at ? `${agoLabel(o.last_check_at, now)}${check === "failed" ? " · selhala" : ""}` : "zatím neproběhla",
      tone: check === "failed" ? "danger" : check === "success" ? "success" : "neutral",
    });
  }
  const r = h.backup.restore;
  rows.push(r.tracked && r.last_verified_at
    ? { key: "restore", label: "Ověřená obnova", value: agoLabel(r.last_verified_at, now), tone: "success" }
    : { key: "restore", label: "Ověřená obnova", value: "Hub ji neeviduje", tone: "neutral",
      hint: "Zkouška obnovy je ruční postup (docs/backups.md → Restore drill); její výsledek se do Hubu nezapisuje." });
  return rows;
}

const SCHEDULER: Record<string, { label: string; tone: Tone }> = {
  running: { label: "Běží", tone: "success" }, disabled: { label: "Vypnutý", tone: "neutral" },
  degraded: { label: "Běží s chybami", tone: "warning" }, stopped: { label: "Zastavený", tone: "danger" },
};

export function schedulerMeta(status: string): { label: string; tone: Tone } {
  return SCHEDULER[status] ?? { label: "Nezjištěno", tone: "neutral" };
}

export function jobRow(j: HubJob, now: number = Date.now()): Row {
  if (!j.enabled) return { key: j.id, label: j.label, value: "Vypnutá", tone: "neutral" };
  if (j.running) return { key: j.id, label: j.label, value: "Právě běží", tone: "info" };
  if (j.status === "failed" || j.status === "warning") {
    const n = j.consecutive_failures;
    return { key: j.id, label: j.label, value: `Selhala ${agoLabel(j.last_failure_at, now)}${n > 1 ? ` · ${n}× po sobě` : ""}`,
      tone: j.status === "failed" ? "danger" : "warning" };
  }
  if (!j.last_success_at) return { key: j.id, label: j.label, value: "Zatím neběžela", tone: "neutral" };
  return { key: j.id, label: j.label, value: `OK ${agoLabel(j.last_success_at, now)}`, tone: "success" };
}

export function databaseRows(h: HubHealth, formatBytes: (n: number | null) => string): Row[] {
  const ok = h.database.status === "reachable";
  const m = h.database.migrations;
  return [
    { key: "db", label: "Databáze", value: ok ? "Dostupná" : "Nedostupná", tone: ok ? "success" : "danger" },
    { key: "migrations", label: "Migrace", value: m === "current" ? "Aktuální" : m === "mismatch" ? "Nesedí s kódem" : "Nezjištěno",
      tone: m === "current" ? "success" : m === "mismatch" ? "danger" : "neutral" },
    { key: "size", label: "Velikost", value: formatBytes(h.database.size_bytes), tone: "neutral" },
  ];
}

export function errorsSummary(h: HubHealth): string {
  const total = h.errors.total;
  if (total == null) return "Stav chyb se nepodařilo zjistit.";
  if (total === 0) return "Žádné aktivní provozní chyby.";
  const word = total === 1 ? "aktivní chyba" : total < 5 ? "aktivní chyby" : "aktivních chyb";
  const crit = h.errors.critical ? ` (z toho závažných: ${h.errors.critical})` : "";
  return `${total} ${word}${crit}.`;
}

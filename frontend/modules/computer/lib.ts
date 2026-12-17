/**
 * MRK-157: stránka Počítač – typy odpovědi `GET /devices` a čisté pomocné funkce (testy: lib.test.mjs).
 * Backend: backend/modules/computer (docs/computer.md). Žádný token ani hash se do frontendu nikdy nedostane.
 */
import type { Tone } from "../../lib/ui.ts";

export type DeviceApp = { id: string; name: string };
export type DeviceDisk = { name: string; free_gb: number; total_gb: number };
export type DeviceStatus = {
  cpu_percent: number | null; ram_percent: number | null; disks: DeviceDisk[]; running: string[];
  uptime_minutes: number | null;
  /** MRK-158: automatické nahrávání WoT replayů z PC */
  replays_enabled?: boolean; replays_uploaded?: number;
  /** MRK-161: MAC kabelové síťovky pro Wake-on-LAN */
  wol_mac?: string | null;
};
export type DeviceCommand = {
  id: number; kind: "launch_app" | "power" | "power_cancel"; payload: Record<string, unknown>;
  status: "queued" | "delivered" | "succeeded" | "failed" | "expired"; label: string;
  created_at: string | null; completed_at: string | null; result_message: string | null;
};
export type Device = {
  id: number; name: string; platform: string; agent_version: string | null; created_at: string | null;
  last_seen_at: string | null; revoked: boolean; online: boolean; status: DeviceStatus | null; apps: DeviceApp[];
  recent: DeviceCommand[];
  /** MRK-161: PC jde zapnout přes Wake-on-LAN (nahlásilo kabelovou síťovku) */
  wake_ready?: boolean;
};
export type PairingCode = { code: string; expires_at: string };
export type PowerAction = "shutdown" | "sleep" | "lock";

export const POWER_LABELS: Record<PowerAction, string> = { shutdown: "Vypnout", sleep: "Uspat", lock: "Zamknout" };

/** Časovač napájení (sekundy) – stejný strop jako backend (4 h). */
export const DELAY_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: "Hned" },
  { value: 15 * 60, label: "Za 15 min" },
  { value: 30 * 60, label: "Za 30 min" },
  { value: 60 * 60, label: "Za hodinu" },
  { value: 2 * 3600, label: "Za 2 hodiny" },
  { value: 4 * 3600, label: "Za 4 hodiny" },
];

const STATUS_META: Record<DeviceCommand["status"], { label: string; tone: Tone }> = {
  queued: { label: "Čeká na PC", tone: "info" },
  delivered: { label: "Provádí se", tone: "info" },
  succeeded: { label: "Hotovo", tone: "success" },
  failed: { label: "Selhalo", tone: "danger" },
  expired: { label: "Propadlo", tone: "warning" },
};

export function commandStatus(status: DeviceCommand["status"]) {
  return STATUS_META[status] ?? { label: status, tone: "neutral" as Tone };
}

/** Příkaz ještě běží (stránka se má obnovovat častěji). */
export function hasPendingCommand(devices: Device[]): boolean {
  return devices.some((d) => d.recent.some((c) => c.status === "queued" || c.status === "delivered"));
}

/** „před 2 min“, „před 3 h“, „27. 11. 14:05“ – čas od posledního ohlášení PC. */
export function lastSeenLabel(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "zatím se neohlásil";
  const t = Date.parse(iso);
  const secs = Math.max(0, Math.round((now - t) / 1000));
  if (secs < 60) return "právě teď";
  if (secs < 3600) return `před ${Math.floor(secs / 60)} min`;
  if (secs < 24 * 3600) return `před ${Math.floor(secs / 3600)} h`;
  return new Date(t).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function uptimeLabel(minutes: number | null | undefined): string {
  if (minutes == null) return "–";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  if (h < 48) return `${h} h ${minutes % 60} min`;
  return `${Math.floor(h / 24)} dní`;
}

export function pctLabel(v: number | null | undefined): string {
  return v == null ? "–" : `${Math.round(v)} %`;
}

/** „C: 120 GB volno z 476 GB“ + podíl volného místa (0–1) pro ukazatel. */
export function diskLabel(d: DeviceDisk): { text: string; freeShare: number } {
  const fmt = (v: number) => v.toLocaleString("cs-CZ", { maximumFractionDigits: v >= 100 ? 0 : 1 });
  return { text: `${d.name} ${fmt(d.free_gb)} GB volno z ${fmt(d.total_gb)} GB`, freeShare: d.total_gb > 0 ? d.free_gb / d.total_gb : 0 };
}

export function runningNames(d: Device): string[] {
  const byId = new Map(d.apps.map((a) => [a.id, a.name]));
  return (d.status?.running ?? []).map((id) => byId.get(id) ?? id);
}

/** Zbývající minuty platnosti párovacího kódu (0 = propadl). */
export function codeMinutesLeft(expiresAt: string, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 60000));
}

export function timeLabel(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function capitalize(text: string): string {
  return text ? text[0].toLocaleUpperCase("cs-CZ") + text.slice(1) : text;
}

/** MRK-158: „Replaye z WoT se nahrávají · zatím 3“ / „Nahrávání replayů je v aplikaci vypnuté“. */
export function replaysLabel(s: DeviceStatus | null | undefined): string | null {
  if (!s || s.replays_enabled === undefined) return null;
  if (!s.replays_enabled) return "Nahrávání replayů z WoT je v aplikaci vypnuté.";
  const n = s.replays_uploaded ?? 0;
  return n ? `Nové replaye z WoT se nahrávají do knihovny · zatím ${n}.` : "Nové replaye z WoT se po bitvě samy nahrají do knihovny.";
}

/** MRK-164: čas v aplikacích z PC (`GET /devices` → `app_time`), počítá backend z intervalů heartbeatu. */
export type AppTimeApp = { name: string; minutes: number };
export type AppTimeBlock = { minutes: number; apps: AppTimeApp[] };
export type AppTime = { days: (AppTimeBlock & { date: string })[]; today: AppTimeBlock; week: AppTimeBlock };

/** „45 min“, „1 h“, „2 h 10 min“ (stejně jako backend `app_time.duration_label`). */
export function durationLabel(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  if (!h) return `${m} min`;
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** „po 14. 12.“ – krátký popisek dne z ISO data (bez posunu časové zóny). */
export function shortDayLabel(isoDate: string): string {
  const [y, mo, d] = isoDate.split("-").map(Number);
  const wd = ["ne", "po", "út", "st", "čt", "pá", "so"][new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  return `${wd} ${d}. ${mo}.`;
}

/** Podíl dne vůči nejdelšímu dni (0–1) pro šířku pruhu. */
export function dayShares(days: AppTime["days"]): number[] {
  const max = Math.max(0, ...days.map((d) => d.minutes));
  return days.map((d) => (max > 0 ? d.minutes / max : 0));
}

/**
 * MRK-167: rychlá akce ze zkratky na ploše telefonu (`/devices?akce=zamknout|wot`). Nic se nepošle samo – stránka
 * ukáže potvrzovací dialog. PC: první online, jinak první spárované. WoT: aplikace `wot`, jinak podle názvu.
 */
export type QuickActionKind = "zamknout" | "wot";
export type QuickAction =
  | { ok: true; kind: QuickActionKind; device: Device; app?: DeviceApp; title: string; confirmLabel: string }
  | { ok: false; message: string };

export function quickAction(param: string | null, devices: Device[]): QuickAction | null {
  if (param !== "zamknout" && param !== "wot") return null;
  const device = devices.find((d) => d.online) ?? devices[0];
  if (!device) return { ok: false, message: "Rychlá akce: žádný spárovaný počítač." };
  if (!device.online) return { ok: false, message: `Rychlá akce: počítač „${device.name}“ je offline.` };
  if (param === "zamknout") {
    return { ok: true, kind: param, device, title: `Zamknout počítač „${device.name}“?`, confirmLabel: "Zamknout" };
  }
  const app = device.apps.find((a) => a.id === "wot") ?? device.apps.find((a) => /world of tanks/i.test(a.name));
  if (!app) return { ok: false, message: `Rychlá akce: na „${device.name}“ není World of Tanks v seznamu aplikací.` };
  return { ok: true, kind: param, device, app, title: `Spustit ${app.name} na „${device.name}“?`, confirmLabel: "Spustit" };
}

/** MRK-161: text pod napájením u offline PC – jestli ho jde zapnout na dálku, a když ne, proč. */
export function offlineHint(d: Pick<Device, "online" | "wake_ready">): string | null {
  if (d.online) return null;
  if (d.wake_ready) return "PC je vypnuté nebo uspané. Zapnout ho probudí přes domácí síť (Wake-on-LAN), ohlásí se obvykle do minuty.";
  return "PC je offline – příkazy půjde poslat, až se aplikace zase ohlásí. Zapnutí na dálku potřebuje novou verzi "
    + "aplikace Jarvis pro PC a připojení kabelem.";
}

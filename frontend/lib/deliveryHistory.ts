// MRK-248: Historie doručení podle zařízení – české popisky fází, pokusů a chyb. Čistá logika (testy: deliveryHistory.test.mjs).
// Backend: backend/delivery_history.py (GET /push/history). Žádný obsah upozornění – jen typ, oblast, časy, kódy.

export type DeliveryEventView = {
  kind: "attempt" | "shown" | "clicked";
  at: string | null;
  attempt: number | null;
  trigger: "first" | "auto_retry" | "manual_retry" | null;
  outcome: "sent" | "retry" | "failed" | null;
  error: string | null;
};

export type DeliveryStage = "opened" | "received" | "handed" | "retrying" | "failed" | "skipped" | "pending";

export type DeliveryView = {
  id: number;
  notification_type: string | null;
  area: string | null;
  raised_at: string | null;
  queued_at: string | null;
  status: string;
  stage: DeliveryStage;
  attempts: number;
  handed_at: string | null;
  received_at: string | null;
  opened_at: string | null;
  read_in_app: boolean;
  error: string | null;
  retries: number;
  events: DeliveryEventView[];
};

export type DeviceHistory = {
  id: number;
  label: string;
  created_at: string | null;
  last_success_at: string | null;
  disabled: boolean;
  failure_count: number;
  deliveries: DeliveryView[];
};

export type DeliveryHistory = { checked_at: string; days: number; retention_days: number; devices: DeviceHistory[] };

export const STAGE_LABELS: Record<DeliveryStage, string> = {
  opened: "Otevřeno na zařízení",
  received: "Zobrazeno na zařízení",
  handed: "Předáno push službě",
  retrying: "Zkouší se znovu",
  failed: "Nedoručeno",
  skipped: "Neodesláno",
  pending: "Čeká na odeslání",
};

export function stageTone(stage: DeliveryStage): "success" | "info" | "warning" | "danger" | "neutral" {
  if (stage === "opened" || stage === "received") return "success";
  if (stage === "handed") return "info";
  if (stage === "retrying" || stage === "pending") return "warning";
  if (stage === "failed") return "danger";
  return "neutral";
}

const TYPE_LABELS: Record<string, string> = {
  reminder: "Připomínka",
  attendance_prompt: "Docházka",
};

export function typeLabel(type: string | null, area: string | null): string {
  if (type && TYPE_LABELS[type]) return TYPE_LABELS[type];
  return area ? `Upozornění · ${area}` : "Upozornění";
}

const SKIP_REASONS: Record<string, string> = {
  notification_resolved: "vyřízeno v aplikaci dřív",
  expired: "upozornění zastaralo",
  channel_disabled: "kanál vypnutý",
  unsubscribed: "zařízení odhlášeno",
  interrupted: "přerušeno restartem",
  manual_retry: "ručně zařazeno znovu",
};

/** Kód chyby → česky („odpověď služby 503“, „síť (Timeout)“, „vyčerpané pokusy (…)“). */
export function errorLabel(code: string | null): string {
  if (!code) return "";
  if (SKIP_REASONS[code]) return SKIP_REASONS[code];
  const exhausted = /^exhausted:(.+)$/.exec(code);
  if (exhausted) return `vyčerpané pokusy (${errorLabel(exhausted[1])})`;
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `odpověď služby ${http[1]}`;
  const net = /^network:(.+)$/.exec(code);
  if (net) return `síť (${net[1]})`;
  const exc = /^exception:(.+)$/.exec(code);
  if (exc) return `chyba odesílání (${exc[1]})`;
  return code;
}

const TRIGGER_LABELS: Record<string, string> = { first: "první pokus", auto_retry: "automatické opakování", manual_retry: "ruční opakování" };
const OUTCOME_LABELS: Record<string, string> = { sent: "předáno", retry: "chyba – zkusí se znovu", failed: "nedoručeno" };

/** Jeden řádek historie („2. pokus · automatické opakování · chyba – zkusí se znovu · odpověď služby 503“). */
export function eventLabel(e: DeliveryEventView): string {
  if (e.kind === "shown") return "Zobrazeno na zařízení";
  if (e.kind === "clicked") return "Otevřeno (klik na oznámení)";
  const parts = [`${e.attempt ?? "?"}. pokus`];
  if (e.trigger) parts.push(TRIGGER_LABELS[e.trigger] ?? e.trigger);
  if (e.outcome) parts.push(OUTCOME_LABELS[e.outcome] ?? e.outcome);
  if (e.error) parts.push(errorLabel(e.error));
  return parts.join(" · ");
}

/** Kroky průběhu pro jedno doručení: [popisek, čas nebo null] – co se ještě nestalo, má null. */
export function deliverySteps(d: DeliveryView): Array<[string, string | null]> {
  return [
    ["Vzniklo", d.raised_at],
    ["Předáno push službě", d.handed_at],
    ["Zobrazeno na zařízení", d.received_at],
    ["Otevřeno", d.opened_at],
  ];
}

/** Souhrn zařízení („3 doručení · 1 opakování · 1 nedoručeno“). */
export function deviceSummary(device: DeviceHistory): string {
  const n = device.deliveries.length;
  if (!n) return "Žádná doručení v tomto období";
  const retries = device.deliveries.reduce((sum, d) => sum + d.retries, 0);
  const failed = device.deliveries.filter((d) => d.stage === "failed").length;
  const parts = [`${n} doručení`];
  if (retries) parts.push(`${retries} opakování`);
  if (failed) parts.push(`${failed} nedoručeno`);
  return parts.join(" · ");
}

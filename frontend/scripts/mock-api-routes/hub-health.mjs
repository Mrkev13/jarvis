// Zdraví Hubu: GET /system/hub-health (syntetická data). ?state=critical přes /__mock/hub-health?state=… přepne stav.
let state = "ok";
const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

function payload() {
  const bad = state === "critical";
  return {
    checked_at: iso(0), status: bad ? "critical" : "ok",
    levels: { database: "ok", backup: bad ? "critical" : "ok", scheduler: "ok", errors: bad ? "critical" : "ok" },
    database: { status: "reachable", migrations: "current", size_bytes: 48234496 },
    backup: {
      local: { state: "ok", last_success_at: iso(360), last_attempt_at: iso(361), last_attempt_status: bad ? "failed" : "success", age_seconds: 21600 },
      recent: [{ started_at: iso(361), status: "success", size_bytes: 12582912, duration_seconds: 4.2 }],
      offsite: { configured: true, status: "fresh", last_success_at: iso(300), last_attempt_at: iso(300), last_attempt_outcome: "success",
        last_check_at: iso(1700), last_check_status: "success", age_seconds: 18000 },
      restore: { tracked: false, last_verified_at: null },
    },
    scheduler: { status: "running", jobs: [
      { id: "standa_hub_hourly", label: "Hodinová údržba a záloha", enabled: true, status: "ok", running: false,
        last_success_at: iso(25), last_failure_at: null, last_finished_at: iso(25), consecutive_failures: 0 },
      { id: "standa_hub_reminders", label: "Připomínky a doručení", enabled: true, status: "ok", running: false,
        last_success_at: iso(1), last_failure_at: null, last_finished_at: iso(1), consecutive_failures: 0 },
      { id: "standa_hub_briefing", label: "Denní přehled", enabled: true, status: "ok", running: false,
        last_success_at: iso(140), last_failure_at: null, last_finished_at: iso(140), consecutive_failures: 0 },
      { id: "standa_hub_weekly_review", label: "Týdenní přehled", enabled: false, status: "disabled", running: false,
        last_success_at: null, last_failure_at: null, last_finished_at: null, consecutive_failures: 0 },
      { id: "standa_hub_evening_review", label: "Denní uzávěrka", enabled: true, status: "ok", running: false,
        last_success_at: null, last_failure_at: null, last_finished_at: null, consecutive_failures: 0 },
    ] },
    errors: bad
      ? { status: "critical", total: 2, critical: 1, groups: [{ source: "backup", label: "Zálohy", count: 1 }, { source: "delivery", label: "Doručování upozornění", count: 1 }] }
      : { status: "ok", total: 0, critical: 0, groups: [] },
  };
}

export default function hubHealthRoutes({ url, req, respond }) {
  if (url.pathname === "/__mock/hub-health") { state = url.searchParams.get("state") || "ok"; return respond(200, { ok: true }, 0), true; }
  if (url.pathname === "/system/hub-health" && req.method === "GET") return respond(200, payload(), 80), true;
}

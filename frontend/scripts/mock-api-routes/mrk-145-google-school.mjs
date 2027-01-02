// MRK-145: kalendář s připojeným Googlem + stav školních termínů v Googlu pro ui-check-sections/mrk-145-google-school.mjs.
// Zapíná se přes /__mock/145/on (ostatní kontroly /calendar nemockují); /__mock/145/reset vrátí výchozí stav.
let on = false;
let school = null;
const initial = () => ({ enabled: false, connected: true, linked: 0, deadlines: 3, pending: 0, last_sync_at: null,
  last_full_at: null, error: null, error_text: null, next_attempt_at: null });

export default function ({ url, req, respond, ACTION_DELAY_MS }) {
  if (url.pathname === "/__mock/145/on") { on = true; school = initial(); return respond(200, { ok: true }, 0), true; }
  if (url.pathname === "/__mock/145/reset") { on = false; school = null; return respond(200, { ok: true }, 0), true; }
  if (!on) return false;
  if (url.pathname === "/calendar" && req.method === "GET") {
    return respond(200, {
      today: "2026-10-12", events: [], history: [], selected: null, sources: [], moodle_configured: true, configured: true,
      available_sources: [{ key: "moodle", name: "Moodle", configured: true }],
      google_write: { configured: true, connected: true, calendar_ready: true, calendar_name: "Standa Hub",
        last_sync_at: null, last_check_at: null, error: null, error_text: null,
        projection: { enabled: false, linked: 0, pending: 0, last_sync_at: null, last_full_at: null, error: null,
          error_text: null, next_attempt_at: null } },
    }, 0), true;
  }
  if (url.pathname === "/school/google-calendar" && req.method === "GET") return respond(200, school, 0), true;
  if (url.pathname === "/school/google-calendar/enable" && req.method === "POST") {
    school = { ...school, enabled: true, linked: school.deadlines, last_sync_at: new Date().toISOString() };
    return respond(200, school, ACTION_DELAY_MS), true;
  }
  if (url.pathname === "/school/google-calendar/disable" && req.method === "POST") {
    school = { ...school, enabled: false, linked: 0 };
    return respond(200, school, ACTION_DELAY_MS), true;
  }
}

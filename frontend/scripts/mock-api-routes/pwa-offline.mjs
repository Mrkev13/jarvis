// Offline režim (Dnes / Inbox): minimální Inbox API – GET pohledu, zachycení s client_key (opakování = tatáž položka),
// vyřízeno / archivace / vrácení s kontrolou verze (změněná položka → 409). /__mock/inbox/reset vrátí výchozí stav.
const base = () => [
  { id: 1, text: "Podívat se na nový rozvrh", url: null, source: "manual", status: "new", result_type: null, result_id: null,
    result: null, created_at: "2026-10-12T06:00:00Z", processed_at: null, version: "v1" },
];
let items = base();
let nextId = 2;
const byKey = new Map();
let posts = 0;

function payload(view) {
  const counts = { new: 0, processed: 0, archived: 0 };
  for (const i of items) counts[i.status] += 1;
  return { view, counts, items: items.filter((i) => i.status === view).slice().reverse() };
}

export default function pwaOfflineRoutes({ url, req, body, respond }) {
  if (url.pathname === "/__mock/inbox/reset") { items = base(); nextId = 2; byKey.clear(); posts = 0; return respond(200, { ok: true }, 0), true; }
  if (url.pathname === "/__mock/inbox/stats") return respond(200, { posts, items: items.length }, 0), true;
  if (url.pathname === "/inbox" && req.method === "GET") return respond(200, payload(url.searchParams.get("view") || "new"), 60), true;
  if (url.pathname === "/inbox" && req.method === "POST") {
    posts += 1;
    const key = body?.client_key;
    if (key && byKey.has(key)) return respond(200, { ok: true, created: false, item: byKey.get(key) }, 60), true;
    const item = { id: nextId++, text: String(body?.text ?? ""), url: null, source: body?.source ?? "manual", status: "new",
      result_type: null, result_id: null, result: null, created_at: new Date().toISOString(), processed_at: null, version: "v1" };
    items.push(item);
    if (key) byKey.set(key, item);
    return respond(201, { ok: true, created: true, item }, 60), true;
  }
  const m = url.pathname.match(/^\/inbox\/(\d+)\/(done|archive|restore)$/);
  if (m && req.method === "POST") {
    const item = items.find((i) => i.id === Number(m[1]));
    if (!item) return respond(404, { detail: "Položka neexistuje." }, 60), true;
    if (body?.expected_updated_at && body.expected_updated_at !== item.version) return respond(409, { detail: "Položka se mezitím změnila." }, 60), true;
    item.status = m[2] === "done" ? "processed" : m[2] === "archive" ? "archived" : "new";
    item.version = `v${Number(item.version.slice(1)) + 1}`;
    return respond(200, { ok: true, item }, 60), true;
  }
  const one = url.pathname.match(/^\/inbox\/(\d+)$/);
  if (one && req.method === "GET") {
    const item = items.find((i) => i.id === Number(one[1]));
    return item ? (respond(200, { item }, 40), true) : (respond(404, { detail: "Položka neexistuje." }, 40), true);
  }
}

// MRK-250: karta Bezpečnost – popisky aktivity, řazení relací, texty potvrzení.
import assert from "node:assert/strict";
import { test } from "node:test";

import { activeDevices, activityLabel, revokeMessage, sortSessions } from "./security.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");

test("aktivita: relativně, pak datum v pražském čase", () => {
  assert.equal(activityLabel("2026-12-30T11:59:30Z", NOW), "právě teď");
  assert.equal(activityLabel("2026-12-30T11:48:00Z", NOW), "před 12 min");
  assert.equal(activityLabel("2026-12-30T09:00:00Z", NOW), "před 3 h");
  assert.match(activityLabel("2026-12-28T13:05:00Z", NOW), /28\. 12\..*14:05/);
  assert.equal(activityLabel(null, NOW), "bez aktivity");
});

test("řazení: aktuální první, pak nejnovější aktivita", () => {
  const rows = [
    { id: 1, device: "a", ip_address: null, created_at: null, expires_at: null, last_seen_at: "2026-12-30T11:00:00Z", current: false },
    { id: 2, device: "b", ip_address: null, created_at: null, expires_at: null, last_seen_at: "2026-12-29T11:00:00Z", current: true },
    { id: 3, device: "c", ip_address: null, created_at: null, expires_at: null, last_seen_at: "2026-12-30T11:30:00Z", current: false },
  ];
  assert.deepEqual(sortSessions(rows).map((r) => r.id), [2, 3, 1]);
});

test("zařízení: odvolaná se neukazují; potvrzení aktuální relace varuje", () => {
  assert.deepEqual(activeDevices([{ id: 1, revoked: true }, { id: 2, revoked: false }]).map((d) => d.id), [2]);
  assert.match(revokeMessage({ current: true, device: "Chrome · Windows" }), /znovu zadat PIN/);
  assert.match(revokeMessage({ current: false, device: "Safari · iPhone" }), /Safari · iPhone/);
});

// MRK-249: Provozní chyby – stav, kategorie chyb, výskyty a nabízené opakování (jen allowlist).
import assert from "node:assert/strict";
import { test } from "node:test";

import { detailLabel, occurrenceText, overallStatus, retryActionsOf, severityTone } from "./opsErrors.ts";

const issue = (over = {}) => ({
  key: "delivery:webpush", source: "delivery", label: "Web Push", impact: "x", severity: "warning", detail: null,
  first_seen_at: null, last_seen_at: null, last_ok_at: null, next_attempt_at: null, count: null, href: null, retry: null,
  ...over,
});

test("overall status and severity tones", () => {
  assert.deepEqual(overallStatus("ok"), { label: "Bez chyb", tone: "success" });
  assert.equal(overallStatus("critical").tone, "danger");
  assert.equal(overallStatus("divne").tone, "neutral");
  assert.equal(severityTone("critical"), "danger");
  assert.equal(severityTone("warning"), "warning");
});

test("detail labels", () => {
  assert.equal(detailLabel(null), null);
  assert.equal(detailLabel("exhausted:http_503"), "odpověď služby 503");
  assert.equal(detailLabel("http_403"), "odpověď služby 403");
  assert.equal(detailLabel("exhausted:network"), "vyčerpané pokusy (network)");
  assert.equal(detailLabel("evaluate_failed"), "vyhodnocení selhalo");
  assert.equal(detailLabel("network_error"), "network_error");
});

test("occurrence text", () => {
  const fmt = (v) => (v ? v.slice(11, 16) : "–");
  assert.equal(occurrenceText(issue(), fmt), "");
  assert.equal(
    occurrenceText(issue({ count: 3, first_seen_at: "2026-12-30T08:00:00Z", last_seen_at: "2026-12-30T09:30:00Z",
      last_ok_at: "2026-12-29T10:00:00Z", next_attempt_at: "2026-12-30T10:30:00Z" }), fmt),
    "3× · poprvé 08:00 · naposledy 09:30 · naposledy OK 10:00 · další pokus 10:30",
  );
  assert.equal(occurrenceText(issue({ count: 1, first_seen_at: "2026-12-30T09:30:00Z", last_seen_at: "2026-12-30T09:30:00Z" }), fmt),
    "naposledy 09:30");
});

test("retry actions only from allowlist, deduplicated", () => {
  const data = {
    checked_at: "", status: "warning", total: 3, recovered: [],
    retry_actions: { deliveries: "Znovu odeslat", watch_rules: "Znovu vyhodnotit" },
    groups: [
      { source: "delivery", label: "D", issues: [issue({ retry: "deliveries" }), issue({ key: "b", retry: "deliveries" })] },
      { source: "watch", label: "W", issues: [issue({ key: "c", retry: "unknown_action" }), issue({ key: "d" })] },
    ],
  };
  assert.deepEqual(retryActionsOf(data), [{ id: "deliveries", label: "Znovu odeslat" }]);
});

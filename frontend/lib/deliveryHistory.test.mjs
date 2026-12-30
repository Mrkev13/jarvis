// MRK-248: Historie doručení – fáze, popisky pokusů a chyb, souhrn zařízení.
import assert from "node:assert/strict";
import { test } from "node:test";

import { deliverySteps, deviceSummary, errorLabel, eventLabel, STAGE_LABELS, stageTone, typeLabel } from "./deliveryHistory.ts";

test("stages distinguish handed, received and opened", () => {
  assert.equal(STAGE_LABELS.handed, "Předáno push službě");
  assert.equal(STAGE_LABELS.received, "Zobrazeno na zařízení");
  assert.equal(STAGE_LABELS.opened, "Otevřeno na zařízení");
  assert.equal(stageTone("handed"), "info");
  assert.equal(stageTone("received"), "success");
  assert.equal(stageTone("failed"), "danger");
  assert.equal(stageTone("retrying"), "warning");
});

test("error codes in Czech", () => {
  assert.equal(errorLabel("http_503"), "odpověď služby 503");
  assert.equal(errorLabel("network:Timeout"), "síť (Timeout)");
  assert.equal(errorLabel("exhausted:http_429"), "vyčerpané pokusy (odpověď služby 429)");
  assert.equal(errorLabel("notification_resolved"), "vyřízeno v aplikaci dřív");
  assert.equal(errorLabel(null), "");
  assert.equal(errorLabel("weird_code"), "weird_code");
});

test("event labels", () => {
  assert.equal(eventLabel({ kind: "attempt", at: null, attempt: 2, trigger: "auto_retry", outcome: "retry", error: "http_503" }),
    "2. pokus · automatické opakování · chyba – zkusí se znovu · odpověď služby 503");
  assert.equal(eventLabel({ kind: "attempt", at: null, attempt: 6, trigger: "manual_retry", outcome: "sent", error: null }),
    "6. pokus · ruční opakování · předáno");
  assert.equal(eventLabel({ kind: "shown", at: null, attempt: null, trigger: null, outcome: null, error: null }), "Zobrazeno na zařízení");
});

test("steps and summary", () => {
  const d = { id: 1, notification_type: "reminder", area: "reminders", raised_at: "a", queued_at: "a", status: "sent",
    stage: "handed", attempts: 2, handed_at: "b", received_at: null, opened_at: null, read_in_app: false, error: null,
    retries: 1, events: [] };
  assert.deepEqual(deliverySteps(d).map(([, at]) => at), ["a", "b", null, null]);
  assert.equal(typeLabel("reminder", "reminders"), "Připomínka");
  assert.equal(typeLabel("x", "school"), "Upozornění · school");
  const device = { id: 1, label: "Chrome · Android", created_at: null, last_success_at: null, disabled: false,
    failure_count: 0, deliveries: [d, { ...d, id: 2, stage: "failed", retries: 0 }] };
  assert.equal(deviceSummary(device), "2 doručení · 1 opakování · 1 nedoručeno");
  assert.equal(deviceSummary({ ...device, deliveries: [] }), "Žádná doručení v tomto období");
});

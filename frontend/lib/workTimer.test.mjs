// MRK-240: časovač směny – čisté výpočty karty.
import assert from "node:assert/strict";
import { test } from "node:test";

import { formatDuration, isCorrection, isTimerEvent, liveElapsedSeconds, previewStillValid, secondsToHours, statusLabel } from "./workTimer.ts";

const view = (status, elapsed) => ({
  status, server_time: "2026-12-17T21:30:00Z",
  timer: status === "idle" ? null : { id: "a", started_at: "", running_since: null, paused_at: null, elapsed_seconds: elapsed, pauses: 0 },
});

test("running timer adds time since server_time, paused and idle do not", () => {
  const t = Date.parse("2026-12-17T21:30:00Z");
  assert.equal(liveElapsedSeconds(view("running", 100), t + 5_500), 105);
  assert.equal(liveElapsedSeconds(view("paused", 100), t + 60_000), 100);
  assert.equal(liveElapsedSeconds(view("idle", 0), t + 60_000), 0);
  assert.equal(liveElapsedSeconds(null, t), 0);
  assert.equal(liveElapsedSeconds(view("running", 100), t - 4_000), 100, "posun hodin dozadu nic neubere");
});

test("duration format and hours rounding match the server", () => {
  assert.equal(formatDuration(0), "0:00:00");
  assert.equal(formatDuration(3909), "1:05:09");
  assert.equal(formatDuration(26 * 3600), "26:00:00");
  assert.equal(secondsToHours(4800), 1.33);
  assert.equal(secondsToHours(9000), 2.5);
});

test("correction only when the value differs", () => {
  assert.equal(isCorrection("1.33", 1.33), false);
  assert.equal(isCorrection("1,5", 1.33), true);
  assert.equal(isCorrection("", 1.33), false);
});

test("labels and event filter", () => {
  assert.equal(statusLabel("running"), "Běží");
  assert.equal(statusLabel("paused"), "Pauza");
  assert.equal(isTimerEvent("work.timer.saved"), true);
  assert.equal(isTimerEvent("school.assignment.completed"), false);
});

test("preview is bound to the timer it was opened for (review MRK-240)", () => {
  const paused = (id) => ({ ...view("paused", 60), timer: { ...view("paused", 60).timer, id } });
  assert.equal(previewStillValid("old", paused("old")), true);
  assert.equal(previewStillValid("old", paused("new")), false, "nový časovač z jiného zařízení zavře náhled");
  assert.equal(previewStillValid("old", view("idle", 0)), false, "uložený / zahozený jinde");
  assert.equal(previewStillValid("old", { ...paused("old"), status: "running" }), false, "rozběhnutý jinde");
  assert.equal(previewStillValid(null, paused("old")), false);
});

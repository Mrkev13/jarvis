import { test } from "node:test";
import assert from "node:assert/strict";
import { internalHref, isValidTime, moreLabel, normalizeEvening, reminderId } from "./eveningReview.ts";

const raw = {
  feature_enabled: true,
  settings: { enabled: true, time: "21:00" },
  due: true,
  notified_at: null,
  review: {
    summary: "Uzávěrka: hotovo 1 věc, otevřené 2, zítra volno.",
    done: [{ id: "reminder:2", type: "reminder", title: "Ranní", status: "done", href: "/reminders?reminder=2" }],
    done_count: 1,
    open: [
      { id: "reminder:1", type: "reminder", title: "Zavolat", status: "due", href: "https://evil.example" },
      { id: "assignment:1", type: "assignment", title: "Protokol", status: "open", href: "//evil" },
    ],
    open_count: 14,
    tomorrow: [],
    suggestions: [
      { ref: "reminder:1", title: "Zavolat", action: "snooze", label: "Odložit na zítra 8:00" },
      { ref: "assignment:1", title: "Protokol", action: "snooze" },
      { ref: "reminder:1", title: "X", action: "delete" },
    ],
    snooze_options: [{ id: "tomorrow", until_local: "2026-10-11T08:00" }],
    errors: { upcoming: "x" },
  },
};

test("normalizace: jen interní odkazy, jen odložení připomínky, počty z backendu", () => {
  const r = normalizeEvening(raw);
  assert.equal(r.open[0].href, null);
  assert.equal(r.open[1].href, null);
  assert.equal(r.done[0].href, "/reminders?reminder=2");
  assert.deepEqual(r.suggestions, [{ ref: "reminder:1", title: "Zavolat", label: "Odložit na zítra 8:00", untilLocal: "2026-10-11T08:00" }]);
  assert.equal(r.openCount, 14);
  assert.equal(r.tomorrowCount, 0);
  assert.deepEqual(r.errors, ["upcoming"]);
});

test("bez času „zítra“ se nic nenabízí; neplatné nastavení → výchozí", () => {
  const r = normalizeEvening({ ...raw, settings: { enabled: "ano", time: "25:00" }, review: { ...raw.review, snooze_options: [] } });
  assert.deepEqual(r.suggestions, []);
  assert.deepEqual(r.settings, { enabled: true, time: "21:00" });
  assert.equal(normalizeEvening(null).summary, "");
});

test("pomocníci", () => {
  assert.equal(isValidTime("07:05"), true);
  assert.equal(isValidTime("7:05"), false);
  assert.equal(moreLabel(12, 14), "a 2 další");
  assert.equal(moreLabel(3, 3), null);
  assert.equal(reminderId("reminder:15"), 15);
  assert.equal(reminderId("assignment:1"), null);
  assert.equal(internalHref("/today"), "/today");
});

test("ranní rituál: priority dne v uzávěrce (jen platné, jen interní odkazy)", () => {
  const r = normalizeEvening({ review: { priorities: { items: [
    { ref: "assignment:1", title: "Protokol", done: true, href: "//evil" },
    { ref: "reminder:2", title: "Zavolat", href: "/reminders?reminder=2" },
    { ref: "", title: "bez refu" },
  ] } } });
  assert.deepEqual(r.priorities, [
    { ref: "assignment:1", title: "Protokol", href: null, done: true },
    { ref: "reminder:2", title: "Zavolat", href: "/reminders?reminder=2", done: false },
  ]);
  assert.deepEqual(normalizeEvening({}).priorities, []);
});

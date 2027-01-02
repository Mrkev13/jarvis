import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeStats, trendLabel, trendTone } from "./weeklyStats.ts";

const raw = {
  week_start: "2026-10-05",
  partial: true,
  stats: [
    { key: "work_hours", label: "Odpracováno", unit: "h", cur_text: "6 h", prev_text: "2 h", delta_text: "+4 h (+200 %)", trend: "up", url: "/work" },
    { key: "habits_done", label: "Splněné návyky", unit: "", cur_text: "3", prev_text: "1", delta_text: "+2", trend: "better", note: "vynecháno 1", url: "//evil" },
    { key: "money", label: "Peníze", unit: "Kč", cur_text: "100 Kč", trend: "up" },
    { key: "x", label: "X", unit: "", cur_text: "0", prev_text: null, trend: "divné" },
    { label: "bez klíče" },
  ],
};

test("normalizace: bez peněz, jen interní odkazy, hodnota bez jednotky", () => {
  const r = normalizeStats(raw);
  assert.equal(r.partial, true);
  assert.deepEqual(r.stats.map((s) => s.key), ["work_hours", "habits_done", "x"]);
  assert.deepEqual([r.stats[0].value, r.stats[0].unit, r.stats[0].href], ["6", "h", "/work"]);
  assert.equal(r.stats[1].href, "/");
  assert.equal(r.stats[2].trend, "n/a");
  assert.equal(r.stats[2].prev, null);
  assert.deepEqual(normalizeStats(null).stats, []);
});

test("trend: text se znaménkem a barva jen u polarity", () => {
  const [work, habits, x] = normalizeStats(raw).stats;
  assert.equal(trendLabel(work), "+4 h (+200 %) · víc");
  assert.equal(trendLabel(habits), "+2 · lepší");
  assert.equal(trendLabel(x), "");
  assert.equal(trendLabel({ ...habits, trend: "same" }), "beze změny");
  assert.deepEqual([trendTone("better"), trendTone("worse"), trendTone("up")], ["success", "warning", "neutral"]);
});

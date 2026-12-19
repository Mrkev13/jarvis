// MRK-85: Diagnostika – popisky týdnů, oblasti, sloupce, velikosti a stavy záloh.
import assert from "node:assert/strict";
import { test } from "node:test";

import { aiRows, areaName, backupStatus, formatBytes, formatLatency, weekAreas, weekBar, weekLabel } from "./diagnostics.ts";

test("area and week labels", () => {
  assert.equal(areaName("school"), "Škola");
  assert.equal(areaName("neznamo"), "neznamo");
  assert.equal(weekLabel("2026-12-14"), "14. 12.");
  assert.equal(weekLabel("špatně"), "špatně");
});

test("week areas sorted, rest folded", () => {
  const week = { week: "2026-W51", start: "2026-12-14", total: 10, areas: { work: 1, school: 4, finance: 2, goals: 2, ai: 1 } };
  assert.deepEqual(weekAreas(week).map((a) => [a.label, a.count]), [["Škola", 4], ["Cíle", 2], ["Finance", 2], ["ostatní", 2]]);
  assert.deepEqual(weekAreas({ ...week, areas: { work: 3 } }).map((a) => a.label), ["Práce"]);
});

test("week bar relative to busiest week", () => {
  const weeks = [{ total: 200 }, { total: 1 }, { total: 0 }, { total: 100 }].map((w, i) => ({ week: `w${i}`, start: "", areas: {}, ...w }));
  assert.deepEqual(weeks.map((w) => weekBar(w, weeks)), [100, 2, 0, 50]);
  assert.equal(weekBar(weeks[2], [weeks[2]]), 0);
});

test("bytes and backup status", () => {
  assert.equal(formatBytes(null), "–");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1,5 kB");
  assert.equal(formatBytes(52 * 1024 * 1024), "52 MB");
  assert.deepEqual(backupStatus("success"), { label: "OK", tone: "success" });
  assert.deepEqual(backupStatus("weird"), { label: "Neznámý stav", tone: "neutral" });
});

test("ai rows and latency", () => {
  assert.equal(formatLatency(null), "–");
  assert.equal(formatLatency(850), "850 ms");
  assert.equal(formatLatency(1250), "1,3 s");
  const w = { requests: 1200, llm_calls: 2000, errors: 0, rate_limited: 0, tokens: 1500000, latency_avg_ms: 900, latency_p95_ms: 2100 };
  const rows = aiRows({ day: { ...w, errors: 2, rate_limited: 1 }, week: w });
  assert.deepEqual(rows.map((r) => r.key), ["requests", "errors", "rate_limited", "latency", "tokens"]);
  assert.equal(rows[0].day.replace(/\s/g, " "), "1 200");
  assert.equal(rows[1].tone, "danger");
  assert.equal(rows[2].tone, "warning");
  assert.equal(rows[3].day, "900 ms / 2,1 s");
  assert.equal(aiRows({ day: w, week: w })[1].tone, "success");
});

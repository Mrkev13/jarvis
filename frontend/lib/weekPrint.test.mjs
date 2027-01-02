import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, buildWeek, czDayLabel, isEmptyWeek, mondayOf, occurrencesPath, weekRangeLabel, weekStart } from "./weekPrint.ts";

const MON = "2027-01-04";

test("týden: pondělí, parametr z adresy, české popisky", () => {
  assert.equal(mondayOf("2027-01-10"), MON); // neděle → pondělí téhož týdne
  assert.equal(mondayOf(MON), MON);
  assert.equal(mondayOf("2027-01-01"), "2026-12-28"); // přes konec roku
  assert.equal(weekStart(null, "2027-01-06"), MON);
  assert.equal(weekStart("nesmysl", "2027-01-06"), MON);
  assert.equal(weekStart("2027-01-13", "2027-01-06"), "2027-01-11");
  assert.equal(czDayLabel(MON), "pondělí 4. 1. 2027");
  assert.equal(weekRangeLabel(MON), "4. 1. – 10. 1. 2027");
  assert.equal(weekRangeLabel("2026-12-28"), "28. 12. 2026 – 3. 1. 2027");
  assert.equal(occurrencesPath(MON), "/calendar/occurrences?start=2027-01-04&end=2027-01-11");
  assert.equal(addDays("2026-10-25", 1), "2026-10-26"); // DST neděle – kalendářní dny, ne hodiny
});

test("prázdný týden: 7 dní bez řádků", () => {
  const days = buildWeek(MON, {});
  assert.equal(days.length, 7);
  assert.ok(isEmptyWeek(days));
  assert.equal(days[6].label, "neděle 10. 1. 2027");
});

test("týden ze zdrojů: pražský čas, celodenní přes víc dní, bez zrušených/hotových, bez poznámek a peněz", () => {
  const days = buildWeek(MON, {
    occurrences: [
      { id: 6, title: "Seminář", location: null, starts_at: "2027-01-04T09:00:00Z", ends_at: "2027-01-04T10:00:00Z", all_day: false, starts_on: null, ends_on: null, status: "active" },
      { id: 1, title: "Přednáška", location: "A1", starts_at: "2027-01-04T07:00:00Z", ends_at: "2027-01-04T08:30:00Z", all_day: false, starts_on: null, ends_on: null, status: "active" },
      { id: 2, title: "Zrušeno", location: null, starts_at: "2027-01-04T09:00:00Z", ends_at: "2027-01-04T10:00:00Z", all_day: false, starts_on: null, ends_on: null, status: "cancelled" },
      { id: 3, title: "Hory", location: null, starts_at: "", ends_at: "", all_day: true, starts_on: "2027-01-09", ends_on: "2027-01-12", status: "active" },
      { id: 4, title: "Noční", location: null, starts_at: "2027-01-05T21:00:00Z", ends_at: "2027-01-06T05:00:00Z", all_day: false, starts_on: null, ends_on: null, status: "active" },
      { id: 5, title: "Pondělí po půlnoci", location: null, starts_at: "2027-01-03T23:30:00Z", ends_at: "2027-01-04T00:30:00Z", all_day: false, starts_on: null, ends_on: null, status: "active" },
    ],
    work: [{ id: 1, date: "2027-01-05", hours: 4.5, project: "Kavárna", description: "soukromé", hourly_rate: 200, earnings: 900 }],
    tasks: [
      { id: 1, title: "Zavolat", status: "open", due_on: "2027-01-06", archived: false, note: "tajná poznámka" },
      { id: 2, title: "Hotový", status: "done", due_on: "2027-01-06", archived: false },
      { id: 3, title: "Mimo týden", status: "open", due_on: "2027-01-11", archived: false },
    ],
    assignments: [{ id: 1, title: "Esej", due_date: "2027-01-07", status: "todo", subject_name: "Čeština", description: "soukromý popis" },
                  { id: 2, title: "Odevzdáno", due_date: "2027-01-07", status: "done" }],
    exams: [{ id: 1, title: "Písemka", exam_date: "2027-01-07", status: "upcoming", subject_name: "Matematika" },
            { id: 2, title: "Složená", exam_date: "2027-01-07", status: "passed" }],
  });
  const rows = (i) => days[i].rows.map((r) => `${r.time} ${r.title}${r.detail ? ` · ${r.detail}` : ""}`);
  assert.deepEqual(rows(0), ["0:30–1:30 Pondělí po půlnoci", "8:00–9:30 Přednáška · A1", "10:00–11:00 Seminář"]);
  assert.deepEqual(rows(1), ["22:00–6:00 (6. 1.) Noční", "4,5 h Práce · Kavárna"]);
  assert.deepEqual(rows(2), ["termín Zavolat · úkol"]);
  assert.deepEqual(rows(3), ["zkouška Písemka · Matematika", "termín Esej · Čeština"]);
  assert.deepEqual([rows(5), rows(6)], [["celý den Hory"], ["celý den Hory"]]);
  const text = JSON.stringify(days);
  for (const secret of ["tajná poznámka", "soukromý popis", "soukromé", "900", "200", "Zrušeno", "Hotový", "Odevzdáno", "Složená", "Mimo týden"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("výskyt přes hranici neděle/pondělí se ukáže v pondělí (Codex review #296)", () => {
  const ev = (id, starts_at, ends_at) => ({ id, key: `o${id}`, title: `Noc ${id}`, status: "confirmed", all_day: false, starts_at, ends_at });
  const days = buildWeek(MON, { occurrences: [
    ev(1, "2027-01-03T21:00:00Z", "2027-01-04T07:00:00Z"), // ne 22:00 → po 08:00 (Praha)
    ev(2, "2027-01-03T20:00:00Z", "2027-01-03T23:00:00Z"), // ne 21:00 → po 00:00 – do týdne nezasahuje
  ] });
  assert.equal(isEmptyWeek(days), false);
  const mon = days[0].rows;
  assert.equal(mon.length, 1, JSON.stringify(mon));
  assert.equal(mon[0].title, "Noc 1");
  assert.equal(mon[0].time, "22:00 (3. 1.)–8:00 (4. 1.)");
  assert.ok(days.slice(1).every((d) => d.rows.length === 0));
});

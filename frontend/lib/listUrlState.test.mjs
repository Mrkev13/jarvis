// MRK-272: výběr seznamu v URL – bezpečné hodnoty, výchozí při neplatném vstupu.
import assert from "node:assert/strict";
import { test } from "node:test";

import { enumParam, idParam, pageParam, withParams } from "./listUrlState.ts";

test("enumParam: jen povolené hodnoty", () => {
  const views = ["today", "upcoming", "done", "archived"];
  assert.equal(enumParam("done", views, "today"), "done");
  for (const bad of [null, undefined, "", "DONE", "done ", "<script>", "toString", "__proto__"]) {
    assert.equal(enumParam(bad, views, "today"), "today", String(bad));
  }
});

test("idParam: kladné celé číslo bez triků", () => {
  assert.equal(idParam("12"), 12);
  for (const bad of [null, "", "0", "-1", "01", "1.5", "1e3", " 7", "7 ", "abc", "99999999999", "2147483648"]) {
    assert.equal(idParam(bad), null, String(bad));
  }
  assert.equal(idParam("2147483647"), 2147483647);
});

test("pageParam: 1…max, jinak 1", () => {
  assert.equal(pageParam("3"), 3);
  assert.equal(pageParam("0"), 1);
  assert.equal(pageParam("5000"), 1);
  assert.equal(pageParam("4", 3), 1);
  assert.equal(pageParam(null), 1);
});

test("withParams: přepíše, výchozí a null smaže, ostatní nechá", () => {
  assert.equal(withParams("/tasks", "task=5&view=done", { view: "upcoming", task: null }), "/tasks?view=upcoming");
  assert.equal(withParams("/tasks", "view=done", { view: "today" }, { view: "today" }), "/tasks");
  assert.equal(withParams("/school", new URLSearchParams("exam=1"), { kind: "exam", subject: 3 }), "/school?exam=1&kind=exam&subject=3");
  assert.equal(withParams("/school", "kind=exam&subject=3", { subject: null }), "/school?kind=exam");
  assert.equal(withParams("/x", "", {}), "/x");
});

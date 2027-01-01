// MRK-254: Hry – formulář, filtr → URL, texty řádků a manifest (registr bez centrálních úprav).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  emptyFilter, emptyGameForm, emptyText, filterActive, formatDay, gameBody, gameForm, gameMeta, gamesUrl, statusTone,
  targetGameId,
} from "./lib.ts";
import { GAMES_UI } from "./manifest.ts";
import { MODULES, MODULE_UI } from "../../lib/modules.ts";

const game = {
  id: 3, name: "Hollow Knight", platform: "PC", status: "playing", status_label: "hraju", started_on: "2027-01-02",
  finished_on: null, rating: 9, note: null, app_id: "hollow", archived: false, version: "v1",
  playtime: { total_minutes: 130, recent_minutes: 45, total_label: "2 h 10 min", recent_label: "45 min", last_played_at: null },
};

test("formulář → tělo: povinný název, hodnocení 1–10, pořadí dnů, verze při úpravě", () => {
  assert.throws(() => gameBody(emptyGameForm()), /Doplň název/);
  assert.deepEqual(gameBody({ ...emptyGameForm(), name: "  Hades   II ", platform: " PC ", rating: "8" }), {
    name: "Hades II", platform: "PC", status: "wishlist", started_on: null, finished_on: null, rating: 8, note: null,
    app_id: null });
  assert.throws(() => gameBody({ ...emptyGameForm(), name: "x", rating: "11" }), /1–10/);
  assert.throws(() => gameBody({ ...emptyGameForm(), name: "x", startedOn: "2027-01-05", finishedOn: "2027-01-01" }), /před začátkem/);
  const edited = gameBody(gameForm(game), game.version);
  assert.deepEqual([edited.app_id, edited.started_on, edited.rating, edited.expected_updated_at], ["hollow", "2027-01-02", 9, "v1"]);
});

test("filtr → URL jen s vyplněnými parametry", () => {
  assert.equal(gamesUrl("active", emptyFilter()), "/games?view=active");
  assert.equal(gamesUrl("archived", { status: "finished", platform: " PC ", q: "zelda", sort: "rating" }),
    "/games?view=archived&status=finished&platform=PC&q=zelda&sort=rating");
  assert.equal(filterActive({ ...emptyFilter(), sort: "name" }), false, "řazení není filtr");
  assert.equal(emptyText("active", true), "Filtru neodpovídá žádná hra.");
});

test("texty řádků: čas z PC jen u spojené hry", () => {
  assert.equal(gameMeta(game), "PC · 9/10 · od 2. 1. 2027 · na PC 2 h 10 min (7 dní 45 min)");
  assert.equal(gameMeta({ ...game, playtime: { ...game.playtime, total_label: null, recent_label: null } }),
    "PC · 9/10 · od 2. 1. 2027 · na PC zatím bez času");
  assert.equal(gameMeta({ ...game, playtime: null, platform: null, rating: null, finished_on: "2027-01-09" }), "dohráno 9. 1. 2027");
  assert.equal(formatDay("2027-11-05"), "5. 11. 2027");
  assert.deepEqual(["playing", "finished", "shelved", "wishlist"].map(statusTone), ["accent", "success", "neutral", "warning"]);
  assert.deepEqual([targetGameId("4"), targetGameId("0"), targetGameId("x")], [4, null, null]);
});

test("manifest: modul je v registru a lze ho vypnout", () => {
  const def = MODULES.find((m) => m.id === "games");
  assert.equal(def.implemented, true);
  assert.deepEqual(def.capabilities, ["nav", "search"]);
  assert.equal(MODULE_UI.games, GAMES_UI);
});

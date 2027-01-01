# How to fill a ModuleDef (module integration checklist, Platform 2.0)

A new module plugs into the shared surfaces by **filling its `ModuleDef`**: a manifest entry plus providers in
`backend/<module>_integrations.py`. Global aggregators (search, Today, dashboard, AI context, Quick Add, hourly job,
navigation) are **not edited**. Tick what makes sense for the module, skip the rest and say why in the PR.
Architecture and contracts: [module-framework.md](module-framework.md). Flags: [module-feature-flags.md](module-feature-flags.md).
Principles: [architecture-principles.md](architecture-principles.md).

## 0. Manifest (always)
New modules (MRK-21+) live in packages: `backend/modules/<id>/` (`models.py`, `service.py`, `router.py`,
`integrations.py`) and `frontend/modules/<id>/` (`manifest.ts`, page, components, `lib.ts` + tests). The worked example
is Habits ([habits.md](habits.md)), and the exact list of files touched is in module-framework.md §8.
- [ ] REST through `integrations.routers` (an `APIRouter` under the module's `api_prefixes`). Do not add routes to `main.py`.
- [ ] Today row actions through `MODULE_UI.<id>.todayActions`, widgets through `MODULE_UI.<id>.widgets` plus a
      component entry in `frontend/modules/registry.tsx`, area colour through `MODULE_UI.<id>.area`. Prefer
      `defaultVisible: false` for new widgets so existing dashboards keep their layout.
- [ ] `backend/module_registry.py`: replace `_planned("<id>", …)` with `ModuleDef(...)`: `implemented=True`,
      `default_enabled` (`False` until usable), `capabilities`, `entity_types` (ref prefixes / search result types),
      `context_areas`, `api_prefixes`, `quick_add_kinds`, `integrations=<id>_integrations.INTEGRATIONS` (one import).
- [ ] `frontend/lib/modules.ts`: the same `MODULES` line (`routes` instead of `api_prefixes`; parity is tested) and
      `MODULE_UI.<id>` (`nav`, `searchParams`, `searchGroupOrder`).
- [ ] `backend/<id>_integrations.py` imports only models, services and the shared leaves (`module_contracts`,
      `today_types`, `context_format`, `quick_add_text`, `text_utils`, `time_utils`, `statuses`) – **never** an
      aggregator or `module_registry` (tested).
- [ ] No ad-hoc `if (FLAG)` checks – disabled modules are filtered by `ModuleAccess.contributions()`; elsewhere ask
      `ModuleAccess.allows()`.

## 1. Data and domain
- [ ] Model(s) in `backend/models.py` with an **additive** Alembic migration (upgrade/downgrade/re-upgrade test;
      PostgreSQL check for non-trivial changes).
- [ ] Timestamps stored as naive UTC (`utc_now()`); user dates via `today_local()` / `time_utils`.
- [ ] Status values added to `statuses.py` if other modules (planner, briefing, AI) need to interpret them.
- [ ] A focused domain service module (`<module>_service.py`): create/update/delete + queries; REST handlers and
      AI tools both call it (no duplicated write logic in `main.py` and `tools.py`).
- [ ] Every write calls `log_activity` (area = module name, meaningful summary, delta for edits).

## 2. REST API
- [ ] Routes in a dedicated `APIRouter` module (do not grow `main.py`); session auth applies automatically.
- [ ] Stable, documented response shapes; times for display returned as Prague-local or with clear UTC marking.
- [ ] Validation errors as 4xx with Czech `detail`.

## 3. Frontend
- [ ] Route under `frontend/app/<module>/`, using Roadmap 4 primitives (PageHeader, Card, states, badges).
- [ ] Loading, error and empty states; mobile layout; reduced motion; Czech copy.
- [ ] Pure helpers in `lib/<module>.ts` with `node --test` coverage.
- [ ] Sidebar entry only when the module is usable (no placeholder pages).

## 4. AI integration (only where useful)
- [ ] CURRENT STATE / routing: `ContextSection(area, keywords, order=, build=, covered_tools=, name_hints=)` in
      `integrations.context` (area also in `ModuleDef.context_areas`). `build(ContextRequest)` returns short Czech
      lines via `context_format` helpers; `order` = position among sections (gaps of 10). No edit in `context_service`.
- [ ] Read tools: a capped query in `read_queries.py` + `ToolSpec` in `tool_registry.py` with `areas=[<area>]`
      (legacy location; gating through `areas` is automatic).
- [ ] Writes: resolver (preview) + executor through the pending-action flow; stale checks; undo if feasible
      (`mutation_service` EntityDef where it fits). Never a direct AI write.
- [ ] Tool routing tests (`test_tool_router.py`) and token budget check (`test_llm_budget.py`).

## 5. Briefing, review and notifications (only where relevant – still central, see module-framework.md §7)
- [ ] Daily Briefing: deterministic items with refs in `briefing_snapshot` (today/overdue/soon), respecting caps.
- [ ] Weekly Review: deterministic metrics/items in `weekly_snapshot` (with previous-week comparison and a
      noise-free activity summary); forecasts only from deterministic candidates.
- [ ] Notifications via a dedupe key; external delivery only by adding the type to `deliverable_types` with an
      env toggle.
- [ ] Planner: deterministic candidates only if the module has deadlines/priorities.

## 6. Search integration (Roadmap 4D – Global Search / Ctrl+K)
- [ ] Records: `SearchSource(name, order, fetch)` in `integrations.search`; `fetch(db, q)` yields
      `(type, id, title, subtitle, extra, area, href)` – type ∈ `entity_types`, title = what the user names the record,
      subtitle = Czech context (kind · date · status, no raw enums/ISO dates), extra = other searchable words, bounded
      query (`ROW_LIMIT`), only records the module page actually shows. Ranking, caps and gating are global.
- [ ] `href` = module page + record param (`/<module>?<param>=<id>`); the param goes to `MODULE_UI.<id>.searchParams`
      (tested against the backend href) and `data-search-target="<param>-<id>"` (or `EntityRow searchTarget`) on the
      row so the result opens focused and highlighted.
- [ ] Group: `MODULE_UI.<id>.searchGroupOrder`; label/colour in `lib/areas.ts` if the area is new.
- [ ] Page: `MODULE_UI.<id>.nav` (Czech label + keywords + `order`) – sidebar, mobile menu and Ctrl+K derive it.
- [ ] Tests: a representative hit in `backend/tests/test_search.py`; never index secrets, tokens, raw payloads or
      internal ids; a ui-check query for the module (mock `search.json` regenerated from the real service).
- [ ] Search only navigates – creating data belongs to Quick Add (§7).

## 7. Quick Add integration (Roadmap 4E – Smart Quick Add)
Only when the module has a record people create often from one sentence; otherwise skip.
- [ ] A WRITE tool for creating the record already exists (`tools.py`, `tool_registry.py`) and writes its Activity
      entry with the passed `user_context` – Quick Add never gets its own mutation code.
- [ ] Rules: `QuickAddRule(priority, kind, detect)` in `integrations.quick_add_rules` – explicit keywords
      (`quick_add_text` helpers), a **unique** numeric priority relative to the existing ones (see the table in
      module-framework.md §3; lower = earlier, first match wins). A disabled module's text becomes "unknown".
- [ ] Kind: `QuickAddKind(kind, parse, to_tool_call, display, context=, output=)` in `integrations.quick_add_kinds`
      and the kind in `ModuleDef.quick_add_kinds` (tested). `parse` fills `draft.fields`, asks via `need()` for
      anything missing and never invents values; Prague dates via `time_utils`.
- [ ] `to_tool_call(fields, draft, today, now_utc, db)` validates (ranges, dates, foreign keys must exist) – the
      frontend is never trusted; `display` = Czech title/subtitle (no raw enums/ISO dates) and area.
- [ ] Frontend: `QuickAddKind` union, `KIND_LABELS`, `FIELD_DEFS` and one example in `lib/quickAdd.ts`
      (`KIND_AREAS` / `KIND_HREFS` are derived from the owning module).
- [ ] Tests: parser matrix incl. ambiguous and invalid input in `backend/tests/test_quick_add.py`, prepare → confirm
      end to end (source `quick_add`, no AI approve log), `lib/quickAdd.test.mjs`; mock fixture regenerated from the
      real parser and a ui-check case.
- [ ] No undo promise for creates; no LLM call for unknown text.

## 8. Dashboard widget integration (Roadmap 4F – Command Center)
Only when the module has a compact, glanceable summary; otherwise skip.
- [ ] Data: `DashboardSection(key, build(db, access), empty=)` in `integrations.dashboard` – one small key of the
      shared `GET /dashboard` (present always, `empty` when the module is off), or – for a widget with its own
      lifecycle – a separate endpoint fetched by the page only while the widget is visible (like `/briefing/today`).
      Widgets never fetch on their own.
- [ ] Component in `components/dashboard/widgets.tsx` taking `WidgetProps`; keeps its own Loading/Error/Empty
      states; must render well at every allowed size (mobile is always one column).
- [ ] Registry: add the id to `WIDGET_IDS` and an entry to `WIDGETS` – stable semantic snake_case id (persisted
      forever, never renamed or reused), `defaultOrder` between existing ones, `defaultSize`, `allowedSizes`,
      `defaultVisible`, `usesDashboardData`, `modules: ["<id>"]`; add it to `WIDGET_COMPONENTS` (legacy location).
- [ ] Existing users get the new widget automatically after its default predecessor (`normalizeLayout`); check the
      default desktop packing still balances (`packDesktop` test).
- [ ] Tests: registry uniqueness test still passes, default order assertion updated, a ui-check screenshot.
- [ ] No runtime plugin loading; no pixel positions.

## 9. Today Mode integration (Roadmap 4G – Dnes)
Only for records that are dated or need action today; otherwise skip.
- [ ] `TodaySource(name, order, timeline=, overdue=, upcoming=, closed_refs=)` in `integrations.today`: plain
      functions `fn(TodayContext) -> list[TodayItem]` (`today_types`) – timeline (dated today, `local_day_bounds_utc`),
      overdue (attention), upcoming (next 7 days), refs that no longer need anything. Reuse the module's own status
      rules (`statuses.py`). Dedupe, caps and ordering are global (`today_service`).
- [ ] `EntityRef(type, href="/<module>?<param>={id}", planner_actions=, notification_source=)` in
      `integrations.entity_refs` so planner rows and notifications about the record open and merge correctly.
- [ ] Stable `id` = ref `"<type>:<id>"` (the same ref the planner and notifications use) so deduplication works;
      `href` = the module deep link (`/<module>?<param>=<id>`, see Search integration).
- [ ] Czech subtitle (kind · subject · date, no raw enums/ISO), `time` only when the record really has one.
- [ ] Tests in `backend/tests/test_today.py`: today vs. tomorrow vs. overdue, midnight/DST if timed, dedup with
      planner/notifications; regenerate `frontend/scripts/fixtures/today*.json` from the real service.
- [ ] Keep it bounded – Today shows what matters today, not the module's list.

## 10. Today actions integration (Roadmap 4H – Act from Today)
Only for a low-risk action the module already supports cleanly; never new domain behaviour for Today's sake.
- [ ] The action already exists as a safe path: a module endpoint with validation/stale checks and Activity
      logging that accepts `user_context`, or a `modify_records` action (pending → confirm, snapshot, undo).
- [ ] Expose it declaratively: add the action id to `TodayItem.actions` in the module's `TodaySource` only for
      states where it is valid (e.g. active, not recurring), and to `EntityRef.planner_actions` for planner rows; no
      URLs or commands in the payload.
- [ ] Wire it: a module endpoint gets `?source=today` (only that value maps to `user_context="today"`), or
      `POST /today/actions/prepare` gets one more explicit `(action, ref)` mapping to an existing tool.
- [ ] Frontend: one branch in `useTodayActions.run` + labels in `lib/today.ts` (`actionLabel`, `successMessage`);
      controls named with the record title; at most one primary action per row.
- [ ] Stale/failed cases return 400/404/409 (stale → refresh) vs. other errors (retry); undo only if the backend
      supports it; finished records must leave the active sections (and their notifications).
- [ ] Tests: `backend/tests/test_today_actions.py` (success, stale, duplicate, source, auth) and a ui-check case
      with a `today-after-*.json` fixture generated by the real service.

## 11. Game visual asset integration (Game Enrichment A)
Only for game modules whose entities are recognised by a picture.
- [ ] Matching from official data, not a hand-kept list: WoT tanks resolve at runtime from the Tankopedia manifest
      (`resolveTank`); small fixed sets (MFF characters, currencies) get a registry entry in `frontend/lib/gameAssets.ts`
      (stable snake_case slug). Aliases only for spellings no tier resolves; unknown/ambiguous names fall back.
- [ ] Source: an official API/CDN or explicit official URL in `scripts/game-assets.sources.json`; never generated
      lookalikes, never committed files (gitignored cache, attribution in the manifest).
- [ ] UI: `GameImage` with a size token, next to the text (never instead of it); decorative only when the label is visible.
- [ ] Tests: resolution/alias cases in `lib/gameAssets.test.mjs` against `scripts/fixtures/game-assets-manifest.json`;
      ui-check with the stub manifest (image, not in manifest, failing load) and a 390 px check.

## 12. User uploads and milestones (Game Enrichment B)
Only when a module truly needs user files (e.g. WoT milestone screenshots, `docs/wot-milestones.md`).
- [ ] Store through `backend/media_storage.py` (own purpose folder under `MEDIA_DIR`): type from file signature,
      size limit from env, server-generated names, serve only by DB id; never `public/`, never committed.
- [ ] Metadata row per file (original name only as display text); deleting the parent deletes rows **and** files
      after the commit. Document that `MEDIA_DIR` is outside the DB backup.
- [ ] Completion-like events: explicit user action + confirm, a history table that survives deletes, an activity
      row with `delta.event` and a dedupe key – no event bus.
- [ ] Tests: valid types, invalid type, oversize, traversal/unsafe name, delete cleanup; ui-check with a stateful mock
      and neutral stub images (no game art), reduced-motion path and 390 px.
- [ ] Non-image files (e.g. `.wotreplay`, Game Enrichment C): `media_storage.save_bytes` after your own validation
      (extension + structure), SHA-256 duplicate check, attachment download by id only, parser that never guesses
      (status + warnings) and manual editing for everything it could not read.

## 13. Operations and quality
- [ ] Config via `env_config` (documented in `.env.template` and AGENTS.md); feature toggle only if needed.
- [ ] Scheduler work (if any): an idempotent, bounded `ScheduledStep(name, run(db))` in `integrations.hourly`
- [ ] A job that needs its own interval (not hourly): `IntervalJob(name, seconds, run())` in `integrations.interval_jobs` –
  the scheduler skips it while the module is disabled; never register module jobs directly in `scheduler_service`.
      (runs only while the module is available; infrastructure jobs stay in `scheduler_service`).
- [ ] Logs without secrets or private content.
- [ ] Tests: domain behaviour, boundaries (DST, empty data, caps), failure handling; fake clocks/LLMs only;
      `test_module_framework.py` and `test_module_registry.py` (parity) stay green without editing them.
- [ ] AGENTS.md section for the module.

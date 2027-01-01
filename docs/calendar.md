# Calendar foundation — MRK-30 / MRK-31

Both issues share this branch: MRK-30 owns the durable Event/source model and
framework/page contributions; MRK-31 owns ICS decoding, source synchronization
and idempotent upserts. No Calendar tools, planner, event editor, month grid or
scheduled feed fetch is installed. Baseline: main `a75b0ea`; migration
`0019_calendar` follows `0018_domain_events` with one linear head.

## Storage and identity

`calendar_sources` holds kind (`ics`), display name, enabled flag, source timezone
and an optional unique allowlisted configuration alias (`moodle`). It never stores
a URL, token, passphrase or arbitrary environment variable. Sources are created
when sync is requested, not seeded on startup. Existing implemented modules
(including Habits) default on, so Calendar also defaults on; no source means no
network activity. Runtime flag: `MODULE_CALENDAR_ENABLED` (env > DB > default).

`calendar_events` stores a unique `(source_id, external_uid, recurrence_id)`;
empty recurrence ID identifies the master. Different sources may share UIDs.
Fields: title, optional description/location, starts/ends, all-day dates/timezone,
active/cancelled status, recurrence metadata, source revision/time, import/create/
update timestamps and cancellation timestamp. Source type comes from the source.
Foreign keys restrict source deletion; there is no hard-delete endpoint.

Timed values are aware UTC, PostgreSQL `timestamptz`; the SQLite adapter restores
UTC timezone information on read and rejects naive writes. All-day records also
retain `starts_on` and **exclusive** `ends_on` dates. Missing all-day end defaults
to the next day. Source timezone is Europe/Prague by default, so a day around DST
can last 23 or 25 hours without shifting its date. Floating times use source
zone; unknown TZIDs and nonexistent DST times are rejected. Ambiguous autumn
wall times follow the timezone/library first-occurrence convention. UTC and
TZID-aware events are normalized to UTC while retaining the zone label.

## Import semantics

`modules.calendar.service.import_ics(db, source, bytes)` owns no commit. The
caller commits Event, domain-event and Activity projection together, or rolls
back all of them. PostgreSQL locks the source for the transaction; event queries
refresh cached ORM rows before revision comparison. Concurrent first Moodle sync
uses conflict-safe source insertion. SQLite is suitable for tests/development;
simultaneous writers may receive locking/constraint errors (it has no row locks).

`icalendar==6.3.2` decodes VEVENT, UID, date/datetime, text escapes, timezone and
recurrence properties. Feed limit: 2 MiB / 2,000 events. A malformed component
increments errors without changing that identity; an unreadable whole calendar
returns an error and changes no events. Database/internal failures abort the
transaction rather than silently produce partial committed writes.

Each identity uses highest SEQUENCE then LAST-MODIFIED (fallback DTSTAMP).
Exact duplicates collapse. Conflicting equal revisions are skipped with an
error; explicit older source revisions cannot roll back newer content. Missing
revision fields preserve existing watermarks and allow unversioned feeds to
update. Their freshness cannot be proven; the latest supplied snapshot wins.

Meaningful changes create/update the same ID. Identical imports make no writes,
activity or events. A newer revision watermark with identical business content
may be stored to reject later stale feeds, but emits no change or updated-at
noise. Return counts: `created`, `updated`, `unchanged`, `cancelled`, `errors`.
No URL, UID, content excerpt or raw error is included in those stats.

Cancellation preserves the record, original schedule and the first timestamp of
that cancellation episode. An identity-only CANCELLED message can cancel an
existing record; without a known schedule, an unknown cancelled identity is
counted as an error. A cancellation without SUMMARY keeps the known title. A
later active update can reactivate the identity; prior cancellation remains in
Activity/domain history. Activity deltas retain previous title/location/schedule/
status facts. Descriptions are business content, not put into domain payloads or
change-feed summaries; no separate full event version table is introduced.

## Source presence: cancelled vs. disappeared (MRK-40)

Two different facts, both kept as history:

- **Cancelled** – the source says `STATUS:CANCELLED` (`status = 'cancelled'`).
- **Source-missing** – the identity is absent from a later *complete* snapshot of
  its source (`source_missing_at` set, migration `0020_calendar_source_presence`).
  Status is unchanged; nothing is deleted.

After each import, a complete snapshot reconciles presence in the same transaction
(under the PostgreSQL source row lock): present identities of that source absent
from it become source-missing (`calendar.event.source_missing` + one Activity row).
When the identity reappears, the **same row** is restored
(`calendar.event.restored`; content changes in the same import ride on that one
fact). Repeating a snapshot emits nothing.

A snapshot is complete only when the whole calendar parses, it contains at least
one VEVENT and every component has a readable UID. A malformed component with a
readable UID (or conflicting duplicates) protects that UID: it is never marked
missing. A failed download, an unreadable feed, an empty calendar or a rollback
never changes presence. Active views (occurrences, Today, AI context, page list)
and Search exclude both cancelled and source-missing records; the rows stay
durable and their history is visible in the page history, What Changed and
Activity. A restored record is present again and reappears everywhere.

## Events vs. occurrences (MRK-40)

`calendar_events` rows are the durable imported facts: a single event, a recurring
master (RRULE and/or RDATE) or a RECURRENCE-ID override. **Occurrences** are what
actually happens in a window. They are computed at query time by
`modules.calendar.occurrences.get_calendar_occurrences(db, start, end)` and never
stored:

- A window is mandatory: aware bounds, end after start, at most 366 days (the API
  allows 92), plus an occurrence cap. An infinite rule only iterates up to the
  window end.
- Recurring masters expand with `python-dateutil` (`rrule`; no hand-written RRULE
  parsing): FREQ DAILY/WEEKLY/MONTHLY/YEARLY with COUNT, UNTIL (UTC, local or
  DATE form), INTERVAL, BYDAY etc. DTSTART is always the first instance. RDATE
  adds instances, EXDATE removes them (stored as normalized UTC instants/dates so
  their TZID is not lost; older raw values are still understood). Sub-daily rules
  are not expanded: only the stored first instance is shown.
- A present override replaces the generated instance with the same
  RECURRENCE-ID (moved occurrence); a cancelled override removes it. An override
  that went source-missing no longer applies, so the generated instance returns.
  A cancelled or source-missing master hides the whole series.
- **DST:** expansion runs in the event's own timezone (its TZID), so a weekly
  10:00 Europe/Prague lecture stays 10:00 local across CET/CEST (08:00 UTC in
  summer, 09:00 UTC in winter), never "+7 days in UTC". Per RFC 5545 §3.3.5,
  a generated wall time inside the spring gap uses the offset before the gap
  (02:30 → 03:30 CEST), and an ambiguous autumn time is its first occurrence
  (CEST). An imported DTSTART inside a gap is still rejected as before. A rule
  written in UTC (`Z`) recurs in UTC, as the RFC requires.
- All-day instances are dates: they keep `starts_on` and an exclusive `ends_on`,
  and overlap windows by Prague days, never shifting across DST or source zones.
- Timed instance duration is the master's exact elapsed duration.

`GET /calendar/occurrences?start=YYYY-MM-DD&end=YYYY-MM-DD` returns active
occurrences for local days `[start, end)` (max 92 days; invalid or too large
window → 422; normal auth and module gate). Each item has the event `id`, a
stable per-instance `key`, times/dates, title, location and a `recurring` flag.
No rule text or internal recurrence key is exposed in page payloads.

Not covered: RANGE=THISANDFUTURE overrides (rejected at import), VTODO/VJOURNAL,
sub-daily expansion, per-occurrence editing. A recurrence rule that can never match
(for example `BYMONTH=2;BYMONTHDAY=30`) still terminates, but dateutil scans
candidate days up to year 9999 before giving up (measured ~0.5–5 s per query in
cloud). Real feeds such as Moodle do not produce such rules; no extra validation is
added until one is seen.

## Free blocks (MRK-32)

"When am I free?" is a **derived projection**, computed on request by
`modules.calendar.free_blocks.get_free_blocks(db, start=, end=, ...)` and never
stored. It writes no Activity, emits no domain events and is not part of Search or
What Changed. No migration (head stays `0020_calendar_source_presence`).

- **Source:** busy time = active occurrences from `get_calendar_occurrences`,
  called exactly once per query (recurrence, EXDATE, moved/cancelled overrides,
  cancelled and source-missing records are already resolved there). Free time is
  never inferred from master rows.
- **Day window:** every Prague-local day in the range gets `[day_start, day_end]`,
  default **07:00–22:00** (the bounds named in MRK-32; per-request parameters,
  not a stored preference). `day_end=24:00` means the next local midnight;
  overnight windows are not supported. Windows are built with zoneinfo, so a DST
  day keeps real lengths: 00:00–24:00 is 23 h on the spring day and 25 h on the
  autumn day, and 07:00–22:00 is always 15 real hours.
- **Busy intervals:** timed occurrences, widened by an optional `buffer_minutes`
  (0–120) on both sides. All-day occurrences do **not** block unless
  `all_day_busy=true` (MRK-32 acceptance; there is no per-event busy flag yet);
  then they block their Prague dates. Zero-length events block nothing but their
  buffer. Intervals are clipped to the query, sorted and merged: overlapping,
  nested and touching ones become one interval, so nothing is double-counted.
- **Result:** windows minus merged busy time; blocks shorter than `min_minutes`
  (5–720, default 30; exact elapsed time) are dropped. Ordered by start. If the
  occurrence cap (5000) or block cap (500) is reached, `truncated` is true; the
  service never silently reports a partial schedule as complete.
- **API:** `GET /calendar/free-blocks?start=YYYY-MM-DD&end=YYYY-MM-DD` (local days,
  end exclusive, max 31) with optional `min_minutes`, `buffer_minutes`,
  `day_start`/`day_end` (`HH:MM`) and `all_day_busy`. Invalid or too large → 422;
  normal auth and module gate. Response: `start`, `end`, `min_minutes`,
  `truncated`, `blocks[]` with `starts_at`/`ends_at` (UTC ISO), `local_date`,
  `local_start`/`local_end` (Prague `HH:MM`, `24:00` for midnight) and
  `duration_minutes`. No event, recurrence or source data is exposed.
- **AI context:** one line each for the rest of today and tomorrow (07–22,
  ≥ 30 min, at most three blocks), deterministic, no tools.
- **UI:** a small "Volné bloky" card on /calendar (day picker, minimum length,
  list such as `10:30–12:00 · 1 h 30 min`). No planner, grid or task placement.
- Not yet: unified day timeline with exams/reminders/work sessions, Today "next
  free block" row, AI read tool and planner use (follow-ups of MRK-32).

## Day timeline (MRK-13)

"What does my day actually look like?" – `timeline_service.get_day_timeline(db,
access, day=…, include_free_blocks=True, min_minutes=30)`, a deterministic
**projection** (not stored; no Activity, domain events, Search or What Changed;
no migration). Modules contribute through `ModuleIntegrations.timeline`
(`TimelineSource`, gated by the `today` capability); each module normalizes its
own records into a presentation-safe `TimelineItem` (id, kind, module_id, title,
subtitle, starts_at/ends_at aware UTC or empty, all_day, date, status, href,
busy). The service owns collection, sections, ordering, caps and free blocks;
it has no module-specific branches (AST purity test).

| source | in timeline | semantics |
|---|---|---|
| Calendar occurrences | yes | actual occurrences (recurrence/overrides resolved); timed = real start/end, all-day → day section; `busy` |
| Reminders (core) | yes | timed **point** at the effective (snooze-aware) due time; does not occupy time |
| School exams / assignments | yes | **day section** only – they have a date, no time; no time is invented |
| Work sessions | no | only date + hours, no start time; never turned into fake slots |
| Habits | no | no schedule (Today shows them) |
| Free blocks | yes | derived from Calendar (MRK-32) |

- **Sections:** `all_day_items` (exams, then assignments, then all-day events;
  then source order, title, id) and `timed_items` (start, end – a point counts
  as ending at its start –, source order, id). Never database order.
- **Overlaps** are listed as separate items, never merged; the UI shows them in
  order. Same start: the shorter (or point) item first, then source order.
- **Free blocks** use the day window 07:00–22:00 and `min_minutes` (default
  30) and count **Calendar occupancy only** (`free_blocks_from` names the
  contributing sources). That keeps them consistent with the timeline: the
  only other timed items are reminders (points, not occupied time); deadlines
  and work logs have no time. A generic busy-source abstraction can be added
  when a non-Calendar source gets real time slots.
- **Performance:** one Calendar occurrence load per request, shared with the
  free blocks (`get_free_blocks(..., occurrences=…)`); one query per other
  source; cap 200 items (`truncated`, also set when free blocks are truncated).
  A failing source is skipped (logged by type), the rest of the day still
  renders.
- **DST:** the day is the real Prague day (23/24/25 h); items keep real times.
- **API:** `GET /timeline/day?date=YYYY-MM-DD[&free_blocks=false][&min_minutes=5..720]`
  → `{date, all_day_items, timed_items, free_blocks, free_blocks_from,
  truncated}`; auth and module gates as everywhere; invalid input → 422.
- **AI context:** core section `timeline` (keywords program/můj den/
  harmonogram/timeline/volno): one line with the next timed item, the nearest
  free time from now and open day items; marked incomplete when truncated.
- **UI:** "Můj den" card on /calendar (day picker, day section, timed list with
  free gaps, module badges, links). No grid, drag/drop or planner. Because it
  lives on /calendar it is hidden when Calendar is disabled; the API still
  serves the other modules.
- Not yet: manual timetable entry linked to subjects (MRK-13's original scope
  beyond ICS import), a Today "next free block" row, week view, planner use.

MRK-13 cloud evidence (2026-10-09, base main `59d3402`): timeline tests **13
passed**; full backend **972 passed, 8 skipped**; frontend **350 passed**;
lint, TypeScript, pyflakes and production build passed; Alembic head unchanged
(`0020_calendar_source_presence`). **Real Groq requests: 0.**

MRK-32 cloud evidence (2026-10-09, base main `bc67958`): free-block tests **18
passed** (empty day, middle/start/end, overlapping/nested/touching, boundaries,
min duration, buffer, all-day busy opt-in, recurring/EXDATE/moved/cancelled
overrides, cancelled and source-missing records, ordering, 23 h/25 h DST days,
bounds incl. 31 local days across DST, truncation, one occurrence query per
request, no Activity/events, AI context, API auth/module gate/422/schema);
full backend **955 passed, 8 skipped**; frontend **347 passed**; lint,
TypeScript, pyflakes and production build passed; Alembic head unchanged.
40 weekly series over 31 days: ~27 ms per query. **Real Groq requests: 0.**

## Load map – next 14 days (MRK-264)

`GET /timeline/load-map?start=YYYY-MM-DD&days=14` (1–31, start defaults to today in Prague) →
`load_map_service.build_load_map`. Deterministic projection, never stored, no LLM, no writes. Per Prague day:

- **busy** = merged `busy` timed items of the day timeline (today only Calendar) clipped to the 07:00–22:00 window
  of the free blocks (a test keeps both windows equal). Overlapping and nested events count once; an event across
  midnight counts its own part on each day. All-day events never block time (same contract as free blocks) – they
  are listed separately. The window is always 15 h, also on DST days (the switch is at 02–03 h);
- **free** = the day timeline's free blocks (≥ 30 min) – total and longest;
- **deadlines** = open items from `ModuleIntegrations.workload` (School: exams, assignments; Tasks: personal tasks
  with `due_on`), with links into the module;
- **estimate** of remaining work = sum of `estimate_minutes` of the day's deadlines plus a count of deadlines
  without an estimate (School has no estimates → not counted as missing). Shown separately, never as busy time;
- **level** free / light / medium / full from the busy share (< 15 / 40 / 70 %), `unknown` without a busy source.

Missing data is marked: no busy source (Calendar disabled) → `busy_known: false`, `busy_minutes: null`, level
`unknown`, deadlines still shown; a failing workload source → `workload_complete: false`; a capped timeline →
`truncated`. No blocks are assigned (focus planning is MRK-35). UI: Calendar → „Vytíženost 14 dní" (tiles + day
detail, same data on desktop and mobile).

## Several read-only sources: Moodle + Google Calendar (MRK-77)

- `modules/calendar/service.SOURCES` is an allowlist in code: `moodle` → `MOODLE_ICS_URL` (alias
  `CALENDAR_MOODLE_ICS_URL`), `google` → `GOOGLE_ICS_URL`. The key is `CalendarSource.config_key` (≤ 20 chars,
  `kind='ics'`). No migration is needed. Clients only ever name a key, never a URL or an env variable.
- Google offers a private, read-only ICS address: Google Kalendář → Nastavení kalendáře → „Tajná adresa ve formátu
  iCal". It is a secret: keep it in the protected env file only. Writing to Google: one-way projection into a dedicated calendar, see
  [google-calendar-write.md](google-calendar-write.md) (MRK-88).
- Sync endpoints:
  - `POST /calendar/sync` syncs every configured source, each in its own savepoint. A failing feed neither blocks
    nor undoes the others. The response holds summed counts plus `sources: {key: counts | {"error": category}}`.
    `503` only when every source fails, or when none is configured.
  - `POST /calendar/sync/{key}` syncs one source; an unknown key → `404`.
- Reconciliation (source-missing) is per source, so a Google snapshot never marks a Moodle event missing.
- `GET /calendar` lists `available_sources` (names and `configured` flags, never URLs) and a `configured` flag. Each
  event carries its source name as a badge.
- Only `moodle` events become school deadlines (MRK-76). A Google event with matching `CATEGORIES` stays an ordinary
  event.

## Moodle events as school deadlines (MRK-76)

- The parser reads `CATEGORIES`. Moodle exports the course short name there. Exactly one distinct value is stored as
  `calendar_events.course_ref` (migration `0026_calendar_event_course_ref`, additive). None, several or an oversized
  value → `NULL`, and the event is never dropped because of it. `course_ref` is link metadata: filling or changing it
  writes no Activity or domain event, so the first sync after the upgrade fills older rows silently.
- Linking happens at read time in the School-owned bridge `backend/school_moodle.py` (module packages never import
  each other). `course_ref` must equal a study course's `short_name` (trimmed, case-insensitive), and that course must
  be mapped to a subject (`StudyCourse.subject_id`, manual mapping on /school/materials). Name similarity is never
  used. A short name mapped to several different subjects matches nothing. Unmatched events stay ordinary calendar
  events.
- Uses:
  - Škola → Termíny: `GET /school/moodle-deadlines?days=60`, badge "Moodle", link to the Calendar.
  - Dnes: a school item "Moodle · <předmět>". It has the same ref as the Calendar item, so the global dedupe shows it
    once.
  - Dashboard "Nadcházející": up to 7 days.
  - AI school context: the line "Moodle termíny".
  - A Moodle event on the same day and subject as a manual exam or assignment is not repeated. With the Calendar
    module off, none of this is shown.
- Quiz "opens/closes" pairs stay two separate events until a real export shows a safe way to pair them.
- Real-export check (prints only counts and value shapes, never the URL or content):
  `python scripts/check_moodle_ics_categories.py --env-file <protected production env>`.

## Manual school timetable (MRK-41)

Weekly classes entered once per semester on **Škola → Rozvrh** (`frontend/modules/school/Timetable.tsx`), stored as
ordinary recurring calendar events, so occurrences, DST, free blocks, the day timeline and Today work unchanged.
No own model and **no migration** (`backend/modules/calendar/timetable.py`):

- Source **„Rozvrh“** (`config_key='timetable'`, `kind='ics'` because of the existing check constraint). It has no
  feed: `service.SOURCES` / `configured_sources()` never contain it, so ICS sync and reconciliation never touch manual
  entries or mark them missing.
- One class = one master event: `RRULE:FREQ=WEEKLY;UNTIL=<end of the last class, UTC>`, first occurrence = the first
  chosen weekday on/after *Platí od*, local wall-clock time in `Europe/Prague` (DST-safe expansion).
  `course_ref = "subject:<id>"` links the subject (the Moodle matcher of MRK-76 only looks at the `moodle` source),
  `description` = kind label (Přednáška / Seminář / Cvičení / Laboratoř), `location` = room. Weekday, times and
  validity are read back from the event, never stored twice.
- One occurrence: an override row with the same `external_uid` and `recurrence_id` = the instance key (UTC ISO).
  Cancel = `status='cancelled'`; move = active override with new times; „Vrátit“ removes the override. Changing the
  class's day or time moves every occurrence; any change (day, time, shortened validity) drops exceptions whose
  original occurrence no longer belongs to the series, exceptions of remaining occurrences stay.
- Every other week (MRK-142): `every` 1 | 2 + `week_anchor` (any day of a week with class; the UI sends Monday of
  this or next week, like attendance MRK-112 – no odd/even ISO week numbers, schools count them differently). Stored as
  `RRULE:FREQ=WEEKLY;INTERVAL=2`; the first occurrence is the first matching weekday from „Platí od“ in an anchor-parity
  week. Entries expose `every`, `week_anchor` (Monday of the first occurrence), `next_date` (MRK-147: the actual next
  class – cancelled occurrences skipped, a moved one counts on its new day) and `next_regular_date` (next series
  occurrence without an exception, the default day of the exception form).
- Removing a class cancels the series and its moved occurrences (no hard delete), so nothing orphaned stays in the
  calendar. Every change appends `calendar.event.*` with its Activity
  projection in the same transaction.
- REST (module-gated like the rest of `/calendar`): `GET/POST /calendar/timetable`, `PUT/DELETE /calendar/timetable/{id}`,
  `POST /calendar/timetable/{id}/exceptions` (`{date, action: cancel|move, new_date?, start?, end?}`),
  `DELETE /calendar/timetable/{id}/exceptions/{YYYY-MM-DD}`. Validation errors are 400 with a Czech `detail`.
- **End of teaching in bulk (MRK-229)**: `POST /calendar/timetable/validity` `{entry_ids, valid_until, valid_from?}` sets
  a new validity for several lessons at once (e.g. exercises end in December, lectures run until the end of January).
  All or nothing: if any lesson would have no occurrence in the new range, the whole change is rejected (400, the
  lesson is named). Each changed lesson gets its own `calendar.event.updated` event with an Activity projection,
  unchanged ones are skipped, exceptions outside the new range are dropped. After the end there are no occurrences in
  Calendar / Today and no attendance prompt (MRK-149). UI: card „Konec výuky“ under the timetable (default selection =
  exercises, seminars and labs); every lesson shows „do D. M.“.
- Tests: `backend/tests/test_calendar_timetable.py`, `backend/tests/test_timetable_validity.py`,
  `frontend/modules/school/timetableLib.test.mjs`, ui-check section 40.

## Framework and UI

Backend and frontend manifests register only implemented capabilities: nav,
Search, Today and AI context. Routers, refs and change providers are module
contributions. No Calendar branch is added to global aggregators.

- Today: active **occurrences** today (all-day has no time) and occurrences
  starting in the next seven days (upcoming). A generated instance has the ref
  `calendar_event:<id>@<instance>` so global dedupe keeps each instance; links go
  to `/calendar?event=<id>`. Global limits/order/dedupe apply.
- Search: event definitions (not generated instances), title/location through
  existing global matching and Czech normalization; only active, present records
  (recurring ones are labelled). Cancelled and source-missing records are history,
  not search results. Results use `/calendar?event=<id>`; an
  out-of-window target is returned as `selected`, never mixed into active lists.
- AI context: a small snapshot of actual occurrences for today and the next
  seven days, no descriptions or tools.
  All context generation is deterministic, no LLM calls.
- What Changed: created, updated, cancelled, source-missing and restored via the
  module change provider. Domain types: `calendar.event.created`, `.updated`,
  `.cancelled`, `.source_missing`, `.restored`; payload has only IDs, status,
  schedule and all-day flag. Activity is the same-transaction projection (one
  visible item per fact).
- `/calendar`: today/upcoming/recent occurrences (each recurring instance on its
  own date, labelled), a selected out-of-window record, and a history list of
  cancelled/source-missing records; source/status badges, empty/
  loading/error states and manual sync. Shared route guard and backend module
  gate hide the disabled module, preserving its stored data. A source disabled
  for sync retains its events for reading.

## Secret boundary and local connection later

Cloud uses synthetic fixtures only. Do not send/paste the actual private feed
URL/token to Codex, an issue, logs, screenshots or the frontend.

On the local host, keep the existing `MOODLE_ICS_URL` entry in the untracked
`backend/.env`; it has precedence over optional `CALENDAR_MOODLE_ICS_URL`.
The template contains blank commented entries only. Restart backend after env
changes, apply the migration to the intended local DB, and use **Synchronizovat**
on Calendar (authenticated `POST /calendar/sync`). No URL is accepted in its
request body. If the secret is absent, sync returns `feed_not_configured`; a
configured flag reveals only presence, never value. If source sync is disabled,
it returns `source_disabled` and doesn't fetch.

## Troubleshooting on the Ubuntu server (MRK-103)

Sync is manual only (**Synchronizovat** on Calendar); nothing syncs on a schedule. When a source fails:

1. Run the read-only check in the running container (status lines only – never the URL, host or content; safe to
   paste into the issue):

   ```bash
   docker exec standa-hub-backend python scripts/check_calendar_sources.py
   ```

   Per source it prints which env variable is set, outer quotes/whitespace, https, expected host (Google), DNS,
   the download category (same as the sync) and the number of events. Exit code 0 = every configured source OK.
2. Read the result:
   - `feed_not_configured` → the variable is missing in `backend/.env.production`, **or the container still runs
     with the old env**. Compose reads `env_file` only when the container is created: `docker compose restart`
     keeps the old values. Recreate the backend with the verified v3 restart mechanism (docs/operations.md),
     never by hand-editing the running container.
   - outer quotes → harmless since MRK-103 (`feed_url` strips one matching pair). Before, Docker `env_file` with
     `format: raw` kept them literally (on Windows python-dotenv stripped them), so a quoted URL failed as
     `invalid_feed_configuration`. Writing the value without quotes is still preferred.
   - `DNS: selhalo` / `feed_unavailable` → the container cannot reach the host (DNS, AdGuard, firewall) or Google
     rejected the address.
   - `ICS: nelze přečíst` → the address answers but not with a calendar: the secret iCal address was probably
     reset in Google (Nastavení kalendáře → „Tajná adresa ve formátu iCal“) – put the new one into the env file and
     recreate the container.
   - `zdroj v Hubu: VYPNUTÝ` → the source is switched off in the Hub (`source_disabled`).

The server fetcher requires HTTPS with normal TLS verification, rejects redirects
and userinfo/fragment URLs, limits response size and uses a 15-second timeout.
Standard-library fetching avoids HTTP-client URL logging. Failures are reduced
to allowlisted categories; neither raw exception strings nor ICS content are
logged. API list DTOs expose no source configuration, external UID or description.
URLs are server-trusted env configuration, not user-supplied import targets.
Confirm source correctness locally before using reminders or planning; this branch
does not need a Windows PC, Tailscale, phone or real Moodle request to validate.

## Verification and next steps

Synthetic fixtures cover timed/UTC/TZID/all-day events, escaped text, changed and
cancelled messages, malformed events, duplicate UIDs and recurrence overrides.
Backend tests cover repeated imports, retained IDs/history, no unchanged-event
noise, stale cache/revision handling, rollback, auth, disabled module, Today,
Search, AI, What Changed, secret-safe failures and SQLite migration parity.
Frontend tests exercise grouping, exclusive all-day end, Prague formatting,
cancelled/empty rendering and disabled module routing.

Run from root with backend development dependencies:

```sh
python -m pytest backend/tests/test_calendar.py --disable-socket --allow-unix-socket -q
python -m pyflakes backend/*.py backend/modules/calendar/*.py backend/scripts/*.py
```

Use the CI dummy environment (README) for full backend tests. Frontend checks from
`frontend/`: `npm run lint`, `npx tsc --noEmit`, `npm test`, `npm run build`.
Migration checks require a **scratch** PostgreSQL DB: upgrade head, downgrade -1,
upgrade head, then opt-in `tests/test_migration_postgres.py` schema comparison.
Never use the production DB for a downgrade drill. No real Groq request is needed.

Next: validate the real feed locally without sharing its secret; then free-block
integration (MRK-32) on top of `get_calendar_occurrences`. Full calendar UI, editing,
background sync, Calendar AI actions and planner behavior remain separate work.

Cloud evidence (2026-10-09): focused Calendar **24 passed**; full backend
**915 passed, 8 skipped, 412 subtests passed**; frontend **341 passed**; lint,
TypeScript, pyflakes, dependency consistency and default Turbopack build passed
(24 routes). Existing backend deprecation warnings remain. PostgreSQL 16 scratch
upgrade/downgrade/upgrade and schema parity passed (**1 passed**, head
`0019_calendar`). Injected-fake-fetch PostgreSQL concurrency drill produced one
source/three records across two simultaneous first syncs; stale cached source
revision was rejected. Independent read-only review found no remaining blocker.

Latest main advanced to `068705b` during verification only in browser-check
scripts, with no model/migration change; the branch is rebased onto that baseline.
No real feed or production DB was used; **real Groq request count: 0**.

MRK-40 cloud evidence (2026-10-09, base main `36e933c`): recurrence/presence tests
**17 passed** (`test_calendar_occurrences.py`) plus Calendar **25**; full backend
**938 passed, 8 skipped**; frontend **344 passed**; lint, TypeScript, pyflakes and
production build passed. PostgreSQL 16 scratch: upgrade/downgrade -1/upgrade and
schema parity passed (head `0020_calendar_source_presence`). PostgreSQL
concurrency drill with injected synthetic fetches: 6 simultaneous first syncs →
1 source/2 events; 6 simultaneous "event dropped" syncs → exactly 1
`source_missing`; 6 simultaneous "event back" syncs → exactly 1 `restored`, same
row; 12 interleaved syncs → presence facts strictly alternate, Activity rows =
domain events, no errors, no secret-canary leak. Synthetic feeds only; **real
Groq request count: 0**.

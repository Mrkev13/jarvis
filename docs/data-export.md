# Export of personal data (MRK-241)

A readable copy of **one module and an optional period** for your own analysis outside the Hub. It is **not a backup**
(backups are the whole DB, see [backups.md](backups.md)); a restore never reads an export.

UI: **Nastavení → Export dat** (`frontend/components/DataExportCard.tsx`). Backend: `backend/export_service.py`.

## API

| Endpoint | What |
|---|---|
| `GET /exports` | catalog: schema version, formats, limits, available modules with their tables and columns; `finance` separately |
| `POST /exports/{module_id}` `{format, date_from?, date_to?}` | file download (`json` or `csv`); `finance` → 403 `finance_separate` |
| `POST /exports/finance/authorized` `{format, date_from?, date_to?, pin}` | Finance only, after the **PIN is entered again** |

`module_id` `core` = reminders and memory (core, no module). A disabled module has nothing to export (gating like every
other contribution). Errors are JSON `{ok: false, error, message}`: `invalid_format`, `invalid_period`,
`period_too_long`, `not_exportable` (404), `too_large` (413), `timeout` (503), `finance_separate`, `invalid_pin` (403),
`locked` (429).

## Format (schema version 1)

- **JSON:** one document `{schema: "standa-hub.export", schema_version, module, module_label, exported_at, period,
  timestamps, dates, encoding, datasets: [{key, label, period_field, columns, count, rows}]}`.
- **CSV:** a ZIP with one `<table>.csv` per table and `manifest.json` (the same header plus, per file: columns,
  `count` and `sha256`). CSV is UTF-8 **with BOM** (Excel opens Czech text correctly), comma, CRLF, header row.
- **Time zones:** timestamps are **UTC, ISO 8601 with `Z`** (the DB stores naive UTC); plain dates are **calendar
  days in Europe/Prague**. The period `date_from`–`date_to` is Prague days, both inclusive; timestamp tables filter on
  the UTC interval of those days.
- **Verifiable:** `count` = number of data rows of the file (CSV without the header), `sha256` of every CSV; the
  response header `X-Export-Rows` = total.
- **CSV formula injection:** a text cell starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'`
  (OWASP). Numbers stay numbers (a negative amount is a value, not a formula). JSON is unchanged.

## Safety

- Every table lists its columns explicitly (`ExportDataset.columns` – an allowlist); the core writes only those keys.
  Never exported: tokens, PIN, session or push data, account hashes, `txn_key`/`fingerprint`, adapter `extra`,
  `search_text`, calendar source URLs/config. A test checks all registered tables for such columns.
- **Finance (MRK-60):** Finance tables have `finance=True` and appear only in the separate endpoint, after the PIN
  is entered again (`auth_service.verify_pin_step_up`, sharing the login lockout – no second way to guess the PIN).
  Goals computed from Finance (`source` `finance_*` or area `finance`) are in the Finance export, not in Goals.
  With auth disabled (no `AUTH_PIN_HASH`) the whole app is open and the step-up passes. The export is not an AI tool;
  nothing from it reaches an LLM.
- **Limits:** at most 50 000 rows and 30 s per export, a period of at most 3 700 days. Exceeding a limit is an error
  (shorten the period) – never a silently truncated file that looks complete.
- **Audit:** every successful export writes one Activity row (`action_type` `export`; area `system`, or `finance`
  for Finance) with module, format, period and row counts – no content.

## Tables

| Module | Tables (period field) |
|---|---|
| core | reminders (`due_at`), memories (`created_at`) |
| school | subjects (–), assignments (`due_date`), exams (`exam_date`) |
| work | work_sessions (`date`) |
| goals | goals (`created_at`), without Finance goals |
| habits | habits (–), habit_entries (`date`) |
| fitness | workouts, workout_sets, rehab_sessions, rehab_entries (`performed_on`), football (`played_on`, MRK-251) |
| calendar | events (`starts_at`) |
| life_admin | subscriptions (–), documents (–) |
| games | games (–) |
| printing | models (–), attempts (`printed_on`) |
| finance (PIN) | transactions (`booked_on`, voided rows included with `voided_at`), finance_goals (`created_at`) |

A new module adds `exports=(ExportDataset(…),)` to its `ModuleIntegrations` ([module-framework.md](module-framework.md)).
Raising the schema version is needed when a column is renamed or removed; adding a column keeps version 1.

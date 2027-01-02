# Finance

Status: legacy module + Finance v1 in progress (Linear milestone "Finance v1 — mBank import", MRK-60…MRK-68).

## Finance is not part of AI (MRK-60)

Finance holds real bank data. In Finance v1 **no Finance data reaches an LLM**: no transactions, no balances,
no monthly totals or other aggregates. Bank/manual imports become the source of truth for real cashflow, so
Finance stays a deterministic module (pages, Search, dashboard, Quick Add, What Changed).

What that means in code (one rule, `backend/finance_ai_policy.py`):

| Surface | Behaviour |
|---|---|
| CURRENT STATE (`context_service`) | Module `finance` has no `ai_context` capability. Its `ContextSection` carries only keywords (no `build`, no data), so a Finance question is recognised as an area **without** tools. |
| AI tool routing (`tool_router`) | A Finance-only request gets **no tools**; a write request naming only Finance gets no substitute write tools of other areas. |
| AI tools (`tool_registry`) | No `get_finance_summary` / `get_finance_transactions`. `add_finance_transaction` is in `MANUAL_ONLY_SPECS`: Quick Add can use it, the model never sees it, and `execute_confirm_action` refuses it for a non-manual source. |
| AI edit / undo (`mutation_service`) | No `finance_transaction` entity. Older AI plans or undo records for Finance are refused without any change. |
| Goals | Automatic goals computed from Finance (`source` `finance_*`) are hidden from AI context, AI goal tools, AI goal edits, the daily briefing and the weekly review. The AI also never creates a goal with area "finance" and never edits a finance goal (area "finance" or `source` `finance_*`): `upsert_goal` refuses it with an explanation when the action is prepared and again at confirmation, and its schema does not offer area "finance" (MRK-71). Such goals are managed by hand in the app. |
| Notifications, Activity | Finance notifications and Finance activity rows (they carry amounts) are excluded from AI context, AI tools and both snapshots. Rows about goals computed from Finance are logged under area "goals", so they are matched by goal id (`finance_goal_ids`, MRK-71). A failed Quick Add Finance write is logged under area "finance", not "system". |
| Planner | The chat planner answer is stored in the conversation and reaches the LLM later, so it leaves out goals computed from Finance (`generate_plan(..., exclude_finance=True)`, MRK-71). The `/planner` page has no LLM and still shows them. |
| Daily briefing / weekly review | No Finance section, metrics, category changes or spending-pace forecast. |
| System prompt | States that Finance is unavailable; the assistant must not estimate amounts. |

Not affected: the Finance page and REST API, Search, the dashboard widget, Quick Add, What Changed
(all deterministic, no LLM). Any future AI access to Finance is a separate, explicit decision.

**Regression sieve (MRK-276, `backend/tests/test_finance_ai_sieve.py`).** Synthetic canaries (unique counterparty,
account name, amounts in every written form, a Finance goal, a Finance notification and Activity row) are put into
Finance, then the existing AI paths run and none may contain them: the chat (`ai.ask_ai` with a fake LLM that calls
every offered READ tool – system prompt, CURRENT STATE, tool schemas, tool results, answer sources of MRK-257), the
daily briefing (snapshot and LLM messages), the weekly review, the evening review (MRK-256) and the Vision payload
(only question + image). The user's own question is not counted as a leak. A test injects a leak on purpose and the
sieve must catch it; removing the `finance_ai_policy` filters makes the sieve fail. The local Finance export (no AI)
must still contain the canaries. New AI-facing paths (e.g. cross-module links, MRK-237) belong in this sieve.

## Work no longer writes Finance (MRK-60)

Work sessions used to create a Finance income transaction (`sync_to_finance`, default true). With bank imports
that would double-count income, so:

- new or edited work sessions **never** create or change a Finance transaction (REST, AI, Quick Add);
- `sync_to_finance` is still accepted from older clients but ignored; new rows store `false`
  (model default `false`, no migration);
- the Work form and Quick Add no longer offer "Zapsat výdělek do Financí";
- **historical links stay**: existing `work_sessions.finance_transaction_id` values and the transactions they point to
  are not deleted, nulled or rewritten. The Work page still shows "Zapsáno ve Financích" for them;
- work earnings stay in the Work module (and its AI tools); only the Finance link is hidden from AI.

## Ledger schema (MRK-61, migration `0025_finance_ledger`)

`finance_transactions` is **evolved, not replaced** (no parallel ledger). New tables: `finance_accounts`,
`finance_imports`, `finance_import_issues`, `finance_categories`, `finance_rules`, `finance_transaction_revisions`
(`backend/modules/finance/models.py`). New columns on transactions: account/import/source, `booked_on`/`value_on`,
`amount_minor` (BIGINT, signed: minus = money out) + `currency` + `direction`, counterparty (masked/hashed account),
VS/KS/SS, `txn_key`/`fingerprint` (dedupe, MRK-62), system/override/effective category, `transfer_link_id`,
`review_flag`, `voided_at`/`void_reason`, `search_text`.

- **Money:** new logic uses `amount_minor` + `currency` only (`modules/finance/money.py`, Decimal parsing).
  A test fails if `modules/finance/` uses `float` outside the legacy bridge.
- **Legacy bridge** (`modules/finance/legacy_compat.py`): `amount` (Float) and `category` (text) stay as a mirror.
  A before-insert/update hook fills the ledger columns from legacy writes (and the mirror from ledger writes), so old
  writers and fixtures keep working. It is the only Float code; remove it with the legacy columns in a later migration.
- **Legacy rows** were moved to the built-in account „Ruční / hotovost“ (`key = manual_cash`, CZK):
  `amount_minor = round(amount × 100)` signed by type (same totals per type), `booked_on` = Prague date of
  `created_at` (migration day if missing; `created_at` itself untouched), `source = work_sync` where a work session
  links the row (links unchanged), legacy text category → built-in category as a manual override
  (`category_source = legacy`; unknown → Ostatní / Ostatní příjmy).
- **Void, not delete:** `DELETE /finance/transaction/{id}` sets `voided_at` (+ Activity delta). Voided rows stay in the
  DB (and keep work links) but are excluded from totals, lists, Search, the dashboard and goals
  (`service.active_transactions`). Imported rows cannot be voided (MRK-62/65: review flag).
- **Readers moved:** Search, dashboard, `finance_*` goals, `/finance/summary` and the legacy routes read
  `amount_minor`, `booked_on` and skip voided rows. The legacy API keeps its fields (`amount` as a positive number)
  and adds `amount_minor`, `currency`, `direction`, `booked_on`, `account_id`, `source`, `category_id`.
- **Accounts/categories service:** create, update/rename, archive (built-ins cannot be archived; categories at most two
  levels). Account numbers: only a masked suffix and a SHA-256 fingerprint for matching (low-entropy numbers – the
  fingerprint is not a secret; protection is the private DB). UI comes in MRK-65.
- **Downgrade guard:** `0025` refuses to downgrade while imports, rules, revisions, user accounts/categories, voided or
  imported rows exist.

## Import core (MRK-62)

`backend/modules/finance/importing/`: **adapter → `NormalizedRow` → validation → preview → commit**. Adapters only
parse (`rows.ImportAdapter`: `id`, `family`, `version`, `detect(head)`, `parse(stream)`); the registry picks exactly one
adapter by signature, otherwise `unknown_format` (never a guess). Production registers no adapter until MRK-63; tests
use the synthetic format in `tests/finance_fakes.py` (not a real bank format).

- **REST** (`modules/finance/router.py`): `POST /finance/imports/preview?account_id=…` (raw body, no filename,
  `text/csv`/`text/plain`/`application/octet-stream`, streamed, cap `FINANCE_IMPORT_MAX_MB`, default 20, max 200) →
  counts `new/duplicate/changed/pending_skipped/invalid/possible_duplicate`, date range, issues (row, code, field) and a
  `preview_token`; `POST /finance/imports/{token}/commit[?skip_invalid=true]`; `POST /finance/imports/{token}/cancel`;
  `GET /finance/imports` (history, counts only). Errors are `{"category": <code>}`.
- **Preview = dry run**: only the `finance_imports` row (`previewed`) is written. The same file again on the same
  account (UNIQUE account + SHA-256) → `already_imported`, 0 new rows.
- **Commit**: recomputes the plan against the current DB and writes transactions, corrections + revisions, issues, the
  import record, the `finance.import.completed` event and its Activity summary in **one transaction**. Invalid rows
  need `skip_invalid=true`. Any failure rolls everything back and marks the import `failed` separately; retry = upload
  again (the same import record is reused, no duplicates).
- **Dedupe**: bank ID → `txn_key = bank:<family>:<id>` (same fields = duplicate; different = correction with a revision,
  manual/legacy category kept); otherwise a fingerprint (account, booking day, amount, currency, counterparty account
  hash, VS/KS/SS, normalized text without digit runs ≥ 12) with the multiset rule – k equal rows in the file vs m in the
  DB → insert k−m as `fp:<fingerprint>:<ordinal>` (m+1…k); nothing is ever deleted when k < m. A new row without bank ID
  matching an active row by account + amount within ±3 days but with a different fingerprint is inserted with
  `review_flag` (possible duplicate), never merged. Pending rows are skipped and counted.
- **Categories**: a `Categorizer` hook (rules arrive in MRK-65); until then imported rows are „Nezařazeno“.
- **Raw file**: `FINANCE_IMPORT_TMP_DIR` (default: system temp / `standa-hub-finance-import`), outside `MEDIA_DIR` and
  backups, named only by import id; deleted after commit, failure, cancel or the 30-minute TTL (hourly cleanup also
  removes leftovers). Only the SHA-256 and counts remain.
- **Privacy**: responses, issues, events, Activity and logs never contain row values, account/card numbers,
  counterparty names, filenames or file contents (canary test). Stored descriptions mask digit runs ≥ 12 as „…1234“.

## Import UI (MRK-64): `/finance/import`

- Flow: account → file → preview → confirm → result. Before the upload the page shows the supported formats and the
  size cap (`GET /finance/imports/limits` → `max_bytes`, registered adapters with a Czech label). The format is
  detected from the content, never from the file extension.
- Accounts: `GET /finance/accounts[?include_archived=true]` and quick create `POST /finance/accounts`
  (`{name, institution?, kind?}`, Activity in the same transaction). Full account management: `/finance/settings` (MRK-65). The built-in
  „Ruční / hotovost“ account is not offered for imports.
- The preview shows only the account, the format (bank + format + version), the date range, six counts and the issues
  (row number + category + column). With invalid rows the confirm button stays disabled until the user ticks
  „skip invalid rows“ (`skip_invalid=true`). Cancel deletes the temporary file through the API.
- Result: counts, a link to `/finance?import_id=N` (`GET /finance/transactions?import_id=N`) and the note that the
  source file was deleted. History: date, account, format, counts and status, without a filename.
- Errors come only from the allowlisted categories (`modules/finance/importLib.ts`), never from the response body.
  "Nothing was written" is shown only when the backend says so (`commit_failed`). A commit whose response is lost,
  unreadable or has no category (proxy 5xx) is **unverified**: the UI keeps the preview and points to the import
  history, because the server may have committed.
  Nothing from the statement goes to `localStorage`. UI check: `ui-check.mjs`, section MRK-64, mock in `mock-api.mjs`.

## mBank adapter (MRK-63): GPC/ABO is the primary format

Decided on a real mBank export pair (CSV + GPC, same account and period) profiled **structurally only** – no value was
printed, stored or committed. Both files held the same transactions in the same order (same signed amounts, same
booking dates).

| criterion | GPC (ABO family) | CSV |
|---|---|---|
| stable bank-native transaction ID | **yes** – 13-digit document number, unique per transaction | **no** (fingerprint only) |
| structure | fixed width, 128 chars, records `074` header / `075` transaction | `;` CSV with a free-form preamble and a trailing empty column |
| encoding | cp1250 | cp1250 |
| dates | booking (92–97) + transaction date (123–128), `DDMMYY` | booking + transaction date, `DD-MM-YYYY` |
| amount / sign | integer haléře + posting code (1 debit, 2 credit, 4/5 reversals) | signed decimal comma |
| currency per row | **no** – mBank reuses the slot (119–122) for its transaction type code | no (in the preamble) |
| counterparty name / message | **no** – 20-char text (transaction type + start of detail) | yes |
| counterparty account, VS/KS/SS | fields present | columns present |
| bank signature | „mBank“ in the `074` filler | label header only |
| running balance | header only (opening/closing) | per row |

**Decision: GPC.** Selection rule = strongest stable identity + most deterministic structure first. GPC has a
bank-native ID per transaction (exact dedupe, corrections become revisions, identical payments stay distinct without
heuristics) and a rigid fixed-width layout with an explicit bank marker. **Trade-off:** GPC has no counterparty name or
payment message – rows carry only the 20-char text and the type code (`extra.type_code`). Categorization (MRK-65)
therefore relies on type code + text + amount, and Search by counterparty is limited.
**CSV is deferred** (no transaction ID; adding it later would need explicit cross-format identity – see below).
HTML/PDF stay fallbacks only; encrypted PDFs are not handled.

**Adapter** (`modules/finance/importing/adapters/mbank_gpc.py`, id `mbank_gpc`, family `mbank`, version `1`):
- detection: first record `074`, exactly 128 chars, numeric account, „mBank“ in the filler → anything else
  (other banks' GPC, the mBank CSV, changed layouts) is `unknown_format`;
- per record: `075` → row; `076`/`078`/`079` extension records skipped; other record types, lines longer than 128,
  undecodable bytes, a different own account than the header, zero/invalid document number, amount, posting code,
  dates or type code → row issue (row + code + field, never a value);
- `bank_txn_id` = document number → `txn_key bank:mbank:<id>`; booking date = `booked_on`; transaction date →
  `extra.executed_on`; `currency=None` → the core uses the **account currency** (no guessing);
- counterparty account (when non-zero) → masked `…1234/0800` + hash only; the holder name in `074` is never read.
- **statement ↔ account binding:** the adapter reports the statement's own account (`statement_account`, from `074`);
  the core keeps only its mask + hash. The first committed import binds the Hub account to it; a statement of a
  different account (or one already bound to another Hub account) is refused with `account_mismatch`, and a statement
  without an own account with `statement_account_missing`. Since GPC has no per-row currency, this is what makes the
  account currency trustworthy: currency comes from the account the user configured, never from a silent guess, and a
  file can't land in an account with the wrong currency after binding.

**Dedupe implications.** All mBank rows have bank IDs: same file → `already_imported`; overlapping exports dedupe by
ID (verified on real data with two overlapping slices: 0 duplicates); identical payments stay distinct; a changed row
with the same ID is a correction with a revision (manual category kept). Because the fingerprint near-duplicate check
only covers ID-less rows, MRK-63 adds one for **bank-ID rows against manual / work_sync rows** (same account and
amount ±3 days) → `possible_duplicate` review flag, never a merge.

**Cross-format dedupe (decision D):** v1 supports **one mBank format (GPC)**. The CSV export is rejected as
`unknown_format`, so fingerprint-only mBank rows never exist next to bank-ID rows. A future CSV adapter must not
reuse the GPC family without a canonical identity bridge (or must link CSV rows to GPC rows explicitly, with review on
ambiguity) – recorded on the CSV follow-up.

**Real-data rules.** Real statements live only in a local folder outside the repo; profiling and acceptance print
counts and booleans only; acceptance runs against a scratch DB that is deleted afterwards; the import core always gets
a copy (the original file is never moved). The committed fixture `backend/tests/fixtures/finance/mbank-synthetic-statement.gpc`
is generated from `tests/mbank_gpc_fixture.py` with invented values only.

## Transactions, categories and rules (MRK-65, migration `0044_finance_rules`)

- **Rules** (`modules/finance/rules.py`, `/finance/rules`): `rule_type` is one of `merchant_exact`,
  `merchant_contains`, `description_contains`, `counterparty_account`, `vs`. Optional constraints: direction,
  account, absolute amount range (minor units). The merchant is the normalized counterparty name, or the row text
  when the bank gives no name (mBank GPC). A counterparty-account rule stores only the account hash
  (`account_identifier`), so the API never returns its pattern. Validation errors never echo the pattern.
- **Precedence** (deterministic): lower `priority` first, then specificity (account + exact < account + contains <
  exact < contains), then lower `id`. The first matching active rule wins; the importer stores its `rule_id` on the
  transaction (`finance_transactions.rule_id`, FK RESTRICT – rules are archived, never deleted).
- **Override invariants**: `PUT /finance/ledger/{id}/category` with `{category_id}` sets `category_source="manual"`;
  re-import, corrections and later rule changes never touch a manual (or legacy) category. `{category_id: null}`
  clears the override and falls back to the system (rule) category or „Nezařazeno“. A new or changed rule applies
  only to rows imported afterwards (no silent recategorization of history).
- **Categories** (`/finance/categories`): create, rename, re-parent, archive; built-ins and „Nezařazeno“ cannot be
  archived. Archived categories and rules stay readable on old transactions. **Accounts**: `PATCH` and `archive`
  in `/finance/accounts/{id}`; lists show the masked number only.
- **Ledger API** (`/finance/ledger`): filters account, date range, category (with children), direction, review
  (`possible_duplicate`, `uncategorized`), `import_id`, text search over the stored search text, `show_voided`;
  keyset paging (`cursor`, `limit` ≤ 200, order booked date desc, id desc). The detail explains where the category
  comes from (manual / legacy / rule #N / none) and what the fallback would be. The older `/finance/transactions`
  shape used by `/finance` is unchanged.
- **UI**: `/finance/transactions` (filters, inline category change, detail drawer with „Zrušit ruční volbu“, „Načíst
  další“) and `/finance/settings?tab=accounts|categories|rules` (rules listed in the order they apply). UI check:
  `ui-check.mjs`, section MRK-65, mock ledger in `mock-api.mjs`.
- Events: `finance.rule.created/updated/archived`, `finance.transaction.category_overridden` (ids only), each with
  Activity in the same transaction.

## Month overview, Search and What Changed (MRK-66)

- **Overview** (`modules/finance/overview.py`, `GET /finance/overview?month=YYYY-MM`, default = current Prague month by
  `booked_on`): income, expenses and net cashflow in CZK; transfers (built-in „Převody“ and its children) are shown
  separately and excluded from income/expenses; voided rows never count. Spending by top-level category (children
  roll up): top 5 + „Ostatní kategorie“; the 5 largest expenses; review counts (all uncategorized and
  `possible_duplicate` rows, the same as the „Ke kontrole“ filter); the difference to the previous month; other
  currencies listed separately with no conversion. Aggregations are SQL `SUM … GROUP BY` over integer minor units –
  no Float, no advice, no AI.
- **UI**: the `/finance` page shows the overview with month navigation; categories link to
  `/finance/transactions?category=…&direction=out&from=…&to=…`, the review counts to `?review=…`.
- **Dashboard**: `this_month_income/expenses` come from the overview (CZK, transfers excluded); the all-time balance and
  `finance_balance` goals are unchanged.
- **Search** (`finance_integrations.search_finance`): SQL `LIKE` on the folded `search_text` (counterparty, description,
  category) or the account name, every query word must match, newest first, at most 50 rows. Result: title =
  counterparty or shortened description, subtitle = `date · amount · category · account`, link
  `/finance/transactions?transaction=<id>`. Account/card numbers, VS/KS/SS and `extra` are never searched or shown.
- **What Changed**: one item per `finance.import.completed` („Import mBank: 12 nových, 3 duplicity, 1. 10. 2026 –
  31. 10. 2026“, link to the import's transactions) built from the payload counts only (`adapter` added to the
  payload). Category overrides collapse into one item per Prague day („Změny kategorií transakcí: N“) through the
  generic `ChangeDraft.group` (`change_feed._collapse_groups`).

## Year overview and custom period (MRK-270)

- `GET /finance/overview/period?year=YYYY` (default = current Prague year) or `?from=YYYY-MM-DD&to=YYYY-MM-DD`
  (inclusive, at most 36 months; `year` and `from/to` together → 422). Same rules as the month overview: voided rows
  never count, transfers separately, every currency on its own without conversion, Prague `booked_on` dates.
- Result: period totals, one row per month (clipped to the period, `partial` / `future` flags) whose sums equal the
  period totals exactly, spending by category, the 5 largest expenses and other currencies (period + per month).
  Computed on request (one SQL `SUM … GROUP BY currency` per month) – no new tables, no stored summaries.
- **UI only**: the `/finance` page section „Roční přehled a období“ (year navigation, custom from–to). Never an AI tool,
  context or Jarvis on the PC (MRK-60); a test checks the AI layer does not reference it.

## Category budgets (MRK-255, migration `0055_finance_budgets`)

Monthly limits for top-level **expense** categories on the `/finance` page (section „Rozpočty“), REST
`GET /finance/budgets?month=RRRR-MM` and `PUT /finance/budgets` (`{category_id, month, limit_minor | null}`)
in `backend/modules/finance/budgets.py`.

- **Limit, not ledger:** `finance_budgets` stores only the limit (CZK, minor units) valid from a month until the next
  change; `null` = no limit from that month. Changing the same month overwrites that row, another month adds a row,
  so earlier months keep their limit. Every change writes Activity (area `finance`, entity `FinanceBudget`) in the
  same transaction.
- **Spending is computed, never stored:** the same rule as the month overview (`overview.spending_by_top_category`):
  Prague month by `booked_on`, CZK only, transfers and voided rows excluded, subcategories count to their parent.
  An import, a re-import (duplicates are not recorded), a manual category correction or a void is reflected at once –
  there is no second record to keep in sync. Expenses in another currency are not converted; only their count is shown.
- **Alerts are local:** status `ok` / `warning` (≥ 80 %) / `over` and the „Rozpočty – přes limit …“ line exist only in
  this API response for the Finance UI. No notification, no proactive rule, nothing in AI context, tools, briefing,
  weekly or evening review or the dragon. `backend/tests/test_finance_budgets.py` runs the AI sieve paths with a budget
  canary (category name + limit) and must find nothing.

## Real-data acceptance (MRK-68)

After the real mBank import, `backend/scripts/finance_acceptance.py` checks the rest of the gate read-only and prints
only counts, `OK`/`CHYBA` and fixed codes. It never prints amounts, names, descriptions, numbers, filenames or paths:

```bash
sudo docker exec -i standa-hub-backend python scripts/finance_acceptance.py              # without canaries
sudo docker exec -i standa-hub-backend python scripts/finance_acceptance.py --canaries   # canaries on stdin, Ctrl+D
```

- Imports and counts (steps 3–5); duplicates: the same file twice on an account, the same transaction key twice.
- Raw file (6): any file in the import temp folder, `MEDIA_DIR`, `BACKUP_DIR` or the system temp with the size **and**
  SHA-256 of an imported statement.
- Canaries (7): every non-Finance table (all columns cast to text) and `/health`. Canaries are reported as `#1`, `#2`.
  Backend logs are outside the container; the script prints a host command that only counts matches.
- No Finance AI tool (8), no work → Finance transaction since the first import (9), search text on every imported row
  and exactly one What Changed summary per import (10), a local backup that **started** after the last import and an
  off-site upload of **that** backup with `/health.offsite` `fresh` (11, needs MRK-217).
- Anything the script could not verify (e.g. `/health` unreachable) is `CHYBA`, never a negative finding.
- Steps 4 and 5 need user actions in `/finance/import`: the same file again must end as `already_imported`, an
  overlapping export as 0 new duplicates. Run the script afterwards.

Real bank files are never committed, logged or put into fixtures.

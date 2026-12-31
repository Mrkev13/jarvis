# School: Study Planner – exam preparation (MRK-172)

Deterministic, no AI writes. Jarvis may only explain the plan; every change is a user action in the UI.

## Data (migration `0042_exam_prep`, additive)

- `exam_preps` – one row per exam (`exam_id` unique, CASCADE): `hours_needed` (0–200), `max_hours_per_day` (0–12),
  `block_hours` (0.25–max per day), `topics` (one per line, in learning order), `reminder_time` (HH:MM, Prague).
- `exam_prep_blocks` – confirmed blocks: `day`, `hours`, `topic`, `reminder_id` (SET NULL), `done_at`.

## Rules (`backend/modules/school/exam_prep.py`)

- **Proposal** (computed on every `GET`, never stored): remaining hours (`hours_needed` minus done blocks) split into
  blocks of `block_hours` (the last may be smaller) on days from today (tomorrow once `reminder_time` has passed) to the
  day before the exam. Days with another open exam are skipped; at most `floor(max/block)` blocks a day, and hours of
  done blocks on a day count against its max (`floor((max − done)/block)` new blocks there; a shorter last block
  also fits into a smaller rest of a day); blocks are spread evenly.
  What does not fit is `shortfall_hours` (shown as a warning). Topics are assigned in order. `remaining_hours` = what
  is left to plan; when it is 0 and undone blocks remain, confirming the empty proposal just removes them
  („Odebrat zbylé bloky"), done blocks stay.
- **Confirm** (`POST /school/exam-prep/{exam_id}/apply` with `proposal_key`): the key is a hash of the settings
  version and the proposal – a different key = 409 `stale` (settings, done blocks, other exams or the day changed).
  Undone blocks are replaced (their active reminders cancelled); done blocks stay. Each new block = one reminder
  „Učení: <exam> – <topic>" at `reminder_time` on its day (Reminders, Today, push as usual).
- **Done** = ticked here (`school.prep_block.completed`, also completes the reminder) or the reminder marked done
  elsewhere. Reopen clears it; a done reminder is not reopened, the block just stops pointing at it.
- **Status**: `3/6 bloků, v plánu` / `… pozadu o 2 bloky` (undone blocks on days before today; today's block is not
  late yet) / `… hotovo`. Watch rule `school.exam_prep_behind` raises a warning (dedupe per exam and number of late
  blocks, link `/school?exam=ID`, which opens the panel).
- Deleting the prep or the exam cancels active reminders of undone blocks. Closing the exam keeps the plan as history.
- Study materials: up to 8 materials of Moodle courses linked to the exam's subject (not missing at the source), as
  links to `/school/materials?material=ID`.

## API

`GET /school/exam-prep` (status per exam id) · `GET|PUT|DELETE /school/exam-prep/{exam_id}` ·
`POST /school/exam-prep/{exam_id}/apply` · `POST /school/exam-prep/blocks/{id}/complete|reopen`.
Errors: `{detail: {code, message}}` – `invalid`, `not_found`, `closed`, `no_date`, `no_prep`, `stale`, `empty`,
`already_done`, `not_done`.

## Exam prep summary (MRK-266)

`GET /school/exam-prep/{exam_id}/summary` – read only, no migration, nothing goes to AI. Shown in the exam card
under the prep panel (section „Souhrn přípravy“).

- **Plan** (from this module): blocks done / total, hours done / needed / remaining, days left. Same numbers as
  the prep status (`exam_prep.view`).
- **Other modules** contribute through `ModuleIntegrations.study_progress` (`StudyProgressSource` →
  `StudyProgressPart`): Kartičky (`modules/flashcards/integrations.py` – active cards of active decks of the exam's
  subject: total, due today, new, reviews in the last 7 days; topic = card topic, else deck topic) and Testy
  (`modules/quizzes/integrations.py` – material = active questions of the subject in the bank, a topic without any
  answer yet is „dosud neprocvičeno“, not „bez otázek“; results from finished attempts with questions of the
  subject; subject of an item
  = subject of its question, attempt subject for a deleted question; topics and „weak“ from `weak_topics`, the same
  rule as /quizzes; older attempts are listed, never recalculated). A disabled module is missing, a failing source is
  listed as unavailable (the rest still loads).
- **Topics** are matched ignoring case and extra spaces. Plan topics come first in plan order; a plan topic with no
  cards and no questions is flagged „Bez kartiček a otázek“; a topic only a source has is „Mimo témata plánu“
  (only when the plan has topics). No knowledge model, no chance-of-passing estimate.
- The composition lives in `modules/school/exam_summary.py` (`build_summary(db, access, exam_id)`); the route is in
  the core `overview_router.py`, because module packages must not import the registry. The path is under
  `/school`, so a disabled Škola returns 404 like the rest of its REST.


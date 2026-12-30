"""Tabulky exportu osobních dat pro jádro a moduly, které žijí v kořeni backendu (MRK-241, docs/data-export.md).

Každý dataset je allowlist sloupců – nic, co je tajemství nebo interní klíč (hash účtu, txn_key, fingerprint,
`extra` adaptéru, `search_text`, tokeny, endpointy). Řazení je stabilní (datum/čas, pak id). Moduly v
`modules/<id>/` mají svoje `exports.py`.
"""
from __future__ import annotations

from sqlalchemy.orm import aliased

from finance_ai_policy import is_finance_goal
from models import Assignment, Exam, FinanceTransaction, Goal, Memory, Reminder, Subject, WorkSession
from module_contracts import ExportDataset, ExportRequest
from modules.finance.models import FinanceAccount, FinanceCategory


def by_dates(q, col, req: ExportRequest):
    """Filtr podle pražského dne (Date sloupec), obě meze včetně."""
    if req.start:
        q = q.filter(col >= req.start)
    if req.end:
        q = q.filter(col <= req.end)
    return q


def by_utc(q, col, req: ExportRequest):
    """Filtr podle naive UTC času v intervalu [start_utc, end_utc)."""
    if req.start_utc:
        q = q.filter(col >= req.start_utc)
    if req.end_utc:
        q = q.filter(col < req.end_utc)
    return q


def pick(obj, columns) -> dict:
    return {c: getattr(obj, c) for c in columns}


# ---------- jádro: připomínky a paměť ----------

REMINDER_COLUMNS = ("id", "title", "note", "due_at", "status", "recurrence", "weekdays", "local_time",
                    "snoozed_until", "last_fired_at", "fire_count", "created_at", "updated_at")


def reminder_rows(req: ExportRequest):
    q = by_utc(req.db.query(Reminder), Reminder.due_at, req).order_by(Reminder.due_at, Reminder.id)
    return (pick(r, REMINDER_COLUMNS) for r in q.yield_per(500))


MEMORY_COLUMNS = ("id", "area", "category", "kind", "content", "importance", "active", "status", "source",
                  "expires_at", "created_at", "updated_at")


def memory_rows(req: ExportRequest):
    q = by_utc(req.db.query(Memory), Memory.created_at, req).order_by(Memory.created_at, Memory.id)
    return (pick(m, MEMORY_COLUMNS) for m in q.yield_per(500))


CORE_EXPORTS = (
    ExportDataset("reminders", "Připomínky", REMINDER_COLUMNS, reminder_rows, period_field="due_at"),
    ExportDataset("memories", "Paměť", MEMORY_COLUMNS, memory_rows, period_field="created_at"),
)


# ---------- Škola ----------

SUBJECT_COLUMNS = ("id", "name", "code", "semester", "credits", "active", "credit_status", "credit_date",
                   "absence_limit")


def subject_rows(req: ExportRequest):
    return (pick(s, SUBJECT_COLUMNS) for s in req.db.query(Subject).order_by(Subject.id).all())


ASSIGNMENT_COLUMNS = ("id", "subject_id", "subject", "title", "description", "due_date", "priority", "status",
                      "completed_at")


def assignment_rows(req: ExportRequest):
    q = by_dates(req.db.query(Assignment, Subject.name).outerjoin(Subject, Assignment.subject_id == Subject.id),
                 Assignment.due_date, req).order_by(Assignment.due_date, Assignment.id)
    for a, subject in q.all():
        yield {**pick(a, ASSIGNMENT_COLUMNS[:2] + ASSIGNMENT_COLUMNS[3:]), "subject": subject}


EXAM_COLUMNS = ("id", "subject_id", "subject", "title", "exam_type", "exam_date", "status", "notes",
                "result_type", "result_value", "completed_at")


def exam_rows(req: ExportRequest):
    q = by_dates(req.db.query(Exam, Subject.name).outerjoin(Subject, Exam.subject_id == Subject.id),
                 Exam.exam_date, req).order_by(Exam.exam_date, Exam.id)
    for e, subject in q.all():
        yield {**pick(e, EXAM_COLUMNS[:2] + EXAM_COLUMNS[3:]), "subject": subject}


SCHOOL_EXPORTS = (
    ExportDataset("subjects", "Předměty", SUBJECT_COLUMNS, subject_rows),
    ExportDataset("assignments", "Úkoly", ASSIGNMENT_COLUMNS, assignment_rows, period_field="due_date"),
    ExportDataset("exams", "Zkoušky a testy", EXAM_COLUMNS, exam_rows, period_field="exam_date"),
)


# ---------- Práce ----------

WORK_COLUMNS = ("id", "date", "hours", "project", "description", "hourly_rate")


def work_rows(req: ExportRequest):
    q = by_dates(req.db.query(WorkSession), WorkSession.date, req).order_by(WorkSession.date, WorkSession.id)
    return (pick(w, WORK_COLUMNS) for w in q.yield_per(500))


WORK_EXPORTS = (ExportDataset("work_sessions", "Odpracované směny", WORK_COLUMNS, work_rows, period_field="date"),)


# ---------- Cíle ----------

GOAL_COLUMNS = ("id", "area", "title", "description", "status", "priority", "progress", "tracking_type",
                "target_value", "source", "target_date", "created_at")


def goal_rows(req: ExportRequest):
    """Cíle počítané z Finance (`source` finance_*) jsou čísla z Finance → jen v jejím autorizovaném exportu."""
    q = by_utc(req.db.query(Goal), Goal.created_at, req).order_by(Goal.created_at, Goal.id)
    return (pick(g, GOAL_COLUMNS) for g in q.all()
            if g.area != "finance" and not is_finance_goal(g.source))


GOALS_EXPORTS = (ExportDataset("goals", "Cíle", GOAL_COLUMNS, goal_rows, period_field="created_at"),)


# ---------- Finance (jen samostatný autorizovaný export) ----------

TRANSACTION_COLUMNS = ("id", "booked_on", "value_on", "amount_minor", "currency", "direction", "account",
                       "category", "category_source", "source", "description", "counterparty_name",
                       "counterparty_account_masked", "vs", "ks", "ss", "review_flag", "voided_at", "void_reason",
                       "created_at")
_TXN_OWN = tuple(c for c in TRANSACTION_COLUMNS if c not in ("account", "category"))


def transaction_rows(req: ExportRequest):
    """Včetně zrušených řádků (sloupec voided_at) – export je kopie dat, ne součet."""
    cat = aliased(FinanceCategory)
    q = (req.db.query(FinanceTransaction, FinanceAccount.name, cat.name)
         .outerjoin(FinanceAccount, FinanceTransaction.account_id == FinanceAccount.id)
         .outerjoin(cat, FinanceTransaction.effective_category_id == cat.id))
    q = by_dates(q, FinanceTransaction.booked_on, req).order_by(FinanceTransaction.booked_on, FinanceTransaction.id)
    for t, account, category in q.yield_per(500):
        yield {**pick(t, _TXN_OWN), "account": account, "category": category}


def finance_goal_rows(req: ExportRequest):
    q = by_utc(req.db.query(Goal), Goal.created_at, req).order_by(Goal.created_at, Goal.id)
    return (pick(g, GOAL_COLUMNS) for g in q.all()
            if g.area == "finance" or is_finance_goal(g.source))


FINANCE_EXPORTS = (
    ExportDataset("transactions", "Transakce", TRANSACTION_COLUMNS, transaction_rows, period_field="booked_on",
                  finance=True),
    ExportDataset("finance_goals", "Finanční cíle", GOAL_COLUMNS, finance_goal_rows, period_field="created_at",
                  finance=True),
)

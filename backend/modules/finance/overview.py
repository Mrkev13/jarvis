"""Month overview of the ledger (MRK-66): deterministic aggregations in SQL, no advice, no AI.

Month = Prague calendar month by `booked_on` (already a Prague date). Voided rows never count. Transfers (the built-in
„Převody“ category and its children) are reported separately and excluded from income, expenses and net. Amounts are
integer minor units; CZK is the main currency, other currencies are listed separately without conversion.
"""
from __future__ import annotations

import re
from datetime import date

from sqlalchemy import case, func
from sqlalchemy.orm import Session

from models import FinanceTransaction
from modules.finance.legacy_compat import builtin_category_id
from modules.finance.models import FinanceCategory
from modules.finance.service import FinanceError
from text_utils import clip
from time_utils import today_local

MAIN_CURRENCY = "CZK"
TOP_CATEGORIES = 5
LARGEST = 5
_MONTH_RE = re.compile(r"^(\d{4})-(\d{2})$")


def month_bounds(month_start: date) -> tuple[date, date]:
    start = month_start.replace(day=1)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    return start, end


def previous_month(month_start: date) -> date:
    start = month_start.replace(day=1)
    return start.replace(year=start.year - 1, month=12) if start.month == 1 else start.replace(month=start.month - 1)


def parse_month(raw: str | None, today: date | None = None) -> date:
    """„2026-10" → 1. 10. 2026; prázdné = aktuální pražský měsíc."""
    if not raw:
        return (today or today_local()).replace(day=1)
    m = _MONTH_RE.match(raw.strip())
    if not m or not 1 <= int(m.group(2)) <= 12 or not 2000 <= int(m.group(1)) <= 2100:
        raise FinanceError(422, "Neplatný měsíc (čekám RRRR-MM).")
    return date(int(m.group(1)), int(m.group(2)), 1)


def _transfer_ids(db: Session) -> list[int]:
    root = builtin_category_id(db.connection(), "transfers")
    ids = [root]
    ids += [cid for (cid,) in db.query(FinanceCategory.id).filter(FinanceCategory.parent_id == root).all()]
    return ids


def _active():
    return FinanceTransaction.voided_at.is_(None)


def _totals(db: Session, start: date, end: date, transfers: list[int]) -> dict[str, dict[str, int]]:
    """Součty podle měny: příjmy/výdaje bez převodů + převody zvlášť (výdaje a odchozí převody jako kladná čísla)."""
    # NULL-safe: řádek bez kategorie (NULL) je nepřevod – `NULL IN (…)` i jeho negace by daly NULL a řádek by
    # vypadl z obou součtů (review #189)
    is_transfer = func.coalesce(FinanceTransaction.effective_category_id, 0).in_(transfers)
    inflow = FinanceTransaction.direction == "in"
    outflow = FinanceTransaction.direction == "out"
    amount = FinanceTransaction.amount_minor
    rows = (db.query(
        FinanceTransaction.currency,
        func.coalesce(func.sum(case((inflow & ~is_transfer, amount), else_=0)), 0),
        func.coalesce(func.sum(case((outflow & ~is_transfer, -amount), else_=0)), 0),
        func.coalesce(func.sum(case((inflow & is_transfer, amount), else_=0)), 0),
        func.coalesce(func.sum(case((outflow & is_transfer, -amount), else_=0)), 0),
        func.count(FinanceTransaction.id),
    ).filter(_active(), FinanceTransaction.booked_on >= start, FinanceTransaction.booked_on < end)
        .group_by(FinanceTransaction.currency).all())
    out: dict[str, dict[str, int]] = {}
    for currency, income, expenses, t_in, t_out, count in rows:
        income, expenses = int(income), int(expenses)
        out[currency] = {"income_minor": income, "expenses_minor": expenses, "net_minor": income - expenses,
                         "transfers_in_minor": int(t_in), "transfers_out_minor": int(t_out), "count": int(count)}
    return out


def _empty() -> dict[str, int]:
    return {"income_minor": 0, "expenses_minor": 0, "net_minor": 0, "transfers_in_minor": 0,
            "transfers_out_minor": 0, "count": 0}


def _categories(db: Session) -> dict[int, FinanceCategory]:
    return {c.id: c for c in db.query(FinanceCategory).all()}


def _top_level(cat_id: int | None, cats: dict[int, FinanceCategory]) -> int | None:
    c = cats.get(cat_id) if cat_id is not None else None
    return c.parent_id if c is not None and c.parent_id is not None else cat_id


def _spending(db: Session, start: date, end: date, transfers: list[int], cats, uncategorized: int) -> list[dict]:
    """Výdaje (CZK, bez převodů) podle kategorie nejvyšší úrovně: top 5 + „ostatní“."""
    rows = (db.query(FinanceTransaction.effective_category_id, func.sum(-FinanceTransaction.amount_minor),
                     func.count(FinanceTransaction.id))
            .filter(_active(), FinanceTransaction.currency == MAIN_CURRENCY, FinanceTransaction.direction == "out",
                    FinanceTransaction.booked_on >= start, FinanceTransaction.booked_on < end,
                    ~FinanceTransaction.effective_category_id.in_(transfers)
                    | FinanceTransaction.effective_category_id.is_(None))
            .group_by(FinanceTransaction.effective_category_id).all())
    grouped: dict[int, list[int]] = {}
    for cat_id, total, count in rows:
        key = _top_level(cat_id if cat_id is not None else uncategorized, cats)
        bucket = grouped.setdefault(key, [0, 0])
        bucket[0] += int(total or 0)
        bucket[1] += int(count)
    ranked = sorted(grouped.items(), key=lambda kv: (-kv[1][0], kv[0]))
    out = [{"category_id": cid, "name": cats[cid].name if cid in cats else "Nezařazeno",
            "amount_minor": amount, "count": count} for cid, (amount, count) in ranked[:TOP_CATEGORIES]]
    rest = ranked[TOP_CATEGORIES:]
    if rest:
        out.append({"category_id": None, "name": "Ostatní kategorie", "amount_minor": sum(v[0] for _k, v in rest),
                    "count": sum(v[1] for _k, v in rest)})
    return out


def _title(tx: FinanceTransaction) -> str:
    return tx.counterparty_name or clip(tx.description or "", 60) or "Transakce"


def _largest(db: Session, start: date, end: date, transfers: list[int], cats) -> list[dict]:
    rows = (db.query(FinanceTransaction)
            .filter(_active(), FinanceTransaction.currency == MAIN_CURRENCY, FinanceTransaction.direction == "out",
                    FinanceTransaction.booked_on >= start, FinanceTransaction.booked_on < end,
                    ~FinanceTransaction.effective_category_id.in_(transfers)
                    | FinanceTransaction.effective_category_id.is_(None))
            .order_by(FinanceTransaction.amount_minor.asc(), FinanceTransaction.booked_on.desc(),
                      FinanceTransaction.id.desc())
            .limit(LARGEST).all())
    return [{"id": t.id, "booked_on": t.booked_on.isoformat(), "title": _title(t), "amount_minor": int(t.amount_minor),
             "category_id": t.effective_category_id,
             "category_name": cats[t.effective_category_id].name if t.effective_category_id in cats else "Nezařazeno"}
            for t in rows]


def review_counts(db: Session, uncategorized: int) -> dict[str, int]:
    """Celkem ke kontrole (bez ohledu na měsíc – stejné jako filtr „Ke kontrole“ na stránce transakcí)."""
    uncategorized_count = (db.query(func.count(FinanceTransaction.id))
                           .filter(_active(), (FinanceTransaction.effective_category_id.is_(None))
                                   | (FinanceTransaction.effective_category_id == uncategorized)).scalar())
    duplicates = (db.query(func.count(FinanceTransaction.id))
                  .filter(_active(), FinanceTransaction.review_flag.is_(True)).scalar())
    return {"uncategorized": int(uncategorized_count or 0), "possible_duplicate": int(duplicates or 0)}


def month_totals(db: Session, month_start: date) -> dict[str, int]:
    """CZK součty měsíce bez převodů (dashboard)."""
    start, end = month_bounds(month_start)
    return _totals(db, start, end, _transfer_ids(db)).get(MAIN_CURRENCY, _empty())


def month_overview(db: Session, month_start: date | None = None, *, today: date | None = None) -> dict:
    today = today or today_local()
    month_start = (month_start or today).replace(day=1)
    start, end = month_bounds(month_start)
    prev_start, prev_end = month_bounds(previous_month(month_start))
    transfers = _transfer_ids(db)
    uncategorized = builtin_category_id(db.connection(), "uncategorized")
    cats = _categories(db)
    current = _totals(db, start, end, transfers)
    previous = _totals(db, prev_start, prev_end, transfers)
    main = current.get(MAIN_CURRENCY, _empty())
    prev_main = previous.get(MAIN_CURRENCY, _empty())
    keys = ("income_minor", "expenses_minor", "net_minor")
    others = [{"currency": cur, **totals} for cur, totals in sorted(current.items()) if cur != MAIN_CURRENCY]
    return {
        "month": start.strftime("%Y-%m"),
        "date_from": start.isoformat(),
        "date_to": date.fromordinal(end.toordinal() - 1).isoformat(),
        "is_current": start == today.replace(day=1),
        "currency": MAIN_CURRENCY,
        "totals": main,
        "previous": {"month": prev_start.strftime("%Y-%m"), **{k: prev_main[k] for k in keys}},
        "difference": {k: main[k] - prev_main[k] for k in keys},
        "by_category": _spending(db, start, end, transfers, cats, uncategorized),
        "largest_expenses": _largest(db, start, end, transfers, cats),
        "review": review_counts(db, uncategorized),
        "other_currencies": others,
    }

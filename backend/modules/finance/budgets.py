"""Kategoriální měsíční rozpočty Financí (MRK-255) – deterministicky nad ledgerem (MRK-61/66), žádné AI.

- Limit patří výdajové kategorii nejvyšší úrovně a platí od měsíce `valid_from` do další změny; `limit_minor` NULL
  = od toho měsíce bez limitu. Změna pro týž měsíc přepíše řádek, jiný měsíc založí nový (historie zůstává).
- Čerpání se **neukládá**: počítá se z ledgeru stejným pravidlem jako přehled měsíce (`overview`), takže import,
  oprava kategorie nebo storno se projeví hned a nic se neeviduje dvakrát. Převody a stornované řádky se nepočítají.
- Měna: rozpočet je v CZK; výdaje v jiné měně se nepřepočítávají, jen se ukáže jejich počet.
- Upozornění (blízko / překročeno) jen v odpovědi tohoto API pro Finance UI – žádná notifikace, nic do AI, draka
  ani jejich kontextu (MRK-60). Zápis = Aktivita oblasti „finance“ (ta je z AI vyloučená) ve stejné transakci.
"""
from __future__ import annotations

from datetime import date

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StrictInt
from sqlalchemy.orm import Session

import database
from activity_service import log_activity
from modules.finance import overview
from modules.finance.models import FinanceBudget, FinanceCategory
from modules.finance.service import FinanceError
from time_utils import utc_now

CURRENCY = overview.MAIN_CURRENCY
WARN_PCT = 80
MAX_LIMIT_MINOR = 100_000_000_00  # 100 mil. Kč


def _expense_top_category(db: Session, category_id: int) -> FinanceCategory:
    c = db.get(FinanceCategory, category_id)
    if c is None:
        raise FinanceError(404, "Kategorie neexistuje.")
    if c.kind != "expense" or c.parent_id is not None:
        raise FinanceError(422, "Rozpočet jde nastavit jen výdajové kategorii nejvyšší úrovně.")
    return c


def effective_limits(db: Session, month_start: date) -> dict[int, FinanceBudget]:
    """Pro každou kategorii poslední řádek s `valid_from` ≤ měsíc (i ten s NULL = bez limitu)."""
    rows = (db.query(FinanceBudget).filter(FinanceBudget.valid_from <= month_start)
            .order_by(FinanceBudget.category_id, FinanceBudget.valid_from).all())
    out: dict[int, FinanceBudget] = {}
    for r in rows:
        out[r.category_id] = r
    return out


def status_of(spent: int, limit: int) -> str:
    if spent > limit:
        return "over"
    return "warning" if spent * 100 >= limit * WARN_PCT else "ok"


def month_budgets(db: Session, month_start: date) -> dict:
    start, end = overview.month_bounds(month_start)
    limits = {cid: b for cid, b in effective_limits(db, start).items() if b.limit_minor is not None}
    spending = overview.spending_by_top_category(db, start, end)
    cats = {c.id: c for c in db.query(FinanceCategory).filter(FinanceCategory.kind == "expense",
                                                               FinanceCategory.parent_id.is_(None)).all()}
    budgets = []
    for cid, b in limits.items():
        spent, count = spending.get(cid, [0, 0])
        budgets.append({
            "budget_id": b.id, "category_id": cid, "name": cats[cid].name if cid in cats else "Kategorie",
            "valid_from": b.valid_from.strftime("%Y-%m"), "limit_minor": int(b.limit_minor), "spent_minor": spent,
            "remaining_minor": int(b.limit_minor) - spent, "count": count,
            "pct": round(100 * spent / int(b.limit_minor)), "status": status_of(spent, int(b.limit_minor)),
        })
    budgets.sort(key=lambda x: (-x["pct"], x["name"]))
    unbudgeted = sorted(({"category_id": cid, "name": cats[cid].name if cid in cats else "Nezařazeno",
                          "spent_minor": v[0], "count": v[1]} for cid, v in spending.items() if cid not in limits),
                        key=lambda x: (-x["spent_minor"], x["name"]))
    return {
        "month": start.strftime("%Y-%m"), "currency": CURRENCY, "budgets": budgets, "unbudgeted": unbudgeted,
        "totals": {"limit_minor": sum(x["limit_minor"] for x in budgets),
                   "spent_minor": sum(x["spent_minor"] for x in budgets)},
        "other_currency_count": overview.other_currency_expense_count(db, start, end),
        "categories": [{"id": c.id, "name": c.name} for c in sorted(cats.values(), key=lambda c: c.name)
                       if c.archived_at is None],
    }


def set_limit(db: Session, *, category_id: int, month_start: date, limit_minor: int | None,
              user_context: str = "manual") -> FinanceBudget | None:
    """Nastaví limit od měsíce (NULL = od měsíce bez limitu). Beze změny = nic se nezapíše."""
    if limit_minor is not None and not 0 < limit_minor <= MAX_LIMIT_MINOR:
        raise FinanceError(422, "Limit musí být kladná částka.")
    category = _expense_top_category(db, category_id)
    month_start = month_start.replace(day=1)
    current = effective_limits(db, month_start).get(category_id)
    old = current.limit_minor if current is not None else None
    if old == limit_minor:
        return current
    row = (db.query(FinanceBudget).filter(FinanceBudget.category_id == category_id,
                                          FinanceBudget.valid_from == month_start).with_for_update().one_or_none())
    if row is None:
        row = FinanceBudget(category_id=category_id, valid_from=month_start, currency=CURRENCY)
        db.add(row)
    row.limit_minor = limit_minor
    row.updated_at = utc_now()
    db.flush()
    label = "Rozpočet zrušen" if limit_minor is None else "Rozpočet nastaven"
    log_activity(db, "finance", "update", f"{label}: {category.name} od {month_start.strftime('%m/%Y')}",
                 entity_type="FinanceBudget", entity_id=row.id,
                 delta={"limit_minor": {"old": old, "new": limit_minor},
                        "valid_from": {"old": None, "new": month_start.isoformat()}},
                 user_context=user_context, dedupe_key=f"finance:budget:{row.id}:{utc_now().isoformat()}")
    return row


# ---------- REST (jen Finance UI; prefix /finance → modulová brána a přihlášení aplikace) ----------

router = APIRouter(prefix="/finance/budgets", tags=["finance"])


class BudgetSet(BaseModel):
    model_config = ConfigDict(extra="forbid")
    category_id: StrictInt = Field(gt=0)
    month: str = Field(max_length=7)
    limit_minor: StrictInt | None = None


def _call(fn, write: bool):
    db = database.SessionLocal()
    try:
        result = fn(db)
        if write:
            db.commit()
        return result
    except FinanceError as err:
        db.rollback()
        raise HTTPException(status_code=err.status, detail=err.message) from None
    finally:
        db.close()


@router.get("")
def budgets_get(month: str | None = Query(default=None, max_length=7)):
    return _call(lambda db: month_budgets(db, overview.parse_month(month)), write=False)


@router.put("")
def budgets_set(body: BudgetSet):
    def run(db):
        month = overview.parse_month(body.month)
        set_limit(db, category_id=body.category_id, month_start=month, limit_minor=body.limit_minor)
        db.flush()
        return month_budgets(db, month)
    return _call(run, write=True)

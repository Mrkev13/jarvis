"""Finance transactions page (MRK-65): list with filters and paging, detail with the category origin, manual
category override. Deterministic only – nothing here reaches an LLM (MRK-60).

Effective category = override ?? system ?? „Nezařazeno“ (denormalized in `effective_category_id` by the
`legacy_compat` hook). An override is the user's decision: re-import and rule changes never touch it
(`importing.core._apply_correction`). Clearing it falls back to the system category.
"""
from __future__ import annotations

import base64
import json
from datetime import date

from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from domain_events import ActivityProjection, append_domain_event
from models import FinanceTransaction
from modules.finance.legacy_compat import builtin_category_id
from modules.finance.models import DIRECTIONS, FinanceAccount, FinanceCategory, FinanceImport, FinanceRule
from modules.finance.rules import RULE_LABELS
from modules.finance.service import FinanceError, summary_text
from text_utils import fold_text

PAGE_DEFAULT, PAGE_MAX = 50, 200
QUERY_MAX = 100
REVIEW_FILTERS = ("possible_duplicate", "uncategorized")
EVENT_TYPES = ("finance.transaction.category_overridden",)


# ---------- stránkování (keyset přes booked_on, id – stabilní i při nových řádcích) ----------

def _cursor(tx: FinanceTransaction) -> str:
    raw = json.dumps([tx.booked_on.isoformat(), tx.id], separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _parse_cursor(cursor: str) -> tuple[date, int]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        day, tx_id = json.loads(base64.urlsafe_b64decode(padded.encode()).decode())
        return date.fromisoformat(day), int(tx_id)
    except (ValueError, TypeError, json.JSONDecodeError):
        raise FinanceError(422, "Neplatná stránka seznamu.") from None


def _category_ids_with_children(db: Session, category_id: int) -> list[int]:
    children = [c for (c,) in db.query(FinanceCategory.id).filter(FinanceCategory.parent_id == category_id)]
    return [category_id, *children]


def list_ledger(db: Session, *, account_id: int | None = None, date_from: date | None = None,
                date_to: date | None = None, category_id: int | None = None, direction: str | None = None,
                review: str | None = None, import_id: int | None = None, q: str | None = None,
                show_voided: bool = False, cursor: str | None = None, limit: int = PAGE_DEFAULT) -> dict:
    """Filtry se skládají (AND). Kategorie = efektivní, nadřazená zahrne i podkategorie. Řazení: nejnovější den,
    pak id sestupně. `next_cursor` = další stránka (None = konec)."""
    query = db.query(FinanceTransaction)
    if not show_voided:
        query = query.filter(FinanceTransaction.voided_at.is_(None))
    if account_id is not None:
        query = query.filter(FinanceTransaction.account_id == account_id)
    if date_from is not None:
        query = query.filter(FinanceTransaction.booked_on >= date_from)
    if date_to is not None:
        query = query.filter(FinanceTransaction.booked_on <= date_to)
    if category_id is not None:
        query = query.filter(FinanceTransaction.effective_category_id.in_(_category_ids_with_children(db, category_id)))
    if direction is not None:
        if direction not in DIRECTIONS:
            raise FinanceError(422, "Neplatný směr.")
        query = query.filter(FinanceTransaction.direction == direction)
    if review is not None:
        if review not in REVIEW_FILTERS:
            raise FinanceError(422, "Neplatný filtr kontroly.")
        if review == "possible_duplicate":
            query = query.filter(FinanceTransaction.review_flag.is_(True))
        else:
            uncategorized = builtin_category_id(db.connection(), "uncategorized")
            query = query.filter(or_(FinanceTransaction.effective_category_id.is_(None),
                                     FinanceTransaction.effective_category_id == uncategorized))
    if import_id is not None:
        query = query.filter(FinanceTransaction.import_id == import_id)
    if q:
        needle = " ".join(fold_text(q).split())[:QUERY_MAX]
        if needle:
            # search_text je už složený (bez diakritiky, malá písmena) – escapování % a _ pro LIKE
            escaped = needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            query = query.filter(FinanceTransaction.search_text.like(f"%{escaped}%", escape="\\"))
    if cursor:
        day, tx_id = _parse_cursor(cursor)
        query = query.filter(or_(FinanceTransaction.booked_on < day,
                                 and_(FinanceTransaction.booked_on == day, FinanceTransaction.id < tx_id)))
    limit = max(1, min(int(limit or PAGE_DEFAULT), PAGE_MAX))
    rows = query.order_by(FinanceTransaction.booked_on.desc(), FinanceTransaction.id.desc()).limit(limit + 1).all()
    more = len(rows) > limit
    rows = rows[:limit]
    names = _category_names(db)
    return {"transactions": [ledger_dict(t, names) for t in rows],
            "next_cursor": _cursor(rows[-1]) if more and rows else None}


def _category_names(db: Session) -> dict[int, str]:
    return dict(db.query(FinanceCategory.id, FinanceCategory.name).all())


def ledger_dict(tx: FinanceTransaction, names: dict[int, str]) -> dict:
    """Řádek seznamu: jen maskovaný účet protistrany, nikdy celé číslo (to se ani neukládá)."""
    return {
        "id": tx.id,
        "booked_on": tx.booked_on.isoformat() if tx.booked_on else None,
        "amount_minor": tx.amount_minor,
        "currency": tx.currency,
        "direction": tx.direction,
        "description": tx.description or "",
        "counterparty_name": tx.counterparty_name,
        "counterparty_account_masked": tx.counterparty_account_masked,
        "vs": tx.vs,
        "account_id": tx.account_id,
        "import_id": tx.import_id,
        "source": tx.source,
        "category_id": tx.effective_category_id,
        "category_name": names.get(tx.effective_category_id) or "Nezařazeno",
        "overridden": tx.override_category_id is not None,
        "possible_duplicate": bool(tx.review_flag),
        "voided": tx.voided_at is not None,
    }


def _origin(db: Session, tx: FinanceTransaction, names: dict[int, str]) -> dict:
    """Odkud efektivní kategorie je: ruční volba / pravidlo #id + popis / Nezařazeno (+ co by dal systém)."""
    rule = db.get(FinanceRule, tx.rule_id) if tx.rule_id else None
    rule_info = None
    if rule is not None:
        rule_info = {"id": rule.id, "description": rule.description,
                     "rule_label": RULE_LABELS.get(rule.rule_type, rule.rule_type),
                     "archived": rule.archived_at is not None}
    system = {"category_id": tx.system_category_id, "category_name": names.get(tx.system_category_id)} \
        if tx.system_category_id else None
    if tx.override_category_id is not None:
        kind = "legacy" if tx.category_source == "legacy" else "manual"
    elif rule_info is not None:
        kind = "rule"
    else:
        kind = "none"
    return {"kind": kind, "rule": rule_info, "system": system}


def ledger_detail(db: Session, tx_id: int) -> dict:
    tx = db.get(FinanceTransaction, tx_id)
    if tx is None:
        raise FinanceError(404, "Transakce neexistuje.")
    names = _category_names(db)
    out = ledger_dict(tx, names)
    account = db.get(FinanceAccount, tx.account_id)
    imp = db.get(FinanceImport, tx.import_id) if tx.import_id else None
    out.update({
        "account_name": account.name if account else None,
        "value_on": tx.value_on.isoformat() if tx.value_on else None,
        "ks": tx.ks, "ss": tx.ss,
        "import": {"id": imp.id, "created_at": imp.created_at.isoformat()} if imp else None,
        "category_origin": _origin(db, tx, names),
        "void_reason": tx.void_reason,
    })
    return out


def set_category(db: Session, tx_id: int, category_id: int | None, user_context: str = "manual") -> FinanceTransaction:
    """Ruční kategorie (override). `None` = zrušit ruční volbu → zpět na systémovou (pravidlo / Nezařazeno).
    Událost nese jen id; text pro lidi je v projekci Aktivity."""
    tx = db.get(FinanceTransaction, tx_id)
    if tx is None or tx.voided_at is not None:
        raise FinanceError(404, "Transakce neexistuje.")
    connection = db.connection()
    if category_id is not None:
        category = db.get(FinanceCategory, category_id)
        if category is None:
            raise FinanceError(422, "Kategorie neexistuje.")
        if category.archived_at is not None and category.id != tx.effective_category_id:
            raise FinanceError(422, "Archivovanou kategorii nejde nastavit.")
    old_override, old_effective = tx.override_category_id, tx.effective_category_id
    if category_id == old_override:
        return tx
    if category_id is None:
        if tx.system_category_id is None:
            tx.system_category_id = builtin_category_id(connection, "uncategorized")
        tx.override_category_id = None
        tx.category_source = "rule" if tx.rule_id else "none"
        new_effective = tx.system_category_id
    else:
        tx.override_category_id = category_id
        tx.category_source = "manual"
        new_effective = category_id
    tx.effective_category_id = new_effective
    names = _category_names(db)
    tx.category = names.get(new_effective) or "Nezařazeno"  # legacy zrcadlo textu kategorie
    db.flush()
    summary = (f"Kategorie: {names.get(new_effective, 'Nezařazeno')} · {summary_text(tx)}" if category_id is not None
               else f"Ruční kategorie zrušena · {summary_text(tx)}")
    append_domain_event(
        db, event_type="finance.transaction.category_overridden", aggregate_type="transaction", aggregate_id=tx.id,
        payload={"transaction_id": tx.id, "category_id": new_effective, "previous_category_id": old_effective,
                 "override": category_id is not None},
        activity=ActivityProjection(
            "finance", "update", summary, "FinanceTransaction", tx.id,
            {"override_category_id": {"old": old_override, "new": category_id},
             "effective_category_id": {"old": old_effective, "new": new_effective}}, user_context))
    return tx

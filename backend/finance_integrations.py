"""Příspěvky modulu Finance do globálních agregátorů (MRK-20) – přesunuto beze změny chování ze search_service,
main (GET /dashboard „finance") a quick_add_service. AI kontext Finance nemá (MRK-60)."""
from __future__ import annotations

import re
from dataclasses import replace
from datetime import date, datetime

from sqlalchemy import or_

import quick_add_text as qt
from goal_history_service import compute_goal_progress_and_value
from export_datasets import FINANCE_EXPORTS
from models import FinanceTransaction, Goal
from module_contracts import (
    ChangeSource, activity_changes, event_changes,
    ContextSection, DashboardSection, ModuleIntegrations, QuickAddKind, QuickAddRule, ScheduledStep, SearchSource,
)
from modules.finance.importing.adapters import register_production_adapters
from modules.finance.importing import core as import_core
from modules.finance.budgets import router as finance_budgets_router  # MRK-255
from modules.finance.router import (
    accounts_router as finance_accounts_router, categories_router as finance_categories_router,
    ledger_router as finance_ledger_router, overview_router as finance_overview_router, router as finance_router, rules_router as finance_rules_router,
)
from modules.finance.money import minor_to_decimal
from modules.finance import overview as finance_overview
from modules.finance.models import FinanceAccount, FinanceCategory
from modules.finance.service import active_transactions, totals_minor
from text_utils import clip, finance_category_label_cz, fold_text, format_czk_cz, format_date_cz, format_num_cz, join_parts
from time_utils import to_local, today_local
from statuses import is_goal_inactive

SEARCH_LIMIT = 50  # MRK-66: v SQL, nejnovější první – ne 500 řádků do Pythonu
SEARCH_TOKENS = 6

register_production_adapters()  # MRK-63: mBank GPC – jediný produkční formát výpisu ve Finance v1
MAX_AMOUNT = 10_000_000

# ---------- vyhledávání ----------


def search_finance(db, q):
    """MRK-66: hledání v SQL nad složeným `search_text` (protistrana, popis, kategorie) + název účtu.

    Každé slovo dotazu musí sedět na `search_text` nebo na název účtu; nejnovější první, limit. Čísla účtů a karet,
    VS/KS/SS ani `extra` se nehledají ani nezobrazují (v `search_text` nejsou)."""
    tokens = [t for t in fold_text(q).split() if t][:SEARCH_TOKENS]
    if not tokens:
        return
    accounts = {a.id: a.name for a in db.query(FinanceAccount.id, FinanceAccount.name).all()}
    folded_accounts = {aid: fold_text(name) for aid, name in accounts.items()}
    query = active_transactions(db)
    for tok in tokens:
        escaped = tok.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        hit_accounts = [aid for aid, name in folded_accounts.items() if tok in name]
        cond = FinanceTransaction.search_text.like(f"%{escaped}%", escape="\\")
        if hit_accounts:
            cond = or_(cond, FinanceTransaction.account_id.in_(hit_accounts))
        query = query.filter(cond)
    rows = (query.order_by(FinanceTransaction.booked_on.desc(), FinanceTransaction.id.desc())
            .limit(SEARCH_LIMIT).all())
    names = {c.id: c.name for c in db.query(FinanceCategory.id, FinanceCategory.name).all()}
    for t in rows:
        category = names.get(t.effective_category_id) or finance_category_label_cz(t.category)
        title = t.counterparty_name or clip(t.description or "", 60) or category or "Transakce"
        account = accounts.get(t.account_id, "")
        sub = join_parts(format_date_cz(t.booked_on), format_signed_minor(t.amount_minor, t.currency), category, account)
        extra = join_parts(t.search_text or "", account, sep=" ")
        yield "transaction", t.id, title, sub, extra, "finance", f"/finance/transactions?transaction={t.id}"


def format_signed_minor(amount_minor: int, currency: str) -> str:
    value = format_czk_cz(minor_to_decimal(abs(int(amount_minor))))
    if currency != "CZK":
        value = value.replace("Kč", currency)
    return ("+" if amount_minor > 0 else "−") + value


# ---------- GET /dashboard: „finance" ----------


def get_finance_with_goal(db, today: date | None = None):
    # MRK-61: součty v haléřích (amount_minor) bez zrušených řádků; měsíc = pražský den zaúčtování.
    today = today or today_local()
    # MRK-66: měsíc z přehledu (CZK, bez převodů a zrušených řádků); celkový zůstatek beze změny
    total, month = totals_minor(db), finance_overview.month_totals(db, today)
    income, expenses = total["income_minor"] / 100, total["expenses_minor"] / 100  # jen tvar odpovědi API
    this_month_income, this_month_expenses = month["income_minor"] / 100, month["expenses_minor"] / 100
    goal_row = (
        db.query(Goal)
        .filter(Goal.source == "finance_balance")
        .all()
    )
    active_goal = None
    balance = income - expenses
    for g in goal_row:
        if is_goal_inactive(g.status):  # MRK-221: kanonické stavy (statuses.py)
            continue
        progress, current_value = compute_goal_progress_and_value(db, g, today=today)
        active_goal = {
            "id": g.id,
            "title": g.title,
            "current_value": float(current_value) if current_value is not None else float(balance),
            "target_value": float(g.target_value) if g.target_value is not None else None,
            "progress": progress,
            "target_date": g.target_date.isoformat() if g.target_date else None,
        }
        break
    return {
        "balance": round(balance, 2),
        "income": round(income, 2),
        "expenses": round(expenses, 2),
        "this_month_income": round(this_month_income, 2),
        "this_month_expenses": round(this_month_expenses, 2),
        "transactions_count": total["count"],
        "goal": active_goal,
    }


# ---------- Rychlé přidání ----------

KW_INCOME = re.compile(r"\b(prijem|vyplata|vyplatu|dostal\w*|faktura|fakturu)\b")
KW_EXPENSE = re.compile(r"\b(vydaj|zaplatil\w*|koupil\w*|utratil\w*|platba)\b")

# Kategorie výdajů jen podle výslovných slov (pravidla jsou vidět v náhledu, žádný odhad navíc).
CATEGORY_RULES: list[tuple[str, tuple[str, ...]]] = [
    ("Potraviny", ("albert", "lidl", "billa", "tesco", "kaufland", "penny", "globus", "rohlik", "nakup", "potraviny")),
    ("Jídlo", ("obed", "vecere", "snidane", "svacina", "kava", "kafe", "restaurace", "pizza", "bageta", "jidlo")),
    ("Doprava", ("mhd", "jizdenka", "listek", "vlak", "autobus", "bus", "benzin", "nafta", "taxi", "uber", "bolt", "tramvaj")),
    ("Bydlení", ("najem", "energie", "elektrina", "plyn", "internet", "voda")),
    ("Zábava", ("kino", "netflix", "spotify", "steam", "koncert", "divadlo", "hra")),
    ("Zdraví", ("lekarna", "lekar", "doktor", "fyzio", "zubar")),
]
INCOME_CATEGORY_RULES = [("Výplata", ("vyplata", "vyplatu", "plat"))]


def detect_finance(t) -> str | None:
    f = t.f
    if qt.RE_MONEY.search(f) or KW_INCOME.search(f) or KW_EXPENSE.search(f):
        return "high"
    return None


def detect_bare_number(t) -> str | None:
    return "low" if qt.RE_BARE_NUM.search(t.f) else None


def _infer_category(f: str, income: bool) -> tuple[str, str | None]:
    words = set(re.findall(r"[a-z]+", f))
    for cat, keys in INCOME_CATEGORY_RULES if income else CATEGORY_RULES:
        hit = next((k for k in keys if k in words), None)
        if hit:
            return cat, hit
    return ("Příjem" if income else "Ostatní"), None


def validate_finance(f: dict, d):
    a = f.get("amount")
    if a is not None:
        if not isinstance(a, (int, float)) or a <= 0:
            d.error("amount", "Částka musí být kladná.")
        elif a > MAX_AMOUNT:
            d.error("amount", "Částka je nepřiměřeně vysoká.")
    if f.get("transaction_type") not in ("income", "expense"):
        d.error("transaction_type", "Typ musí být příjem nebo výdaj.")
    if len(str(f.get("category") or "")) > 100:
        d.error("category", "Kategorie je moc dlouhá.")
    if len(str(f.get("description") or "")) > 255:
        d.error("description", "Popis je moc dlouhý.")


def parse_finance(t, d, now_utc: datetime, ctx: dict):
    income = bool(KW_INCOME.search(t.f))
    m = qt.RE_MONEY.search(t.f)
    amount = None
    if m:
        t.take(m)
        amount = qt.num(m.group(1))
    else:
        b = qt.RE_BARE_NUM.search(t.f)
        if b:
            t.take(b)
            amount = qt.num(b.group(1))
            d.need("amount", f"Je to {format_num_cz(amount)} Kč?")
        else:
            d.need("amount", "Jaká je částka?")
    for kw in (KW_INCOME, KW_EXPENSE):
        km = kw.search(t.f)
        if km:
            t.take(km)
    category, rule = _infer_category(t.f, income)
    description = t.rest(re.compile(r"\b(kc|czk)\b"))
    d.fields = {
        "transaction_type": "income" if income else "expense",
        "amount": amount,
        "category": category,
        "description": description,
    }
    if rule:
        d.warnings.append(f"Kategorie „{category}“ podle slova „{rule}“.")
    elif not income:
        d.warnings.append("Kategorie neurčena – nastaveno „Ostatní“.")
    validate_finance(d.fields, d)
    if d.confidence == "low":
        d.confidence = "medium"  # holé číslo: náhled se zeptá na částku


def finance_tool_call(f: dict, d, today, now_utc, db) -> tuple[str, dict]:
    clean = {
        "amount": qt.float_field(f.get("amount"), "amount", d),
        "transaction_type": f.get("transaction_type"),
        "category": str(f.get("category") or "").strip() or "Ostatní",
        "description": str(f.get("description") or "").strip(),
    }
    if clean["amount"] is None and not d.errors:
        d.error("amount", "Doplň částku.")
    validate_finance(clean, d)
    return "add_finance_transaction", clean


def finance_display(f: dict, ctx: dict, today) -> dict:
    income = f.get("transaction_type") == "income"
    amount = format_czk_cz(f["amount"]) if isinstance(f.get("amount"), (int, float)) else "? Kč"
    category = f.get("category") if f.get("category") not in ("Příjem", "Výdaj") else None
    return {"title": f.get("description") or f.get("category") or ("Příjem" if income else "Výdaj"),
            "subtitle": " · ".join(x for x in ("Příjem" if income else "Výdaj", amount, category, "dnes") if x),
            "area": "finance"}


# ---------- Co se změnilo (MRK-66) ----------

BANK_LABELS = {"mbank_gpc": "mBank"}  # id adaptéru → banka v titulku importu
_base_event_change = event_changes(
    {"import": "/finance", "transaction": "/finance/transactions?transaction={id}", "rule": "/finance/settings?tab=rules"},
    {"finance.import.completed": "Import výpisu",
     "finance.transaction.category_overridden": "Změna kategorie transakce",
     "finance.rule.created": "Nové pravidlo Financí",
     "finance.rule.updated": "Upravené pravidlo Financí",
     "finance.rule.archived": "Archivované pravidlo Financí"})


def _iso_date(raw) -> date | None:
    try:
        return date.fromisoformat(raw) if isinstance(raw, str) else None
    except ValueError:
        return None


def import_change_title(payload: dict) -> str:
    """„Import mBank: 12 nových, 3 duplicity, 1. 10. 2026 – 31. 10. 2026" – jen počty a období z payloadu."""
    counts = payload.get("counts") if isinstance(payload.get("counts"), dict) else {}
    new = int(counts.get("new") or 0)
    dup = int(counts.get("duplicate") or 0) + int(counts.get("possible_duplicate") or 0)
    bank = BANK_LABELS.get(str(payload.get("adapter") or ""))
    parts = [f"{format_num_cz(new)} {plural_cz(new, 'nová', 'nové', 'nových')}",
             f"{format_num_cz(dup)} {plural_cz(dup, 'duplicita', 'duplicity', 'duplicit')}"]
    start, end = _iso_date(payload.get("date_from")), _iso_date(payload.get("date_to"))
    if start and end:
        parts.append(format_date_cz(start) if start == end else f"{format_date_cz(start)} – {format_date_cz(end)}")
    return f"Import {bank}: " + ", ".join(parts) if bank else "Import výpisu: " + ", ".join(parts)


def plural_cz(n: int, one: str, few: str, many: str) -> str:
    return one if n == 1 else few if 2 <= n <= 4 else many


def finance_event_change(event, title):
    """Import = jedna položka s počty (bez protistran a popisů); změny kategorií = jedna položka za pražský den."""
    draft = _base_event_change(event, title)
    if draft is None:
        return None
    if event.type == "finance.import.completed":
        payload = event.payload if isinstance(event.payload, dict) else {}
        return replace(draft, kind="completed", title=import_change_title(payload),
                       href=f"/finance/transactions?import_id={event.aggregate_id}" if event.aggregate_id else "/finance")
    if event.type == "finance.transaction.category_overridden":
        day = to_local(datetime.fromisoformat(event.occurred_at.rstrip("Z"))).date().isoformat() if event.occurred_at else ""
        return replace(draft, group=(f"category_overridden:{day}", "Změny kategorií transakcí: {count}",
                                     "/finance/transactions"))
    return draft


INTEGRATIONS = ModuleIntegrations(
    exports=FINANCE_EXPORTS,  # MRK-241: jen samostatný autorizovaný export (finance=True)
    changes=(ChangeSource("finance", areas=frozenset({"finance"}),
                          from_event=finance_event_change,
                          from_activity=activity_changes({"finance_transaction": "/finance?transaction={id}"}, "/finance")),),
    search=(SearchSource("finance", 60, search_finance),),
    dashboard=(DashboardSection("finance", lambda db, access: get_finance_with_goal(db)),),
    # MRK-60: jen klíčová slova (bez `build` – žádná data, žádné pokryté tooly). Finanční dotaz se tak pozná jako
    # oblast bez AI toolů a router nesáhne po obecné sadě všech read toolů; Finance do AI nejde (finance_ai_policy.py).
    context=(
        ContextSection("finance", ("penez", "penize", "financ", "vydaj", "prijem", "prijm", "utrat", "bilanc", "uspor",
                                   "setr", "rozpoc", " kc", "korun", "money", "zustatek")),
    ),
    quick_add_rules=(
        QuickAddRule(70, "finance", detect_finance),
        QuickAddRule(80, "finance", detect_bare_number),
    ),
    quick_add_kinds=(QuickAddKind("finance", parse_finance, finance_tool_call, finance_display),),
    # MRK-62: import výpisů (REST) + hodinový úklid propadlých náhledů a dočasných souborů
    routers=(finance_router, finance_accounts_router, finance_categories_router, finance_rules_router,
             finance_ledger_router, finance_overview_router, finance_budgets_router),  # MRK-65, MRK-66, MRK-255
    hourly=(ScheduledStep("finance import cleanup", import_core.cleanup_expired),),
)

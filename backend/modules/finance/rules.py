"""Finance rules – deterministic categorization of imported rows (MRK-65). No AI, no regex.

Rule types (what is compared, how):

| `rule_type` | compares | match |
|---|---|---|
| `merchant_exact` | merchant = counterparty name, or the row text when the format has none (mBank GPC) | equals |
| `merchant_contains` | merchant (as above) | contains |
| `description_contains` | row text | contains |
| `counterparty_account` | hash of the counterparty account (the number itself is never stored) | equals |
| `vs` | variable symbol (leading zeros ignored) | equals |

Text patterns and texts are normalized the same way as the import core (`rows.normalize_description`: lowercase,
no diacritics, long digit runs removed, single spaces). Optional constraints: direction, account, amount range
(absolute `amount_minor`, haléře).

Precedence (deterministic, ties included): `priority` ascending → specificity (account-specific > exact > contains)
→ `id` ascending. The first matching active rule wins.

Rules only categorize NEW imports (and bank corrections of a not-overridden row – the row itself changed). A rule
change never rewrites existing transactions; a manual override is never touched. Rules are archived, never deleted.
"""
from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.orm import Session

from domain_events import ActivityProjection, append_domain_event
from modules.finance.importing.rows import NormalizedRow, normalize_description
from modules.finance.models import DIRECTIONS, RULE_TYPES, FinanceAccount, FinanceCategory, FinanceRule
from modules.finance.service import FinanceError, account_identifier
from text_utils import clip
from time_utils import utc_now

PATTERN_MAX = 200
DESCRIPTION_MAX = 120
PRIORITY_MIN, PRIORITY_MAX = 0, 10000
EVENT_TYPES = ("finance.rule.created", "finance.rule.updated", "finance.rule.archived")

RULE_LABELS = {
    "merchant_exact": "Obchodník přesně",
    "merchant_contains": "Obchodník obsahuje",
    "description_contains": "Popis obsahuje",
    "counterparty_account": "Účet protistrany",
    "vs": "Variabilní symbol",
}
_EXACT = frozenset({"merchant_exact", "counterparty_account", "vs"})


# ---------- porovnání ----------

def _vs(value: str | None) -> str:
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    return digits.lstrip("0") or ("0" if digits else "")


def specificity(rule: FinanceRule) -> int:
    """Menší = specifičtější: účet + přesná shoda (0) < účet + obsahuje (1) < přesná (2) < obsahuje (3)."""
    return (0 if rule.account_id is not None else 2) + (0 if rule.rule_type in _EXACT else 1)


def sort_key(rule: FinanceRule) -> tuple[int, int, int]:
    return (rule.priority, specificity(rule), rule.id)


@dataclass(frozen=True)
class Candidate:
    """Co pravidla vidí z řádku – stejné pro import (NormalizedRow) i pro test pravidla nad uloženou transakcí."""
    account_id: int
    amount_minor: int
    direction: str
    merchant: str
    description: str
    counterparty_account_hash: str | None
    vs: str

    @classmethod
    def from_row(cls, row: NormalizedRow, account_id: int) -> "Candidate":
        text = normalize_description(row.description)
        return cls(account_id=account_id, amount_minor=row.amount_minor, direction=row.direction,
                   merchant=normalize_description(row.counterparty_name) or text, description=text,
                   counterparty_account_hash=row.counterparty_account_hash, vs=_vs(row.vs))


def matches(rule: FinanceRule, c: Candidate) -> bool:
    if rule.direction is not None and rule.direction != c.direction:
        return False
    if rule.account_id is not None and rule.account_id != c.account_id:
        return False
    amount = abs(c.amount_minor)
    if rule.amount_min_minor is not None and amount < rule.amount_min_minor:
        return False
    if rule.amount_max_minor is not None and amount > rule.amount_max_minor:
        return False
    kind, pattern = rule.rule_type, rule.pattern
    if kind == "merchant_exact":
        return bool(c.merchant) and c.merchant == pattern
    if kind == "merchant_contains":
        return bool(pattern) and pattern in c.merchant
    if kind == "description_contains":
        return bool(pattern) and pattern in c.description
    if kind == "counterparty_account":
        return c.counterparty_account_hash is not None and c.counterparty_account_hash == pattern
    if kind == "vs":
        return bool(c.vs) and c.vs == pattern
    return False


def active_rules(db: Session) -> list[FinanceRule]:
    # cílová kategorie musí být nearchivovaná: archivovaná se nenabízí pro nové přiřazení (ani pravidlem);
    # pravidlo zůstane, jak je (rule_id u starých transakcí, po obnově kategorie by zase platilo)
    rules = (db.query(FinanceRule)
             .join(FinanceCategory, FinanceCategory.id == FinanceRule.category_id)
             .filter(FinanceRule.active.is_(True), FinanceRule.archived_at.is_(None),
                     FinanceCategory.archived_at.is_(None)).all())
    return sorted(rules, key=sort_key)


def first_match(rules: list[FinanceRule], c: Candidate) -> FinanceRule | None:
    """`rules` už seřazená (`active_rules`); první shoda vyhrává."""
    for rule in rules:
        if matches(rule, c):
            return rule
    return None


class RuleCategorizer:
    """Kategorizace pro `importing.core.commit_import`: pravidla se načtou jednou na import.
    Vrací (id kategorie, id pravidla) nebo None (= Nezařazeno)."""

    def __init__(self, db: Session):
        self.rules = active_rules(db)

    def __call__(self, db: Session, row: NormalizedRow, account_id: int) -> tuple[int, int] | None:
        rule = first_match(self.rules, Candidate.from_row(row, account_id))
        return (rule.category_id, rule.id) if rule else None


# ---------- správa ----------

def rule_dict(r: FinanceRule) -> dict:
    exact_account = r.rule_type == "counterparty_account"
    return {
        "id": r.id, "rule_type": r.rule_type, "rule_label": RULE_LABELS.get(r.rule_type, r.rule_type),
        # u účtu protistrany je vzorem otisk čísla – UI ukáže jen popis (číslo se neukládá)
        "pattern": None if exact_account else r.pattern,
        "description": r.description, "priority": r.priority, "direction": r.direction,
        "amount_min_minor": r.amount_min_minor, "amount_max_minor": r.amount_max_minor,
        "account_id": r.account_id, "category_id": r.category_id, "active": bool(r.active),
        "archived": r.archived_at is not None, "specificity": specificity(r),
    }


def list_rules(db: Session, include_archived: bool = False) -> list[dict]:
    q = db.query(FinanceRule)
    if not include_archived:
        q = q.filter(FinanceRule.archived_at.is_(None))
    return [rule_dict(r) for r in sorted(q.all(), key=lambda r: (r.archived_at is not None, *sort_key(r)))]


def _rule(db: Session, rule_id: int) -> FinanceRule:
    rule = db.get(FinanceRule, rule_id)
    if rule is None:
        raise FinanceError(404, "Pravidlo neexistuje.")
    return rule


def _int_or_none(value, field: str) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise FinanceError(422, f"Neplatná hodnota: {field}.")
    return value


def _clean(db: Session, data: dict, current: FinanceRule | None) -> dict:
    """Validace + normalizace vstupu. Chybové zprávy nikdy neobsahují vzor (může nést osobní údaje)."""
    get = (lambda k: data[k] if k in data else (getattr(current, k) if current is not None else None))
    out: dict = {}
    rule_type = get("rule_type")
    if rule_type not in RULE_TYPES:
        raise FinanceError(422, "Neznámý druh pravidla.")
    out["rule_type"] = rule_type
    out["match_type"] = "equals" if rule_type in _EXACT else "contains"

    if "pattern" in data or current is None or ("rule_type" in data and data["rule_type"] != current.rule_type):
        raw = data.get("pattern")
        if rule_type == "counterparty_account":
            _, digest = account_identifier(str(raw or ""))
            if digest is None:
                raise FinanceError(422, "Zadej číslo účtu protistrany.")
            out["pattern"] = digest
        elif rule_type == "vs":
            vs = _vs(raw)
            if not vs or len(vs) > 10:
                raise FinanceError(422, "Variabilní symbol musí mít 1–10 číslic.")
            out["pattern"] = vs
        else:
            pattern = normalize_description(str(raw or ""))
            if not pattern:
                raise FinanceError(422, "Zadej text, podle kterého se má pravidlo řídit.")
            if len(pattern) > PATTERN_MAX:
                raise FinanceError(422, f"Text pravidla může mít nejvýš {PATTERN_MAX} znaků.")
            out["pattern"] = pattern

    if "description" in data or current is None:
        out["description"] = clip(" ".join(str(data.get("description") or "").split()), DESCRIPTION_MAX) or None

    priority = get("priority")
    priority = 100 if priority is None else _int_or_none(priority, "priorita")
    if not PRIORITY_MIN <= priority <= PRIORITY_MAX:
        raise FinanceError(422, f"Priorita musí být {PRIORITY_MIN}–{PRIORITY_MAX}.")
    out["priority"] = priority

    direction = get("direction") or None
    if direction is not None and direction not in DIRECTIONS:
        raise FinanceError(422, "Neplatný směr.")
    out["direction"] = direction

    low, high = _int_or_none(get("amount_min_minor"), "částka od"), _int_or_none(get("amount_max_minor"), "částka do")
    if (low is not None and low < 0) or (high is not None and high < 0):
        raise FinanceError(422, "Rozsah částky se zadává kladně.")
    if low is not None and high is not None and low > high:
        raise FinanceError(422, "Částka od je větší než částka do.")
    out["amount_min_minor"], out["amount_max_minor"] = low, high

    account_id = _int_or_none(get("account_id"), "účet")
    if account_id is not None:
        account = db.get(FinanceAccount, account_id)
        if account is None or (account.archived_at is not None and (current is None or current.account_id != account_id)):
            raise FinanceError(422, "Účet neexistuje nebo je archivovaný.")
    out["account_id"] = account_id

    category_id = _int_or_none(get("category_id"), "kategorie")
    category = db.get(FinanceCategory, category_id) if category_id is not None else None
    if category is None or category.key == "uncategorized":
        raise FinanceError(422, "Vyber kategorii.")
    if category.archived_at is not None and (current is None or current.category_id != category_id):
        raise FinanceError(422, "Archivovanou kategorii nejde nastavit.")
    out["category_id"] = category_id

    active = get("active")
    out["active"] = True if active is None else bool(active)
    return out


def _event(db: Session, event_type: str, rule: FinanceRule, summary: str, action: str, delta: dict,
           user_context: str) -> None:
    # payload jen id a stavy – vzor ani popis pravidla do události nejdou (zůstávají v pravidle)
    append_domain_event(
        db, event_type=event_type, aggregate_type="rule", aggregate_id=rule.id,
        payload={"rule_id": rule.id, "category_id": rule.category_id, "active": bool(rule.active),
                 "archived": rule.archived_at is not None},
        activity=ActivityProjection("finance", action, summary, "FinanceRule", rule.id, delta, user_context))


def _label(rule: FinanceRule) -> str:
    return rule.description or RULE_LABELS.get(rule.rule_type, "pravidlo")


def create_rule(db: Session, data: dict, user_context: str = "manual") -> FinanceRule:
    rule = FinanceRule(**_clean(db, data, None))
    db.add(rule)
    db.flush()
    _event(db, "finance.rule.created", rule, f"Pravidlo přidáno: {_label(rule)}", "create",
           {"rule_type": {"old": None, "new": rule.rule_type}, "category_id": {"old": None, "new": rule.category_id},
            "priority": {"old": None, "new": rule.priority}}, user_context)
    return rule


# pole, jejichž změnu ukáže Aktivita (vzor jen jako „změněn“, nikdy hodnota)
_DELTA_FIELDS = ("rule_type", "priority", "direction", "amount_min_minor", "amount_max_minor", "account_id",
                 "category_id", "active", "description")


def update_rule(db: Session, rule_id: int, data: dict, user_context: str = "manual") -> FinanceRule:
    rule = _rule(db, rule_id)
    if rule.archived_at is not None:
        raise FinanceError(409, "Archivované pravidlo nejde upravit.")
    clean = _clean(db, data, rule)
    delta = {k: {"old": getattr(rule, k), "new": clean[k]} for k in _DELTA_FIELDS
             if k in clean and getattr(rule, k) != clean[k]}
    if "pattern" in clean and clean["pattern"] != rule.pattern:
        delta["pattern"] = {"old": "…", "new": "změněn"}
    if not delta:
        return rule
    for k, v in clean.items():
        setattr(rule, k, v)
    rule.updated_at = utc_now()
    db.flush()
    _event(db, "finance.rule.updated", rule, f"Pravidlo upraveno: {_label(rule)}", "update", delta, user_context)
    return rule


def archive_rule(db: Session, rule_id: int, user_context: str = "manual") -> FinanceRule:
    """Archivace místo mazání: transakce, které pravidlo kdysi zařadilo, ho dál ukazují v detailu."""
    rule = _rule(db, rule_id)
    if rule.archived_at is None:
        rule.archived_at = rule.updated_at = utc_now()
        rule.active = False
        db.flush()
        _event(db, "finance.rule.archived", rule, f"Pravidlo archivováno: {_label(rule)}", "archive",
               {"archived_at": {"old": None, "new": rule.archived_at.isoformat()}}, user_context)
    return rule

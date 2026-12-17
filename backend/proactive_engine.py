"""MRK-170 Proactive Engine – společné hlídání pravidel napříč moduly (docs/proactive-engine.md).

Pravidla (`module_contracts.WatchRule`) přispívá jádro i moduly přes `ModuleIntegrations.watch_rules`. Engine je
evoluce dřívějšího `notifications_service.generate_notifications` a zapisuje do stejné tabulky `notifications`
(zvoneček, Dnes, AI kontext a push zůstávají beze změny). Pravidla jsou deterministická, bez AI: Jarvis
upozornění jen vysvětluje, nerozhoduje o jejich vzniku.

Co engine dělá s každým zapnutým a splatným pravidlem:
1. `evaluate(ctx)` → aktuální problémy (`WatchAlert`). Výjimka = pravidlo se nevyhodnotilo: nic nevytvoří ani
   nevyřeší (výpadek nesmí vypadat jako zotavení), zapíše jen kategorii chyby.
2. Deduplikace podle `dedupe_key`: otevřené upozornění se aktualizuje, jinak vznikne nové – kromě problému, který
   uživatel ručně vyřešil před méně než `cooldown_hours`.
3. Otevřená upozornění pravidla, která už nehlásí, vyřeší (`resolution = auto`), jen typy z `auto_resolve_types`.
Vypnuté pravidlo se nevyhodnocuje a jeho otevřená upozornění se vyřeší (`rule_disabled`). Vyřešená upozornění
zůstávají v tabulce jako historie.
"""
from __future__ import annotations

import json
import logging
from datetime import date, datetime, timedelta

from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from activity_service import log_activity
from finance_ai_policy import FINANCE_AREA, is_finance_notification
from models import Notification, WatchRuleSetting
from module_contracts import WatchAlert, WatchContext, WatchRule
from time_utils import today_local, utc_now

log = logging.getLogger(__name__)

# Tolerance splatnosti: hodinový job s intervalem 60 min nesmí pravidlo přeskočit kvůli pár sekundám zpoždění.
DUE_SLACK = timedelta(minutes=5)
MAX_SNOOZE_HOURS = 24 * 14
SEVERITIES = ("info", "warning", "important")


class WatchError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "invalid"):
        super().__init__(message)
        self.message, self.status, self.code = message, status, code


# ---------- registr ----------


def _access(access=None):
    if access is not None:
        return access
    from module_registry import current_access
    return current_access()


def available_rules(access=None) -> list[tuple[str | None, WatchRule]]:
    """Pravidla jádra a dostupných modulů (vypnutý modul nehlídá)."""
    return list(_access(access).contributions("watch_rules"))


def all_rules() -> list[tuple[str | None, WatchRule]]:
    from module_registry import all_contributions
    return list(all_contributions("watch_rules"))


def _rule(rule_id: str) -> tuple[str | None, WatchRule]:
    for owner, rule in all_rules():
        if rule.id == rule_id:
            return owner, rule
    raise WatchError("Takové pravidlo neexistuje.", 404, "not_found")


# ---------- nastavení ----------


def _settings(db: Session) -> dict[str, WatchRuleSetting]:
    return {s.rule_id: s for s in db.query(WatchRuleSetting).all()}


def is_enabled(rule: WatchRule, st: WatchRuleSetting | None) -> bool:
    return rule.default_enabled if st is None or st.enabled is None else bool(st.enabled)


def push_enabled(rule: WatchRule, st: WatchRuleSetting | None) -> bool:
    return rule.push if st is None or st.push is None else bool(st.push)


def _stored_params(st: WatchRuleSetting | None) -> dict:
    if st is None or not st.params:
        return {}
    try:
        data = json.loads(st.params)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def params_for(rule: WatchRule, st: WatchRuleSetting | None) -> dict:
    """Výchozí parametry přepsané uloženými – jen známé klíče se stejným typem (staré/cizí hodnoty se ignorují)."""
    out = dict(rule.params)
    for key, value in _stored_params(st).items():
        if key in out and _same_kind(out[key], value):
            out[key] = value
    return out


def _same_kind(default, value) -> bool:
    if isinstance(default, bool) or isinstance(value, bool):
        return isinstance(default, bool) and isinstance(value, bool)
    return isinstance(default, (int, float)) and isinstance(value, (int, float))


def _setting(db: Session, rule_id: str) -> WatchRuleSetting:
    st = db.get(WatchRuleSetting, rule_id)
    if st is None:
        st = WatchRuleSetting(rule_id=rule_id)
        db.add(st)
    return st


# ---------- běh ----------


def _open(db: Session):
    return db.query(Notification).filter(Notification.resolved == False)  # noqa: E712


def _close(n: Notification, resolution: str, now: datetime) -> None:
    n.resolved = True
    n.resolution = resolution
    n.resolved_at = now


def _owned(rule: WatchRule):
    """Otevřená upozornění pravidla: s jeho `rule_id`, nebo převzatá z doby před MRK-170 (`legacy`)."""
    conds = [Notification.rule_id == rule.id]
    for ntype, source_type in rule.legacy:
        legacy = [Notification.rule_id.is_(None), Notification.notification_type == ntype]
        if source_type is not None:
            legacy.append(Notification.source_type == source_type)
        conds.append(and_(*legacy))
    return or_(*conds)


def _clean_expired(db: Session, now: datetime) -> int:
    rows = _open(db).filter(Notification.expires_at.is_not(None), Notification.expires_at < now).all()
    for n in rows:
        _close(n, "expired", now)
    return len(rows)


def _rank(severity: str | None) -> int:
    return SEVERITIES.index(severity) if severity in SEVERITIES else 0


def _apply(db: Session, rule: WatchRule, a: WatchAlert, now: datetime) -> str:
    existing = _open(db).filter(Notification.dedupe_key == a.dedupe_key).order_by(Notification.id).first()
    if existing is not None:
        existing.area, existing.title, existing.message = a.area, a.title, a.message
        severity = a.severity if a.severity in SEVERITIES else "info"
        if _rank(severity) > _rank(existing.severity):
            existing.raised_at = now  # eskalace = nový důvod k pushi, i když upozornění vzniklo dávno
        existing.severity = severity
        existing.notification_type, existing.source_type, existing.source_id = (
            a.notification_type, a.source_type, a.source_id)
        existing.expires_at, existing.action_url = a.expires_at, a.action_url
        existing.last_triggered_at = now
        existing.rule_id = rule.id
        return "updated"
    if rule.cooldown_hours > 0:
        recent = (db.query(Notification.id)
                  .filter(Notification.dedupe_key == a.dedupe_key, Notification.resolution == "manual",
                          Notification.resolved_at >= now - timedelta(hours=rule.cooldown_hours))
                  .first())
        if recent is not None:
            return "cooldown"
    db.add(Notification(
        area=a.area, title=a.title, message=a.message,
        severity=a.severity if a.severity in SEVERITIES else "info", read=False, created_at=now,
        expires_at=a.expires_at, notification_type=a.notification_type, source_type=a.source_type,
        source_id=a.source_id, dedupe_key=a.dedupe_key, last_triggered_at=now, resolved=False,
        action_url=a.action_url, rule_id=rule.id, raised_at=now,
    ))
    return "created"


def _due(rule: WatchRule, st: WatchRuleSetting | None, now: datetime) -> bool:
    if st is None or st.last_evaluated_at is None:
        return True
    return now - st.last_evaluated_at >= timedelta(minutes=max(1, rule.interval_minutes)) - DUE_SLACK


def run(db: Session, *, today: date | None = None, now: datetime | None = None, force: bool = False,
        access=None) -> dict:
    """Vyhodnotí splatná pravidla (`force` = všechna zapnutá). Zapisuje jen do session – commit dělá volající."""
    now = now or utc_now()
    today = today or today_local()
    stats = {"created": 0, "updated": 0, "resolved_irrelevant": 0, "resolved_other_thresholds": 0,
             "expired_resolved": _clean_expired(db, now), "disabled_resolved": 0, "cooldown": 0,
             "evaluated": 0, "skipped": 0, "failed": 0}
    settings = _settings(db)
    rules = available_rules(access)
    available = {rule.id for _o, rule in rules}
    for _owner, rule in all_rules():
        if rule.id not in available:  # vypnutý modul nehlídá a jeho otevřená upozornění se vyřeší
            rows = _open(db).filter(_owned(rule)).all()
            for n in rows:
                _close(n, "module_disabled", now)
            stats["disabled_resolved"] += len(rows)
    for _owner, rule in rules:
        st = settings.get(rule.id)
        if not is_enabled(rule, st):
            rows = _open(db).filter(_owned(rule)).all()
            for n in rows:
                _close(n, "rule_disabled", now)
            stats["disabled_resolved"] += len(rows)
            continue
        if not force and not _due(rule, st, now):
            stats["skipped"] += 1
            continue
        st = settings[rule.id] = st or _setting(db, rule.id)
        ctx = WatchContext(db=db, today=today, now=now, params=params_for(rule, st))
        try:
            with db.begin_nested():
                alerts = {a.dedupe_key: a for a in rule.evaluate(ctx)}
        except Exception as exc:  # noqa: BLE001 - jedno pravidlo nesmí shodit ostatní
            st.last_error = f"evaluate_failed:{type(exc).__name__}"[:80]
            stats["failed"] += 1
            log.warning("watch rule %s failed: %s", rule.id, type(exc).__name__)
            continue
        for a in alerts.values():
            outcome = _apply(db, rule, a, now)
            if outcome == "cooldown":
                stats["cooldown"] += 1
            else:
                stats[outcome] += 1
        db.flush()
        stale = _open(db).filter(_owned(rule))
        if alerts:
            stale = stale.filter(Notification.dedupe_key.notin_(list(alerts)))
        if rule.auto_resolve_types is not None:
            stale = stale.filter(Notification.notification_type.in_(sorted(rule.auto_resolve_types)))
        # jen nevypršená (vypršená vyřešil `_clean_expired`); stejné jako dřívější _resolve_if_no_longer_relevant
        stale = stale.filter(or_(Notification.expires_at.is_(None), Notification.expires_at >= now))
        rows = stale.all()
        for n in rows:
            _close(n, "auto", now)
        stats["resolved_irrelevant"] += len(rows)
        st.last_evaluated_at = now
        st.last_error = None
        stats["evaluated"] += 1
    return stats


# ---------- uživatelské akce (zápis + Aktivita ve stejné transakci) ----------


def rules_overview(db: Session, now: datetime | None = None, access=None) -> list[dict]:
    now = now or utc_now()
    settings = _settings(db)
    available = {rule.id for _o, rule in available_rules(access)}
    out = []
    for owner, rule in all_rules():
        st = settings.get(rule.id)
        open_q = _open(db).filter(_owned(rule))
        out.append({
            "id": rule.id, "label": rule.label, "description": rule.description, "area": rule.area,
            "module": owner, "available": rule.id in available, "severity": rule.severity,
            "enabled": is_enabled(rule, st), "default_enabled": rule.default_enabled,
            "push": push_enabled(rule, st), "push_default": rule.push,
            "interval_minutes": rule.interval_minutes, "cooldown_hours": rule.cooldown_hours,
            "params": params_for(rule, st), "param_defaults": dict(rule.params),
            "last_evaluated_at": st.last_evaluated_at.isoformat() if st and st.last_evaluated_at else None,
            "last_error": st.last_error if st else None,
            "open": open_q.count(),
            "snoozed": open_q.filter(Notification.snoozed_until > now).count(),
        })
    return out


def update_rule(db: Session, rule_id: str, *, enabled: bool | None = None, push: bool | None = None,
                params: dict | None = None, now: datetime | None = None) -> None:
    _owner, rule = _rule(rule_id)
    now = now or utc_now()
    st = _setting(db, rule_id)
    changes: list[str] = []
    delta: dict = {}
    if enabled is not None:
        if not isinstance(enabled, bool):
            raise WatchError("„enabled“ musí být true/false.")
        delta["enabled"] = {"old": is_enabled(rule, st), "new": enabled}
        st.enabled = enabled
        changes.append("zapnuto" if enabled else "vypnuto")
    if push is not None:
        if not isinstance(push, bool):
            raise WatchError("„push“ musí být true/false.")
        delta["push"] = {"old": push_enabled(rule, st), "new": push}
        st.push = push
        changes.append("push zapnutý" if push else "push vypnutý")
    if params is not None:
        if not isinstance(params, dict):
            raise WatchError("„params“ musí být objekt.")
        stored = _stored_params(st)
        for key, value in params.items():
            if key not in rule.params:
                raise WatchError(f"Neznámý parametr „{key}“.", 422, "unknown_param")
            if not _same_kind(rule.params[key], value):
                raise WatchError(f"Parametr „{key}“ má špatný typ.", 422, "invalid_param")
            if not isinstance(value, bool) and value < 0:
                raise WatchError(f"Parametr „{key}“ nesmí být záporný.", 422, "invalid_param")
            stored[key] = value
        delta["params"] = {"old": params_for(rule, st), "new": None}
        st.params = json.dumps(stored, sort_keys=True)
        delta["params"]["new"] = params_for(rule, st)
        changes.append("parametry upraveny")
    if not changes:
        raise WatchError("Není co změnit.")
    st.updated_at = now
    if enabled is False:
        for n in _open(db).filter(_owned(rule)).all():
            _close(n, "rule_disabled", now)
    elif enabled is True or params is not None:
        st.last_evaluated_at = None  # při dalším běhu se pravidlo hned vyhodnotí s novým nastavením
    log_activity(db, "system", "watch_rule_updated", f"Hlídání „{rule.label}“: {', '.join(changes)}",
                 entity_type="watch_rule", delta=delta,
                 dedupe_key=f"watch_rule:{rule.id}:{now.isoformat()}")


def _activity_area(n: Notification) -> str:
    """Titulek finančního upozornění nesmí do AI (MRK-60): audit jde pod oblast Finance, kterou AI filtruje."""
    return FINANCE_AREA if is_finance_notification(n.area, n.notification_type) else "system"


def snooze(db: Session, notification_id: int, hours: int, now: datetime | None = None) -> Notification:
    now = now or utc_now()
    if isinstance(hours, bool) or not isinstance(hours, int) or not 1 <= hours <= MAX_SNOOZE_HOURS:
        raise WatchError(f"Odložit jde na 1 až {MAX_SNOOZE_HOURS} hodin.", 422, "invalid_hours")
    n = db.get(Notification, notification_id)
    if n is None:
        raise WatchError("Upozornění nenalezeno.", 404, "not_found")
    if n.resolved:
        raise WatchError("Upozornění je už vyřešené.", 409, "resolved")
    old = n.snoozed_until
    n.snoozed_until = now + timedelta(hours=hours)
    n.read = True
    log_activity(db, _activity_area(n), "notification_snoozed", f"Upozornění „{n.title}“ odloženo o {hours} h",
                 entity_type="notification", entity_id=n.id,
                 delta={"snoozed_until": {"old": old.isoformat() if old else None,
                                          "new": n.snoozed_until.isoformat()}},
                 dedupe_key=f"notification_snoozed:{n.id}:{now.isoformat()}")
    return n


def resolve_manually(db: Session, notification_id: int, now: datetime | None = None) -> bool:
    now = now or utc_now()
    n = db.get(Notification, notification_id)
    if n is None:
        return False
    if not n.resolved:
        _close(n, "manual", now)
        log_activity(db, _activity_area(n), "notification_resolved", f"Upozornění „{n.title}“ vyřešeno ručně",
                     entity_type="notification", entity_id=n.id,
                     dedupe_key=f"notification_resolved:{n.id}:{now.isoformat()}")
    return True


def pushable_rule_ids(db: Session, access=None) -> set[str]:
    settings = _settings(db)
    return {rule.id for _o, rule in available_rules(access)
            if is_enabled(rule, settings.get(rule.id)) and push_enabled(rule, settings.get(rule.id))}

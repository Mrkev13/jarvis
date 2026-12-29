from __future__ import annotations

from datetime import date, datetime, timedelta, time
from time_utils import utc_now
import calendar

from sqlalchemy import or_
from sqlalchemy.orm import Session

from goal_history_service import compute_goal_stagnation, compute_goal_progress_and_value
from models import Assignment, Exam, Goal, Notification
from module_contracts import WatchAlert, WatchContext, WatchRule
from text_utils import days_left_cz, format_date_cz, format_hours_cz
from statuses import ASSIGNMENT_DONE_STATUSES, EXAM_OPEN_STATUSES, GOAL_INACTIVE_STATUSES
from trading_notifications import health_candidate as trading_health_candidate, trading_candidates




# MRK-170: kandidát upozornění je teď smlouva Proactive Engine (`module_contracts.WatchAlert`); jméno zůstává
# kvůli stávajícím generátorům (trading_notifications ho dostává jako parametr).
NotificationCandidate = WatchAlert


def _now() -> datetime:
    return utc_now()


def _severity_for_days(days_left: int) -> str:
    if days_left <= 3:
        return "important"
    if days_left <= 7:
        return "warning"
    return "info"


def _deadline_band(days_left: int) -> str:
    if days_left <= 3:
        return "3d"
    if days_left <= 7:
        return "7d"
    return "14d"


def _deadline_candidates_for_assignment(it: Assignment, today: date) -> NotificationCandidate | None:
    if not it.due_date:
        return None
    if (it.status or "").strip().lower() in ASSIGNMENT_DONE_STATUSES:
        return None  # hotový úkol: žádný deadline (starý se vyřeší jako „no longer relevant")
    days_left = (it.due_date - today).days
    if days_left < 0:
        dedupe_key = f"assignment_overdue:{it.id}"
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area="school",
            title=f"Po termínu: {it.title}",
            message=f"Úkol měl termín {format_date_cz(it.due_date)} a je po termínu.",
            severity="important",
            notification_type="overdue",
            source_type="assignment",
            source_id=it.id,
            action_url="/school",
            expires_at=datetime.combine(it.due_date, datetime.min.time()) + timedelta(days=30),
        )
    if days_left <= 14:
        band = _deadline_band(days_left)
        dedupe_key = f"assignment_deadline_{band}:{it.id}"
        sev = _severity_for_days(days_left)
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area="school",
            title=f"Termín: {it.title}",
            message=f"Termín úkolu je {format_date_cz(it.due_date)} ({days_left_cz(days_left)}).",
            severity=sev,
            notification_type="deadline",
            source_type="assignment",
            source_id=it.id,
            action_url="/school",
            expires_at=datetime.combine(it.due_date, datetime.min.time()) + timedelta(days=2),
        )
    return None


def _deadline_candidates_for_exam(it: Exam, today: date) -> NotificationCandidate | None:
    if not it.exam_date:
        return None
    if (it.status or "").strip().lower() not in EXAM_OPEN_STATUSES:
        return None  # složená/neúspěšná zkouška: žádný deadline (starý se vyřeší jako „no longer relevant")
    days_left = (it.exam_date - today).days
    if days_left < 0:
        dedupe_key = f"exam_overdue:{it.id}"
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area="school",
            title=f"Po termínu: {it.title}",
            message=f"Zkouška měla termín {format_date_cz(it.exam_date)} a je po termínu.",
            severity="important",
            notification_type="overdue",
            source_type="exam",
            source_id=it.id,
            action_url="/school",
            expires_at=datetime.combine(it.exam_date, datetime.min.time()) + timedelta(days=30),
        )
    if days_left <= 14:
        band = _deadline_band(days_left)
        dedupe_key = f"exam_deadline_{band}:{it.id}"
        sev = _severity_for_days(days_left)
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area="school",
            title=f"Termín: {it.title}",
            message=f"Zkouška je {format_date_cz(it.exam_date)} ({days_left_cz(days_left)}).",
            severity=sev,
            notification_type="deadline",
            source_type="exam",
            source_id=it.id,
            action_url="/school",
            expires_at=datetime.combine(it.exam_date, datetime.min.time()) + timedelta(days=2),
        )
    return None


def _deadline_candidates_for_goal(it: Goal, today: date) -> NotificationCandidate | None:
    if not it.target_date:
        return None
    status = (it.status or "").lower()
    if status in GOAL_INACTIVE_STATUSES:
        return None

    days_left = (it.target_date - today).days
    if days_left < 0:
        dedupe_key = f"goal_overdue:{it.id}"
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area=it.area or "general",
            title=f"Po termínu: {it.title}",
            message=f"Cíl měl cílové datum {format_date_cz(it.target_date)} a je po termínu.",
            severity="important",
            notification_type="overdue",
            source_type="goal",
            source_id=it.id,
            action_url="/goals",
            expires_at=datetime.combine(it.target_date, datetime.min.time()) + timedelta(days=60),
        )
    if days_left <= 14:
        band = _deadline_band(days_left)
        dedupe_key = f"goal_deadline_{band}:{it.id}"
        sev = _severity_for_days(days_left)
        return NotificationCandidate(
            dedupe_key=dedupe_key,
            area=it.area or "general",
            title=f"Termín: {it.title}",
            message=f"Cílové datum je {format_date_cz(it.target_date)} ({days_left_cz(days_left)}).",
            severity=sev,
            notification_type="deadline",
            source_type="goal",
            source_id=it.id,
            action_url="/goals",
            expires_at=datetime.combine(it.target_date, datetime.min.time()) + timedelta(days=7),
        )
    return None


def _stagnation_threshold_days(priority: str) -> int:
    p = (priority or "medium").lower()
    if p == "high":
        return 7
    if p == "low":
        return 30
    return 14


def _stagnation_candidate_for_goal(db: Session, it: Goal, today: date) -> NotificationCandidate | None:
    status = (it.status or "").lower()
    if status in GOAL_INACTIVE_STATUSES:
        return None

    info = compute_goal_stagnation(db, it.id, today=today)
    if info.days_since_last_positive is None:
        return None

    threshold = _stagnation_threshold_days(it.priority)
    if info.days_since_last_positive < threshold:
        return None

    dedupe_key = f"goal_stagnation:{it.id}"
    return NotificationCandidate(
        dedupe_key=dedupe_key,
        area=it.area or "general",
        title=f"Cíl stagnuje: {it.title}",
        message=f"Cíl se {info.days_since_last_positive} dní neposunul.",
        severity="warning" if (it.priority or "").lower() != "high" else "important",
        notification_type="goal_stagnation",
        source_type="goal",
        source_id=it.id,
        action_url="/goals",
        expires_at=None,
    )


def _work_behind_candidate_for_goal(db: Session, it: Goal, today: date) -> NotificationCandidate | None:
    tracking_type = (it.tracking_type or "manual").lower()
    if tracking_type != "automatic":
        return None
    if (it.source or "") != "work_month_hours":
        return None
    status = (it.status or "").lower()
    if status in GOAL_INACTIVE_STATUSES:
        return None
    if it.target_value is None or float(it.target_value) <= 0:
        return None

    current_progress, current_value = compute_goal_progress_and_value(db, it, today=today)
    if current_value is None:
        return None

    last_day = calendar.monthrange(today.year, today.month)[1]
    elapsed_fraction = max(0.0, min(1.0, float(today.day) / float(last_day)))
    expected_value = elapsed_fraction * float(it.target_value)
    tolerance = 0.10 * float(it.target_value)

    if float(current_value) + tolerance >= expected_value:
        return None

    dedupe_key = f"work_behind:{it.id}"
    return NotificationCandidate(
        dedupe_key=dedupe_key,
        area="work",
        title=f"Práce za plánem: {it.title}",
        message=(
            f"Aktuálně {format_hours_cz(current_value, 1)}, očekávaně ~{format_hours_cz(expected_value, 1)} "
            f"({int(round(elapsed_fraction * 100))} % měsíce)."
        ),
        severity="warning",
        notification_type="work_behind",
        source_type="goal",
        source_id=it.id,
        action_url="/work",
        expires_at=None,
    )


def _finance_goal_stagnation_candidate(db: Session, it: Goal, today: date) -> NotificationCandidate | None:
    tracking_type = (it.tracking_type or "manual").lower()
    if tracking_type != "automatic":
        return None
    if (it.source or "") != "finance_balance":
        return None
    status = (it.status or "").lower()
    if status in GOAL_INACTIVE_STATUSES:
        return None
    if (it.area or "").lower() != "finance":
        return None

    info = compute_goal_stagnation(db, it.id, today=today)
    if info.days_since_last_positive is None:
        return None
    threshold = _stagnation_threshold_days(it.priority)
    if info.days_since_last_positive < threshold:
        return None

    dedupe_key = f"finance_goal_stagnation:{it.id}"
    sev = "warning" if (it.priority or "").lower() != "high" else "important"
    return NotificationCandidate(
        dedupe_key=dedupe_key,
        area="finance",
        title=f"Finanční cíl stagnuje: {it.title}",
        message=f"Finanční cíl se {info.days_since_last_positive} dní neposunul.",
        severity=sev,
        notification_type="finance_goal_stagnation",
        source_type="goal",
        source_id=it.id,
        action_url="/finance",
        expires_at=None,
    )


# ---------- MRK-170: generátory jako pravidla Proactive Engine ----------
# Jádro drží výpočty (stejné jako dřív), pravidla je přispívají přes ModuleIntegrations.watch_rules svého modulu.


def school_deadline_alerts(ctx: WatchContext) -> list[WatchAlert]:
    out = []
    for it in ctx.db.query(Assignment).all():
        cand = _deadline_candidates_for_assignment(it, ctx.today)
        if cand:
            out.append(cand)
    for it in ctx.db.query(Exam).all():
        cand = _deadline_candidates_for_exam(it, ctx.today)
        if cand:
            out.append(cand)
    return out


def goal_deadline_alerts(ctx: WatchContext) -> list[WatchAlert]:
    return [c for c in (_deadline_candidates_for_goal(g, ctx.today) for g in ctx.db.query(Goal).all()) if c]


def goal_stagnation_alerts(ctx: WatchContext) -> list[WatchAlert]:
    return [c for c in (_stagnation_candidate_for_goal(ctx.db, g, ctx.today) for g in ctx.db.query(Goal).all()) if c]


def work_behind_alerts(ctx: WatchContext) -> list[WatchAlert]:
    return [c for c in (_work_behind_candidate_for_goal(ctx.db, g, ctx.today) for g in ctx.db.query(Goal).all()) if c]


def finance_goal_stagnation_alerts(ctx: WatchContext) -> list[WatchAlert]:
    return [c for c in (_finance_goal_stagnation_candidate(ctx.db, g, ctx.today) for g in ctx.db.query(Goal).all())
            if c]


def trading_alerts(ctx: WatchContext) -> list[WatchAlert]:
    # MRK-140: výpadek konektoru nesmí shodit ostatní pravidla a nečekaná chyba nesmí vypadat jako zotavení
    # (prázdný výsledek by trading_health vyřešil) → vrací upozornění na stav, ne výjimku.
    try:
        return list(trading_candidates(NotificationCandidate, ctx.today))
    except Exception:  # noqa: BLE001
        return [trading_health_candidate(
            NotificationCandidate, "Zpracování dat z paper tradingu selhalo – stav nejde ověřit.")]


SCHOOL_DEADLINES_RULE = WatchRule(
    id="school.deadlines", label="Termíny úkolů a zkoušek",
    description="Úkol nebo zkouška do 14 dní (závažnost roste ke 3 dnům) a po termínu.",
    area="school", evaluate=school_deadline_alerts, severity="important",
    legacy=(("deadline", "assignment"), ("overdue", "assignment"), ("deadline", "exam"), ("overdue", "exam")),
)
GOAL_DEADLINES_RULE = WatchRule(
    id="goals.deadlines", label="Termíny cílů", description="Cílové datum do 14 dní a po termínu.",
    area="goals", evaluate=goal_deadline_alerts, legacy=(("deadline", "goal"), ("overdue", "goal")),
)
GOAL_STAGNATION_RULE = WatchRule(
    id="goals.stagnation", label="Stagnující cíle",
    description="Cíl se neposunul 7 / 14 / 30 dní podle priority.",
    area="goals", evaluate=goal_stagnation_alerts, legacy=(("goal_stagnation", None),),
)
WORK_BEHIND_RULE = WatchRule(
    id="work.behind_plan", label="Práce za plánem",
    description="Odpracované hodiny za měsíc zaostávají za cílem o víc než 10 %.",
    area="work", evaluate=work_behind_alerts, legacy=(("work_behind", None),),
)
FINANCE_GOAL_STAGNATION_RULE = WatchRule(
    id="finance.goal_stagnation", label="Stagnující finanční cíl",
    description="Automatický finanční cíl (zůstatek) se dlouho neposunul.",
    area="finance", evaluate=finance_goal_stagnation_alerts, legacy=(("finance_goal_stagnation", None),),
)
TRADING_RULE = WatchRule(
    id="trading.paper", label="Paper trading",
    description="Denní report, vypnutá strategie a výpadek napojení na standa-trading.",
    area="finance", evaluate=trading_alerts, severity="info",
    auto_resolve_types=frozenset({"trading_health"}),  # report a alert jen vyprší (expires_at)
    legacy=(("trading_report", None), ("trading_alert", None), ("trading_health", None)),
)


def generate_notifications(db: Session, today: date | None = None, now: datetime | None = None) -> dict:
    """Okamžité vyhodnocení všech zapnutých pravidel (zvoneček „zkontrolovat“). Plánovač volá `run_due`."""
    import proactive_engine

    if now is None and today is not None:
        now = datetime.combine(today, time(9, 0, 0))
    return proactive_engine.run(db, today=today, now=now or _now(), force=True)


def list_notifications(
    db: Session,
    unread_only: bool = False,
    severity: str | None = None,
    area: str | None = None,
    include_resolved: bool = False,
    now: datetime | None = None,
    include_snoozed: bool = False,
) -> list[dict]:
    now_dt = now or _now()
    q = db.query(Notification)
    if not include_snoozed:
        q = q.filter(or_(Notification.snoozed_until.is_(None), Notification.snoozed_until <= now_dt))
    if unread_only:
        q = q.filter(Notification.read == False)
    if severity:
        q = q.filter(Notification.severity == severity)
    if area:
        q = q.filter(Notification.area == area)
    if not include_resolved:
        q = q.filter(Notification.resolved == False)
    q = q.filter(or_(Notification.expires_at.is_(None), Notification.expires_at >= now_dt))

    rows = q.order_by(Notification.created_at.desc(), Notification.id.desc()).all()
    return [
        {
            "id": n.id,
            "area": n.area,
            "title": n.title,
            "message": n.message,
            "severity": n.severity,
            "read": bool(n.read),
            "created_at": n.created_at.isoformat() if n.created_at else None,
            "created_at_ts": n.created_at.timestamp() if n.created_at else None,
            "expires_at": n.expires_at.isoformat() if n.expires_at else None,
            "notification_type": n.notification_type,
            "source_type": n.source_type,
            "source_id": n.source_id,
            "dedupe_key": n.dedupe_key,
            "last_triggered_at": n.last_triggered_at.isoformat() if n.last_triggered_at else None,
            "resolved": bool(n.resolved),
            "action_url": n.action_url,
            "rule_id": n.rule_id,
            "snoozed_until": n.snoozed_until.isoformat() if n.snoozed_until else None,
            "resolved_at": n.resolved_at.isoformat() if n.resolved_at else None,
            "resolution": n.resolution,
        }
        for n in rows
    ]


def notifications_summary(db: Session, now: datetime | None = None) -> dict:
    now_dt = now or _now()
    q = (
        db.query(Notification)
        .filter(Notification.resolved == False)
        .filter(or_(Notification.expires_at.is_(None), Notification.expires_at >= now_dt))
        .filter(or_(Notification.snoozed_until.is_(None), Notification.snoozed_until <= now_dt))
    )

    unread = q.filter(Notification.read == False).count()
    important = q.filter(Notification.read == False).filter(Notification.severity == "important").count()
    warning = q.filter(Notification.read == False).filter(Notification.severity == "warning").count()
    info = q.filter(Notification.read == False).filter(Notification.severity == "info").count()

    return {
        "unread": unread,
        "important": important,
        "warning": warning,
        "info": info,
    }


def mark_read(db: Session, notification_id: int) -> bool:
    item = db.query(Notification).filter(Notification.id == notification_id).first()
    if item is None:
        return False
    item.read = True
    return True


def mark_all_read(db: Session) -> int:
    items = db.query(Notification).filter(Notification.read == False).all()
    for it in items:
        it.read = True
    return len(items)


def resolve(db: Session, notification_id: int) -> bool:
    """Ruční vyřešení (MRK-170: zapíše čas a způsob vyřešení a Aktivitu; pravidlo ho do `cooldown_hours` znovu
    nevytvoří)."""
    import proactive_engine

    return proactive_engine.resolve_manually(db, notification_id)


def run_due(db: Session) -> dict:
    """Plánovač (hodinový job): splatná pravidla podle jejich intervalu."""
    import proactive_engine

    return proactive_engine.run(db)


def create_all_overdue_and_upcoming_notifications(db) -> int:
    """Hodinový job – jméno zůstává (scheduler a jeho testy). Chyba enginu jde ven, job ji zaznamená."""
    return int(run_due(db).get("created", 0) or 0)

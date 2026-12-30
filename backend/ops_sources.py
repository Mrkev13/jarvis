"""MRK-249: adaptéry provozních chyb nad EXISTUJÍCÍ diagnostikou – žádné nové logování ani tabulky.

Každý zdroj čte stav, který už systém ukládá (plánovač v paměti procesu, `watch_rule_settings.last_error`,
`deliveries`, `backup_logs`, `offsite_backup_runs`, `daily_briefings`, `weekly_reviews`, `ai_call_metrics`,
otevřená `ops_alert` upozornění) a vrací jen AKTIVNÍ selhání jako `OpsIssue`. Po zotavení (úspěšný běh / doručení /
záloha) položka sama zmizí. Nic nezapisuje.

Texty jsou pevné, z dat jen čísla, časy a kódy kategorií (`ops_contracts.safe_code`).
"""
from __future__ import annotations

from datetime import timedelta

from ops_contracts import OpsIssue, OpsRecovery, OpsRequest, OpsSource, naive_utc

DELIVERY_WINDOW = timedelta(days=7)
AI_WINDOW = timedelta(hours=24)
RECOVERY_WINDOW = timedelta(days=7)
STREAK_LIMIT = 50

JOB_LABELS = {
    "standa_hub_hourly": ("Hodinová údržba", "Upozornění, údržba a denní záloha se nemusí spouštět."),
    "standa_hub_reminders": ("Připomínky a doručení", "Připomínky nemusí zazvonit ani dorazit na zařízení."),
    "standa_hub_briefing": ("Denní přehled (plánovač)", "Denní přehled nemusí vzniknout."),
    "standa_hub_weekly_review": ("Týdenní přehled (plánovač)", "Týdenní přehled nemusí vzniknout."),
}
CHANNEL_LABELS = {"webpush": "Web Push"}
OFFSITE_LABELS = {
    "backup": "Záloha mimo server",
    "check": "Kontrola zálohy mimo server",
    "prune": "Úklid zálohy mimo server",
}
# Systémová upozornění (`ops_alert`) podle zdroje – jen ta, která znamenají trvající problém.
ALERT_LABELS = {
    "server_disk": ("Disk serveru", "Dochází místo na disku – zálohy a ukládání můžou selhat.", "/server"),
    "server_backup": ("Záloha na serveru", "Hlídač serveru nevidí čerstvou místní zálohu.", "/server#diagnostika"),
    "deploy_blocked": ("Nasazení zastaveno", "Nová verze se nenasadila, běží předchozí.", "/server"),
    "offsite_backup": ("Záloha mimo server", "Chybí aktuální kopie zálohy mimo server.", "/server#diagnostika"),
}
IGNORED_ALERTS = {"deploy", "server_watchdog"}  # informace o nasazení; výpadky už vyřešené (→ recoveries)


def _streak(rows, failed) -> tuple[int, object, object]:
    """rows od nejnovějšího → (počet selhání v řadě, nejstarší selhání série, poslední úspěch-řádek nebo None)."""
    count, first, ok = 0, None, None
    for row in rows:
        if failed(row):
            count, first = count + 1, row
            continue
        ok = row
        break
    return count, first, ok


# ---------- plánovač (stav v paměti procesu) ----------


def scheduler_issues(req: OpsRequest) -> list[OpsIssue]:
    issues = []
    for job in (req.scheduler or {}).get("jobs", []):
        if not job.get("enabled") or job.get("last_result") != "failed" or job.get("id") not in JOB_LABELS:
            continue
        label, impact = JOB_LABELS[job["id"]]
        failures = job.get("consecutive_failures")
        issues.append(OpsIssue(
            key=f"scheduler:{job['id']}", source="scheduler", label=label, impact=impact,
            severity="critical" if job.get("status") == "warning" else "warning",
            detail="job_failed", last_seen_at=naive_utc(job.get("last_failure_at")),
            last_ok_at=naive_utc(job.get("last_success_at")),
            count=failures if isinstance(failures, int) else None, href="/server"))
    return issues


# ---------- hlídání (Proactive Engine) ----------


def watch_issues(req: OpsRequest) -> list[OpsIssue]:
    from models import WatchRuleSetting
    from proactive_engine import available_rules
    rules = {rule.id: rule for _owner, rule in available_rules(req.access)}
    rows = req.db.query(WatchRuleSetting).filter(WatchRuleSetting.last_error.isnot(None)).all()
    return [OpsIssue(
        key=f"watch:{st.rule_id}", source="watch", label=rules[st.rule_id].label,
        impact="Toto hlídací pravidlo teď nevytváří upozornění.",
        detail=(st.last_error or "").split(":", 1)[0], last_ok_at=st.last_evaluated_at,
        href="/settings#hlidani", retry="watch_rules",
    ) for st in rows if st.rule_id in rules]


# ---------- externí doručení ----------


def delivery_issues(req: OpsRequest) -> list[OpsIssue]:
    """Selhání na kanálu za 7 dní, která nevyvrátilo pozdější úspěšné doručení; plus doručení, která se právě
    opakují (pending po neúspěšném pokusu)."""
    from sqlalchemy import func, or_

    from delivery_service import retryable_failed
    from models import Delivery
    db, now = req.db, req.now
    since = now - DELIVERY_WINDOW
    retryable = {d.channel for d in retryable_failed(db, now)}
    issues = []
    channels = [c for (c,) in db.query(Delivery.channel).filter(
        or_(Delivery.status == "failed", Delivery.status == "pending")).distinct()]
    for channel in sorted(channels):
        last_ok = db.query(func.max(Delivery.sent_at)).filter(Delivery.channel == channel,
                                                               Delivery.status == "sent").scalar()
        q = db.query(Delivery).filter(Delivery.channel == channel, or_(
            (Delivery.status == "failed") & (Delivery.last_attempt_at >= since),
            (Delivery.status == "pending") & (Delivery.attempts > 0)))
        rows = [d for d in q.order_by(Delivery.last_attempt_at.desc(), Delivery.id.desc()).limit(STREAK_LIMIT)
                if d.status == "pending" or last_ok is None or (d.last_attempt_at and d.last_attempt_at > last_ok)]
        if not rows:
            continue
        failed = [d for d in rows if d.status == "failed"]
        waiting = [d.next_attempt_at for d in rows if d.status == "pending" and d.next_attempt_at]
        issues.append(OpsIssue(
            key=f"delivery:{channel}", source="delivery", label=CHANNEL_LABELS.get(channel, "Externí doručení"),
            impact="Některá upozornění nedorazila na telefon nebo počítač (v Hubu jsou dál vidět).",
            severity="critical" if len(failed) >= 3 else "warning", detail=rows[0].last_error,
            first_seen_at=min((d.last_attempt_at or d.created_at) for d in rows),
            last_seen_at=max((d.last_attempt_at or d.created_at) for d in rows),
            last_ok_at=last_ok, next_attempt_at=min(waiting) if waiting else None, count=len(rows),
            href="/settings#push", retry="deliveries" if channel in retryable else None))
    return issues


# ---------- zálohy ----------


def backup_issues(req: OpsRequest) -> list[OpsIssue]:
    from env_config import env_bool
    from models import BackupLog
    from monitoring_service import BACKUP_MAX_AGE_SECONDS
    db, now = req.db, req.now
    rows = (db.query(BackupLog.status, BackupLog.started_at, BackupLog.finished_at)
            .filter(BackupLog.status != "running")
            .order_by(BackupLog.started_at.desc(), BackupLog.id.desc()).limit(STREAK_LIMIT).all())
    count, first, ok = _streak(rows, lambda r: r.status != "success")
    issues = []
    if count:
        issues.append(OpsIssue(
            key="backup:local", source="backup", label="Místní záloha",
            impact="Poslední záloha databáze se nepovedla.", severity="critical" if count >= 2 else "warning",
            detail="backup_failed", first_seen_at=first.started_at, last_seen_at=rows[0].started_at,
            last_ok_at=ok.finished_at if ok else None, count=count, href="/server#diagnostika"))
    elif ok and env_bool("BACKUP_ENABLED", False) and ok.finished_at \
            and (now - ok.finished_at).total_seconds() > BACKUP_MAX_AGE_SECONDS:
        issues.append(OpsIssue(
            key="backup:local", source="backup", label="Místní záloha",
            impact="Místní záloha je starší než 26 hodin.", detail="stale",
            last_ok_at=ok.finished_at, href="/server#diagnostika"))
    return issues


def offsite_issues(req: OpsRequest) -> list[OpsIssue]:
    from models import OffsiteBackupRun
    issues = []
    for operation, label in OFFSITE_LABELS.items():
        rows = (req.db.query(OffsiteBackupRun.status, OffsiteBackupRun.outcome, OffsiteBackupRun.started_at,
                             OffsiteBackupRun.finished_at)
                .filter(OffsiteBackupRun.operation == operation, OffsiteBackupRun.status != "running")
                .order_by(OffsiteBackupRun.started_at.desc(), OffsiteBackupRun.id.desc()).limit(STREAK_LIMIT).all())
        count, first, ok = _streak(rows, lambda r: r.status == "failed")
        if count:
            issues.append(OpsIssue(
                key=f"backup:offsite:{operation}", source="backup", label=label,
                impact="Kopie zálohy mimo server není aktuální.", severity="critical" if count >= 3 else "warning",
                detail=rows[0].outcome, first_seen_at=first.started_at, last_seen_at=rows[0].started_at,
                last_ok_at=ok.finished_at if ok else None, count=count, href="/server#diagnostika"))
    return issues


# ---------- Denní / Týdenní přehled ----------


def briefing_issues(req: OpsRequest) -> list[OpsIssue]:
    from models import DailyBriefing, WeeklyReview
    from time_utils import today_local
    db, now = req.db, req.now
    today = today_local(now)
    issues = []
    row = db.query(DailyBriefing).filter(DailyBriefing.briefing_date == today).first()
    if row is not None and row.status == "failed":
        issues.append(OpsIssue(
            key="ai:daily_briefing", source="ai", label="Denní přehled",
            impact="Dnešní přehled se nevygeneroval.", detail=row.error_category,
            first_seen_at=row.created_at, last_seen_at=row.updated_at, last_ok_at=row.generated_at,
            next_attempt_at=row.next_retry_at, count=row.attempts, href="/"))
    monday = today - timedelta(days=today.weekday())
    row = (db.query(WeeklyReview).filter(WeeklyReview.week_start >= monday - timedelta(days=7))
           .order_by(WeeklyReview.week_start.desc()).first())
    if row is not None and row.status == "failed":
        issues.append(OpsIssue(
            key="ai:weekly_review", source="ai", label="Týdenní přehled",
            impact="Týdenní přehled se nevygeneroval.", detail=row.error_category,
            first_seen_at=row.created_at, last_seen_at=row.updated_at, last_ok_at=row.generated_at,
            next_attempt_at=row.next_retry_at, count=row.attempts, href="/review"))
    return issues


def ai_chat_issues(req: OpsRequest) -> list[OpsIssue]:
    """Aktivní jen tehdy, když skončil chybou POSLEDNÍ požadavek AI chatu za 24 h (další úspěšný = zotaveno)."""
    from models import AiCallMetric
    db, now = req.db, req.now
    rows = (db.query(AiCallMetric.created_at, AiCallMetric.failed, AiCallMetric.api_errors,
                     AiCallMetric.rate_limited)
            .filter(AiCallMetric.created_at >= now - AI_WINDOW, AiCallMetric.created_at <= now)
            .order_by(AiCallMetric.created_at.desc(), AiCallMetric.id.desc()).limit(STREAK_LIMIT).all())
    count, first, ok = _streak(rows, lambda r: bool(r.failed or r.api_errors))
    if not count:
        return []
    latest = rows[0]
    return [OpsIssue(
        key="ai:chat", source="ai", label="AI chat", impact="Jarvis teď nemusí odpovídat.",
        severity="critical" if count >= 3 else "warning",
        detail="rate_limited" if latest.rate_limited else "request_failed",
        first_seen_at=first.created_at, last_seen_at=latest.created_at,
        last_ok_at=ok.created_at if ok else None, count=count, href="/ai")]


# ---------- systémová upozornění (hlídač serveru, nasazení, off-site) ----------


def alert_issues(req: OpsRequest) -> list[OpsIssue]:
    from models import Notification
    rows = (req.db.query(Notification.source_type, Notification.severity, Notification.created_at,
                         Notification.last_triggered_at)
            .filter(Notification.notification_type == "ops_alert", Notification.resolved == False)  # noqa: E712
            .all())
    grouped: dict[str, list] = {}
    for r in rows:
        if r.source_type not in IGNORED_ALERTS:
            grouped.setdefault(r.source_type, []).append(r)
    issues = []
    for source_type, items in sorted(grouped.items()):
        label, impact, href = ALERT_LABELS.get(
            source_type, ("Systémové upozornění", "Server hlásí problém – podrobnosti ve zvonečku.", "/server"))
        issues.append(OpsIssue(
            key=f"alert:{source_type if source_type in ALERT_LABELS else 'other'}", source="server",
            label=label, impact=impact,
            severity="critical" if any(i.severity == "important" for i in items) else "warning",
            first_seen_at=min(i.created_at for i in items),
            last_seen_at=max((i.last_triggered_at or i.created_at) for i in items), count=len(items), href=href))
    return _merge_same_key(issues)


def _merge_same_key(issues: list[OpsIssue]) -> list[OpsIssue]:
    """Neznámé zdroje upozornění padnou pod jeden klíč `alert:other` – sloučit je do jedné položky."""
    out: dict[str, OpsIssue] = {}
    for issue in issues:
        prev = out.get(issue.key)
        if prev is None:
            out[issue.key] = issue
            continue
        out[issue.key] = OpsIssue(
            key=prev.key, source=prev.source, label=prev.label, impact=prev.impact,
            severity="critical" if "critical" in (prev.severity, issue.severity) else "warning",
            first_seen_at=min(prev.first_seen_at, issue.first_seen_at),
            last_seen_at=max(prev.last_seen_at, issue.last_seen_at),
            count=(prev.count or 0) + (issue.count or 0), href=prev.href)
    return list(out.values())


def watchdog_recoveries(req: OpsRequest) -> list[OpsRecovery]:
    """Výpadky sítě / Hubu, které hlídač serveru už vyřešil (posledních 7 dní)."""
    from models import Notification
    from server_watchdog import EVENT_SOURCE
    rows = (req.db.query(Notification.dedupe_key, Notification.created_at)
            .filter(Notification.notification_type == "ops_alert", Notification.source_type == EVENT_SOURCE,
                    Notification.created_at >= req.now - RECOVERY_WINDOW)
            .order_by(Notification.created_at.desc()).limit(10).all())
    out = []
    for key, at in rows:
        kind = key.split(":", 1)[-1].split("-", 1)[0]
        label = {"net": "Výpadek sítě serveru", "hub": "Výpadek Hubu"}.get(kind)
        if label:
            out.append(OpsRecovery(key=f"watchdog:{kind}:{at.isoformat()}", source="server", label=label, at=at))
    return out


# ---------- integrace (MRK-247) ----------


def connector_issues(req: OpsRequest) -> list[OpsIssue]:
    """Zdroje externích dat, které selhávají nebo mají zastaralá data (čerstvost jen z posledního úspěchu)."""
    from integration_status import statuses
    issues = []
    for item in statuses(req.db, req.now, req.access):
        conn, st, state = item["connector"], item["status"], item["state"]
        if state not in ("failing", "stale"):
            continue
        issues.append(OpsIssue(
            key=f"integration:{conn.key}", source="integration", label=conn.label,
            impact="Data z této služby se nedaří načíst – v Hubu můžou být zastaralá." if state == "failing"
            else "Data z této služby jsou zastaralá.",
            severity="critical" if state == "failing" and st.consecutive_failures >= 3 else "warning",
            detail=st.last_error if state == "failing" else "stale",
            last_seen_at=st.last_attempt_at if state == "failing" else None, last_ok_at=st.last_success_at,
            next_attempt_at=st.next_run_at, count=st.consecutive_failures or None, href=conn.href,
            retry=f"connector:{conn.key}" if conn.retry is not None else None))
    return issues


CORE_SOURCES = (
    OpsSource("alerts", alert_issues),
    OpsSource("backup", backup_issues),
    OpsSource("offsite", offsite_issues),
    OpsSource("scheduler", scheduler_issues),
    OpsSource("delivery", delivery_issues),
    OpsSource("watch", watch_issues),
    OpsSource("briefing", briefing_issues),
    OpsSource("ai_chat", ai_chat_issues),
    OpsSource("integrations", connector_issues),
)

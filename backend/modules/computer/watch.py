"""MRK-171: hlídací pravidlo „hraní před zkouškou“ pro Proactive Engine (docs/proactive-engine.md).

Když se blíží zkouška (do `days_before` dní) a dnes už hry na PC běžely aspoň `hours_threshold` hodin, Hub upozorní
(zvonek, Dnes u zkoušky, push). Čas ve hrách = `app_time` (intervaly z heartbeatu, MRK-164), zkoušky přes core bridge
`exam_watch_bridge` (modul Školu neimportuje). Deterministické, bez AI. Jedno upozornění na pražský den; o půlnoci
propadne.
"""
from __future__ import annotations

from exam_watch_bridge import upcoming_exams
from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.computer import app_time
from text_utils import days_left_cz, format_date_cz, format_num_cz, plural_cz
from time_utils import local_day_bounds_utc

DAYS_RANGE = (1, 30)
HOURS_RANGE = (0.5, 12)
MAX_APPS = 3


def _clamp(value, lo, hi):
    return min(hi, max(lo, value))


def _when(days_left: int) -> str:
    """„je dnes“, „je zítra“, „za 3 dny“, „za 5 dní“."""
    if days_left <= 1:
        return "je " + days_left_cz(days_left)
    return f"za {days_left} {plural_cz(days_left, 'den', 'dny', 'dní')}"


def gaming_alerts(ctx: WatchContext) -> list[WatchAlert]:
    days = int(_clamp(ctx.params.get("days_before", 5), *DAYS_RANGE))  # stejné rozsahy jako Nastavení
    hours = float(_clamp(ctx.params.get("hours_threshold", 2), *HOURS_RANGE))
    exams = upcoming_exams(ctx.db, ctx.today, days)
    if not exams:
        return []
    # jen hry: launchery a chat (Discord, Steam, Game Center…) běží často celý den a hraní nejsou (review #160)
    played = app_time.summary(ctx.db, ctx.now, days=1, exclude_app_ids=app_time.NON_GAME_APP_IDS)["today"]
    if played["minutes"] < hours * 60:
        return []
    exam = exams[0]
    days_left = (exam.exam_date - ctx.today).days
    when = days_left_cz(days_left)
    total = app_time.duration_label(played["minutes"])
    apps = ", ".join(f"{a['name']} {app_time.duration_label(a['minutes'])}" for a in played["apps"][:MAX_APPS])
    name = f"{exam.subject}: {exam.title}" if exam.subject and exam.subject not in exam.title else exam.title
    more = len(exams) - 1
    return [WatchAlert(
        dedupe_key=f"gaming_before_exam:{ctx.today.isoformat()}", area="school",
        title=f"Dnes už {total} her a zkouška {_when(days_left)}",
        message=(f"Hry dnes běžely {total} ({apps}), limit je {format_num_cz(hours)} h. "
                 f"Nejbližší zkouška: {name} – {format_date_cz(exam.exam_date)} ({when})"
                 + (f", do {days} dní ještě {more} {plural_cz(more, 'další', 'další', 'dalších')}" if more > 0 else "") + "."),
        severity="important", notification_type="gaming_before_exam",
        source_type="exam", source_id=exam.id, action_url=f"/school?exam={exam.id}",
        expires_at=local_day_bounds_utc(ctx.today)[1],
    )]


GAMING_BEFORE_EXAM_RULE = WatchRule(
    id="computer.gaming_before_exam", label="Hraní před zkouškou",
    description="Blíží se zkouška a hry na PC dnes běžely déle, než je limit.",
    area="school", evaluate=gaming_alerts, severity="important", interval_minutes=60, cooldown_hours=12,
    push=True, params={"days_before": 5, "hours_threshold": 2},
)

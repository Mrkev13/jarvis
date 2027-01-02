"""Příspěvky osobních úkolů (MRK-233) do globálních agregátorů – hledání, Dnes, Denní přehled, změny, hlídání
(MRK-170), AI kontext a REST. Deterministicky, bez částek; Finance se nedotýká.

Dnes: úkol s aktivní navázanou připomínkou se neukazuje – je tam už jako připomínka (žádná duplicita; její
„Hotovo" udělá hotovým i úkol, `service.is_done`). Úkol bez termínu do Dnes nepatří (jen na stránku Úkoly).
"""
from __future__ import annotations

from context_format import short
from module_contracts import (
    BriefingItem, BriefingSource, ChangeSource, ContextSection, EntityRef, ModuleIntegrations, SearchSource,
    TodaySource, WatchAlert, WatchRule, WorkloadItem, WorkloadSource, activity_changes, event_changes,
)
from modules.tasks import service
from modules.tasks.models import PersonalTask
from modules.tasks.router import router
from text_utils import format_date_cz, join_parts
from today_types import TodayItem

ROW_LIMIT = 500
CONTEXT_LIMIT = 8
EVENTS = service.EVENTS
HREF = "/tasks?task={id}"
# „úkol" samotný je slabé slovo (i Škola) – bez jiné oblasti dostane model obě; názvy otevřených úkolů přes name_hints
KEYWORDS = ("osobni ukol", "osobnich ukol", "osobnim ukol", "osobniho ukol", "ukoly mimo skol", "todo", "to-do",
            "vyridit", "vyrid ", "seznam ukolu", "moje ukoly", "moje ukol")

# ---------- vyhledávání ----------


def search_tasks(db, q):
    rows = db.query(PersonalTask).order_by(PersonalTask.id.desc()).limit(ROW_LIMIT).all()
    reminders = service.reminders_for(db, rows)
    for t in rows:
        done = service.is_done(t, reminders.get(t.reminder_id))
        state = "archivovaný" if t.archived_at else ("hotový" if done else "otevřený")
        sub = join_parts("Úkol", state, f"termín {format_date_cz(t.due_on)}" if t.due_on else "")
        yield "personal_task", t.id, t.title, sub, f"{t.note or ''} ukol todo", "tasks", HREF.format(id=t.id)


# ---------- Dnes ----------


def _item(t: PersonalTask, status: str, today) -> TodayItem:
    subtitle = join_parts("Úkol", service.PRIORITY_LABELS[t.priority] + " priorita" if t.priority != "normal" else "",
                          service.due_label(t.due_on, today) or "")
    return TodayItem(id=f"personal_task:{t.id}", type="personal_task", title=t.title, subtitle=subtitle,
                     area="tasks", date=t.due_on.isoformat() if t.due_on else None, status=status,
                     href=HREF.format(id=t.id), source_id=t.id, actions=["complete"])


def _visible(c):
    """Otevřené úkoly s termínem, které Dnes ukazuje (bez těch, co zastupuje jejich aktivní připomínka)."""
    return [t for t, r in service.due_open_tasks(c.db, c.today) if not service.reminder_active(r)]


def today_timeline(c) -> list[TodayItem]:
    return [_item(t, "due", c.today) for t in _visible(c) if t.due_on == c.today]


def today_overdue(c) -> list[TodayItem]:
    return [_item(t, "overdue", c.today) for t in _visible(c) if t.due_on < c.today]


def today_upcoming(c) -> list[TodayItem]:
    return [_item(t, "upcoming", c.today) for t in _visible(c) if t.due_on > c.today]


# ---------- Denní přehled (MRK-232) ----------


def briefing_items(req) -> list[BriefingItem]:
    out = []
    for t, r in service.due_open_tasks(req.db, req.today):
        if service.reminder_active(r):
            continue  # zastupuje ho připomínka (přehled ji má vlastní)
        days = (t.due_on - req.today).days
        section = "overdue" if days < 0 else ("today" if days == 0 else "soon")
        out.append(BriefingItem(section, f"personal_task:{t.id}", f"Úkol: {t.title}",
                                f"termín {service.due_label(t.due_on, req.today)}", t.due_on, HREF.format(id=t.id)))
    return out


# ---------- hlídání (MRK-170) ----------


def overdue_alerts(ctx) -> list[WatchAlert]:
    grace = max(1, min(30, int(ctx.params.get("grace_days", 1))))  # dní po termínu
    out = []
    for t, r in service.due_open_tasks(ctx.db, ctx.today, soon_days=-grace):
        days = (ctx.today - t.due_on).days
        out.append(WatchAlert(
            dedupe_key=f"task_overdue:{t.id}:{t.due_on.isoformat()}", area="tasks",
            title=f"Úkol po termínu: {t.title}",
            message=f"Termín byl {format_date_cz(t.due_on)} ({days} {'den' if days == 1 else 'dny' if days < 5 else 'dní'}"
                    " zpátky). Splň ho, posuň termín, nebo archivuj.",
            severity="important" if t.priority == "high" else "warning", notification_type="task_overdue",
            source_type="personal_task", source_id=t.id, action_url=HREF.format(id=t.id),
            expires_at=None,
        ))
    return out


OVERDUE_RULE = WatchRule(
    id="tasks.overdue", label="Úkoly po termínu",
    description="Osobní úkol je nesplněný i po termínu (po zvoleném počtu dní).",
    area="tasks", evaluate=overdue_alerts, severity="warning", interval_minutes=60, cooldown_hours=24,
    push=False, params={"grace_days": 1},
)



def unscheduled_alerts(ctx) -> list[WatchAlert]:
    """Otevřený úkol s termínem dnes až za `days_ahead` dní (výchozí 1 = zítra) bez aktivní připomínky = bez
    naplánovaného času. Přidání připomínky, splnění nebo posun termínu upozornění vyřeší."""
    days = max(0, min(14, int(ctx.params.get("days_ahead", 1))))
    out = []
    for t, r in service.due_open_tasks(ctx.db, ctx.today, soon_days=days):
        if t.due_on < ctx.today or service.reminder_active(r):
            continue  # po termínu hlídá tasks.overdue
        when = "dnes" if t.due_on == ctx.today else "zítra" if (t.due_on - ctx.today).days == 1 else format_date_cz(t.due_on)
        out.append(WatchAlert(
            dedupe_key=f"task_unscheduled:{t.id}:{t.due_on.isoformat()}", area="tasks",
            title=f"Úkol na {when} bez naplánovaného času: {t.title}",
            message=f"Termín {format_date_cz(t.due_on)}, ale žádná připomínka. Naplánuj si čas, nebo termín posuň.",
            severity="warning" if t.due_on == ctx.today else "info", notification_type="task_unscheduled",
            source_type="personal_task", source_id=t.id, action_url=HREF.format(id=t.id), expires_at=None,
        ))
    return out


UNSCHEDULED_RULE = WatchRule(
    id="tasks.due_unscheduled", label="Termín úkolu bez naplánovaného času",
    description="Osobní úkol má termín dnes nebo brzy, ale žádnou připomínku (naplánovaný čas).",
    area="tasks", evaluate=unscheduled_alerts, severity="info", interval_minutes=60, cooldown_hours=24,
    push=False, params={"days_ahead": 1},
)

# ---------- AI kontext (CURRENT STATE) ----------


def context_tasks(req) -> list[str]:
    items = service.open_tasks(req.db)
    if not items:
        return ["Osobní úkoly: žádné otevřené."]
    lines = [f"Osobní úkoly (otevřené {len(items)}):"]
    goals = service.goal_titles(req.db, [t for t, _ in items[:CONTEXT_LIMIT]])
    for t, r in items[:CONTEXT_LIMIT]:
        bits = [f"id {t.id}", short(t.title, 80)]
        if t.due_on:
            bits.append(f"termín {service.due_label(t.due_on, req.today)}")
        if t.priority != "normal":
            bits.append(f"priorita {service.PRIORITY_LABELS[t.priority]}")
        if t.estimate_minutes:
            bits.append(f"odhad {t.estimate_minutes} min")
        if t.goal_id and goals.get(t.goal_id):
            bits.append(f"cíl {short(goals[t.goal_id], 40)}")
        if service.reminder_active(r):
            bits.append("má připomínku")
        lines.append("- " + ", ".join(bits))
    if len(items) > CONTEXT_LIMIT:
        lines.append(f"- … a další {len(items) - CONTEXT_LIMIT}")
    return lines


def task_names(db):
    return [t.title for t, _ in service.open_tasks(db)[:50]]


def workload_items(req) -> list[WorkloadItem]:
    """MRK-264: otevřené úkoly s termínem v rozsahu mapy vytíženosti; odhad = `estimate_minutes` (zbývající práce)."""
    return [WorkloadItem(id=f"task:{t.id}", kind="task", title=t.title, date=t.due_on.isoformat(),
                         href=HREF.format(id=t.id), estimate_minutes=t.estimate_minutes)
            for t, _r in service.open_tasks(req.db) if t.due_on and req.start <= t.due_on < req.end]


INTEGRATIONS = ModuleIntegrations(
    workload=(WorkloadSource("tasks", 20, workload_items),),
    briefing=(BriefingSource("tasks", order=55, kinds=("personal_task",), build=briefing_items),),
    changes=(ChangeSource(
        "tasks", areas=frozenset({"tasks"}),
        from_event=event_changes({"task": HREF}, {"tasks.task.completed": "Úkol hotový",
                                                  "tasks.task.reopened": "Úkol znovu otevřen",
                                                  "tasks.task.archived": "Úkol archivován",
                                                  "tasks.task.restored": "Úkol obnoven"}),
        from_activity=activity_changes({"personal_task": HREF}, "/tasks"),
    ),),
    search=(SearchSource("tasks", 45, search_tasks),),
    today=(TodaySource("tasks", 30, timeline=today_timeline, overdue=today_overdue, upcoming=today_upcoming),),
    entity_refs=(EntityRef("personal_task", HREF),),
    context=(ContextSection("tasks", KEYWORDS, order=45, build=context_tasks, name_hints=task_names,
                            weak_keywords=("ukol",)),),
    watch_rules=(OVERDUE_RULE, UNSCHEDULED_RULE),
    routers=(router,),
)

"""Hlídací pravidlo Návyků `habits.missed_days`: návyk vynechaný N dní po sobě (Proactive Engine, bez AI).

Aktivní návyk, který byl posledních `missed_days` dní (výchozí 3, bez dneška) vynechaný – stejné odvození jako stránka
Návyky (`service.day_state`: den bez záznamu po začátku sledování = vynecháno; přeskočení se nepočítá). Dnešní
splnění nebo přeskočení upozornění vyřeší. Klíč nese začátek výpadku: dokud trvá, je to jedno upozornění.
"""
from __future__ import annotations

from datetime import timedelta

from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.habits import service
from modules.habits.models import HabitEntry
from text_utils import format_date_cz, plural_cz

DAYS_RANGE = (2, 14)
MAX_RUN = 60  # jak daleko zpět hledat začátek výpadku


def missed_alerts(ctx: WatchContext) -> list[WatchAlert]:
    days = int(min(DAYS_RANGE[1], max(DAYS_RANGE[0], ctx.params.get("missed_days", 3))))
    habits = service.active_habits(ctx.db)
    if not habits:
        return []
    first = ctx.today - timedelta(days=MAX_RUN)
    entries = {(e.habit_id, e.date): e for e in ctx.db.query(HabitEntry)
               .filter(HabitEntry.habit_id.in_([h.id for h in habits]), HabitEntry.date >= first,
                       HabitEntry.date <= ctx.today)}
    out = []
    for h in habits:
        if service.day_state(h, ctx.today, entries.get((h.id, ctx.today)), ctx.today) in ("done", "skipped"):
            continue
        run = 0
        d = ctx.today - timedelta(days=1)
        while d >= first and service.day_state(h, d, entries.get((h.id, d)), ctx.today) == "missed":
            run += 1
            d -= timedelta(days=1)
        if run < days:
            continue
        start = d + timedelta(days=1)
        out.append(WatchAlert(
            dedupe_key=f"habit_missed:{h.id}:{start.isoformat()}", area="habits",
            title=f"Návyk vynechaný {run} {plural_cz(run, 'den', 'dny', 'dní')} po sobě: {h.name}",
            message=f"Bez splnění od {format_date_cz(start)}. Stačí dnes malý krok – nebo návyk přeskoč či archivuj.",
            severity="warning", notification_type="habit_missed", source_type="habit", source_id=h.id,
            action_url=f"/habits?habit={h.id}", expires_at=None,
        ))
    return out


MISSED_RULE = WatchRule(
    id="habits.missed_days", label="Vynechaný návyk",
    description="Návyk je několik dní po sobě vynechaný (výchozí 3 dny).",
    area="habits", evaluate=missed_alerts, severity="warning", interval_minutes=60, cooldown_hours=24,
    push=False, params={"missed_days": 3},
)

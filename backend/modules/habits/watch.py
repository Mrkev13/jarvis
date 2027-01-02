"""Hlídací pravidlo Návyků `habits.missed_days`: návyk vynechaný N dní po sobě (Proactive Engine, bez AI).

Aktivní návyk, který byl posledních `missed_days` dní (výchozí 3, bez dneška) vynechaný – stejné odvození jako stránka
Návyky (`service.day_state`: den bez záznamu po začátku sledování = vynecháno; přeskočení se nepočítá). Dnešní
splnění nebo přeskočení upozornění vyřeší. Klíč nese skutečný začátek výpadku (bez limitu okna): dokud trvá, je to jedno upozornění – odložení i přečtení přežije.
"""
from __future__ import annotations

from datetime import timedelta

from sqlalchemy import func

from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.habits import service
from modules.habits.models import HabitEntry
from text_utils import format_date_cz, plural_cz

DAYS_RANGE = (2, 14)


def missed_alerts(ctx: WatchContext) -> list[WatchAlert]:
    days = int(min(DAYS_RANGE[1], max(DAYS_RANGE[0], ctx.params.get("missed_days", 3))))
    habits = service.active_habits(ctx.db)
    if not habits:
        return []
    ids = [h.id for h in habits]
    today_entries = {e.habit_id: e for e in ctx.db.query(HabitEntry)
                     .filter(HabitEntry.habit_id.in_(ids), HabitEntry.date == ctx.today)}
    # Poslední den před dneškem, kdy návyk vynechaný nebyl (splněno/přeskočeno) – bez omezení okna, aby začátek
    # výpadku (a tím klíč upozornění) zůstal stejný, ať trvá jakkoli dlouho.
    last_ok = dict(ctx.db.query(HabitEntry.habit_id, func.max(HabitEntry.date))
                   .filter(HabitEntry.habit_id.in_(ids), HabitEntry.state != "missed", HabitEntry.date < ctx.today)
                   .group_by(HabitEntry.habit_id).all())
    out = []
    for h in habits:
        if service.day_state(h, ctx.today, today_entries.get(h.id), ctx.today) in ("done", "skipped"):
            continue
        # Aktivní návyk: den od začátku sledování je vynechaný, pokud nemá záznam nebo má záznam „missed“.
        start = service.tracked_since(h)
        if h.id in last_ok:
            start = max(start, last_ok[h.id] + timedelta(days=1))
        run = (ctx.today - start).days
        if run < days:
            continue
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

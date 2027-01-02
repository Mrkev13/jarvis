"""Měsíční archiv „co se stalo" – deterministicky, bez AI (Markdown + stránka k tisku).

Měsíc = pražský kalendářní měsíc (`time_utils.local_month_bounds_utc`). Vše se počítá z existujících zdrojů pravdy,
nic se neukládá (žádná migrace) – archiv jde kdykoli vygenerovat znovu za libovolný uplynulý měsíc:

- doménové události (`domain_events`): splněné školní úkoly a uzavřené zkoušky, splněné cíle, návyky, úkoly;
  znovu otevřené během měsíce se nepočítají (čistý stav na konci měsíce);
- Aktivita (`activity_log`, jen smysluplné záznamy – `briefing_snapshot.meaningful_activity`): názvy položek
  („Úkol splněn: …") a počty změn podle oblastí;
- práce: odpracované hodiny, dny a projekty (`work_sessions`);
- Finance **jen jako čísla** (příjmy, výdaje, bilance v CZK – stejný výpočet jako Řídicí centrum) a jen když je modul
  zapnutý. Finanční Aktivita a finanční cíle se mezi položky nedostanou (MRK-60). Nic z archivu nejde do LLM.

Sekce vypnutých modulů se vynechají (stejná brána jako ostatní agregátory).
"""
from __future__ import annotations

import html
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime, timezone

from sqlalchemy.orm import Session

from briefing_snapshot import meaningful_activity
from finance_ai_policy import finance_goal_ids, is_finance_activity
from models import ActivityLog, DomainEvent, WorkSession
from module_registry import MODULES, ModuleAccess
from time_utils import local_month_bounds_utc, to_local, today_local

MONTHS_CZ = ("leden", "únor", "březen", "duben", "květen", "červen", "červenec", "srpen", "září", "říjen",
             "listopad", "prosinec")
MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")
ITEM_CAP = 30
OUTCOMES = {"passed": "složeno", "failed": "nesloženo"}
MODULE_IDS = frozenset(m.id for m in MODULES)
AREA_LABELS = {"school": "Škola", "work": "Práce", "goals": "Cíle", "habits": "Návyky", "tasks": "Úkoly",
               "reminders": "Připomínky", "fitness": "Fitness", "calendar": "Kalendář", "life_admin": "Životní agenda",
               "flashcards": "Kartičky", "quizzes": "Testy", "memory": "Paměť", "wot": "World of Tanks",
               "wow": "World of Warcraft", "computer": "Počítač", "mff": "MFF"}


class ArchiveError(Exception):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.message = message
        self.status = status


@dataclass
class Section:
    key: str
    title: str
    numbers: list[tuple[str, str]] = field(default_factory=list)
    items: list[str] = field(default_factory=list)
    note: str = ""

    def as_dict(self) -> dict:
        return {"key": self.key, "title": self.title, "numbers": [{"label": a, "value": b} for a, b in self.numbers],
                "items": self.items, "note": self.note}


# ---------- měsíc ----------


def parse_month(raw: str | None, today: date) -> date:
    """„RRRR-MM" → první den měsíce. Bez hodnoty = minulý měsíc (archiv uzavřeného měsíce). Budoucnost = 422."""
    if not raw:
        first = today.replace(day=1)
        return (first.replace(year=first.year - 1, month=12) if first.month == 1 else first.replace(month=first.month - 1))
    m = MONTH_RE.match(raw.strip())
    if not m:
        raise ArchiveError("Měsíc musí být ve tvaru RRRR-MM.")
    first = date(int(m.group(1)), int(m.group(2)), 1)
    if first > today.replace(day=1):
        raise ArchiveError("Archiv budoucího měsíce neexistuje.")
    return first


def month_label(first: date) -> str:
    return f"{MONTHS_CZ[first.month - 1]} {first.year}"


def _fmt_num(value: float, unit: str = "") -> str:
    text = f"{value:,.1f}".replace(",", " ").replace(".", ",")
    text = text[:-2] if text.endswith(",0") else text
    return f"{text} {unit}".strip()


def _day_label(ts: datetime) -> str:
    d = to_local(ts)
    return f"{d.day}. {d.month}."


# ---------- zdroje ----------


def _events(db: Session, lo: datetime, hi: datetime) -> list[DomainEvent]:
    lo_a, hi_a = lo.replace(tzinfo=timezone.utc), hi.replace(tzinfo=timezone.utc)
    return (db.query(DomainEvent).filter(DomainEvent.occurred_at >= lo_a, DomainEvent.occurred_at < hi_a)
            .order_by(DomainEvent.id).all())


def net_ids(events: list[DomainEvent], done_type: str, undo_type: str) -> list[str]:
    """Agregáty, které jsou na konci měsíce splněné: poslední událost je `done_type` (pořadí zápisu)."""
    last: dict[str, str] = {}
    for e in events:
        if e.event_type in (done_type, undo_type) and e.aggregate_id:
            last[e.aggregate_id] = e.event_type
    return [k for k, v in last.items() if v == done_type]


HABIT_EVENTS = ("habits.entry.done", "habits.entry.skipped")


def _habit_events(db: Session, lo: datetime) -> list[DomainEvent]:
    # zápis dne z měsíce může přijít i později (zpětné doplnění) → bez horní meze, den rozhodne payload.date
    return (db.query(DomainEvent).filter(DomainEvent.event_type.in_(HABIT_EVENTS),
                                         DomainEvent.occurred_at >= lo.replace(tzinfo=timezone.utc))
            .order_by(DomainEvent.id).all())


def habit_day_states(events: list[DomainEvent], first: date) -> Counter:
    """Konečný stav každého záznamu návyku (jeden záznam = návyk + den) za dny měsíce – přepnutí tam a zpět
    se nepočítá vícekrát, den se bere z `payload.date`, ne z času zápisu."""
    last: dict[str, tuple[str, str]] = {}
    for e in events:
        if e.event_type in HABIT_EVENTS and e.aggregate_id:
            last[e.aggregate_id] = (e.event_type.rsplit(".", 1)[-1], str((e.payload or {}).get("date") or ""))
    start, end = first.isoformat(), next_month(first).isoformat()
    return Counter(state for state, day in last.values() if start <= day < end)


def _complete_items(logs: list[ActivityLog], area: str, still_done: tuple[str, set[int]] | None = None) -> list[str]:
    """Názvy splněných položek z Aktivity (projekce faktu). `still_done` = (typ záznamu, ids splněné na konci
    měsíce): záznam toho typu, který byl mezitím znovu otevřen, se vynechá."""
    out, seen = [], set()
    for lg in logs:
        if lg.area != area or lg.action_type != "complete":
            continue
        if still_done and lg.entity_type == still_done[0] and lg.entity_id not in still_done[1]:
            continue
        key = (lg.entity_type, lg.entity_id) if lg.entity_id is not None else (lg.entity_type, lg.summary)
        if key in seen:
            continue
        seen.add(key)
        out.append(f"{_day_label(lg.timestamp)} {lg.summary}")
    return out[:ITEM_CAP]


def next_month(first: date) -> date:
    return first.replace(year=first.year + 1, month=1) if first.month == 12 else first.replace(month=first.month + 1)


def _int_ids(ids: list[str]) -> set[int]:
    return {int(i) for i in ids if i.isdigit()}


def _finance_numbers(db: Session, first: date) -> list[tuple[str, str]]:
    # stejný výpočet jako Řídicí centrum (CZK, bez převodů a zrušených řádků); líný import – modul Finance
    from modules.finance import overview as finance_overview

    t = finance_overview.month_totals(db, first)
    income, expenses = t["income_minor"] / 100, t["expenses_minor"] / 100
    return [("Příjmy", _fmt_num(income, "Kč")), ("Výdaje", _fmt_num(expenses, "Kč")),
            ("Bilance", ("+" if income >= expenses else "−") + _fmt_num(abs(income - expenses), "Kč"))]


# ---------- sestavení ----------


def build_archive(db: Session, first: date, *, access: ModuleAccess, now: datetime) -> dict:
    lo, hi = local_month_bounds_utc(first)
    partial = hi > now
    events = _events(db, lo, hi)
    fin_goals = finance_goal_ids(db)
    logs = [lg for lg in meaningful_activity(
        db.query(ActivityLog).filter(ActivityLog.timestamp >= lo, ActivityLog.timestamp < hi)
        .order_by(ActivityLog.timestamp, ActivityLog.id).all())
        if not is_finance_activity(lg.area, lg.entity_type, lg.entity_id, fin_goals)]
    on = access.is_available
    sections: list[Section] = []

    if on("school"):
        done = net_ids(events, "school.assignment.completed", "school.assignment.reopened")
        closed = {e.aggregate_id: e for e in events if e.event_type == "school.exam.closed"}
        reopened = {e.aggregate_id for e in events if e.event_type == "school.exam.reopened"
                    and e.id > closed.get(e.aggregate_id, e).id}
        outcomes = Counter(OUTCOMES.get((e.payload or {}).get("outcome") or "", "bez výsledku")
                           for k, e in closed.items() if k not in reopened)
        s = Section("school", "Škola", [("Splněné úkoly", str(len(done)))])
        if outcomes:
            s.numbers.append(("Uzavřené zkoušky", ", ".join(f"{k} {v}×" for k, v in sorted(outcomes.items()))))
        s.items = _complete_items(logs, "school", ("Assignment", _int_ids(done)))
        sections.append(s)

    if on("work"):
        rows = db.query(WorkSession).filter(WorkSession.date >= first, WorkSession.date < next_month(first)).all()
        hours = sum(r.hours or 0 for r in rows)
        s = Section("work", "Práce", [("Odpracováno", _fmt_num(hours, "h")),
                                      ("Dny s prací", str(len({r.date for r in rows})))])
        projects = Counter()
        for r in rows:
            projects[(r.project or "").strip() or "bez projektu"] += r.hours or 0
        s.items = [f"{name}: {_fmt_num(h, 'h')}" for name, h in projects.most_common(8)]
        sections.append(s)

    if on("goals"):
        done = [i for i in net_ids(events, "goals.goal.completed", "-") if not (i.isdigit() and int(i) in fin_goals)]
        s = Section("goals", "Cíle", [("Splněné cíle", str(len(done)))])
        s.items = _complete_items(logs, "goals")
        sections.append(s)

    if on("habits"):
        states = habit_day_states(_habit_events(db, lo), first)
        sections.append(Section("habits", "Návyky", [("Splněno", str(states["done"])),
                                                     ("Přeskočeno", str(states["skipped"]))]))

    if on("tasks"):
        done = net_ids(events, "tasks.task.completed", "tasks.task.reopened")
        s = Section("tasks", "Úkoly", [("Dokončené úkoly", str(len(done)))])
        s.items = _complete_items(logs, "tasks", ("personal_task", _int_ids(done)))
        sections.append(s)

    by_area = Counter(lg.area for lg in logs if lg.area and _area_on(access, lg.area))
    other = Section("activity", "Aktivita celkem", [("Záznamů", str(sum(by_area.values())))])
    other.items = [f"{AREA_LABELS.get(a, a)}: {n}" for a, n in by_area.most_common() if _area_on(access, a)]
    sections.append(other)

    if on("finance"):
        sections.append(Section("finance", "Finance (jen čísla)", _finance_numbers(db, first),
                                note="Součty v CZK bez převodů. Finance nejdou do AI ani do položek Aktivity."))

    return {"month": f"{first.year:04d}-{first.month:02d}", "label": month_label(first), "partial": partial,
            "generated_at": now.replace(microsecond=0).isoformat() + "Z",
            "sections": [s.as_dict() for s in sections]}


def _area_on(access: ModuleAccess, area: str) -> bool:
    """Oblast Aktivity patří modulu se stejným id → jen zapnutý; jádro (reminders, memory…) vždy."""
    if area == "finance":
        return False
    return area not in MODULE_IDS or access.is_available(area)


# ---------- výstupy ----------


def to_markdown(archive: dict) -> str:
    lines = [f"# Měsíční archiv – {archive['label']}", ""]
    if archive["partial"]:
        lines += ["_Měsíc ještě neskončil – stav k okamžiku vygenerování._", ""]
    for s in archive["sections"]:
        lines.append(f"## {s['title']}")
        lines.append("")
        lines += [f"- **{n['label']}:** {n['value']}" for n in s["numbers"]]
        if s["items"]:
            lines.append("")
            lines += [f"- {_md(i)}" for i in s["items"]]
        if s["note"]:
            lines += ["", f"_{s['note']}_"]
        lines.append("")
    lines.append(f"_Vygenerováno {archive['generated_at']} (UTC) ze Standa Hubu, bez AI._")
    return "\n".join(lines) + "\n"


def _md(text: str) -> str:
    # položky jsou uživatelský text: bez HTML a bez Markdown syntaxe, která by rozbila seznam
    return re.sub(r"([\\`*_\[\]<>#|])", r"\\\1", " ".join(str(text).split()))


PRINT_CSS = """
body{font:11pt/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;color:#111;margin:2rem auto;max-width:44rem;padding:0 1rem}
h1{font-size:1.6rem;margin:0 0 .25rem}h2{font-size:1.1rem;margin:1.6rem 0 .4rem;border-bottom:1px solid #ccc;padding-bottom:.2rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.15rem 1rem;margin:.3rem 0}dt{color:#555}dd{margin:0;font-weight:600}
ul{margin:.4rem 0 0 1.1rem;padding:0}li{margin:.1rem 0}.note,.meta{color:#666;font-size:.9em}
section{break-inside:avoid}@page{size:A4;margin:16mm}@media print{body{margin:0;max-width:none}}
"""


def to_html(archive: dict) -> str:
    e = html.escape
    parts = ["<!DOCTYPE html>", '<html lang="cs"><head><meta charset="utf-8">',
             f"<title>Měsíční archiv – {e(archive['label'])}</title>", f"<style>{PRINT_CSS}</style></head><body>",
             f"<h1>Měsíční archiv – {e(archive['label'])}</h1>"]
    if archive["partial"]:
        parts.append('<p class="meta">Měsíc ještě neskončil – stav k okamžiku vygenerování.</p>')
    for s in archive["sections"]:
        parts.append(f"<section><h2>{e(s['title'])}</h2><dl>")
        parts += [f"<dt>{e(n['label'])}</dt><dd>{e(n['value'])}</dd>" for n in s["numbers"]]
        parts.append("</dl>")
        if s["items"]:
            parts.append("<ul>" + "".join(f"<li>{e(i)}</li>" for i in s["items"]) + "</ul>")
        if s["note"]:
            parts.append(f'<p class="note">{e(s["note"])}</p>')
        parts.append("</section>")
    parts.append(f'<p class="meta">Vygenerováno {e(archive["generated_at"])} (UTC) ze Standa Hubu, bez AI.</p>')
    parts.append("</body></html>")
    return "\n".join(parts)


def default_month(now: datetime) -> date:
    return parse_month(None, today_local(now))

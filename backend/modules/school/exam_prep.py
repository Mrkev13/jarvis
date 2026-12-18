"""MRK-172: Study Planner – příprava na zkoušky.

Ke zkoušce si uživatel nastaví, kolik hodin učení potřebuje (a nejvýš kolik denně, délku bloku, témata). Kód –
ne AI – navrhne bloky do dne zkoušky: vynechá dny s jinou otevřenou zkouškou a respektuje denní maximum. Návrh se
uloží až po potvrzení (`apply` se stale checkem přes `proposal_key`): každý blok = připomínka (Připomínky, Dnes, push)
+ řádek `ExamPrepBlock`. Splnění bloku (zde, nebo hotová připomínka) se počítá do stavu „3/6 bloků, v plánu“ /
„pozadu o 2 bloky“; zaostávání hlídá pravidlo `school.exam_prep_behind` (Proactive Engine).

Přeplánování (nové nastavení → nový návrh → potvrzení) nahradí všechny nesplněné bloky (a zruší jejich aktivní
připomínky); splněné zůstávají, jejich hodiny se odečtou a zabírají denní maximum svého dne. Když je požadavek
už odučený, potvrzení jen odebere nesplněný zbytek plánu. Časy: dny v Europe/Prague, v DB naive UTC.
"""
from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import database
import reminder_service
from activity_service import log_activity
from domain_events import ActivityProjection, append_domain_event
from models import Exam, Reminder
from module_contracts import WatchAlert, WatchContext, WatchRule
from modules.school.models import ExamPrep, ExamPrepBlock, StudyCourse, StudyMaterial
from statuses import is_exam_open
from text_utils import days_left_cz, format_date_cz, format_num_cz, plural_cz
from time_utils import now_local, utc_now

MAX_HOURS = 200
MAX_PER_DAY = 12
MAX_TOPICS = 30
TOPIC_MAX = 200
MAX_BLOCKS = 200  # strop návrhu (200 h po 1 h) – víc připomínek naráz nevytváříme
MATERIALS_MAX = 8
DEFAULT_TIME = "17:00"
EPS = 1e-9


class PrepError(ValueError):
    def __init__(self, message: str, status: int = 400, code: str = "invalid"):
        super().__init__(message)
        self.status = status
        self.code = code


# ---------- čistá logika ----------

@dataclass(frozen=True)
class PlannedBlock:
    day: date
    hours: float
    topic: str | None


@dataclass(frozen=True)
class Plan:
    blocks: tuple[PlannedBlock, ...]
    shortfall_hours: float  # kolik hodin se do dnů před zkouškou nevejde (0 = vše v plánu)
    free_days: int  # kolik dnů bylo k dispozici


def _round(h: float) -> float:
    return round(h + EPS, 2)


def _topic(topics: list[str], i: int, n: int) -> str | None:
    """Témata po sobě přes bloky: víc bloků než témat = téma na víc bloků, víc témat = víc témat v bloku."""
    if not topics:
        return None
    t = len(topics)
    lo = i * t // n
    hi = max(lo + 1, (i + 1) * t // n)
    text = ", ".join(topics[lo:hi])
    return text if len(text) <= TOPIC_MAX else text[:TOPIC_MAX - 1].rstrip() + "…"


def plan_blocks(*, first_day: date, exam_date: date, hours: float, max_per_day: float, block_hours: float,
                busy_days=frozenset(), topics=(), used_hours=None) -> Plan:
    """Rozloží `hours` hodin do bloků po `block_hours` v dnech `first_day` … den před zkouškou, mimo `busy_days`.
    Nejvýš `max_per_day` hodin denně včetně `used_hours` ({den: hodiny} už splněných bloků, které zůstávají);
    bloky jsou rozprostřené rovnoměrně (ne natlačené na konec)."""
    used_hours = used_hours or {}
    days = []
    d = first_day
    while d < exam_date:
        if d not in busy_days:
            days.append(d)
        d += timedelta(days=1)
    hours = max(0.0, hours)
    if hours <= EPS:
        return Plan((), 0.0, len(days))
    n = min(MAX_BLOCKS, math.ceil(hours / block_hours - EPS))
    sizes = [block_hours] * n
    sizes[-1] = _round(hours - block_hours * (n - 1)) if n * block_hours > hours + EPS else block_hours
    full = max(1, math.floor(max_per_day / block_hours + EPS))
    # kolik bloků se do dne ještě vejde: zbylá kapacita po splněných blocích (bez částečného bloku navíc)
    caps = [full if used_hours.get(day, 0) <= EPS
            else max(0, math.floor((max_per_day - used_hours[day]) / block_hours + EPS)) for day in days]
    fit = min(n, sum(caps))
    counts = _spread(caps, fit)
    ordered = [day for day, c in zip(days, counts) for _ in range(c)]
    placed = list(zip(ordered, sizes))  # prvních `fit` bloků (kratší poslední jen když se vešly všechny)
    short = sizes[-1] if sizes[-1] < block_hours - EPS else None
    if fit < n and short is not None:
        # kratší poslední blok se vejde i do zbytku dne, kam se celý blok nevejde (Codex #179: 0,5 h volna
        # po 1,5 h splněných při max 2 h) – na nejpozdější takový den
        left = [max_per_day - used_hours.get(day, 0) - c * block_hours for day, c in zip(days, counts)]
        room = [i for i, x in enumerate(left) if x >= short - EPS]
        if room:
            placed = sorted(placed + [(days[room[-1]], short)], key=lambda p: p[0])
    shortfall = _round(hours - sum(size for _, size in placed))
    topics = [t for t in topics if t]
    blocks = tuple(PlannedBlock(day, _round(size), _topic(topics, i, len(placed)))
                   for i, (day, size) in enumerate(placed))
    return Plan(blocks, shortfall, len(days))


def _spread(caps: list[int], fit: int) -> list[int]:
    """Kolik z `fit` bloků připadne na který den. Nejnižší „hladina“ L, do které se bloky vejdou; pod ní má každý
    den min(kapacita, L-1) bloků, zbytek rovnoměrně přes dny, které unesou L-tý blok
    (při stejných kapacitách = q/den + r rozprostřených)."""
    if not fit:
        return [0] * len(caps)
    level = 1
    while sum(min(c, level) for c in caps) < fit:
        level += 1
    counts = [min(c, level - 1) for c in caps]
    eligible = [i for i, c in enumerate(caps) if c >= level]
    r = fit - sum(counts)
    for k in range(r):
        counts[eligible[((2 * k + 1) * len(eligible)) // (2 * r)]] += 1
    return counts


def blocks_cz(n: int) -> str:
    return f"{n} {plural_cz(n, 'blok', 'bloky', 'bloků')}"


def prep_status(blocks, today: date) -> dict:
    """`blocks` = [(den, hodiny, splněno)]. Pozadu = bloky z dřívějších dnů, které nejsou splněné (dnešní ne)."""
    total = len(blocks)
    done = sum(1 for _, _, ok in blocks if ok)
    due = sum(1 for day, _, _ in blocks if day < today)
    behind = max(0, sum(1 for day, _, ok in blocks if day < today and not ok))
    done_hours = _round(sum(h for _, h, ok in blocks if ok))
    if not total:
        state, label = "none", "Bez plánu"
    elif done == total:
        state, label = "done", f"{done}/{total} bloků, hotovo"
    elif behind:
        state, label = "behind", f"{done}/{total} bloků, pozadu o {blocks_cz(behind)}"
    else:
        state, label = "on_track", f"{done}/{total} bloků, v plánu"
    return {"state": state, "label": label, "total": total, "done": done, "due": due, "behind": behind,
            "done_hours": done_hours}


# ---------- validace ----------

def _number(value, field: str, lo: float, hi: float) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise PrepError(f"{field}: zadej číslo.") from None
    if not math.isfinite(v) or v <= lo or v > hi:
        raise PrepError(f"{field}: víc než {format_num_cz(lo)} a nejvýš {format_num_cz(hi)}.")
    return _round(v)


def clean_settings(data: dict) -> dict:
    hours = _number(data.get("hours_needed"), "Hodiny přípravy", 0, MAX_HOURS)
    per_day = _number(data.get("max_hours_per_day", 2), "Nejvýš hodin denně", 0, MAX_PER_DAY)
    block = _number(data.get("block_hours", 1), "Délka bloku", 0, MAX_PER_DAY)
    if block < 0.25:
        raise PrepError("Délka bloku: aspoň 0,25 h.")
    if block > per_day + EPS:
        raise PrepError("Blok nemůže být delší než maximum hodin denně.")
    raw = data.get("topics") or []
    if isinstance(raw, str):
        raw = raw.splitlines()
    topics = [" ".join(str(t).split())[:TOPIC_MAX] for t in raw]
    topics = [t for t in topics if t]
    if len(topics) > MAX_TOPICS:
        raise PrepError(f"Nejvýš {MAX_TOPICS} témat.")
    when = reminder_service.parse_local_time(data.get("reminder_time") or DEFAULT_TIME)
    return {"hours_needed": hours, "max_hours_per_day": per_day, "block_hours": block, "topics": topics,
            "reminder_time": when}


# ---------- data ----------

def _exam(db, exam_id: int) -> Exam:
    e = db.query(Exam).filter(Exam.id == exam_id).first()
    if e is None:
        raise PrepError("Zkouška neexistuje.", status=404, code="not_found")
    return e


def _prep(db, exam_id: int) -> ExamPrep | None:
    return db.query(ExamPrep).filter(ExamPrep.exam_id == exam_id).first()


def _blocks(db, prep: ExamPrep | None) -> list[ExamPrepBlock]:
    if prep is None:
        return []
    return (db.query(ExamPrepBlock).filter(ExamPrepBlock.prep_id == prep.id)
            .order_by(ExamPrepBlock.day, ExamPrepBlock.id).all())


def _reminders(db, blocks) -> dict[int, Reminder]:
    ids = [b.reminder_id for b in blocks if b.reminder_id]
    return {r.id: r for r in db.query(Reminder).filter(Reminder.id.in_(ids)).all()} if ids else {}


def _is_done(b: ExamPrepBlock, reminders: dict) -> bool:
    """Splněno tady, nebo hotová připomínka bloku (odškrtnutí v Připomínkách / Dnes)."""
    r = reminders.get(b.reminder_id) if b.reminder_id else None
    return b.done_at is not None or (r is not None and r.status == reminder_service.STATUS_DONE)


def _topics(prep: ExamPrep | None) -> list[str]:
    return [t for t in (prep.topics or "").splitlines() if t.strip()] if prep else []


def _first_day(reminder_time: str, now: datetime) -> date:
    """Dnešek, jestli čas připomínky ještě nenastal, jinak zítřek (připomínka nesmí být v minulosti)."""
    local = now_local(now)
    h, m = map(int, reminder_time.split(":"))
    return local.date() if (local.hour, local.minute) < (h, m) else local.date() + timedelta(days=1)


def _busy_days(db, exam: Exam) -> frozenset:
    """Dny s jinou otevřenou zkouškou – v ten den se na tuhle neučí."""
    rows = db.query(Exam).filter(Exam.id != exam.id, Exam.exam_date.isnot(None), Exam.exam_date < exam.exam_date).all()
    return frozenset(e.exam_date for e in rows if is_exam_open(e.status))


def _remaining(prep: ExamPrep, blocks, reminders) -> float:
    """Hodiny, které zbývá naplánovat (požadavek minus splněné bloky); 0 = příprava je odučená."""
    return max(0.0, _round(prep.hours_needed - sum(b.hours for b in blocks if _is_done(b, reminders))))


def _proposal(db, exam: Exam, prep: ExamPrep, blocks, reminders, now: datetime) -> tuple[Plan, int]:
    """Návrh pro zbývající hodiny (bez splněných bloků) a kolik nesplněných bloků by nahradil.
    Splněné bloky zůstávají, takže jejich hodiny zabírají denní maximum svého dne."""
    used: dict[date, float] = {}
    for b in blocks:
        if _is_done(b, reminders):
            used[b.day] = used.get(b.day, 0.0) + b.hours
    replaced = sum(1 for b in blocks if not _is_done(b, reminders))
    plan = plan_blocks(first_day=_first_day(prep.reminder_time, now), exam_date=exam.exam_date,
                       hours=_remaining(prep, blocks, reminders), max_per_day=prep.max_hours_per_day,
                       block_hours=prep.block_hours, busy_days=_busy_days(db, exam), topics=_topics(prep),
                       used_hours=used)
    return plan, replaced


def _proposal_key(prep: ExamPrep, plan: Plan, replaced: int) -> str:
    raw = json.dumps({"updated": prep.updated_at.isoformat(), "replaced": replaced,
                      "blocks": [[b.day.isoformat(), b.hours, b.topic] for b in plan.blocks]}, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()[:24]


def _materials(db, exam: Exam) -> list[dict]:
    rows = (db.query(StudyMaterial).join(StudyCourse, StudyCourse.id == StudyMaterial.course_id)
            .filter(StudyCourse.subject_id == exam.subject_id, StudyMaterial.source_missing_at.is_(None))
            .order_by(StudyMaterial.title, StudyMaterial.id).limit(MATERIALS_MAX).all())
    return [{"id": m.id, "title": m.title, "type": m.material_type, "href": f"/school/materials?material={m.id}"}
            for m in rows]


def _block_dict(b: ExamPrepBlock, reminders: dict) -> dict:
    return {"id": b.id, "day": b.day.isoformat(), "day_label": format_date_cz(b.day), "hours": b.hours,
            "topic": b.topic, "done": _is_done(b, reminders), "reminder_id": b.reminder_id}


def view(db, exam_id: int, now: datetime | None = None) -> dict:
    """Stav přípravy pro UI: nastavení, potvrzené bloky, stav, návrh (s `proposal_key` pro potvrzení), materiály."""
    now = now or utc_now()
    exam = _exam(db, exam_id)
    prep = _prep(db, exam_id)
    blocks = _blocks(db, prep)
    reminders = _reminders(db, blocks)
    today = now_local(now).date()
    status = prep_status([(b.day, b.hours, _is_done(b, reminders)) for b in blocks], today)
    proposal = None
    if prep is not None and exam.exam_date is not None and is_exam_open(exam.status):
        plan, replaced = _proposal(db, exam, prep, blocks, reminders, now)
        proposal = {
            "key": _proposal_key(prep, plan, replaced),
            "blocks": [{"day": b.day.isoformat(), "day_label": format_date_cz(b.day), "hours": b.hours,
                        "topic": b.topic} for b in plan.blocks],
            "hours": _round(sum(b.hours for b in plan.blocks)),
            "shortfall_hours": plan.shortfall_hours,
            "free_days": plan.free_days,
            "replaces": replaced,
            "remaining_hours": _remaining(prep, blocks, reminders),
        }
    return {
        "exam": {"id": exam.id, "title": exam.title, "exam_date": exam.exam_date.isoformat() if exam.exam_date else None,
                 "open": is_exam_open(exam.status), "subject_id": exam.subject_id},
        "settings": None if prep is None else {
            "hours_needed": prep.hours_needed, "max_hours_per_day": prep.max_hours_per_day,
            "block_hours": prep.block_hours, "topics": _topics(prep), "reminder_time": prep.reminder_time},
        "blocks": [_block_dict(b, reminders) for b in blocks],
        "status": status,
        "proposal": proposal,
        "materials": _materials(db, exam),
    }


def summaries(db, now: datetime | None = None) -> dict:
    """Stav přípravy všech zkoušek s plánem (pro seznam zkoušek): {exam_id: status}."""
    now = now or utc_now()
    today = now_local(now).date()
    out = {}
    for prep in db.query(ExamPrep).all():
        blocks = _blocks(db, prep)
        reminders = _reminders(db, blocks)
        out[str(prep.exam_id)] = prep_status([(b.day, b.hours, _is_done(b, reminders)) for b in blocks], today)
    return out


# ---------- zápisy (každý s Aktivitou ve stejné transakci) ----------

def save_settings(db, exam_id: int, data: dict, *, now: datetime | None = None) -> ExamPrep:
    exam = _exam(db, exam_id)
    if not is_exam_open(exam.status):
        raise PrepError("Zkouška už je uzavřená.", status=409, code="closed")
    if exam.exam_date is None:
        raise PrepError("Zkouška nemá datum – nejdřív ho doplň.", code="no_date")
    clean = clean_settings(data)
    now = now or utc_now()
    prep = _prep(db, exam_id)
    created = prep is None
    old = None if created else {"hours_needed": prep.hours_needed, "max_hours_per_day": prep.max_hours_per_day,
                                "block_hours": prep.block_hours, "topics": prep.topics,
                                "reminder_time": prep.reminder_time}
    if created:
        prep = ExamPrep(exam_id=exam_id, created_at=now)
        db.add(prep)
    prep.hours_needed, prep.max_hours_per_day = clean["hours_needed"], clean["max_hours_per_day"]
    prep.block_hours, prep.reminder_time = clean["block_hours"], clean["reminder_time"]
    prep.topics = "\n".join(clean["topics"]) or None
    prep.updated_at = now
    db.flush()
    new = {"hours_needed": prep.hours_needed, "max_hours_per_day": prep.max_hours_per_day,
           "block_hours": prep.block_hours, "topics": prep.topics, "reminder_time": prep.reminder_time}
    delta = {k: {"old": None if old is None else old[k], "new": v} for k, v in new.items()
             if old is None or old[k] != v}
    log_activity(db, "school", "create" if created else "update",
                 f"Příprava na zkoušku: {exam.title} ({format_num_cz(prep.hours_needed)} h)"[:480],
                 entity_type="ExamPrep", entity_id=prep.id, delta=delta)
    return prep


def _cancel_reminder(db, b: ExamPrepBlock, reminders: dict, user_context: str) -> None:
    r = reminders.get(b.reminder_id) if b.reminder_id else None
    if r is not None and r.status in reminder_service.ACTIVE_STATUSES:
        reminder_service.cancel(db, r, user_context=user_context)


def apply(db, exam_id: int, key: str, *, now: datetime | None = None, user_context: str = "manual") -> list[ExamPrepBlock]:
    """Potvrzení návrhu: nesplněné bloky (a jejich připomínky) nahradí bloky návrhu, každý s připomínkou.
    `key` musí odpovídat aktuálnímu návrhu – jinak se mezitím něco změnilo (409, načti znovu)."""
    now = now or utc_now()
    exam = _exam(db, exam_id)
    prep = _prep(db, exam_id)
    if prep is None:
        raise PrepError("Nejdřív nastav přípravu.", status=409, code="no_prep")
    if not is_exam_open(exam.status) or exam.exam_date is None:
        raise PrepError("Zkouška je uzavřená nebo nemá datum.", status=409, code="closed")
    blocks = _blocks(db, prep)
    reminders = _reminders(db, blocks)
    plan, replaced = _proposal(db, exam, prep, blocks, reminders, now)
    if key != _proposal_key(prep, plan, replaced):
        raise PrepError("Návrh se mezitím změnil – načti ho znovu.", status=409, code="stale")
    if not plan.blocks:
        # odučeno (zbývá 0 h) a v plánu visí nesplněné bloky → potvrzení je jen odebere; jinak není co uložit
        if _remaining(prep, blocks, reminders) > EPS or not replaced:
            raise PrepError("Do zkoušky už nezbývá den na učení." if plan.shortfall_hours > EPS
                            else "Není co plánovat – hodiny přípravy jsou splněné.", status=409, code="empty")
    for b in blocks:
        if not _is_done(b, reminders):
            _cancel_reminder(db, b, reminders, user_context)
            db.delete(b)
    created = []
    for i, p in enumerate(plan.blocks, start=1):
        title = f"Učení: {exam.title}" + (f" – {p.topic}" if p.topic else "")
        note = f"Blok {i}/{len(plan.blocks)} přípravy ({format_num_cz(p.hours)} h). Zkouška {format_date_cz(exam.exam_date)}."
        spec = reminder_service.build_spec(title[:reminder_service.MAX_TITLE], due_local=f"{p.day.isoformat()} {prep.reminder_time}",
                                           note=note, now=now)
        r = reminder_service.create_from_spec(db, spec, user_context=user_context)
        block = ExamPrepBlock(prep_id=prep.id, day=p.day, hours=p.hours, topic=p.topic, reminder_id=r.id, created_at=now)
        db.add(block)
        created.append(block)
    db.flush()
    summary = (f"{blocks_cz(len(created))} do {format_date_cz(exam.exam_date)}" if created
               else f"odučeno, odebráno {blocks_cz(replaced)} zbývajícího plánu")
    log_activity(db, "school", "update", f"Plán přípravy: {exam.title} – {summary}"[:480],
                 entity_type="ExamPrep", entity_id=prep.id, user_context=user_context,
                 delta={"blocks": {"old": replaced, "new": len(created)}})
    return created


def _block(db, block_id: int) -> tuple[ExamPrepBlock, ExamPrep, Exam]:
    b = db.query(ExamPrepBlock).filter(ExamPrepBlock.id == block_id).first()
    if b is None:
        raise PrepError("Blok neexistuje.", status=404, code="not_found")
    prep = db.query(ExamPrep).filter(ExamPrep.id == b.prep_id).one()
    return b, prep, _exam(db, prep.exam_id)


def complete_block(db, block_id: int, *, now: datetime | None = None, user_context: str = "manual") -> ExamPrepBlock:
    b, prep, exam = _block(db, block_id)
    reminders = _reminders(db, [b])
    if _is_done(b, reminders):
        raise PrepError("Blok už je splněný.", status=409, code="already_done")
    b.done_at = now or utc_now()
    r = reminders.get(b.reminder_id) if b.reminder_id else None
    if r is not None and r.status in reminder_service.ACTIVE_STATUSES:
        reminder_service.complete(db, r, user_context=user_context)
    append_domain_event(
        db, event_type="school.prep_block.completed", aggregate_type="prep_block", aggregate_id=b.id,
        payload={"block_id": b.id, "exam_id": exam.id, "day": b.day.isoformat(), "hours": b.hours,
                 "completed_at": b.done_at.isoformat()},
        activity=ActivityProjection("school", "complete",
                                    f"Blok učení splněn: {exam.title} ({format_date_cz(b.day)})"[:480],
                                    entity_type="ExamPrepBlock", entity_id=b.id, user_context=user_context,
                                    delta={"done_at": {"old": None, "new": b.done_at.isoformat()}}),
    )
    return b


def reopen_block(db, block_id: int, *, user_context: str = "manual") -> ExamPrepBlock:
    """Zpět mezi nesplněné. Hotová připomínka se znovu otevřít nedá – blok na ni přestane odkazovat."""
    b, prep, exam = _block(db, block_id)
    reminders = _reminders(db, [b])
    if not _is_done(b, reminders):
        raise PrepError("Blok není splněný.", status=409, code="not_done")
    old = b.done_at.isoformat() if b.done_at else None
    b.done_at = None
    r = reminders.get(b.reminder_id) if b.reminder_id else None
    if r is not None and r.status == reminder_service.STATUS_DONE:
        b.reminder_id = None
    append_domain_event(
        db, event_type="school.prep_block.reopened", aggregate_type="prep_block", aggregate_id=b.id,
        payload={"block_id": b.id, "exam_id": exam.id, "day": b.day.isoformat()},
        activity=ActivityProjection("school", "update",
                                    f"Blok učení znovu otevřen: {exam.title} ({format_date_cz(b.day)})"[:480],
                                    entity_type="ExamPrepBlock", entity_id=b.id, user_context=user_context,
                                    delta={"done_at": {"old": old, "new": None}}),
    )
    return b


def delete_prep(db, exam_id: int, *, user_context: str = "manual", exam_title: str | None = None) -> bool:
    """Smaže přípravu i bloky; aktivní připomínky nesplněných bloků zruší (splněné zůstanou v historii)."""
    prep = _prep(db, exam_id)
    if prep is None:
        return False
    blocks = _blocks(db, prep)
    reminders = _reminders(db, blocks)
    for b in blocks:
        if not _is_done(b, reminders):
            _cancel_reminder(db, b, reminders, user_context)
        db.delete(b)
    title = exam_title or _exam(db, exam_id).title
    log_activity(db, "school", "delete", f"Příprava na zkoušku smazána: {title}"[:480], entity_type="ExamPrep",
                 entity_id=prep.id, user_context=user_context, delta={"blocks": {"old": len(blocks), "new": 0}})
    db.delete(prep)
    db.flush()
    return True


# ---------- Proactive Engine ----------

def behind_alerts(ctx: WatchContext) -> list[WatchAlert]:
    """Příprava zaostává: otevřená zkouška od dneška dál a aspoň jeden nesplněný blok z dřívějška."""
    out = []
    for prep in ctx.db.query(ExamPrep).all():
        exam = ctx.db.query(Exam).filter(Exam.id == prep.exam_id).first()
        if exam is None or exam.exam_date is None or exam.exam_date < ctx.today or not is_exam_open(exam.status):
            continue
        blocks = _blocks(ctx.db, prep)
        reminders = _reminders(ctx.db, blocks)
        st = prep_status([(b.day, b.hours, _is_done(b, reminders)) for b in blocks], ctx.today)
        if st["behind"] < max(1, int(ctx.params.get("min_blocks", 1))):
            continue
        out.append(WatchAlert(
            # počet v klíči: větší skluz = nové upozornění, dohnání = staré se samo vyřeší
            dedupe_key=f"exam_prep_behind:{exam.id}:{st['behind']}", area="school",
            title=f"Příprava pozadu: {exam.title}",
            message=f"{st['label']}. Zkouška {days_left_cz((exam.exam_date - ctx.today).days)}. Dožeň to, nebo přeplánuj.",
            severity="warning", notification_type="exam_prep_behind", source_type="exam", source_id=exam.id,
            action_url=f"/school?exam={exam.id}", expires_at=None,
        ))
    return out


BEHIND_RULE = WatchRule(
    id="school.exam_prep_behind", label="Příprava na zkoušku pozadu",
    description="Plán přípravy na zkoušku má nesplněné bloky z minulých dnů.",
    area="school", evaluate=behind_alerts, severity="warning", interval_minutes=60, cooldown_hours=24,
    push=True, params={"min_blocks": 1},
)


# ---------- REST (/school/exam-prep, brána modulu Škola platí přes prefix /school) ----------

router = APIRouter(prefix="/school/exam-prep", tags=["school"])


class SettingsRequest(BaseModel):
    hours_needed: float
    max_hours_per_day: float = 2
    block_hours: float = 1
    topics: list[str] = []
    reminder_time: str = DEFAULT_TIME


class ApplyRequest(BaseModel):
    proposal_key: str


def _run(fn):
    db = database.SessionLocal()
    try:
        return fn(db)
    except PrepError as error:
        db.rollback()
        raise HTTPException(status_code=error.status, detail={"code": error.code, "message": str(error)}) from None
    except reminder_service.ReminderError as error:
        db.rollback()
        raise HTTPException(status_code=400, detail={"code": "reminder", "message": str(error)}) from None
    finally:
        db.close()


@router.get("")
def prep_summaries():
    return _run(lambda db: summaries(db))


@router.get("/{exam_id}")
def prep_get(exam_id: int):
    return _run(lambda db: view(db, exam_id))


@router.put("/{exam_id}")
def prep_put(exam_id: int, request: SettingsRequest):
    def run(db):
        save_settings(db, exam_id, request.model_dump())
        db.commit()
        return view(db, exam_id)
    return _run(run)


@router.post("/{exam_id}/apply")
def prep_apply(exam_id: int, request: ApplyRequest):
    def run(db):
        apply(db, exam_id, request.proposal_key)
        db.commit()
        return view(db, exam_id)
    return _run(run)


@router.delete("/{exam_id}")
def prep_delete(exam_id: int):
    def run(db):
        _exam(db, exam_id)
        deleted = delete_prep(db, exam_id)
        db.commit()
        return {"deleted": deleted, **view(db, exam_id)}
    return _run(run)


@router.post("/blocks/{block_id}/complete")
def block_complete(block_id: int):
    def run(db):
        b = complete_block(db, block_id)
        db.commit()
        return view(db, db.query(ExamPrep).filter(ExamPrep.id == b.prep_id).one().exam_id)
    return _run(run)


@router.post("/blocks/{block_id}/reopen")
def block_reopen(block_id: int):
    def run(db):
        b = reopen_block(db, block_id)
        db.commit()
        return view(db, db.query(ExamPrep).filter(ExamPrep.id == b.prep_id).one().exam_id)
    return _run(run)

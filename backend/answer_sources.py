"""MRK-257: zdrojové odkazy a stáří dat u odpovědí Jarvise – ověřuje server, ne LLM.

Po dokončení odpovědi server deterministicky dohledá záznamy Hubu, o kterých odpověď mluví:
- kandidáti jsou záznamy z registru globálního vyhledávání (`SearchSource` modulů – stejné bezpečné odkazy jako
  vyhledávání, např. `/school?exam=12`); vypnutý modul ani oblast mimo AI kontext nic nedodá,
- záznam se ukáže, jen když jeho název je v textu odpovědi **a** zároveň v datech, která model v tomto požadavku
  opravdu dostal (CURRENT STATE, výsledky read toolů, otázka uživatele) – model tak nemůže „vymyslet“ zdroj
  a odkaz si nikdy neskládá sám,
- **Finance nikdy** (MRK-60): oblast `finance`, cíle počítané z Financí a paměť se vynechají vždy.

Stáří dat: poslední změna záznamu podle Aktivity (audit, `log_activity`), jinak neznámé. Záznam bez změny
déle než `STALE_DAYS` se označí jako možná zastaralý. Fakt vs. výpočet: cíle nesou počítaný progres (`computed`),
ostatní jsou uložené záznamy (`record`). Chybějící data: read tool, který vrátil prázdný výsledek nebo chybu,
se ohlásí v `missing` (UI napíše, že Hub k tomu data nemá).

Selhání čehokoli tady odpověď nikdy neshodí – vrátí se prázdné zdroje.
"""
from __future__ import annotations

import json
import logging
import re
import unicodedata
from datetime import datetime, timedelta

from sqlalchemy import func

import answer_context
from finance_ai_policy import AI_EXCLUDED_AREAS, finance_goal_ids
from models import ActivityLog
from time_utils import to_local, utc_now

log = logging.getLogger("standa_hub.answer_sources")

MAX_SOURCES = 6
MIN_TITLE_CHARS = 4
STALE_DAYS = 60
# Druhy, které nejsou „záznam s daty“ (paměť má vlastní původ a štítky – MRK-111) nebo nemají smysl jako zdroj.
EXCLUDED_KINDS = frozenset({"memory"})
COMPUTED_KINDS = frozenset({"goal"})
# Druh záznamu → entity_type v Aktivitě (zbytek se zkusí přímo: life_subscription, life_document…).
ACTIVITY_ENTITY = {
    "assignment": "Assignment", "exam": "Exam", "subject": "Subject", "reminder": "Reminder", "goal": "Goal",
    "work_session": "WorkSession", "habit": "Habit", "calendar_event": "CalendarEvent",
}
KIND_LABEL = {
    "assignment": "Úkol", "exam": "Zkouška", "subject": "Předmět", "reminder": "Připomínka", "goal": "Cíl",
    "calendar_event": "Událost", "habit": "Návyk", "life_subscription": "Předplatné", "life_document": "Doklad",
    "material": "Materiál",
}
# Read tooly → lidský název oblasti pro „Hub k tomu nemá data“.
TOOL_AREA_LABEL = {
    "get_school_assignments": "školní úkoly", "get_school_exams": "zkoušky", "get_school_subjects": "předměty",
    "get_goals": "cíle", "get_goals_summary": "cíle", "get_reminders": "připomínky",
    "get_work_sessions": "pracovní směny", "get_work_summary": "práce", "get_recent_activity": "aktivita",
    "get_notifications": "notifikace", "get_study_materials": "studijní materiály",
}
# Druh záznamu, který read tool vrací (vazba „stejný název“ → konkrétní ID v evidenci).
TOOL_KIND = {
    "get_school_assignments": "assignment", "get_school_exams": "exam", "get_school_subjects": "subject",
    "get_goals": "goal", "get_reminders": "reminder",
}


def fold(text: str) -> str:
    """Malá písmena bez diakritiky, mezery sjednocené – porovnání názvů v textu odpovědi."""
    t = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"\s+", " ", t).strip()


def _mentions(haystack: str, title: str) -> int:
    """Pozice názvu v (složeném) textu jako celé slovo/fráze, jinak -1."""
    if len(title) < MIN_TITLE_CHARS:
        return -1
    m = re.search(rf"(?<![a-z0-9]){re.escape(title)}(?![a-z0-9])", haystack)
    return m.start() if m else -1


def _candidates(db, access):
    for _owner, src in sorted(access.contributions("search"), key=lambda x: x[1].order):
        try:
            yield from list(src.fetch(db, ""))
        except Exception:  # noqa: BLE001 – jeden modul nesmí shodit zdroje
            log.exception("answer_sources: source %s failed", src.name)
            db.rollback()


def _last_changes(db, matched: list[dict]) -> dict[tuple[str, int], datetime]:
    """Poslední změna každého záznamu podle Aktivity (jeden dotaz)."""
    keys = {(ACTIVITY_ENTITY.get(m["kind"], m["kind"]), m["id"]) for m in matched}
    if not keys:
        return {}
    types = {t for t, _ in keys}
    ids = {i for _, i in keys}
    rows = (db.query(ActivityLog.entity_type, ActivityLog.entity_id, func.max(ActivityLog.timestamp))
            .filter(ActivityLog.entity_type.in_(types), ActivityLog.entity_id.in_(ids))
            .group_by(ActivityLog.entity_type, ActivityLog.entity_id).all())
    return {(t, i): ts for t, i, ts in rows if (t, i) in keys and ts is not None}


def evidence_and_tools(api_messages: list[dict]) -> tuple[list[str], list[tuple[str, str]]]:
    """Z konverzace požadavku: texty, které model dostal jako data (kontext, otázky uživatele, výsledky toolů –
    ne systémový prompt ani dřívější odpovědi modelu), a dvojice (název read toolu, jeho JSON výstup)."""
    names: dict[str, str] = {}
    evidence: list[str] = []
    tools: list[tuple[str, str]] = []
    for i, m in enumerate(api_messages or []):
        role, content = m.get("role"), m.get("content")
        for tc in m.get("tool_calls") or ():
            fn = (tc.get("function") or {}) if isinstance(tc, dict) else {}
            if isinstance(tc, dict) and tc.get("id"):
                names[tc["id"]] = str(fn.get("name") or "")
        if not isinstance(content, str):
            continue
        if role == "tool":
            evidence.append(content)
            tools.append((names.get(m.get("tool_call_id") or "", ""), content))
        elif role == "user" or (role == "system" and i > 0):
            evidence.append(content)
    return evidence, tools


def evidence_records(tools: list[tuple[str, str]]) -> set[tuple[str | None, int, str]]:
    """Záznamy, které model dostal z read toolů s identitou: (druh nebo None, id, složený název)."""
    out: set[tuple[str | None, int, str]] = set()

    def walk(node, kind):
        if isinstance(node, dict):
            rid, title = node.get("id"), node.get("title") or node.get("name")
            if isinstance(rid, int) and not isinstance(rid, bool) and isinstance(title, str):
                out.add((kind, rid, fold(title)))
            for v in node.values():
                walk(v, kind)
        elif isinstance(node, list):
            for v in node:
                walk(v, kind)

    for name, text in tools:
        try:
            walk(json.loads(text), TOOL_KIND.get(name))
        except ValueError:
            continue
    return out


def _disambiguate(found: dict, records: set) -> dict:
    """Víc záznamů se stejným názvem → odkázat jen ten jediný, který model dostal s ID; jinak žádný (nejistá
    identita se neodkazuje – MRK-257 review)."""
    by_title: dict[str, list] = {}
    for key, s in found.items():
        by_title.setdefault(fold(s["title"]), []).append(key)
    out = {}
    for title, keys in by_title.items():
        if len(keys) == 1:
            out[keys[0]] = found[keys[0]]
            continue
        bound = [k for k in keys if (k[0], k[1], title) in records or (None, k[1], title) in records]
        if len(bound) == 1:
            out[bound[0]] = found[bound[0]]
    return out


def missing_areas(tools: list[tuple[str, str]]) -> list[str]:
    """Read tooly, které v tomto požadavku vrátily prázdný výsledek nebo chybu."""
    out: list[str] = []
    for name, text in tools:
        label = TOOL_AREA_LABEL.get(name)
        if not label:
            continue
        try:
            data = json.loads(text)
        except ValueError:
            continue
        if isinstance(data, list):
            empty = not data
        elif isinstance(data, dict):
            items = data.get("items")
            empty = "error" in data or (isinstance(items, list) and not items and not data.get("total"))
        else:
            empty = False
        if empty and label not in out:
            out.append(label)
    return out


def collect(db, answer: str, api_messages: list[dict], *, now: datetime | None = None, access=None,
            trace: dict | None = None) -> dict:
    """`{"sources": [...], "missing": [...], "context": {...} | None}` k hotové odpovědi (`api_messages` =
    konverzace požadavku, jak ji viděl model; `trace` = souhrn rozhodnutí pro náhled kontextu MRK-265).
    Nikdy nevyhodí výjimku."""
    try:
        out = _collect(db, answer, api_messages, now=now, access=access)
    except Exception:  # noqa: BLE001 – zdroje jsou doplněk, odpověď uživateli už je
        log.exception("answer_sources: collect failed")
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        out = {"sources": [], "missing": []}
    try:
        out["context"] = answer_context.summarize(trace, evidence_and_tools(api_messages)[1])
    except Exception:  # noqa: BLE001 – náhled kontextu je doplněk
        log.exception("answer_sources: context summary failed")
        out["context"] = None
    return out


def _collect(db, answer: str, api_messages: list[dict], *, now=None, access=None) -> dict:
    from module_registry import current_access  # líně: registr importuje poskytovatele modulů

    evidence_texts, tools = evidence_and_tools(api_messages)
    missing = missing_areas(tools)
    folded_answer = fold(answer)
    if not folded_answer:
        return {"sources": [], "missing": missing}
    evidence = fold(" \n ".join(evidence_texts))
    access = access or current_access()
    finance_goals = None
    found: dict[tuple[str, int], dict] = {}
    for kind, rid, title, subtitle, _extra, area, href in _candidates(db, access):
        if kind in EXCLUDED_KINDS or (area or "") in AI_EXCLUDED_AREAS or not access.allows_context_area(area):
            continue
        if not isinstance(href, str) or not href.startswith("/") or href.startswith("//"):
            continue
        key_title = fold(title)
        pos = _mentions(folded_answer, key_title)
        if pos < 0 or _mentions(evidence, key_title) < 0:
            continue
        if kind == "goal":
            finance_goals = finance_goal_ids(db) if finance_goals is None else finance_goals
            if rid in finance_goals:
                continue
        key = (kind, int(rid))
        if key not in found or pos < found[key]["_pos"]:
            found[key] = {"kind": kind, "id": int(rid), "title": str(title), "subtitle": str(subtitle or ""),
                          "href": href, "kind_label": KIND_LABEL.get(kind, "Záznam"),
                          "basis": "computed" if kind in COMPUTED_KINDS else "record", "_pos": pos}
    found = _disambiguate(found, evidence_records(tools))
    # Delší název má přednost před kratším uvnitř něj („Zkouška z fyziky 2“ vs. „fyziky“): kratší se zahodí.
    picked = sorted(found.values(), key=lambda s: (s["_pos"], -len(s["title"])))
    sources: list[dict] = []
    for s in picked:
        t = fold(s["title"])
        if any(t != fold(o["title"]) and _mentions(fold(o["title"]), t) >= 0 for o in picked):
            continue
        sources.append(s)
        if len(sources) >= MAX_SOURCES:
            break
    changes = _last_changes(db, sources)
    now = now or utc_now()
    for s in sources:
        s.pop("_pos", None)
        changed = changes.get((ACTIVITY_ENTITY.get(s["kind"], s["kind"]), s["id"]))
        s["updated_at"] = to_local(changed).isoformat() if changed else None
        s["stale"] = bool(changed and now - changed > timedelta(days=STALE_DAYS))
    return {"sources": sources, "missing": missing}

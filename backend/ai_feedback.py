"""MRK-168: nahlášení špatné odpovědi Jarvise → přehled → regresní scénář.

Tok: `ask_ai` sestaví strukturovaný souhrn rozhodnutí (`AnswerTrace` – route, názvy nástrojů po kolech, pending akce;
nikdy prompt, argumenty ani výsledky nástrojů) → `/chat` ho uloží k odpovědi (`messages.ai_trace`) a vrátí
`message_id` → uživatel u odpovědi klikne „Špatná odpověď“ s poznámkou → `ai_feedback_reports` (dotaz, odpověď,
souhrn, poznámka). V přehledu doplní, jaké nástroje měl Jarvis zvolit, a stáhne **scénář** (JSON), který se uloží do
`backend/tests/ai_scenarios/`. Test `test_ai_regression_scenarios.py` ho přehraje bez LLM: router musí nástroj
nabídnout a fake LLM, který ho od místa chyby zavolá, nesmí narazit na blokaci.

Finance (MRK-60): dotaz, jehož oblasti spadají do `AI_EXCLUDED_AREAS`, se uloží bez textu (jen poznámka a souhrn),
a scénář z něj vzniknout nemůže. Secrets (klíče, tokeny, hesla) se z textů maskují před uložením. Záznamy se
nikdy neposílají do AI a Aktivita nese jen číslo nahlášení, ne obsah.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from fastapi import APIRouter, Body, HTTPException

import database
from activity_service import log_activity
from finance_ai_policy import AI_EXCLUDED_AREAS
from models import AiFeedbackReport, Message
from time_utils import utc_now

TRACE_VERSION = 1
SCENARIO_VERSION = 1
STATUSES = ("new", "test", "resolved")
STATUS_LABELS = {"new": "nové", "test": "převedeno na test", "resolved": "vyřešeno"}
MAX_QUESTION = 2000
MAX_ANSWER = 4000
MAX_NOTE = 1000
MAX_EXPECTED_TOOLS = 5
REDACTED = "[skryto]"

# ---------- souhrn rozhodnutí (vzniká v ask_ai) ----------


@dataclass
class AnswerTrace:
    """Co Jarvis při odpovědi rozhodl – jen názvy a příznaky, nic z obsahu."""
    route_reason: str = ""
    route_areas: tuple[str, ...] = ()
    route_tools: tuple[str, ...] = ()
    write_intent: bool = False
    routed: bool = True
    widened: bool = False
    rounds: list[list[str]] = field(default_factory=list)
    pending: list[str] = field(default_factory=list)
    planner_nudged: bool = False
    planner_actions_removed: int = 0
    context_sections: tuple[str, ...] = ()  # MRK-265: sekce CURRENT STATE, které model dostal (jen názvy oblastí)

    def set_route(self, route, context=None) -> None:
        if context is not None:
            self.context_sections = tuple(str(s) for s in (getattr(context, "sections", ()) or ()))
        self.route_reason = str(getattr(route, "reason", "") or "")
        self.route_areas = tuple(sorted(getattr(route, "areas", ()) or ()))
        self.route_tools = tuple(getattr(route, "names", ()) or ())
        self.write_intent = bool(getattr(route, "write_intent", False))
        self.routed = bool(getattr(route, "routed", True))

    def as_dict(self) -> dict:
        return {
            "v": TRACE_VERSION,
            "route": {"reason": self.route_reason, "areas": list(self.route_areas), "tools": list(self.route_tools),
                      "write_intent": self.write_intent, "routed": self.routed},
            "widened": self.widened,
            "rounds": [list(r) for r in self.rounds],
            "pending": list(self.pending),
            "planner": {"nudged": self.planner_nudged, "actions_removed": self.planner_actions_removed},
            "context": list(self.context_sections),
        }


def trace_json(trace: dict | None) -> str | None:
    return json.dumps(trace, ensure_ascii=False) if isinstance(trace, dict) else None


def _load(raw: str | None) -> dict | None:
    try:
        value = json.loads(raw) if raw else None
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


# ---------- čištění textu ----------

_SECRET_PATTERNS = (
    re.compile(r"\b(?:sk|gsk|ghp|gho|ghs|github_pat|xox[abprs]|glpat)[-_][A-Za-z0-9_\-]{8,}"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._\-+/=]{8,}", re.IGNORECASE),
    # název credentials (i jako část klíče: access_token, client_secret, apiKey), volitelně v uvozovkách jako v JSON/YAML,
    # pak `:`/`=` a hodnota – uvozovaná (i s mezerami) nebo do mezery/čárky/závorky. MRK-168 review: JSON `{"password": "…"}`.
    re.compile(
        r"""["']?[A-Za-z0-9_\-]*(?:heslo|hesla|password|passwd|pwd|token|secret|api[_ -]?key|apikey|klíč|credentials?)"""
        r"""[A-Za-z0-9_\-]*["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)""",
        re.IGNORECASE,
    ),
    re.compile(r"\b[A-Za-z0-9_\-]{32,}\b"),  # dlouhé náhodné řetězce (klíče, hashe)
)


def redact(text: str | None, limit: int) -> str | None:
    """Zamaskuje vzory tajemství a ořízne délku. Prázdný text → None."""
    if text is None:
        return None
    out = str(text)
    for pattern in _SECRET_PATTERNS:
        out = pattern.sub(REDACTED, out)
    out = out.strip()
    if len(out) > limit:
        out = out[: limit - 1].rstrip() + "…"
    return out or None


def _is_excluded(question: str | None, trace: dict | None) -> bool:
    """Finance (MRK-60): oblast z routeru, nebo z klasifikace samotného textu dotazu (bez DB)."""
    areas = set((trace or {}).get("route", {}).get("areas") or [])
    if question:
        from context_service import classify_areas  # líně: těžký import
        areas |= set(classify_areas(question))
    return bool(areas & set(AI_EXCLUDED_AREAS))


# ---------- služba ----------


class FeedbackError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status, self.code = status, code


def tool_names() -> list[str]:
    from tool_registry import TOOL_SPECS  # líně: registr importuje moduly
    return [s.name for s in TOOL_SPECS]


def _expected(report: AiFeedbackReport) -> list[str]:
    tools = (_load(report.expected) or {}).get("tools")
    return [t for t in tools if isinstance(t, str)] if isinstance(tools, list) else []


def serialize(report: AiFeedbackReport) -> dict:
    trace = _load(report.trace)
    return {
        "id": report.id,
        "message_id": report.message_id,
        "status": report.status,
        "status_label": STATUS_LABELS.get(report.status, report.status),
        "question": report.question,
        "answer": report.answer,
        "note": report.note,
        "redacted": bool(report.redacted),
        "trace": trace,
        "expected_tools": _expected(report),
        "scenario_available": scenario_problem(report) is None,
        "created_at": report.created_at.isoformat() if report.created_at else None,
        "updated_at": report.updated_at.isoformat() if report.updated_at else None,
    }


def _question_for(db, message: Message) -> str | None:
    prev = (db.query(Message)
            .filter(Message.conversation_id == message.conversation_id, Message.id < message.id, Message.role == "user")
            .order_by(Message.id.desc()).first())
    return prev.content if prev else None


def create_report(db, message_id: object, note: object) -> AiFeedbackReport:
    if isinstance(message_id, bool) or not isinstance(message_id, int):
        raise FeedbackError(422, "invalid_message")
    if note is not None and not isinstance(note, str):
        raise FeedbackError(422, "invalid_note")
    if note and len(note.strip()) > MAX_NOTE:
        raise FeedbackError(422, "note_too_long")
    message = db.query(Message).filter(Message.id == message_id).first()
    if message is None or message.role != "assistant":
        raise FeedbackError(404, "message_not_found")
    if db.query(AiFeedbackReport.id).filter(AiFeedbackReport.message_id == message_id).first() is not None:
        raise FeedbackError(409, "already_reported")
    trace = _load(message.ai_trace)
    question = _question_for(db, message)
    excluded = _is_excluded(question, trace)
    now = utc_now()
    report = AiFeedbackReport(
        message_id=message.id,
        question=None if excluded else redact(question, MAX_QUESTION),
        answer=None if excluded else redact(message.content, MAX_ANSWER),
        trace=trace_json(trace),
        note=redact(note, MAX_NOTE),
        status="new",
        redacted=excluded,
        created_at=now,
        updated_at=now,
    )
    db.add(report)
    db.flush()
    log_activity(db, "system", "create", f"Nahlášena špatná odpověď Jarvise (#{report.id})",
                 entity_type="AiFeedbackReport", entity_id=report.id)
    db.commit()
    db.refresh(report)
    return report


def scenario_problem(report: AiFeedbackReport) -> str | None:
    """Proč z nahlášení nejde udělat scénář (kód), nebo None."""
    if report.redacted or not report.question:
        return "question_unavailable"
    if not _expected(report):
        return "expected_tools_required"
    return None


def update_report(db, report_id: int, body: dict) -> AiFeedbackReport:
    report = db.query(AiFeedbackReport).filter(AiFeedbackReport.id == report_id).first()
    if report is None:
        raise FeedbackError(404, "report_not_found")
    changes: list[str] = []
    if "expected_tools" in body:
        tools = body.get("expected_tools")
        known = set(tool_names())
        if (not isinstance(tools, list) or len(tools) > MAX_EXPECTED_TOOLS
                or any(not isinstance(t, str) or t not in known for t in tools) or len(set(tools)) != len(tools)):
            raise FeedbackError(422, "invalid_expected_tools")
        report.expected = json.dumps({"tools": tools}, ensure_ascii=False) if tools else None
        changes.append("očekávané nástroje")
    if "status" in body:
        status = body.get("status")
        if status not in STATUSES:
            raise FeedbackError(422, "invalid_status")
        if status == "test":
            problem = scenario_problem(report)
            if problem:
                raise FeedbackError(409, problem)
        if status != report.status:
            report.status = status
            changes.append(f"stav → {STATUS_LABELS[status]}")
    if not changes:
        raise FeedbackError(422, "nothing_to_update")
    report.updated_at = utc_now()
    log_activity(db, "system", "update", f"Nahlášená odpověď Jarvise #{report.id}: {', '.join(changes)}",
                 entity_type="AiFeedbackReport", entity_id=report.id,
                 dedupe_key=f"ai_feedback:{report.id}:{report.updated_at.isoformat()}")
    db.commit()
    db.refresh(report)
    return report


def build_scenario(report: AiFeedbackReport) -> dict:
    """Fixture pro `backend/tests/ai_scenarios/` – vstup routeru, co Jarvis zvolil a co měl zvolit."""
    problem = scenario_problem(report)
    if problem:
        raise FeedbackError(409, problem)
    trace = _load(report.trace) or {}
    route = trace.get("route") or {}
    called = [name for rnd in trace.get("rounds") or [] for name in rnd]
    return {
        "v": SCENARIO_VERSION,
        "id": f"feedback-{report.id}",
        "note": report.note or "",
        "messages": [{"role": "user", "content": report.question}],
        "observed": {
            "route_reason": route.get("reason"),
            "route_tools": route.get("tools") or [],
            "called_tools": called,
            "pending_tools": trace.get("pending") or [],
        },
        "expected": {"tools": _expected(report)},
    }


def list_reports(db, status: str | None = None) -> dict:
    q = db.query(AiFeedbackReport)
    if status:
        if status not in STATUSES:
            raise FeedbackError(422, "invalid_status")
        q = q.filter(AiFeedbackReport.status == status)
    reports = q.order_by(AiFeedbackReport.id.desc()).limit(200).all()
    counts = {s: 0 for s in STATUSES}
    for s, in db.query(AiFeedbackReport.status).all():
        counts[s] = counts.get(s, 0) + 1
    return {"reports": [serialize(r) for r in reports], "counts": counts, "tools": tool_names()}


# ---------- REST ----------

router = APIRouter(prefix="/ai/feedback", tags=["ai"])


def _http(exc: FeedbackError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail={"category": exc.code})


@router.post("", status_code=201)
def feedback_create(body: dict = Body(default_factory=dict)):
    db = database.SessionLocal()
    try:
        return serialize(create_report(db, body.get("message_id"), body.get("note")))
    except FeedbackError as exc:
        db.rollback()
        raise _http(exc) from None
    finally:
        db.close()


@router.get("")
def feedback_list(status: str | None = None):
    db = database.SessionLocal()
    try:
        return list_reports(db, status)
    except FeedbackError as exc:
        raise _http(exc) from None
    finally:
        db.close()


@router.patch("/{report_id}")
def feedback_update(report_id: int, body: dict = Body(default_factory=dict)):
    db = database.SessionLocal()
    try:
        return serialize(update_report(db, report_id, body))
    except FeedbackError as exc:
        db.rollback()
        raise _http(exc) from None
    finally:
        db.close()


@router.get("/{report_id}/scenario")
def feedback_scenario(report_id: int):
    db = database.SessionLocal()
    try:
        report = db.query(AiFeedbackReport).filter(AiFeedbackReport.id == report_id).first()
        if report is None:
            raise FeedbackError(404, "report_not_found")
        return build_scenario(report)
    except FeedbackError as exc:
        raise _http(exc) from None
    finally:
        db.close()

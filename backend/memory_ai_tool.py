"""AI nástroj `save_memory` s druhem a platností (MRK-117) – resolver + executor, mimo obří ai.py / tools.py.

Jarvis smí navrhnout dočasnou vzpomínku („tento týden jsem nemocný") s platností. `expires_at` zadává jako pražský
čas (`YYYY-MM-DD` = do konce toho dne, nebo `YYYY-MM-DDTHH:MM`); do DB jde naive UTC (time_utils.local_to_utc).
Zápis dál jen přes pending akci → potvrzení → audit (ai.prepare_write_action / execute_confirm_action).
MRK-111: `status` considered (zvažovaná možnost) / confirmed (výchozí); zdroj `chat` (Rychlé přidání a Dnes = `manual`).
"""
from __future__ import annotations

from datetime import datetime, time

import memory_service
import tools
from mutation_service import MutationRefused
from statuses import MEMORY_KINDS
from time_utils import local_to_utc, utc_now


def parse_expires_local(value) -> datetime | None:
    """„2026-11-30" → konec dne v Praze; „2026-11-30T18:00" → ten čas. Výsledek naive UTC; None = bez platnosti."""
    if value in (None, ""):
        return None
    text = str(value).strip()
    # Celý řetězec přesně v deklarovaném formátu – nic se neořezává. Časová zóna (Z, +09:00) ani jiný suffix se
    # nepřijímá: náhled potvrzení ukazuje původní text, uložený čas mu musí odpovídat (Codex review #95).
    try:
        if len(text) == 10:
            local = datetime.combine(datetime.strptime(text, "%Y-%m-%d").date(), time(23, 59))
        elif len(text) == 16:
            local = datetime.strptime(text, "%Y-%m-%dT%H:%M")
        else:
            raise ValueError(text)
    except ValueError:
        raise MutationRefused("invalid_expires_at", "expires_at musí být YYYY-MM-DD nebo YYYY-MM-DDTHH:MM (pražský čas).") from None
    return local_to_utc(local)


_MANUAL_CONTEXTS = ("manual", "quick_add", "today")
_AI_STATUSES = ("considered", "confirmed")


def _validated_status(status) -> str:
    if status in (None, ""):
        return "confirmed"
    status = str(status).strip().lower()
    if status not in _AI_STATUSES:
        raise MutationRefused("invalid_status", f"status musí být jeden z: {', '.join(_AI_STATUSES)}.")
    return status


def _validated(kind, expires_at, now: datetime | None = None) -> tuple[str, datetime | None]:
    expires = parse_expires_local(expires_at)
    if expires is not None and expires <= (now or utc_now()):
        raise MutationRefused("expires_in_past", "Platnost vzpomínky musí být v budoucnosti.")
    if kind not in (None, "") and str(kind).strip().lower() not in MEMORY_KINDS:
        raise MutationRefused("invalid_kind", f"kind musí být jeden z: {', '.join(MEMORY_KINDS)}.")
    try:
        return memory_service.validate_kind(kind, expires), expires
    except memory_service.MemoryError as err:
        # temporary bez platnosti: model se má doptat, do kdy vzpomínka platí
        raise MutationRefused("missing_expires_at", str(err)) from None


def prepare_save_memory(db, area: str = "general", category: str = "context", content: str = "", importance: int = 5,
                        active: bool = True, kind=None, expires_at=None, status=None):
    """Resolver: jen kontrola (druh, platnost v budoucnu, stav). None = argumenty se uloží tak, jak jsou."""
    _validated(kind, expires_at)
    _validated_status(status)
    return None


def run_save_memory(area: str = "general", category: str = "context", content: str = "", importance: int = 5,
                    active: bool = True, kind=None, expires_at=None, status=None, plan=None,
                    user_context: str = "manual"):
    """Executor po potvrzení: platnost znovu převedená (a ověřená – mohla mezitím vypršet)."""
    kind, expires = _validated(kind, expires_at)
    source = "manual" if user_context in _MANUAL_CONTEXTS else "chat"
    return tools.save_memory(area=area, category=category, content=content, importance=importance, active=active,
                             kind=kind, expires_at=expires, status=_validated_status(status), source=source,
                             user_context=user_context)

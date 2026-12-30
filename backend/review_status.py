"""MRK-260: společné pro Denní a Týdenní přehled – žádná slepá ulička po pádu nebo neprůchozím textu AI.

- `visible_status`: řádek zaseknutý v `generating` (pád / restart uprostřed volání) se po `stale` hlásí jako
  přerušený (`failed` / `interrupted`), takže stránka nabídne Vytvořit a `_claim` řádek převezme.
- `ground_or_data_only`: když text AI neprojde kontrolou faktů u PRVNÍHO přehledu, uloží se přehled z dat
  (fakta počítá Hub, P10) s `ai_fallback`; u přegenerování chyba projde dál (zůstává předchozí verze).
"""
from __future__ import annotations

from datetime import datetime, timedelta

from structured_llm import BUDGET_TEXT, StructuredLLMError

INTERRUPTED = "interrupted"
INTERRUPTED_TEXT = "Vytváření přehledu se přerušilo – můžeš ho vytvořit znovu."

# Texty chyb Týdenního přehledu (přesunuto z weekly_review_service – P16).
WEEKLY_ERROR_TEXT = {
    "budget": BUDGET_TEXT, "daily_limit": "AI má vyčerpaný denní limit – zkusím to později (nebo ručně).",
    "rate_limit": "AI je teď přetížená – zkusím to za chvíli.",
    "provider": "AI služba neodpověděla – zkusím to později.",
    "invalid_response": "AI vrátila neplatnou odpověď – zkusím to znovu.",
    "grounding_rejected": "AI odpověď neodpovídala datům – zkusím to znovu.",
    INTERRUPTED: INTERRUPTED_TEXT,
    "internal": "Interní chyba při sestavení přehledu.",
    "output_limit": "AI nestihla odpověď v limitu délky – zkusím to později.",
    "schema_error": "AI nedodržela formát odpovědi – zkusím to později.",
    "refused": "AI odmítla přehled vytvořit.",
    "request_rejected": "AI služba odmítla požadavek (nastavení) – zkusím to později.",
}


def visible_status(row, now: datetime, stale: timedelta) -> tuple[str, str | None]:
    """(status, error_category) pro API: přerušené `generating` = `failed`/`interrupted`, s obsahem `ready`."""
    if row is None:
        return "missing", None
    if row.status == "generating" and (row.updated_at is None or now - row.updated_at >= stale):
        return ("ready", row.error_category) if row.content and row.generated_at else ("failed", INTERRUPTED)
    return row.status, row.error_category


def ground_or_data_only(ground, data_only, previous_content) -> tuple[dict, int]:
    """`ground()` → (obsah, opravy); při `grounding_rejected` bez předchozí verze přehled z dat bez AI."""
    try:
        return ground()
    except StructuredLLMError as exc:
        if exc.category != "grounding_rejected" or previous_content:
            raise
        return {**data_only(), "ai_fallback": "grounding_rejected"}, 0

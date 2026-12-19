"""MRK-85: metriky AI chatu v DB – latence, chyby a tokeny po požadavcích, s retencí 30 dní.

`record` volá `ai.ask_ai` ve `finally` (vedle `log_request_summary`): jeden řádek na požadavek, který volal LLM nebo
skončil chybou. Ukládají se jen čísla a kód trasy nástrojů – nikdy dotaz, odpověď, argumenty, výsledky nástrojů ani
text chyby. Zápis je telemetrie, ne uživatelská data: vlastní krátká session, bez Aktivity (stejně jako `BackupLog`),
a chyba zápisu nikdy neovlivní odpověď chatu.

`summary` dává Diagnostice (`/system/diagnostics`) přehled za 24 h a 7 dní; `prune` maže starší než 30 dní
(hodinový job).
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta

from sqlalchemy.orm import Session

from models import AiCallMetric
from time_utils import utc_now

RETENTION = timedelta(days=30)
_ROUTE_RE = re.compile(r"^[a-z_]{1,30}$")


def _route_code(route: str | None) -> str | None:
    return route if route and _ROUTE_RE.match(route) else None


def record(session_factory, records, tool_rounds: int, latency_ms: int, route: str | None, failed: bool,
           now: datetime | None = None) -> bool:
    """Uloží jeden řádek. `records` = LLMCallRecord z volání v požadavku. → False, když není co ukládat nebo zápis
    selhal (nikdy nevyhodí výjimku)."""
    if not records and not failed:
        return False  # deterministická odpověď bez LLM (pozdrav, …) – není co měřit
    ok = [r for r in records if not r.rate_limited and r.error_status is None]
    try:
        db = session_factory()
    except Exception:  # noqa: BLE001
        return False
    try:
        db.add(AiCallMetric(
            created_at=now or utc_now(), latency_ms=max(0, int(latency_ms)), llm_calls=len(records),
            tool_rounds=max(0, int(tool_rounds)),
            prompt_tokens=sum(r.prompt_tokens or 0 for r in ok), completion_tokens=sum(r.completion_tokens or 0 for r in ok),
            rate_limited=sum(1 for r in records if r.rate_limited),
            api_errors=sum(1 for r in records if r.error_status is not None),
            failed=bool(failed), route=_route_code(route),
        ))
        db.commit()
        return True
    except Exception:  # noqa: BLE001 - metrika nesmí shodit chat
        db.rollback()
        return False
    finally:
        db.close()


def prune(db: Session, now: datetime | None = None) -> int:
    """Smaže metriky starší než 30 dní. Nic necommituje."""
    cutoff = (now or utc_now()) - RETENTION
    return db.query(AiCallMetric).filter(AiCallMetric.created_at < cutoff).delete(synchronize_session=False)


def _window(rows: list) -> dict:
    latencies = sorted(r.latency_ms for r in rows)
    p95 = latencies[min(len(latencies) - 1, int(len(latencies) * 0.95))] if latencies else None
    return {
        "requests": len(rows),
        "llm_calls": sum(r.llm_calls for r in rows),
        "errors": sum(1 for r in rows if r.failed or r.api_errors),
        "rate_limited": sum(1 for r in rows if r.rate_limited),
        "tokens": sum(r.prompt_tokens + r.completion_tokens for r in rows),
        "latency_avg_ms": round(sum(latencies) / len(latencies)) if latencies else None,
        "latency_p95_ms": p95,
    }


def summary(db: Session, now: datetime | None = None) -> dict:
    """{'day': {...}, 'week': {...}} – posledních 24 h a 7 dní (klouzavě). Jen čísla."""
    now = now or utc_now()
    cols = (AiCallMetric.created_at, AiCallMetric.latency_ms, AiCallMetric.llm_calls, AiCallMetric.prompt_tokens,
            AiCallMetric.completion_tokens, AiCallMetric.rate_limited, AiCallMetric.api_errors, AiCallMetric.failed)
    week = db.query(*cols).filter(AiCallMetric.created_at >= now - timedelta(days=7),
                                  AiCallMetric.created_at <= now).all()
    day = [r for r in week if r.created_at >= now - timedelta(hours=24)]
    return {"day": _window(day), "week": _window(week)}

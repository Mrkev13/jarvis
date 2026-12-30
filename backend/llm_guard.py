"""MRK-258: tvrdé rozpočtové limity AI a povolené modely/poskytovatelé – pojistka proti nechtěným nákladům.

Každý pokus o volání modelu (chat, shrnutí konverzace, Denní a Týdenní přehled, Vision) jde nejdřív přes `reserve`:

1. **Poskytovatel**: host `GROQ_BASE_URL` musí být v `ALLOWED_PROVIDER_HOSTS` (Groq; loopback jen pro lokální mock).
   Změna base URL na jiného (placeného) poskytovatele = žádné volání.
2. **Model**: jen modely z `allowed_models` – seznam modelů, u kterých sis ověřil bezplatné použití. Výchozí =
   modely chatu a shrnutí z konfigurace (dosavadní chování); jakýkoli další model (např. Vision) se musí povolit ručně
   v Nastavení. Žádné automatické přepnutí na jiný (placený) model – nepovolený model se prostě nezavolá.
3. **Limity**: denní a měsíční počet volání a tokenů (pražský den / měsíc). Rezervace je atomická: podmíněný
   `UPDATE … WHERE calls + 1 <= limit AND tokens + odhad <= limit` → souběžné požadavky limit nepřekročí. Každý retry
   je nový pokus a rezervuje znovu. Po odpovědi `settle` nahradí odhad skutečnou spotřebou.
4. **Fail closed**: když počítadlo nejde přečíst/zapsat (DB nedostupná, chybí tabulka), model se nevolá.

Počítadlo je **lokální odhad Hubu, ne faktura poskytovatele** – skutečné náklady a podmínky bezplatného použití
ověřuj v konzoli poskytovatele. Deterministické funkce Hubu limit neomezuje (nevolají model).
Ukládají se jen čísla; nikdy obsah promptu, odpovědi ani klíče.
"""
from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlparse

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError

from activity_service import log_activity
from ai_usage_models import AiUsageCounter
from models import JarvisSetting
from time_utils import to_local, utc_now

log = logging.getLogger(__name__)

KEY = "ai_budget"
ALLOWED_PROVIDER_HOSTS = frozenset({"api.groq.com", "127.0.0.1", "localhost"})
DEFAULT_LIMITS = {"daily_calls": 500, "daily_tokens": 300_000, "monthly_calls": 10_000, "monthly_tokens": 6_000_000}
MAX_LIMITS = {"daily_calls": 20_000, "daily_tokens": 20_000_000, "monthly_calls": 500_000, "monthly_tokens": 500_000_000}
LIMIT_LABELS = {"daily_calls": "denní počet volání", "daily_tokens": "denní počet tokenů",
                "monthly_calls": "měsíční počet volání", "monthly_tokens": "měsíční počet tokenů"}
MAX_MODELS = 10
MAX_MODEL_LEN = 100
DISCLAIMER = ("Počty jsou lokální odhad Hubu, ne faktura poskytovatele. Skutečné náklady a podmínky bezplatného "
              "použití ověř v konzoli poskytovatele.")

_session_factory = None


class BudgetBlocked(Exception):
    """Volání modelu zablokované pojistkou. `code` = provider_not_allowed | model_not_allowed | limit_reached |
    counter_unavailable; `message` = česky pro uživatele (bez čísel tokenů z obsahu, bez klíčů)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class Ticket:
    periods: tuple[str, str]
    reserved_tokens: int


def use_session_factory(factory) -> None:
    """Testy / skripty: vlastní session factory (None = `database.SessionLocal`)."""
    global _session_factory
    _session_factory = factory


def _factory():
    if _session_factory is not None:
        return _session_factory
    import database  # líně: SessionLocal z okamžiku volání (testy ho nahrazují)

    return database.SessionLocal


def periods(now: datetime | None = None) -> tuple[str, str]:
    local = to_local(now or utc_now())
    return f"d:{local.date().isoformat()}", f"m:{local:%Y-%m}"


# ---------- nastavení ----------


def configured_models() -> list[str]:
    from llm_config import LLM_SETTINGS

    return sorted({LLM_SETTINGS.groq_model, LLM_SETTINGS.groq_summary_model} - {""})


def default_settings() -> dict:
    return {**DEFAULT_LIMITS, "allowed_models": configured_models()}


def validate_settings(raw: object) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("settings")
    out = {}
    for key, default in DEFAULT_LIMITS.items():
        value = raw.get(key, default)
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_LIMITS[key]:
            raise ValueError(key)
        out[key] = value
    models = raw.get("allowed_models", configured_models())
    if not isinstance(models, list) or len(models) > MAX_MODELS:
        raise ValueError("allowed_models")
    clean = []
    for m in models:
        if not isinstance(m, str) or not m.strip() or len(m.strip()) > MAX_MODEL_LEN or any(c.isspace() for c in m.strip()):
            raise ValueError("allowed_models")
        if m.strip() not in clean:
            clean.append(m.strip())
    out["allowed_models"] = clean
    return out


def _stored(db) -> tuple[dict, datetime | None]:
    row = db.get(JarvisSetting, KEY)
    if row is None:
        return default_settings(), None
    try:
        return validate_settings(json.loads(row.value)), row.updated_at
    except (ValueError, TypeError):
        # Ruční zásah do DB → nejpřísnější varianta (nic nepovolit), ne tichý návrat k výchozím limitům.
        log.warning("ai_budget settings invalid – AI calls blocked until saved again")
        return {**{k: 0 for k in DEFAULT_LIMITS}, "allowed_models": []}, row.updated_at


def provider_host() -> str:
    from llm_config import LLM_SETTINGS

    return (urlparse(LLM_SETTINGS.groq_base_url).hostname or "").lower()


def _usage(db, now: datetime | None) -> dict:
    day, month = periods(now)
    rows = {r.period: r for r in db.query(AiUsageCounter).filter(AiUsageCounter.period.in_((day, month))).all()}
    d, m = rows.get(day), rows.get(month)
    return {"day": {"period": day[2:], "calls": d.calls if d else 0, "tokens": int(d.tokens) if d else 0},
            "month": {"period": month[2:], "calls": m.calls if m else 0, "tokens": int(m.tokens) if m else 0}}


def status(db, now: datetime | None = None) -> dict:
    """Pro Nastavení: limity, povolené modely, využití (odhad) a co je nakonfigurované na serveru."""
    from llm_config import LLM_SETTINGS

    stored, updated_at = _stored(db)
    return {
        **stored,
        "usage": _usage(db, now),
        "configured": {"chat": LLM_SETTINGS.groq_model, "summary": LLM_SETTINGS.groq_summary_model,
                       "vision": LLM_SETTINGS.groq_vision_model or None},
        "provider": {"host": provider_host(), "allowed": provider_host() in ALLOWED_PROVIDER_HOSTS},
        "max_limits": MAX_LIMITS,
        "disclaimer": DISCLAIMER,
        "updated_at": updated_at.isoformat() + "Z" if updated_at else None,
    }


def save_settings(db, raw: object, now: datetime | None = None) -> dict:
    """Uloží limity a povolené modely (audit ve stejné transakci; commit dělá volající)."""
    clean = validate_settings(raw)
    current, _ = _stored(db)
    row = db.get(JarvisSetting, KEY)
    if row is not None and current == clean:
        return status(db, now)
    ts = utc_now()
    value = json.dumps(clean, separators=(",", ":"), ensure_ascii=False)
    if row is None:
        db.add(JarvisSetting(key=KEY, value=value, updated_at=ts))
    else:
        row.value, row.updated_at = value, ts
    log_activity(db, "system", "update",
                 f"Limity AI uloženy ({clean['daily_calls']} volání/den, {len(clean['allowed_models'])} povolených modelů)",
                 entity_type="JarvisSetting", user_context="manual", delta={"before": current, "after": clean},
                 dedupe_key=f"jarvis-setting:{KEY}:{ts.isoformat()}")
    db.flush()
    return status(db, now)


# ---------- pojistka před voláním ----------

# Strop výstupu, když volající žádný neposlal (konzervativně = strop chatu).
DEFAULT_OUTPUT_TOKENS = 3000


def estimate_request(request_kwargs: dict, *, extra_tokens: int = 0) -> int:
    """Odhad tokenů jednoho pokusu: zprávy + schémata nástrojů + strop výstupu (deterministicky, bez tokenizeru).
    Obrázky (Vision) přidává volající přes `extra_tokens` – base64 data se nepočítají jako text."""
    from llm_budget import estimate_tokens

    text = json.dumps({"m": request_kwargs.get("messages"), "t": request_kwargs.get("tools")},
                      ensure_ascii=False, separators=(",", ":"), default=str)
    out = request_kwargs.get("max_completion_tokens") or request_kwargs.get("max_tokens") or DEFAULT_OUTPUT_TOKENS
    return estimate_tokens(text) + int(out) + max(0, int(extra_tokens))


def _ensure_rows(factory, keys: tuple[str, ...]) -> None:
    db = factory()
    try:
        existing = {r.period for r in db.query(AiUsageCounter.period).filter(AiUsageCounter.period.in_(keys)).all()}
        for key in keys:
            if key in existing:
                continue
            db.add(AiUsageCounter(period=key, calls=0, tokens=0, updated_at=utc_now()))
            try:
                db.commit()
            except IntegrityError:  # souběžný požadavek řádek právě založil
                db.rollback()
    finally:
        db.close()


def reserve(model: str, estimated_tokens: int, *, now: datetime | None = None) -> Ticket:
    """Před KAŽDÝM pokusem o volání modelu. → Ticket, nebo BudgetBlocked (model se nesmí zavolat)."""
    host = provider_host()
    if host not in ALLOWED_PROVIDER_HOSTS:
        raise BudgetBlocked("provider_not_allowed",
                            "Poskytovatel AI není povolený (GROQ_BASE_URL míří mimo Groq) – model se nevolá.")
    est = max(0, int(estimated_tokens))
    factory = _factory()
    keys = periods(now)
    try:
        _ensure_rows(factory, keys)
        db = factory()
    except Exception:  # noqa: BLE001 – fail closed
        log.warning("ai_budget counter unavailable", exc_info=True)
        raise BudgetBlocked("counter_unavailable",
                            "Počítadlo limitů AI není dostupné – model se z bezpečnostních důvodů nevolá.") from None
    try:
        cfg, _ = _stored(db)
        if model not in cfg["allowed_models"]:
            raise BudgetBlocked("model_not_allowed",
                                f"Model {model} není v Nastavení → Limity AI povolený (bez ověřeného bezplatného "
                                "použití se nevolá).")
        for key, prefix in zip(keys, ("daily", "monthly")):
            calls_limit, tokens_limit = cfg[f"{prefix}_calls"], cfg[f"{prefix}_tokens"]
            res = db.execute(
                update(AiUsageCounter)
                .where(AiUsageCounter.period == key,
                       AiUsageCounter.calls + 1 <= calls_limit,
                       AiUsageCounter.tokens + est <= tokens_limit)
                .values(calls=AiUsageCounter.calls + 1, tokens=AiUsageCounter.tokens + est, updated_at=utc_now())
            )
            if res.rowcount != 1:
                db.rollback()
                which = "Denní" if prefix == "daily" else "Měsíční"
                raise BudgetBlocked("limit_reached",
                                    f"{which} limit AI nastavený v Hubu je vyčerpaný – model se do konce "
                                    f"{'dne' if prefix == 'daily' else 'měsíce'} nevolá (změnit jde v Nastavení → "
                                    "Limity AI).")
        db.commit()
        return Ticket(keys, est)
    except BudgetBlocked:
        db.rollback()
        raise
    except Exception:  # noqa: BLE001 – fail closed
        db.rollback()
        log.warning("ai_budget reserve failed", exc_info=True)
        raise BudgetBlocked("counter_unavailable",
                            "Počítadlo limitů AI není dostupné – model se z bezpečnostních důvodů nevolá.") from None
    finally:
        db.close()


def reserve_or_raise(request_kwargs: dict, error_cls: type[Exception]) -> Ticket:
    """`ai._llm_create_with_retry`, před každým pokusem (MIMO try volání – jinak by se blokace změnila v obecnou
    chybu AI). Zablokováno → `error_cls(message)` s atributem `budget_code`; model se nezavolá."""
    try:
        return reserve(request_kwargs["model"], estimate_request(request_kwargs))
    except BudgetBlocked as blocked:
        err = error_cls(blocked.message)
        err.budget_code = blocked.code
        raise err from None


def without_sdk_retries(client):
    """Klient bez interních opakování SDK (review #260): jinak by jeden `create()` mohl poslat víc HTTP požadavků
    na jednu rezervaci a obejít limit volání. Opakuje jen vnější smyčka, která před každým pokusem rezervuje znovu.
    Fake klienti v testech `with_options` nemají – použijí se beze změny."""
    with_options = getattr(client, "with_options", None)
    return with_options(max_retries=0) if callable(with_options) else client


def guarded_create(ticket: Ticket, client, request_kwargs: dict):
    """Jeden pokus = právě jeden HTTP požadavek (SDK bez vlastních retry) + vyrovnání rezervace: chyba → 0 tokenů
    (volání zůstává započtené) a výjimka letí dál beze změny; úspěch → `usage.total_tokens` (chybí-li, zůstane odhad)."""
    try:
        raw = without_sdk_retries(client).chat.completions.with_raw_response.create(**request_kwargs)
    except BaseException:
        settle(ticket, 0)
        raise
    try:  # `parse()` SDK výsledek cachuje – ai.py ho pak volá znovu bez dalšího požadavku
        tokens = getattr(getattr(raw.parse(), "usage", None), "total_tokens", None)
    except Exception:  # noqa: BLE001 – chybu parsování ohlásí ai.py, tady jen necháme odhad
        tokens = None
    settle(ticket, tokens or ticket.reserved_tokens)
    return raw


def settle(ticket: Ticket | None, actual_tokens: int | None) -> None:
    """Po pokusu: odhad tokenů → skutečná spotřeba (None/0 = provider nic nezpracoval). Volání zůstává započtené.
    Nikdy nevyhodí výjimku (odpověď uživateli už je)."""
    if ticket is None:
        return
    delta = max(0, int(actual_tokens or 0)) - ticket.reserved_tokens
    if delta == 0:
        return
    try:
        db = _factory()()
    except Exception:  # noqa: BLE001
        log.warning("ai_budget settle skipped", exc_info=True)
        return
    try:
        db.execute(update(AiUsageCounter).where(AiUsageCounter.period.in_(ticket.periods))
                   .values(tokens=AiUsageCounter.tokens + delta, updated_at=utc_now()))
        db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()
        log.warning("ai_budget settle failed", exc_info=True)
    finally:
        db.close()


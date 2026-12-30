"""MRK-143: připojení Google účtu pro zápis do vyhrazeného kalendáře „Standa Hub“ (docs/google-calendar-write.md).

Tento modul připojí účet a připraví kalendář; zápis rozvrhu je v `google_projection.py` (MRK-144).

- Scope výhradně `calendar.app.created`: aplikace vidí a mění jen kalendáře, které sama vytvořila.
- OAuth klient (`GOOGLE_OAUTH_CLIENT_ID` / `_SECRET`) jen v chráněném env souboru. Autorizace = Desktop / loopback
  s PKCE: uživatel otevře odkaz, Google ho přesměruje na `http://127.0.0.1:<port>/?code=…` a adresu (nebo samotný
  kód) vloží do Hubu, případně ji zachytí skript `scripts/google_calendar_authorize.py`.
- Refresh token a ID kalendáře jsou v souboru `GOOGLE_CALENDAR_STATE_FILE` s právy 0600, **mimo DB** (není v zálohách
  DB ani v dumpech). Token nikdy nejde do API odpovědi, logu, Aktivity ani kontextu LLM – ven jen `status()`.
- `invalid_grant` (odvolaný / prošlý token) → stav „odpojeno“, záznam v Aktivitě. Nic se tiše nezahodí.
- Odpojení zapomene token, ID kalendáře zůstane (po novém připojení se stejný kalendář použije znovu).
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import secrets
import time
from datetime import datetime
from urllib.parse import parse_qs, quote, urlencode, urlparse

from sqlalchemy.orm import Session

import integration_status
from activity_service import log_activity
from env_config import env_str
from integration_models import IntegrationSyncState
from time_utils import utc_now

log = logging.getLogger("standa_hub.google_calendar")

SCOPE = "https://www.googleapis.com/auth/calendar.app.created"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
API_URL = "https://www.googleapis.com/calendar/v3"
CALENDAR_NAME = "Standa Hub"
STATUS_KEY = "google_calendar_write"
DEFAULT_REDIRECT_URI = "http://127.0.0.1:8765/"
PENDING_TTL_SECONDS = 15 * 60
PENDING_MAX = 5
TIMEOUT_SECONDS = 15
AREA = "calendar"

ERROR_TEXT = {
    "not_configured": "Zápis do Google Kalendáře není nastavený (OAuth klient a soubor pro token v env).",
    "invalid_grant": "Google přístup odvolal nebo vypršel – připoj účet znovu.",
    "invalid_code": "Kód z Googlu se nepodařilo přečíst – vlož celou adresu, na kterou tě Google přesměroval.",
    "expired_request": "Žádost o připojení vypršela – začni znovu tlačítkem Připojit.",
    "rejected": "Google požadavek odmítl (nastavení OAuth klienta).",
    "rate_limited": "Google je teď přetížený – zkus to za chvíli.",
    "unavailable": "Google nedostupný – zkus to později.",
    "not_connected": "Google účet není připojený.",
    "state_file": "Soubor pro token nejde zapsat – zkontroluj GOOGLE_CALENDAR_STATE_FILE.",
}


class GoogleError(Exception):
    """Chyba Google API jen jako kategorie (nikdy text odpovědi)."""

    def __init__(self, category: str):
        super().__init__(category)
        self.category = category


class GoogleWriteError(Exception):
    def __init__(self, status: int, category: str):
        super().__init__(category)
        self.status = status
        self.category = category
        self.message = ERROR_TEXT.get(category, ERROR_TEXT["unavailable"])


# ---------- konfigurace a soubor se stavem ----------


def client_id() -> str:
    return env_str("GOOGLE_OAUTH_CLIENT_ID")


def client_secret() -> str:
    return env_str("GOOGLE_OAUTH_CLIENT_SECRET")


def redirect_uri() -> str:
    return env_str("GOOGLE_OAUTH_REDIRECT_URI", DEFAULT_REDIRECT_URI)


def state_file() -> str:
    return env_str("GOOGLE_CALENDAR_STATE_FILE")


def configured() -> bool:
    return bool(client_id() and client_secret() and state_file())


def load_state() -> dict:
    path = state_file()
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        log.warning("google calendar state file unreadable")
        return {}


def save_state(data: dict) -> None:
    """Atomický zápis s právy 0600 (soubor nikdy nevznikne čitelný pro ostatní)."""
    path = state_file()
    if not path:
        raise GoogleWriteError(503, "not_configured")
    tmp = f"{path}.tmp"
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except OSError:
        log.warning("google calendar state file not writable")
        raise GoogleWriteError(500, "state_file") from None


# ---------- HTTP klient (v testech fake) ----------


class GoogleClient:
    """Tenký klient Google OAuth + Calendar v3. Vrací jen to, co Hub potřebuje; chyby jako kategorie."""

    def _request(self, method: str, url: str, **kw):
        import httpx

        try:
            resp = httpx.request(method, url, timeout=TIMEOUT_SECONDS, **kw)
        except httpx.HTTPError as exc:
            log.warning("google request failed: %s", type(exc).__name__)
            raise GoogleError("unavailable") from None
        if resp.status_code == 400 and url == TOKEN_URL:
            try:
                err = resp.json().get("error")
            except ValueError:
                err = None
            raise GoogleError("invalid_grant" if err == "invalid_grant" else "invalid_code")
        if resp.status_code == 429:
            raise GoogleError("rate_limited")
        if resp.status_code >= 500:
            raise GoogleError("unavailable")
        if resp.status_code in (401, 403):
            raise GoogleError("rejected")
        return resp

    def exchange_code(self, code: str, verifier: str) -> str:
        resp = self._request("POST", TOKEN_URL, data={
            "code": code, "client_id": client_id(), "client_secret": client_secret(), "code_verifier": verifier,
            "redirect_uri": redirect_uri(), "grant_type": "authorization_code"})
        token = (resp.json() or {}).get("refresh_token")
        if not token:
            raise GoogleError("invalid_code")
        return token

    def access_token(self, refresh_token: str) -> str:
        resp = self._request("POST", TOKEN_URL, data={
            "refresh_token": refresh_token, "client_id": client_id(), "client_secret": client_secret(),
            "grant_type": "refresh_token"})
        token = (resp.json() or {}).get("access_token")
        if not token:
            raise GoogleError("unavailable")
        return token

    def calendar_exists(self, access: str, calendar_id: str) -> bool:
        resp = self._request("GET", f"{API_URL}/calendars/{calendar_id}", headers={"Authorization": f"Bearer {access}"})
        if resp.status_code == 404:
            return False
        return resp.status_code == 200

    def create_calendar(self, access: str, summary: str) -> str:
        resp = self._request("POST", f"{API_URL}/calendars", headers={"Authorization": f"Bearer {access}"},
                             json={"summary": summary, "timeZone": "Europe/Prague"})
        cal_id = (resp.json() or {}).get("id")
        if resp.status_code != 200 or not cal_id:
            raise GoogleError("unavailable")
        return cal_id

    # ---------- události (MRK-144) – vrací jen id, iCalUID, etag, status a soukromé vlastnosti Hubu ----------

    def _events(self, cal_id: str, suffix: str = "") -> str:
        return f"{API_URL}/calendars/{quote(cal_id, safe='')}/events{suffix}"

    @staticmethod
    def _slim(data: dict) -> dict:
        return {k: data.get(k) for k in ("id", "iCalUID", "etag", "status", "extendedProperties", "recurringEventId")}

    def _event_call(self, method: str, url: str, access: str, **kw) -> dict | None:
        resp = self._request(method, url, headers={"Authorization": f"Bearer {access}"}, **kw)
        if resp.status_code == 409:
            raise GoogleError("conflict")
        if resp.status_code in (404, 410):
            raise GoogleError("not_found")
        if resp.status_code >= 400:
            raise GoogleError("rejected")
        return self._slim(resp.json() or {}) if resp.status_code != 204 and resp.content else None

    def insert_event(self, access: str, cal_id: str, body: dict) -> dict:
        return self._event_call("POST", self._events(cal_id), access, json=body)

    def update_event(self, access: str, cal_id: str, event_id: str, body: dict) -> dict:
        return self._event_call("PUT", self._events(cal_id, f"/{event_id}"), access, json=body)

    def get_event(self, access: str, cal_id: str, event_id: str) -> dict:
        return self._event_call("GET", self._events(cal_id, f"/{event_id}"), access)

    def update_instance(self, access: str, cal_id: str, event_id: str, original_utc: str, body: dict) -> dict:
        """Jeden výskyt opakované události: id instance = `<eventId>_<YYYYMMDDTHHMMSSZ>` původního začátku."""
        return self._event_call("PUT", self._events(cal_id, f"/{event_id}_{original_utc}"), access, json=body)

    def delete_event(self, access: str, cal_id: str, event_id: str) -> None:
        try:
            self._event_call("DELETE", self._events(cal_id, f"/{event_id}"), access)
        except GoogleError as err:
            if err.category != "not_found":  # už smazaná = cíl splněn
                raise

    def list_events(self, access: str, cal_id: str, hub_kind: str) -> list[dict]:
        out: list[dict] = []
        token = None
        while True:
            params = {"privateExtendedProperty": f"hub_kind={hub_kind}", "maxResults": 250}
            if token:
                params["pageToken"] = token
            resp = self._request("GET", self._events(cal_id), headers={"Authorization": f"Bearer {access}"},
                                 params=params)
            if resp.status_code >= 400:
                raise GoogleError("rejected")
            data = resp.json() or {}
            out.extend(self._slim(e) for e in data.get("items") or [] if e.get("status") != "cancelled")
            token = data.get("nextPageToken")
            if not token:
                return out


_client: GoogleClient | None = None


def client() -> GoogleClient:
    return _client or GoogleClient()


# ---------- autorizace (PKCE) ----------

_pending: dict[str, tuple[str, float]] = {}


def _prune(now: float) -> None:
    for key, (_v, created) in list(_pending.items()):
        if now - created > PENDING_TTL_SECONDS:
            _pending.pop(key, None)
    while len(_pending) >= PENDING_MAX:
        _pending.pop(min(_pending, key=lambda k: _pending[k][1]))


def authorize_url(now: float | None = None) -> dict:
    """Odkaz na souhlas Google (offline přístup, PKCE S256). Ověřovací kód zůstává jen v paměti procesu."""
    if not configured():
        raise GoogleWriteError(503, "not_configured")
    now = time.monotonic() if now is None else now
    _prune(now)
    state = secrets.token_urlsafe(16)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    _pending[state] = (verifier, now)
    query = urlencode({"client_id": client_id(), "redirect_uri": redirect_uri(), "response_type": "code",
                       "scope": SCOPE, "access_type": "offline", "prompt": "consent", "state": state,
                       "code_challenge": challenge, "code_challenge_method": "S256"})
    return {"url": f"{AUTH_URL}?{query}", "redirect_uri": redirect_uri()}


def parse_response(text: str) -> tuple[str, str | None]:
    """Z přesměrované adresy (`…/?state=…&code=…`) nebo samotného kódu → (kód, state)."""
    raw = (text or "").strip()
    if not raw:
        raise GoogleWriteError(422, "invalid_code")
    if "code=" in raw:
        qs = parse_qs(urlparse(raw).query or raw.split("?", 1)[-1])
        if qs.get("error"):
            raise GoogleWriteError(422, "invalid_code")
        code = (qs.get("code") or [""])[0]
        state = (qs.get("state") or [None])[0]
        if not code:
            raise GoogleWriteError(422, "invalid_code")
        return code, state
    if " " in raw or len(raw) > 512:
        raise GoogleWriteError(422, "invalid_code")
    return raw, None


def _verifier(state: str | None, now: float) -> str:
    _prune(now)
    if state is not None:
        item = _pending.pop(state, None)
        if item is None:
            raise GoogleWriteError(409, "expired_request")
        return item[0]
    if len(_pending) != 1:  # samotný kód bez state jde přiřadit jen k jediné čekající žádosti
        raise GoogleWriteError(409, "expired_request")
    return _pending.pop(next(iter(_pending)))[0]


# ---------- připojení, ověření, odpojení ----------


def _fail(db: Session, category: str, status: int = 503) -> GoogleWriteError:
    integration_status.note(db, STATUS_KEY, False, category)
    return GoogleWriteError(status, category)


def _ensure_calendar(access: str, state: dict) -> str:
    cal_id = state.get("calendar_id")
    if cal_id and client().calendar_exists(access, cal_id):
        return cal_id
    return client().create_calendar(access, CALENDAR_NAME)


def connect(db: Session, response: str, *, user_context: str | None = "manual", now: float | None = None) -> dict:
    """Dokončí autorizaci: kód → refresh token → kalendář „Standa Hub“ (existující se použije znovu)."""
    if not configured():
        raise GoogleWriteError(503, "not_configured")
    code, state = parse_response(response)
    verifier = _verifier(state, time.monotonic() if now is None else now)
    try:
        refresh = client().exchange_code(code, verifier)
        access = client().access_token(refresh)
        data = load_state()
        cal_id = _ensure_calendar(access, data)
    except GoogleError as err:
        raise _fail(db, err.category, 422 if err.category in ("invalid_code", "invalid_grant") else 503) from None
    reused = cal_id == data.get("calendar_id")
    save_state({**data, "refresh_token": refresh, "calendar_id": cal_id, "connected_at": utc_now().isoformat()})
    integration_status.note(db, STATUS_KEY, True)
    log_activity(db, AREA, "google_connected",
                 f"Google Kalendář připojen – kalendář „{CALENDAR_NAME}“ {'nalezen' if reused else 'vytvořen'}",
                 entity_type="google_calendar", user_context=user_context,
                 dedupe_key=f"{AREA}:google_connected:{secrets.token_hex(8)}")
    return status(db)


def _mark_disconnected(db: Session, reason: str, user_context: str | None) -> None:
    data = load_state()
    if "refresh_token" in data:
        data.pop("refresh_token")
        save_state(data)
    summary = ("Google Kalendář odpojen – přístup odvolán nebo vypršel" if reason == "invalid_grant"
               else "Google Kalendář odpojen")
    log_activity(db, AREA, "google_disconnected", summary, entity_type="google_calendar",
                 delta={"reason": {"old": None, "new": reason}}, user_context=user_context,
                 dedupe_key=f"{AREA}:google_disconnected:{secrets.token_hex(8)}")


def access(db: Session) -> tuple[str, str]:
    """(access token, ID kalendáře) pro navazující synchronizaci (MRK-144). `invalid_grant` = odpojeno."""
    data = load_state()
    if not configured() or not data.get("refresh_token"):
        raise GoogleWriteError(409, "not_connected")
    try:
        token = client().access_token(data["refresh_token"])
        cal_id = _ensure_calendar(token, data)
    except GoogleError as err:
        if err.category == "invalid_grant":
            _mark_disconnected(db, "invalid_grant", "system")
        raise _fail(db, err.category) from None
    if cal_id != data.get("calendar_id"):
        save_state({**data, "calendar_id": cal_id})
    return token, cal_id


def check(db: Session) -> dict:
    """Ruční ověření připojení (tlačítko „Ověřit“) – obnoví access token a zkontroluje kalendář."""
    access(db)
    integration_status.note(db, STATUS_KEY, True)
    return status(db)


def disconnect(db: Session, *, user_context: str | None = "manual") -> dict:
    if not load_state().get("refresh_token"):
        return status(db)
    _mark_disconnected(db, "manual", user_context)
    return status(db)


# ---------- stav (jediné, co jde ven) ----------


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value else None


def status(db: Session) -> dict:
    data = load_state() if configured() else {}
    row = db.get(IntegrationSyncState, STATUS_KEY)
    connected = bool(data.get("refresh_token"))
    error = row.last_error if row is not None and row.consecutive_failures else None
    return {
        "configured": configured(),
        "connected": connected,
        "calendar_ready": connected and bool(data.get("calendar_id")),
        "calendar_name": CALENDAR_NAME,
        "last_sync_at": None,  # doplní google_projection.status (MRK-144)
        "last_check_at": _iso(row.last_success_at) if row is not None else None,
        "error": error,
        "error_text": ERROR_TEXT.get(error) if error else None,
    }

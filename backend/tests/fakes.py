"""Sdílené test doubles (Roadmap 3.5) – testy je importují odsud, ne z jiných testovacích modulů.

- FakeGroq: lokální HTTP fake Groq (httpx.MockTransport) za skutečným OpenAI SDK – žádná síť, žádný reálný Groq.
- completion / groq_error: tvar odpovědí OpenAI-kompatibilního API.
- FakeProvider: doručovací kanál (Phase E) s předem danými výsledky.
"""
import json


def completion(content, finish="stop", refusal=None, reasoning=150):
    return {
        "id": "chatcmpl-fake", "object": "chat.completion", "created": 0, "model": "openai/gpt-oss-120b",
        "choices": [{"index": 0, "finish_reason": finish,
                     "message": {"role": "assistant", "content": content, "refusal": refusal}}],
        "usage": {"prompt_tokens": 900, "completion_tokens": 400, "total_tokens": 1300,
                  "completion_tokens_details": {"reasoning_tokens": reasoning}},
    }


def groq_error(status, message, code=None):
    return status, {"error": {"message": message, "type": "invalid_request_error", "code": code}}


class FakeGroq:
    """Odpovědi (status, body) v pořadí; po vyčerpání `default_response()` (podtřídy ji mohou přepsat)."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def default_response(self):
        raise AssertionError("FakeGroq: žádná další připravená odpověď")

    def handler(self, request):
        import httpx

        self.requests.append(json.loads(request.content))
        status, body = self.responses.pop(0) if self.responses else self.default_response()
        if isinstance(body, str):
            return httpx.Response(status, text=body, headers={"content-type": "text/plain"})
        return httpx.Response(status, json=body)

    def client(self):
        import httpx
        from openai import OpenAI

        return OpenAI(api_key="test", base_url="http://groq.fake/openai/v1", max_retries=0,
                      http_client=httpx.Client(transport=httpx.MockTransport(self.handler)))


class FakeProvider:
    """Kanál s předem danými výsledky. targets = [(id, od kdy)]."""

    def __init__(self, channel="fake", targets=((1, None),), results=None):
        self.channel = channel
        self._targets = list(targets)
        self.results = list(results or [])
        self.calls = []

    def is_configured(self):
        return True

    def targets(self, db):
        return list(self._targets)

    def send(self, db, target_id, message, dedupe_key):
        import delivery_service as ds

        self.calls.append((target_id, message, dedupe_key))
        outcome = self.results.pop(0) if self.results else ds.DeliveryResult(True, message_id="m1")
        if isinstance(outcome, Exception):
            raise outcome
        if callable(outcome):
            return outcome(target_id)
        return outcome


class FakeGoogleCalendar:
    """MRK-143: fake Google OAuth + Calendar v3 (bez sítě). Tokeny jsou rozpoznatelné řetězce, aby šlo ověřit, že se
    nikde neobjeví. `fail` = {metoda: kategorie chyby} pro další volání té metody."""

    REFRESH = "1//refresh-SECRET-token"
    ACCESS = "ya29.access-SECRET-token"

    def __init__(self):
        self.calendars: dict[str, str] = {}
        self.calls: list[tuple] = []
        self.fail: dict[str, str] = {}
        self.revoked = False

    def _maybe_fail(self, name):
        from modules.calendar.google_write import GoogleError
        category = self.fail.pop(name, None)
        if category:
            raise GoogleError(category)

    def exchange_code(self, code, verifier):
        self.calls.append(("exchange_code", code, bool(verifier)))
        self._maybe_fail("exchange_code")
        self.revoked = False
        return self.REFRESH

    def access_token(self, refresh_token):
        from modules.calendar.google_write import GoogleError
        self.calls.append(("access_token",))
        self._maybe_fail("access_token")
        if self.revoked or refresh_token != self.REFRESH:
            raise GoogleError("invalid_grant")
        return self.ACCESS

    def calendar_exists(self, access, calendar_id):
        self.calls.append(("calendar_exists", calendar_id))
        self._maybe_fail("calendar_exists")
        return calendar_id in self.calendars

    def create_calendar(self, access, summary):
        self.calls.append(("create_calendar", summary))
        self._maybe_fail("create_calendar")
        cal_id = f"hub{len(self.calendars) + 1}@group.calendar.google.com"
        self.calendars[cal_id] = summary
        return cal_id

    # ---------- MRK-144: události (stav jako v Googlu: smazaná zůstane jako `cancelled`, update ji oživí) ----------

    def _etag(self):
        self._etags = getattr(self, "_etags", 0) + 1
        return f'"etag-{self._etags}"'

    @property
    def events(self) -> dict:
        if not hasattr(self, "_events"):
            self._events, self.instances = {}, {}
        return self._events

    def _check(self, access, cal_id, name):
        from modules.calendar.google_write import GoogleError
        self.calls.append((name,))
        self._maybe_fail(name)
        if access != self.ACCESS or cal_id not in self.calendars:
            raise GoogleError("not_found")

    def _public(self, ev):
        return {k: ev.get(k) for k in ("id", "iCalUID", "etag", "status", "extendedProperties", "recurringEventId")}

    def insert_event(self, access, cal_id, body):
        from modules.calendar.google_write import GoogleError
        self._check(access, cal_id, "insert_event")
        if body["id"] in self.events:
            raise GoogleError("conflict")
        self.events[body["id"]] = {**body, "iCalUID": f"{body['id']}@google.com", "etag": self._etag()}
        return self._public(self.events[body["id"]])

    def update_event(self, access, cal_id, event_id, body):
        from modules.calendar.google_write import GoogleError
        self._check(access, cal_id, "update_event")
        if event_id not in self.events:
            raise GoogleError("not_found")
        prev = self.events[event_id]
        self.events[event_id] = {**body, "id": event_id, "iCalUID": prev["iCalUID"], "etag": self._etag()}
        if prev.get("start") != body.get("start") or prev.get("recurrence") != body.get("recurrence"):
            # jako Google: změna času / opakování série zahodí upravené výskyty
            for key in [k for k in self.instances if k[0] == event_id]:
                self.instances.pop(key)
        return self._public(self.events[event_id])

    def get_event(self, access, cal_id, event_id):
        from modules.calendar.google_write import GoogleError
        self._check(access, cal_id, "get_event")
        if event_id not in self.events:
            raise GoogleError("not_found")
        return self._public(self.events[event_id])

    def update_instance(self, access, cal_id, event_id, original_utc, body):
        from modules.calendar.google_write import GoogleError
        self._check(access, cal_id, "update_instance")
        master = self.events.get(event_id)
        if master is None or master.get("status") == "cancelled":
            raise GoogleError("not_found")
        self.instances[(event_id, original_utc)] = dict(body)
        master["etag"] = self._etag()  # jako Google: úprava výskytu změní etag série
        return {"id": f"{event_id}_{original_utc}", "etag": self._etag(), "status": body.get("status")}

    def delete_event(self, access, cal_id, event_id):
        self._check(access, cal_id, "delete_event")
        if event_id in self.events:
            self.events[event_id]["status"] = "cancelled"
            self.events[event_id]["etag"] = self._etag()

    def list_events(self, access, cal_id, hub_kind):
        self._check(access, cal_id, "list_events")
        out = []
        for ev in self.events.values():
            if ev.get("status") == "cancelled":
                continue
            if ((ev.get("extendedProperties") or {}).get("private") or {}).get("hub_kind") == hub_kind:
                out.append(self._public(ev))
                for (eid, suffix), inst in self.instances.items():
                    if eid == ev["id"]:
                        out.append({"id": f"{eid}_{suffix}", "recurringEventId": eid, "etag": "x",
                                    "status": inst.get("status"), "extendedProperties": ev.get("extendedProperties")})
        return out

    def edit_manually(self, event_id, **fields):
        """Ruční úprava v Google Kalendáři (jiný etag)."""
        self.events[event_id].update(fields)
        self.events[event_id]["etag"] = self._etag()

    def active(self):
        return {k: v for k, v in self.events.items() if v.get("status") != "cancelled"}

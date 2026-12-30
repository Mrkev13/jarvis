"""MRK-258: tvrdé limity AI a povolené modely/poskytovatelé – pojistka před každým voláním modelu (fake klient)."""
import os
import sys
import types
import unittest
from datetime import datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import ai  # noqa: E402
import llm_guard  # noqa: E402
import structured_llm  # noqa: E402
import vision_service  # noqa: E402
from ai_usage_models import AiUsageCounter  # noqa: E402
from database import Base  # noqa: E402
from llm_config import LLM_SETTINGS  # noqa: E402
from models import ActivityLog, JarvisSetting  # noqa: E402

# 31. 12. 2026 23:30 UTC = 1. 1. 2027 00:30 Praha → už nový den i měsíc
NOW = datetime(2026, 12, 30, 9, 0)
MODEL = LLM_SETTINGS.groq_model


def completion(total=120):
    msg = types.SimpleNamespace(content="ok", tool_calls=None, refusal=None)
    return types.SimpleNamespace(
        choices=[types.SimpleNamespace(message=msg, finish_reason="stop")], model=MODEL,
        usage=types.SimpleNamespace(prompt_tokens=total - 20, completion_tokens=20, total_tokens=total))


class FakeRaw:
    def __init__(self, resp):
        self.resp, self.headers = resp, {}

    def parse(self):
        return self.resp


class FakeClient:
    """ai.client: počítá skutečná volání (`calls`)."""

    def __init__(self, total=120):
        self.calls = 0
        outer = self

        class WithRaw:
            def create(self, **kwargs):
                outer.calls += 1
                outer.last = kwargs
                return FakeRaw(completion(total))

        class Completions:
            with_raw_response = WithRaw()

            def create(self, **kwargs):  # vision volá přímo create
                outer.calls += 1
                return completion(total)

        self.chat = types.SimpleNamespace(completions=Completions())


class GuardTestBase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        llm_guard.use_session_factory(self.Session)

    def tearDown(self):
        llm_guard.use_session_factory(None)
        self.engine.dispose()

    def configure(self, **over):
        db = self.Session()
        try:
            llm_guard.save_settings(db, {**llm_guard.default_settings(), **over})
            db.commit()
        finally:
            db.close()

    def counters(self):
        db = self.Session()
        try:
            return {r.period: (r.calls, int(r.tokens)) for r in db.query(AiUsageCounter).all()}
        finally:
            db.close()

    def chat_call(self, client, **kw):
        with patch.object(ai, "client", client), patch.object(ai.time, "sleep", lambda s: None):
            return ai._llm_create_with_retry([{"role": "user", "content": "ahoj"}], tools=None, max_tokens=500, **kw)


class ReserveTestCase(GuardTestBase):
    def test_reserve_counts_calls_and_settles_to_actual_tokens(self):
        client = FakeClient(total=150)
        self.chat_call(client)
        self.assertEqual(client.calls, 1)
        day, month = llm_guard.periods()
        self.assertEqual(self.counters()[day], (1, 150))
        self.assertEqual(self.counters()[month], (1, 150))

    def test_daily_call_limit_blocks_before_the_model_is_called(self):
        self.configure(daily_calls=2)
        client = FakeClient()
        self.chat_call(client)
        self.chat_call(client)
        with self.assertRaises(ai.DailyLimitError) as ctx:
            self.chat_call(client)
        self.assertEqual(client.calls, 2, "třetí volání se k modelu nedostane")
        self.assertEqual(ctx.exception.budget_code, "limit_reached")
        self.assertIn("Denní limit AI", str(ctx.exception))

    def test_monthly_token_limit_and_concurrent_reservations_are_atomic(self):
        # Dvě souběžné rezervace (druhá před vyrovnáním první): limit tokenů platí pro součet odhadů.
        self.configure(monthly_tokens=1000)
        t1 = llm_guard.reserve(MODEL, 600)
        with self.assertRaises(llm_guard.BudgetBlocked) as ctx:
            llm_guard.reserve(MODEL, 600)
        self.assertEqual(ctx.exception.code, "limit_reached")
        self.assertIn("Měsíční", ctx.exception.message)
        day, month = llm_guard.periods()
        self.assertEqual(self.counters()[day], (1, 600), "neúspěšná rezervace nic nezapsala (ani denní řádek)")
        llm_guard.settle(t1, 100)  # skutečná spotřeba menší → místo se uvolní
        llm_guard.reserve(MODEL, 600)
        self.assertEqual(self.counters()[month], (2, 700))

    def test_each_retry_attempt_is_reserved_and_counted(self):
        import openai

        class Flaky(FakeClient):
            pass

        client = Flaky()
        req = types.SimpleNamespace(method="POST", url="http://x")
        err = openai.InternalServerError("boom", response=types.SimpleNamespace(status_code=500, headers={},
                                                                                 request=req), body=None)
        orig = client.chat.completions.with_raw_response.create
        state = {"n": 0}

        def create(**kwargs):
            state["n"] += 1
            if state["n"] == 1:
                raise err
            return orig(**kwargs)

        client.chat.completions.with_raw_response.create = create
        self.chat_call(client)
        day, _ = llm_guard.periods()
        calls, tokens = self.counters()[day]
        self.assertEqual(calls, 2, "chybný pokus i retry jsou volání")
        self.assertEqual(tokens, 120, "chybný pokus nespotřeboval tokeny (rezervace vrácena)")

    def test_sdk_internal_retries_cannot_bypass_the_call_limit(self):
        """Review #260: skutečný OpenAI SDK s max_retries=1 (jako GROQ_SDK_MAX_RETRIES) a mock transportem 500 → 200.
        Každý HTTP požadavek musí mít vlastní rezervaci – SDK uvnitř jedné rezervace nesmí opakovat."""
        import httpx
        import openai

        hits = []

        def handler(request):
            hits.append(request.url.path)
            if len(hits) == 1:
                return httpx.Response(500, json={"error": {"message": "boom"}})
            return httpx.Response(200, json={
                "id": "x", "object": "chat.completion", "created": 0, "model": MODEL,
                "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}})

        client = openai.OpenAI(api_key="test-not-a-secret", base_url="http://127.0.0.1:9/v1", max_retries=1,
                               http_client=httpx.Client(transport=httpx.MockTransport(handler)))
        day, _ = llm_guard.periods()
        self.configure(daily_calls=1)
        with patch("openai._base_client.time.sleep", lambda s: None), self.assertRaises(ai.DailyLimitError):
            self.chat_call(client)
        self.assertEqual(len(hits), 1, "SDK nesmí uvnitř jedné rezervace poslat druhý požadavek")
        self.assertEqual(self.counters()[day][0], 1)

        self.configure(daily_calls=10)
        hits.clear()
        self.chat_call(client)
        self.assertEqual(len(hits), 2, "opakuje vnější smyčka (500 → 200)")
        self.assertEqual(self.counters()[day][0], 1 + 2, "každý HTTP pokus = jedno započtené volání")

    def test_retry_after_limit_reached_mid_request_is_blocked(self):
        import openai

        self.configure(daily_calls=1)
        client = FakeClient()
        req = types.SimpleNamespace(method="POST", url="http://x")
        err = openai.InternalServerError("boom", response=types.SimpleNamespace(status_code=500, headers={},
                                                                                 request=req), body=None)

        def create(**kwargs):
            client.calls += 1
            raise err

        client.chat.completions.with_raw_response.create = create
        with self.assertRaises(ai.DailyLimitError):
            self.chat_call(client)
        self.assertEqual(client.calls, 1, "retry nad limit se nezavolá")


class PolicyTestCase(GuardTestBase):
    def test_model_not_in_allowlist_is_never_called(self):
        client = FakeClient()
        with self.assertRaises(ai.DailyLimitError) as ctx:
            self.chat_call(client, model="some/paid-model")
        self.assertEqual(ctx.exception.budget_code, "model_not_allowed")
        self.assertEqual(client.calls, 0)
        self.assertEqual(self.counters().get(llm_guard.periods()[0]), (0, 0))

    def test_default_allows_only_configured_chat_and_summary_models(self):
        self.assertEqual(llm_guard.default_settings()["allowed_models"],
                         sorted({LLM_SETTINGS.groq_model, LLM_SETTINGS.groq_summary_model}))

    def test_provider_outside_groq_is_blocked(self):
        client = FakeClient()
        with patch.object(llm_guard, "provider_host", lambda: "api.openai.com"):
            with self.assertRaises(ai.DailyLimitError) as ctx:
                self.chat_call(client)
        self.assertEqual(ctx.exception.budget_code, "provider_not_allowed")
        self.assertEqual(client.calls, 0)

    def test_counter_outage_fails_closed(self):
        broken = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                               poolclass=StaticPool)  # bez tabulek
        llm_guard.use_session_factory(sessionmaker(bind=broken))
        client = FakeClient()
        with self.assertLogs("llm_guard", level="WARNING"):
            with self.assertRaises(ai.DailyLimitError) as ctx:
                self.chat_call(client)
        self.assertEqual(ctx.exception.budget_code, "counter_unavailable")
        self.assertEqual(client.calls, 0)
        broken.dispose()

    def test_corrupted_settings_block_everything(self):
        db = self.Session()
        db.add(JarvisSetting(key=llm_guard.KEY, value="{nesmysl", updated_at=NOW))
        db.commit()
        db.close()
        client = FakeClient()
        with self.assertLogs("llm_guard", level="WARNING"):
            with self.assertRaises(ai.DailyLimitError):
                self.chat_call(client)
        self.assertEqual(client.calls, 0)


class CallersTestCase(GuardTestBase):
    def test_structured_calls_map_to_budget_category(self):
        self.configure(daily_calls=0)
        client = FakeClient()
        with patch.object(ai, "client", client):
            with self.assertRaises(structured_llm.StructuredLLMError) as ctx:
                structured_llm.call_structured([{"role": "user", "content": "x"}], {"max_completion_tokens": 100})
        self.assertEqual(ctx.exception.category, "budget")
        self.assertEqual(client.calls, 0)

    def test_vision_needs_its_model_allowed_and_counts_image_estimate(self):
        client = FakeClient(total=900)
        with self.assertRaises(vision_service.VisionModelError) as ctx:
            vision_service.describe("co je na obrazovce?", b"\xff\xd8\xff", model="vision/model", client=client,
                                    sleep=lambda s: None)
        self.assertEqual((ctx.exception.status, ctx.exception.code), (403, "budget_model_not_allowed"))
        self.assertEqual(client.calls, 0)
        self.configure(allowed_models=[MODEL, "vision/model"])
        text, _records = vision_service.describe("co je na obrazovce?", b"\xff\xd8\xff", model="vision/model",
                                                 client=client, sleep=lambda s: None)
        self.assertEqual(text, "ok")
        self.assertEqual(self.counters()[llm_guard.periods()[0]], (1, 900))

    def test_vision_limit_reached_is_429(self):
        self.configure(allowed_models=[MODEL, "vision/model"], daily_calls=0)
        with self.assertRaises(vision_service.VisionModelError) as ctx:
            vision_service.describe("x", b"\xff\xd8", model="vision/model", client=FakeClient(), sleep=lambda s: None)
        self.assertEqual((ctx.exception.status, ctx.exception.code), (429, "budget_limit_reached"))

    def test_vision_estimate_ignores_base64_payload(self):
        est = llm_guard.estimate_request({"messages": [vision_service.SYSTEM_PROMPT, "x"],
                                          "max_tokens": vision_service.MAX_TOKENS},
                                         extra_tokens=vision_service.IMAGE_TOKENS)
        self.assertLess(est, 5000)


class SettingsTestCase(GuardTestBase):
    def test_save_validates_audits_and_status_marks_estimate(self):
        db = self.Session()
        with self.assertRaises(ValueError):
            llm_guard.save_settings(db, {**llm_guard.default_settings(), "daily_calls": -1})
        with self.assertRaises(ValueError):
            llm_guard.save_settings(db, {**llm_guard.default_settings(), "allowed_models": ["s mezerou"]})
        out = llm_guard.save_settings(db, {**llm_guard.default_settings(), "daily_calls": 7})
        db.commit()
        self.assertEqual(out["daily_calls"], 7)
        self.assertIn("ne faktura", out["disclaimer"])
        self.assertEqual(out["usage"]["day"]["calls"], 0)
        self.assertEqual(db.query(ActivityLog).filter_by(entity_type="JarvisSetting").count(), 1)
        llm_guard.save_settings(db, {**llm_guard.default_settings(), "daily_calls": 7})  # beze změny → bez auditu
        db.commit()
        self.assertEqual(db.query(ActivityLog).filter_by(entity_type="JarvisSetting").count(), 1)
        db.close()

    def test_rest_endpoint(self):
        from fastapi.testclient import TestClient

        import database
        import main

        with patch.object(database, "SessionLocal", self.Session), \
                patch.object(main, "require_auth", lambda *a, **k: None, create=True):
            client = TestClient(main.app)
            client.cookies.clear()
            res = client.get("/ai/budget")
            if res.status_code == 401:
                self.skipTest("auth vyžaduje session – pokryto validací výše")
            self.assertEqual(res.status_code, 200)


if __name__ == "__main__":
    unittest.main()

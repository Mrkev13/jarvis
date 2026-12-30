"""MRK-248: historie doručení podle zařízení – pokusy (první / automatické / ruční opakování) s kategorií chyby,
potvrzení ze zařízení (zobrazeno, kliknuto) odlišené od předání push službě a od přečtení v aplikaci, žádný obsah
upozornění v diagnostice, omezená retence. Simulované selhání a opakování bez duplicitní notifikace. Bez sítě."""
import json
import os
import sys
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import delivery_history as dh  # noqa: E402
import delivery_service as ds  # noqa: E402
import main  # noqa: E402
import reminder_service as rs  # noqa: E402
from database import Base  # noqa: E402
from delivery_models import DeliveryEvent  # noqa: E402
from models import Delivery, Notification, PushSubscription  # noqa: E402
from tests.fakes import FakeProvider  # noqa: E402

NOW = datetime(2026, 10, 4, 12, 0)
UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36"
SECRET_TITLE = "Lék na tlak – tajné"
ENDPOINT = "https://fcm.googleapis.com/fcm/send/secret-device-endpoint"


class Base_(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        db = self.Session()
        sub = PushSubscription(endpoint_hash="h" * 64, endpoint=ENDPOINT, p256dh="k", auth="a", user_agent=UA,
                               created_at=NOW - timedelta(days=1))
        db.add(sub)
        db.commit()
        self.sub_id = sub.id
        db.close()

    def tearDown(self):
        self.engine.dispose()

    def q(self, fn):
        db = self.Session()
        try:
            return fn(db)
        finally:
            db.close()

    def fire(self, title=SECRET_TITLE):
        def go(db):
            r = rs.create_from_spec(db, rs.build_spec(title, in_minutes=5, now=NOW))
            db.commit()
            rs.process_due_reminders(db, now=NOW + timedelta(minutes=5))
        self.q(go)

    def provider(self, results=None):
        return FakeProvider(channel=ds.CHANNEL_WEBPUSH, targets=((self.sub_id, None),), results=results)

    def cycle(self, p, now):
        return self.q(lambda db: ds.run_delivery_cycle(db, [p], now=now))

    def events(self):
        return self.q(lambda db: [(e.kind, e.attempt, e.trigger, e.outcome, e.error)
                                  for e in db.query(DeliveryEvent).order_by(DeliveryEvent.id)])


class AttemptHistoryTests(Base_):
    def test_failure_then_retry_traceable_without_duplicate(self):
        self.fire()
        p = self.provider([ds.DeliveryResult(False, error="http_503"), ds.DeliveryResult(True, message_id="m")])
        t0 = NOW + timedelta(minutes=6)
        self.cycle(p, t0)
        self.cycle(p, t0 + timedelta(seconds=30))  # před backoffem nic
        self.cycle(p, t0 + timedelta(minutes=2))
        self.cycle(p, t0 + timedelta(minutes=10))  # další běhy nic nepošlou
        self.assertEqual(len(p.calls), 2, "jedna notifikace, dva pokusy, žádný duplikát")
        self.assertEqual(self.q(lambda db: db.query(Delivery).count()), 1)
        self.assertEqual(self.events(), [("attempt", 1, "first", "retry", "http_503"),
                                         ("attempt", 2, "auto_retry", "sent", None)])
        d = self.q(lambda db: db.query(Delivery).one())
        self.assertEqual(p.calls[0][1]["delivery_id"], d.id, "SW dostane id pro potvrzení")

    def test_exhausted_then_manual_retry_marked(self):
        self.fire()
        p = self.provider([ds.DeliveryResult(False, error="network:Timeout")] * ds.MAX_ATTEMPTS
                          + [ds.DeliveryResult(True, message_id="m")])
        t = NOW + timedelta(minutes=6)
        for _ in range(ds.MAX_ATTEMPTS):
            self.cycle(p, t)
            t += timedelta(hours=2)
        d = self.q(lambda db: db.query(Delivery).one())
        self.assertEqual((d.status, d.last_error), ("failed", "exhausted:network:Timeout"))
        t = NOW + timedelta(hours=1)  # upozornění je pořád čerstvé (MAX_AGE 12 h)
        self.assertEqual(self.q(lambda db: (ds.requeue_failed(db, t), db.commit())[0]), 1)
        self.cycle(p, t)
        evs = self.events()
        self.assertEqual(evs[-2][3], "failed")
        self.assertEqual(evs[-1], ("attempt", ds.MAX_ATTEMPTS + 1, "manual_retry", "sent", None))
        self.assertEqual(len(p.calls), ds.MAX_ATTEMPTS + 1)

    def test_permanent_failure_recorded(self):
        self.fire()
        p = self.provider([ds.DeliveryResult(False, permanent=True, target_gone=True, error="http_410")])
        self.cycle(p, NOW + timedelta(minutes=6))
        self.assertEqual(self.events(), [("attempt", 1, "first", "failed", "http_410")])

    def test_retention_prunes_old_events_only(self):
        self.q(lambda db: (db.add_all([
            DeliveryEvent(delivery_id=1, kind="attempt", at=NOW - timedelta(days=31), attempt=1),
            DeliveryEvent(delivery_id=1, kind="shown", at=NOW - timedelta(days=29)),
        ]), db.commit()))
        self.assertEqual(self.q(lambda db: ds.prune_events(db, NOW)), 1)
        self.assertEqual([e[0] for e in self.events()], ["shown"])


class ReceiptAndViewTests(Base_):
    def sent(self):
        self.fire()
        self.cycle(self.provider(), NOW + timedelta(minutes=6))
        return self.q(lambda db: db.query(Delivery).one().id)

    def receipt(self, did, kind, now=None):
        return self.q(lambda db: (dh.record_receipt(db, did, kind, now or NOW + timedelta(minutes=7)), db.commit())[0])

    def test_stages_handed_received_opened_read(self):
        did = self.sent()
        view = lambda: self.q(lambda db: dh.history(db, NOW + timedelta(minutes=8)))["devices"][0]["deliveries"][0]  # noqa: E731
        v = view()
        self.assertEqual((v["stage"], v["received_at"], v["opened_at"]), ("handed", None, None))
        self.assertIsNotNone(v["handed_at"])
        self.assertEqual(self.receipt(did, "shown"), "recorded")
        self.assertEqual(self.receipt(did, "shown"), "duplicate", "potvrzení je idempotentní")
        self.assertEqual(view()["stage"], "received")
        self.assertEqual(self.receipt(did, "clicked"), "recorded")
        v = view()
        self.assertEqual((v["stage"], v["read_in_app"]), ("opened", False))
        self.q(lambda db: (setattr(db.query(Notification).one(), "read", True), db.commit()))
        self.assertTrue(view()["read_in_app"], "přečteno v aplikaci je samostatná informace")

    def test_click_without_shown_records_both(self):
        did = self.sent()
        self.assertEqual(self.receipt(did, "clicked"), "recorded")
        self.assertEqual([e[0] for e in self.events() if e[0] != "attempt"], ["shown", "clicked"])

    def test_receipt_rejects_unknown_unsent_old_and_bad_kind(self):
        did = self.sent()
        self.assertEqual(self.receipt(did, "read"), "invalid")
        self.assertEqual(self.receipt(999, "shown"), "unknown")
        self.assertEqual(self.receipt(did, "shown", NOW + timedelta(days=3)), "unknown", "staré potvrzení ne")
        self.q(lambda db: (setattr(db.get(Delivery, did), "status", "skipped"), db.commit()))
        self.assertEqual(self.receipt(did, "shown"), "unknown", "přeskočené doručení nikdy nic neposlalo")

    def test_receipt_for_never_attempted_delivery_is_unknown(self):
        self.fire()
        self.q(lambda db: ds.enqueue_deliveries(db, [self.provider()], NOW + timedelta(minutes=6)))
        did = self.q(lambda db: db.query(Delivery).one().id)
        self.assertEqual(self.receipt(did, "shown"), "unknown")

    def test_receipt_during_send_is_kept(self):
        """Regrese (review MRK-248): zařízení potvrdí zobrazení, ještě než provider.send vrátí odpověď (stav
        `sending`, jiná DB session) – potvrzení se nesmí ztratit a po dokončení je fáze „zobrazeno“."""
        self.fire()
        seen = []

        def send_and_receipt(target_id):
            def go(db):
                did = db.query(Delivery).one().id
                self.assertEqual(db.get(Delivery, did).status, "sending")
                seen.append(dh.record_receipt(db, did, "shown", NOW + timedelta(minutes=6)))
                db.commit()
            self.q(go)
            return ds.DeliveryResult(True, message_id="m")

        self.cycle(self.provider([send_and_receipt]), NOW + timedelta(minutes=6))
        self.assertEqual(seen, ["recorded"])
        d = self.q(lambda db: dh.history(db, NOW + timedelta(minutes=7)))["devices"][0]["deliveries"][0]
        self.assertEqual((d["status"], d["stage"]), ("sent", "received"))
        self.assertIsNotNone(d["received_at"])

    def test_receipt_after_failed_attempt_is_kept(self):
        """Pokus skončil chybou (timeout), ale zpráva dorazila – zobrazení se zapíše, opakování proběhne dál."""
        self.fire()
        p = self.provider([ds.DeliveryResult(False, error="network:Timeout")])
        self.cycle(p, NOW + timedelta(minutes=6))
        did = self.q(lambda db: db.query(Delivery).one().id)
        self.assertEqual(self.receipt(did, "shown"), "recorded")
        d = self.q(lambda db: dh.history(db, NOW + timedelta(minutes=7)))["devices"][0]["deliveries"][0]
        self.assertEqual((d["status"], d["stage"]), ("pending", "received"))

    def test_view_has_no_content_or_secrets(self):
        self.sent()
        body = json.dumps(self.q(lambda db: dh.history(db, NOW + timedelta(minutes=8))), ensure_ascii=False)
        for secret in (SECRET_TITLE, "tajné", ENDPOINT, "secret-device-endpoint", "Pixel 8"):
            self.assertNotIn(secret, body)
        dev = self.q(lambda db: dh.history(db, NOW + timedelta(minutes=8)))["devices"][0]
        self.assertEqual(dev["label"], "Chrome · Android")
        self.assertEqual(dev["deliveries"][0]["notification_type"], "reminder")

    def test_device_labels(self):
        self.assertEqual(dh.device_label("Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537 Edg/131"), "Edge · Windows")
        self.assertEqual(dh.device_label("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17 Safari/605"), "Safari · iOS")
        self.assertEqual(dh.device_label("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko Firefox/133.0"), "Firefox · Linux")
        self.assertEqual(dh.device_label(None), "Neznámé zařízení")


class ApiTests(Base_):
    def setUp(self):
        super().setUp()
        self._orig = (database.SessionLocal, auth_service.AUTH_PIN_HASH)
        database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        self.client = TestClient(main.app)

    def tearDown(self):
        database.SessionLocal, auth_service.AUTH_PIN_HASH = self._orig
        super().tearDown()

    def test_history_and_receipt_endpoints(self):
        self.fire()
        self.cycle(self.provider(), NOW + timedelta(minutes=6))
        did = self.q(lambda db: db.query(Delivery).one().id)
        with patch.object(dh, "utc_now", return_value=NOW + timedelta(minutes=7)):
            r = self.client.post("/push/receipt", json={"delivery_id": did, "event": "shown"})
            self.assertEqual(r.json(), {"ok": True, "result": "recorded"})
            r = self.client.post("/push/receipt", json={"delivery_id": did, "event": "hack"})
            self.assertEqual(r.json()["ok"], False)
            r = self.client.get("/push/history")
        self.assertEqual(r.headers["cache-control"], "no-store")
        dev = r.json()["devices"][0]
        self.assertEqual((dev["label"], dev["deliveries"][0]["stage"]), ("Chrome · Android", "received"))
        self.assertEqual(r.json()["retention_days"], 30)


if __name__ == "__main__":
    unittest.main()

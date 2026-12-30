"""MRK-34: Life Admin – předplatná (haléře + měna, posun platby „Zaplaceno") a doklady s platností; Dnes,
vyhledávání, REST, feature flag a audit ve stejné transakci. Částky nejdou do AI kontextu. Žádný reálný Groq."""
import os
import sys
import unittest
from datetime import date, datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import bcrypt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import auth_service  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import search_service as ss  # noqa: E402
import today_service as ts  # noqa: E402
from context_service import build_current_context  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent, LifeDocument, LifeSubscription  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.life_admin import service  # noqa: E402
from modules.life_admin import integrations as life_admin_integrations  # noqa: E402
from module_contracts import BriefingRequest  # noqa: E402

TODAY = date(2027, 1, 10)
NOW_UTC = datetime(2027, 1, 10, 8, 0)  # 9:00 Praha
MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class PureHelpersTestCase(unittest.TestCase):
    def test_add_interval_clamps_month_end(self):
        self.assertEqual(service.add_interval(date(2027, 1, 31), "monthly"), date(2027, 2, 28))
        self.assertEqual(service.add_interval(date(2028, 1, 31), "monthly"), date(2028, 2, 29))
        self.assertEqual(service.add_interval(date(2027, 11, 30), "quarterly"), date(2028, 2, 29))
        self.assertEqual(service.add_interval(date(2027, 2, 28), "yearly"), date(2028, 2, 28))
        self.assertEqual(service.add_interval(date(2027, 12, 29), "weekly"), date(2028, 1, 5))

    def test_amounts_and_labels(self):
        self.assertEqual(service.format_amount(19900), "199 Kč")
        self.assertEqual(service.format_amount(129950), "1\u00a0299,50 Kč")
        self.assertEqual(service.format_amount(999, "EUR"), "9,99 EUR")
        sub = LifeSubscription(amount_minor=120000, interval="yearly")
        self.assertEqual(service.monthly_minor(sub), 10000)
        self.assertEqual([service.days_label(d) for d in (0, 1, 3, 5, -1, -4)],
                         ["dnes", "zítra", "za 3 dny", "za 5 dní", "před 1 dnem", "před 4 dny"])


class LifeAdminServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _sub(self, name="Spotify", next_charge=TODAY, **kw):
        s = service.save_subscription(self.db, None, name=name, amount_minor=kw.pop("amount_minor", 19900),
                                      next_charge=next_charge, **kw)
        self.db.commit()
        return s

    def _doc(self, name="Občanka", expires_on=date(2027, 2, 1), **kw):
        d = service.save_document(self.db, None, name=name, expires_on=expires_on, **kw)
        self.db.commit()
        return d

    def test_create_validation_and_audit(self):
        s = self._sub("  Netflix   HD ", category=" Zábava ", interval="monthly")
        self.assertEqual((s.name, s.amount_minor, s.currency, s.category), ("Netflix HD", 19900, "CZK", "Zábava"))
        bad = [dict(name="", amount_minor=1, next_charge=TODAY), dict(name="A", amount_minor=-1, next_charge=TODAY),
               dict(name="A", amount_minor="x", next_charge=TODAY), dict(name="A", amount_minor=1, next_charge=None),
               dict(name="A", amount_minor=1, next_charge=TODAY, interval="daily"),
               dict(name="A", amount_minor=1, next_charge=TODAY, currency="BTC"),
               dict(name="A", amount_minor=10**9, next_charge=TODAY)]
        for kw in bad:
            with self.subTest(kw=kw), self.assertRaises(service.LifeAdminError):
                service.save_subscription(self.db, None, **kw)
        for kw in [dict(name="P", expires_on=None), dict(name="P", expires_on=TODAY, kind="ticket"),
                   dict(name="P", expires_on=TODAY, remind_days=400), dict(name="P", expires_on=TODAY, remind_days="x")]:
            with self.subTest(kw=kw), self.assertRaises(service.LifeAdminError):
                service.save_document(self.db, None, **kw)
        log = self.db.query(ActivityLog).filter_by(area="life_admin", action_type="create").one()
        self.assertEqual((log.entity_type, log.entity_id), ("life_subscription", s.id))
        self.assertNotIn("199", log.summary, "částka není v textu Aktivity")

    def test_update_logs_delta_only_when_changed(self):
        s = self._sub()
        service.save_subscription(self.db, s.id, name="Spotify", amount_minor=21900, next_charge=TODAY)
        service.save_subscription(self.db, s.id, name="Spotify", amount_minor=21900, next_charge=TODAY)
        self.db.commit()
        logs = self.db.query(ActivityLog).filter_by(area="life_admin", action_type="update").all()
        self.assertEqual(len(logs), 1, "beze změny žádný záznam")
        self.assertEqual(logs[0].delta_json and "amount_minor" in logs[0].delta_json, True)

    def test_mark_charged_moves_next_charge_with_event_and_activity(self):
        s = self._sub(next_charge=date(2027, 1, 31))
        with self.assertRaises(service.LifeAdminError) as cm:
            service.mark_charged(self.db, s.id, expected_next=date(2027, 1, 31), today=TODAY)
        self.assertEqual(cm.exception.status, 409, "platba za 3 týdny ještě není na řadě")
        with self.assertRaises(service.LifeAdminError) as cm:
            service.mark_charged(self.db, s.id, expected_next=None, today=TODAY)
        self.assertEqual(cm.exception.status, 422, "bez dne platby se nic neposune")
        s.next_charge = date(2027, 1, 8)  # po termínu
        self.db.commit()
        with self.assertRaises(service.LifeAdminError):
            service.mark_charged(self.db, s.id, expected_next=date(2027, 1, 9), today=TODAY)  # zastaralý pohled
        service.mark_charged(self.db, s.id, expected_next=date(2027, 1, 8), today=TODAY, user_context="today")
        self.db.commit()
        self.assertEqual(s.next_charge, date(2027, 2, 8))
        ev = self.db.query(DomainEvent).filter_by(event_type="life_admin.subscription.charged").one()
        self.assertEqual((ev.module_id, ev.payload["next_charge"]), ("life_admin", "2027-02-08"))
        self.assertNotIn("amount_minor", ev.payload, "částka nejde do událostí (SSE)")
        log = self.db.query(ActivityLog).filter_by(area="life_admin", action_type="charged").one()
        self.assertEqual((log.user_context, log.dedupe_key), ("today", f"event:{ev.id}"))

    def test_mark_charged_rolls_back_together(self):
        s = self._sub(next_charge=TODAY)
        service.mark_charged(self.db, s.id, expected_next=TODAY, today=TODAY)
        self.db.rollback()
        self.assertEqual(self.db.get(LifeSubscription, s.id).next_charge, TODAY)
        self.assertEqual(self.db.query(DomainEvent).count(), 0)
        self.assertEqual(self.db.query(ActivityLog).filter_by(action_type="charged").count(), 0)

    def test_repeated_charge_for_same_due_date_is_rejected(self):
        """Review #253 (P2): dvě otevřené stránky Dnes / opakování po ztracené odpovědi nesmí posunout týdenní platbu
        dvakrát – druhé „Zaplaceno" za týž zobrazený termín vrátí 409 a nic nezapíše."""
        s = self._sub(next_charge=TODAY, interval="weekly")
        service.mark_charged(self.db, s.id, expected_next=TODAY, today=TODAY)
        self.db.commit()
        with self.assertRaises(service.LifeAdminError) as cm:
            service.mark_charged(self.db, s.id, expected_next=TODAY, today=TODAY)
        self.assertEqual(cm.exception.status, 409)
        self.db.rollback()
        self.assertEqual(self.db.get(LifeSubscription, s.id).next_charge, date(2027, 1, 17), "posun jen o jeden týden")
        self.assertEqual(self.db.query(DomainEvent).filter_by(event_type="life_admin.subscription.charged").count(), 1)

    def test_archive_and_restore_keep_rows(self):
        s, d = self._sub(), self._doc()
        service.set_subscription_active(self.db, s.id, False)
        service.set_document_active(self.db, d.id, False)
        self.db.commit()
        with self.assertRaises(service.LifeAdminError):
            service.mark_charged(self.db, s.id, expected_next=TODAY, today=TODAY)
        data = service.overview(self.db, TODAY)
        self.assertEqual((data["subscriptions"], data["documents"]), ([], []))
        self.assertEqual([x["id"] for x in data["archived_subscriptions"]], [s.id])
        service.set_document_active(self.db, d.id, True)
        self.db.commit()
        self.assertEqual(service.overview(self.db, TODAY)["documents"][0]["id"], d.id)
        self.assertEqual(self.db.query(LifeSubscription).count(), 1)

    def test_overview_states_and_monthly_totals(self):
        self._sub("Spotify", amount_minor=19900, next_charge=date(2027, 1, 12))
        self._sub("Doména", amount_minor=1200, currency="EUR", interval="yearly", next_charge=date(2027, 6, 1))
        self._sub("iCloud", amount_minor=7900, next_charge=date(2027, 1, 20))
        self._doc("Pas", expires_on=date(2027, 1, 5))
        self._doc("Občanka", expires_on=date(2027, 2, 1))
        self._doc("Řidičák", expires_on=date(2030, 1, 1))
        data = service.overview(self.db, TODAY)
        self.assertEqual([(d["name"], d["state"]) for d in data["documents"]],
                         [("Pas", "expired"), ("Občanka", "soon"), ("Řidičák", "ok")])
        self.assertEqual(data["monthly_totals"], [
            {"currency": "CZK", "amount_minor": 27800, "label": "278 Kč"},
            {"currency": "EUR", "amount_minor": 100, "label": "1 EUR"},
        ])
        self.assertEqual(data["subscriptions"][0]["days_until"], 2)


class LifeAdminIntegrationTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = _session()
        self.db = Session()
        mk = service.save_subscription
        self.due = mk(self.db, None, name="Spotify", amount_minor=19900, next_charge=TODAY)
        self.late = mk(self.db, None, name="Nájem garáže", amount_minor=150000, next_charge=date(2027, 1, 7))
        self.soon = mk(self.db, None, name="iCloud", amount_minor=7900, next_charge=date(2027, 1, 14))
        self.far = mk(self.db, None, name="Doména", amount_minor=30000, interval="yearly", next_charge=date(2027, 9, 1))
        self.expired = service.save_document(self.db, None, name="Pas", kind="passport", expires_on=date(2027, 1, 2))
        self.expiring = service.save_document(self.db, None, name="Občanka", kind="id_card", expires_on=date(2027, 2, 1))
        self.ok = service.save_document(self.db, None, name="STK Octavia", kind="car_inspection", expires_on=date(2028, 1, 1))
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _today(self, access):
        with patch.object(ts, "generate_plan", return_value={"actions": []}):
            return ts.build_today(self.db, now_utc=NOW_UTC, access=access)

    def test_today_sections(self):
        on = self._today(ModuleAccess({}))
        timeline = {it["id"]: it for it in on["timeline"]}
        attention = {it["id"] for it in on["attention"]}
        due = timeline[f"life_subscription:{self.due.id}"]
        self.assertEqual((due["status"], due["actions"], due["href"]),
                         ("due", ["complete"], f"/life-admin?subscription={self.due.id}"))
        self.assertIn("platba dnes", due["subtitle"])
        self.assertIn(f"life_subscription:{self.late.id}", attention)
        self.assertIn(f"life_document:{self.expired.id}", attention)
        all_ids = {it["id"] for sec in ("timeline", "attention", "upcoming") for it in on[sec]}
        self.assertNotIn(f"life_subscription:{self.far.id}", all_ids, "platba za půl roku do Dnes nepatří")
        self.assertNotIn(f"life_document:{self.ok.id}", all_ids)
        upcoming = service.due_documents(self.db, TODAY)
        self.assertIn(self.expiring.id, [d.id for d in upcoming], "občanka v okně 30 dní před koncem")
        off = self._today(ModuleAccess({"life_admin": False}))
        off_ids = {it["id"] for sec in ("timeline", "attention", "upcoming") for it in off[sec]}
        self.assertFalse(any(i.startswith("life_") for i in off_ids))

    def test_search(self):
        hits = ss.search(self.db, "obcanka", access=ModuleAccess({}))["results"]
        self.assertEqual([(r["type"], r["href"]) for r in hits], [("life_document", f"/life-admin?document={self.expiring.id}")])
        hits = ss.search(self.db, "spotify", access=ModuleAccess({}))["results"]
        self.assertEqual(hits[0]["href"], f"/life-admin?subscription={self.due.id}")
        self.assertNotIn("199", hits[0]["subtitle"], "částka ve vyhledávání není")
        self.assertEqual(ss.search(self.db, "spotify", access=ModuleAccess({"life_admin": False}))["results"], [])

    def test_no_ai_context_and_no_amounts_in_briefing_lines(self):
        ctx = build_current_context(self.db, "kdy platím spotify a kolik stojí předplatné", now_utc=NOW_UTC,
                                    access=ModuleAccess({}))
        self.assertNotIn("life_admin", ctx.sections)
        self.assertNotIn("199", ctx.text)
        items = {i.ref: i for i in life_admin_integrations.briefing_items(
            BriefingRequest(db=self.db, today=TODAY, now=NOW_UTC))}
        due = items[f"life_subscription:{self.due.id}"]
        self.assertEqual((due.section, due.label, due.when), ("today", "Předplatné Spotify", "platba dnes (10. 1. 2027)"))
        expired = items[f"life_document:{self.expired.id}"]
        self.assertEqual((expired.section, expired.label, expired.when),
                         ("overdue", "Pas (Cestovní pas)", "platnost skončila před 8 dny (2. 1. 2027)"))
        self.assertNotIn("199", " ".join(f"{i.label} {i.when} {i.detail}" for i in items.values()))

    def test_registered_only_through_the_registry(self):
        m = mr.ModuleAccess({}).get("life_admin")
        self.assertTrue(m.implemented)
        self.assertNotIn("ai_context", m.capabilities, "MRK-60: částky do AI nejdou")
        self.assertEqual(len(m.integrations.routers), 1)
        self.assertIn("life_admin.subscription.charged", m.event_types)


class LifeAdminApiTestCase(unittest.TestCase):
    PIN = "4821"

    def setUp(self):
        self.engine, self.Session = _session()
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
                      auth_service._failed_attempts)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service.AUTH_PIN_HASH = ""
        auth_service._failed_attempts = {}
        self._env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if k not in MODULE_ENV}, clear=True)
        self._env.start()
        mr.invalidate_cache()
        self._db_patch = patch.object(mr, "SessionLocal", self.Session)
        self._db_patch.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def test_crud_flow(self):
        today = service.today_local().isoformat()
        r = self.client.post("/life-admin/subscriptions", json={"name": "Spotify", "amount_minor": 19900, "next_charge": today})
        self.assertEqual(r.status_code, 200)
        sid = r.json()["id"]
        self.assertEqual(self.client.post("/life-admin/subscriptions", json={"name": "", "amount_minor": 1, "next_charge": today}).status_code, 422)
        self.assertEqual(self.client.post("/life-admin/subscriptions", json={"name": "X", "amount_minor": 1}).status_code, 422)
        self.assertEqual(self.client.post(f"/life-admin/subscriptions/{sid}/charged?source=today", json={}).status_code, 422,
                         "bez dne platby nic")
        # akce z Dnes: manifest dosadí datum položky do query (tělo je prázdné)
        charged = self.client.post(f"/life-admin/subscriptions/{sid}/charged?source=today&expected_next={today}", json={})
        self.assertEqual(charged.status_code, 200)
        again = self.client.post(f"/life-admin/subscriptions/{sid}/charged?source=today&expected_next={today}", json={})
        self.assertEqual(again.status_code, 409, "opakovaná akce z Dnes (druhá karta / retry) neposune další období")
        self.assertGreater(charged.json()["subscription"]["next_charge"], today)
        self.assertEqual(self.client.post(f"/life-admin/subscriptions/{sid}/charged", json={"expected_next": today}).status_code, 409)
        log = self.Session().query(ActivityLog).filter_by(area="life_admin", action_type="charged").one()
        self.assertEqual(log.user_context, "today")
        upd = self.client.put(f"/life-admin/subscriptions/{sid}", json={"name": "Spotify Duo", "amount_minor": 23900, "next_charge": today})
        self.assertEqual(upd.status_code, 200)
        did = self.client.post("/life-admin/documents", json={"name": "Pas", "kind": "passport", "expires_on": today}).json()["id"]
        body = self.client.get("/life-admin").json()
        self.assertEqual((body["subscriptions"][0]["name"], body["documents"][0]["id"]), ("Spotify Duo", did))
        self.assertTrue(self.client.post(f"/life-admin/documents/{did}/archive").json()["ok"])
        self.assertEqual(self.client.get("/life-admin").json()["archived_documents"][0]["id"], did)
        self.assertEqual(self.client.post("/life-admin/documents/999/archive").status_code, 404)

    def test_disable_keeps_data(self):
        today = service.today_local().isoformat()
        self.client.post("/life-admin/documents", json={"name": "Pas", "expires_on": today})
        self.assertEqual(self.client.put("/modules/life_admin", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/life-admin").status_code, 404)
        self.assertEqual(self.Session().query(LifeDocument).count(), 1)
        self.assertEqual(self.client.put("/modules/life_admin", json={"enabled": True}).status_code, 200)
        self.assertEqual(len(self.client.get("/life-admin").json()["documents"]), 1)

    def test_auth_still_applies(self):
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(self.PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
        self.assertEqual(self.client.get("/life-admin").status_code, 401)


if __name__ == "__main__":
    unittest.main()

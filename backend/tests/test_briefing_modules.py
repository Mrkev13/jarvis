"""MRK-232: moduly přispívají do Denního přehledu (`ModuleIntegrations.briefing`) – pilot Předplatné a doklady."""
import os
import sys
import unittest
from datetime import date, datetime

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import briefing_service as bs  # noqa: E402
from briefing_snapshot import build_snapshot  # noqa: E402
from database import Base  # noqa: E402
from models import LifeDocument, LifeSubscription  # noqa: E402
from module_contracts import BriefingItem, BriefingSource, ModuleIntegrations  # noqa: E402
from module_registry import ModuleAccess, ModuleDef  # noqa: E402

# Úterý 6. 10. 2026; 07:00 Praha (SELČ) = 05:00 UTC
SEVEN = datetime(2026, 10, 6, 5, 0)
TODAY = date(2026, 10, 6)


class BriefingModulesTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.db = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def seed(self):
        self.db.add_all([
            LifeSubscription(id=1, name="Spotify", amount_minor=16900, currency="CZK", interval="monthly",
                             next_charge=date(2026, 10, 7)),
            LifeSubscription(id=2, name="Doména", amount_minor=22821, currency="CZK", interval="yearly",
                             next_charge=date(2026, 10, 6)),
            LifeSubscription(id=3, name="Cloud", amount_minor=9900, currency="EUR", interval="monthly",
                             next_charge=date(2026, 10, 3)),
            LifeSubscription(id=4, name="Daleko", amount_minor=100, interval="monthly", next_charge=date(2026, 12, 1)),
            LifeSubscription(id=5, name="Zrušené", amount_minor=100, interval="monthly",
                             next_charge=date(2026, 10, 7), active=False),
            LifeDocument(id=1, name="Octavia", kind="car_inspection", expires_on=date(2026, 10, 20), remind_days=30),
            LifeDocument(id=2, name="Pas", kind="passport", expires_on=date(2026, 10, 1)),
            LifeDocument(id=3, name="Občanka", kind="id_card", expires_on=date(2028, 1, 1)),
        ])
        self.db.commit()

    def snap(self, access=None):
        return build_snapshot(self.db, SEVEN, access=access or ModuleAccess({}))

    def test_life_admin_items_land_in_sections_without_amounts(self):
        self.seed()
        snap = self.snap()
        refs = {k: [i.ref for i in snap.sections[k]] for k in ("today", "overdue", "soon")}
        self.assertIn("life_subscription:2", refs["today"])
        self.assertIn("life_subscription:3", refs["overdue"])
        self.assertIn("life_document:2", refs["overdue"])
        self.assertIn("life_subscription:1", refs["soon"])
        self.assertIn("life_document:1", refs["soon"])
        all_refs = {r for rs in refs.values() for r in rs}
        self.assertNotIn("life_subscription:4", all_refs, "platba mimo týden")
        self.assertNotIn("life_subscription:5", all_refs, "archivované")
        self.assertNotIn("life_document:3", all_refs, "mimo okno připomenutí")
        by_ref = snap.by_ref()
        self.assertEqual(by_ref["life_subscription:1"].label, "Předplatné Spotify")
        self.assertEqual(by_ref["life_subscription:1"].when, "platba zítra (7. 10. 2026)")
        self.assertEqual(by_ref["life_document:1"].when, "platnost končí za 14 dní (20. 10. 2026)")
        self.assertEqual(by_ref["life_subscription:1"].url, "/life-admin?subscription=1")
        rendered = snap.render()
        # MRK-60: částky ani měny do LLM nejdou
        for leak in ("169", "228", "99", "Kč", "CZK", "EUR"):
            self.assertNotIn(leak, rendered.replace("2026", ""))
        self.assertFalse(snap.is_quiet)

    def test_disabled_module_does_not_contribute(self):
        self.seed()
        snap = self.snap(ModuleAccess({"life_admin": False}))
        self.assertFalse(any(i.ref.startswith("life_") for i in snap.items()))

    def test_failing_or_invalid_source_does_not_break_briefing(self):
        def boom(req):
            raise RuntimeError("modul spadl")

        def invalid(req):
            return [BriefingItem("later", "demo:1", "Špatná sekce"),
                    BriefingItem("today", "cizi:1", "Cizí typ"),
                    BriefingItem("today", "demo:2", ""),
                    BriefingItem("soon", "demo:3", "Platná položka", "zítra", date(2026, 10, 7), "/demo")]

        modules = (
            ModuleDef("demo_boom", "Boom", default_enabled=True, implemented=True,
                      capabilities=frozenset({"today"}),
                      integrations=ModuleIntegrations(briefing=(BriefingSource("boom", 1, ("demo",), boom),))),
            ModuleDef("demo_ok", "Ok", default_enabled=True, implemented=True, capabilities=frozenset({"today"}),
                      integrations=ModuleIntegrations(briefing=(BriefingSource("ok", 2, ("demo",), invalid),))),
        )
        access = ModuleAccess({}, modules=modules)
        with self.assertLogs("briefing_snapshot", level="WARNING") as logs:
            snap = self.snap(access)
        self.assertEqual([i.ref for i in snap.items()], ["demo:3"])
        self.assertTrue(any("boom" in m for m in logs.output))
        self.assertEqual(sum("invalid item" in m for m in logs.output), 3)

    def test_grounding_accepts_module_refs_and_strips_them_from_text(self):
        self.seed()
        snap = self.snap()
        answer = {
            "summary": "Dnes se platí doména [life_subscription:2] a pas už neplatí (life_document:2).",
            "priorities": [{"ref": "life_subscription:2", "title": "Předplatné Doména", "why": "platba dnes"}],
            "watch": [{"ref": "life_document:2", "text": "Pas (Cestovní pas)"}],
            "upcoming": [{"ref": "life_document:1", "text": "Octavia (STK)"}],
            "note": None,
        }
        content, _fixes = bs.ground(bs._clean_visible(answer), snap)
        self.assertEqual([p["ref"] for p in content["priorities"]], ["life_subscription:2"])
        self.assertEqual(content["priorities"][0]["url"], "/life-admin?subscription=2")
        self.assertEqual([w["ref"] for w in content["watch"]], ["life_document:2"])
        self.assertEqual([u["ref"] for u in content["upcoming"]], ["life_document:1"])
        self.assertNotIn("life_subscription:", content["summary"])
        self.assertNotIn("life_document:", content["summary"])

    def test_module_kinds_are_static(self):
        self.assertIn("life_subscription", bs.MODULE_KINDS)
        self.assertIn("life_document", bs.ACTIONABLE_KINDS)


if __name__ == "__main__":
    unittest.main()

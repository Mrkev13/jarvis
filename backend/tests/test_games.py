"""MRK-254: Hry – osobní knihovna a rozehranost. Stav a hodnocení nezávisle na PC agentovi, čas hraní z existujících
intervalů modulu Počítač (bez duplikace), fakt dohrání a audit ve stejné transakci, stale check, filtr a řazení,
REST a feature flag. Žádný reálný Groq ani síť."""
import os
import sys
import unittest
from datetime import date, datetime, timedelta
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
import main  # noqa: E402
import module_registry as mr  # noqa: E402
import search_service as ss  # noqa: E402
from database import Base  # noqa: E402
from models import ActivityLog, DomainEvent  # noqa: E402
from module_registry import ModuleAccess  # noqa: E402
from modules.computer.models import Device, DeviceAppSession  # noqa: E402
import game_time_bridge as playtime  # noqa: E402
from modules.games import service  # noqa: E402
from modules.games.models import Game  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]
NOW = datetime(2027, 1, 10, 12, 0)


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _device(db, name="PC", revoked=False, apps=None):
    d = Device(name=name, token_hash=f"h-{name}", revoked_at=NOW if revoked else None,
               apps=apps or [{"id": "cs2", "name": "Counter-Strike 2"}, {"id": "steam", "name": "Steam"}])
    db.add(d)
    db.flush()
    return d


def _session_row(db, device, app_id, start, minutes, *, open_=False, name=None):
    end = start + timedelta(minutes=minutes)
    db.add(DeviceAppSession(device_id=device.id, app_id=app_id, app_name=name or app_id, started_at=start,
                            last_seen_at=end, ended_at=None if open_ else end))


class PlaytimeTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_aggregates_existing_sessions_without_copying(self):
        pc, old_pc = _device(self.db), _device(self.db, "Starý", revoked=True)
        _session_row(self.db, pc, "cs2", NOW - timedelta(days=20), 120)         # mimo 7 dní
        _session_row(self.db, pc, "cs2", NOW - timedelta(days=2), 45)
        _session_row(self.db, pc, "cs2", NOW - timedelta(minutes=30), 60, open_=True)  # běží: do „teď"
        _session_row(self.db, old_pc, "cs2", NOW - timedelta(days=1), 500)    # odvolané PC se nepočítá
        _session_row(self.db, pc, "other", NOW - timedelta(days=1), 10)
        self.db.commit()
        t = playtime.playtime(self.db, ["cs2", "nothing", None], NOW)
        self.assertEqual(set(t), {"cs2"})
        self.assertEqual((t["cs2"]["total_minutes"], t["cs2"]["recent_minutes"]), (120 + 45 + 30, 45 + 30))
        self.assertEqual(t["cs2"]["last_played_at"], NOW)
        self.assertEqual(playtime.playtime(self.db, [], NOW), {})

    def test_known_apps_skip_launchers(self):
        pc = _device(self.db)
        _session_row(self.db, pc, "wot", NOW - timedelta(days=1), 5, name="World of Tanks")
        self.db.commit()
        self.assertEqual(playtime.known_apps(self.db),
                         [{"id": "cs2", "name": "Counter-Strike 2"}, {"id": "wot", "name": "World of Tanks"}])


class ServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _game(self, name="Hollow Knight", **kw):
        g = service.create_game(self.db, service.clean_game(name=name, **kw))
        self.db.commit()
        return g

    def test_validation(self):
        with self.assertRaises(service.GameError):
            service.clean_game(name=" ")
        for bad in ({"rating": 0}, {"rating": 11}, {"rating": "x"}, {"status": "done"}, {"app_id": "../x"},
                    {"started_on": "2027-01-05", "finished_on": "2027-01-01"}, {"started_on": "5.1."}):
            with self.assertRaises(service.GameError, msg=bad):
                service.clean_game(name="X", **bad)
        v = service.clean_game(name="  Hades   II ", platform=" PC ", app_id=" CS2 ")
        self.assertEqual((v.name, v.platform, v.status, v.app_id), ("Hades II", "PC", "wishlist", "cs2"))

    def test_finished_fact_and_autofilled_days(self):
        with patch.object(service, "today_local", return_value=date(2027, 1, 10)):
            g = self._game(status="playing")
            self.assertEqual(g.started_on, date(2027, 1, 10), "hraju → začátek dnes")
            self.assertEqual(self.db.query(DomainEvent).count(), 0)
            service.update_game(self.db, g.id, service.clean_game(name=g.name, status="finished", rating=9,
                                                                  started_on=g.started_on),
                                expected_updated_at=service.stamp(g))
            self.db.commit()
        ev = self.db.query(DomainEvent).one()
        self.assertEqual((ev.event_type, ev.payload["previous_status"], ev.payload["finished_on"], ev.payload["rating"]),
                         ("games.game.finished", "playing", "2027-01-10", 9))
        self.assertEqual(self.db.query(ActivityLog).filter_by(area="games", action_type="complete").count(), 1,
                         "Aktivita je projekce faktu (stejná transakce)")
        # stejný stav podruhé = žádný nový fakt
        service.update_game(self.db, g.id, service.clean_game(name=g.name, status="finished", rating=10,
                                                              started_on=g.started_on, finished_on=g.finished_on))
        self.db.commit()
        self.assertEqual(self.db.query(DomainEvent).count(), 1)

    def test_stale_and_archive(self):
        g = self._game()
        version = service.stamp(g)
        service.update_game(self.db, g.id, service.clean_game(name="Nové"), expected_updated_at=version)
        self.db.commit()
        with self.assertRaises(service.GameError) as ctx:
            service.update_game(self.db, g.id, service.clean_game(name="Jinak"), expected_updated_at=version)
        self.assertEqual(ctx.exception.status, 409)
        service.set_archived(self.db, g.id, True)
        self.db.commit()
        with self.assertRaises(service.GameError):
            service.set_archived(self.db, g.id, True)
        self.assertEqual(service.list_games(self.db, NOW)["games"], [])
        self.assertEqual(service.list_games(self.db, NOW, view="archived")["games"][0]["name"], "Nové")

    def test_filter_sort_and_time(self):
        pc = _device(self.db)
        _session_row(self.db, pc, "cs2", NOW - timedelta(days=1), 90)
        self._game("Counter-Strike 2", platform="PC", status="playing", app_id="cs2", rating=7)
        self._game("Zelda", platform="Switch", status="finished", rating=10, note="nejlepší hra")
        self._game("Alan Wake", platform="pc", status="wishlist")
        names = lambda **kw: [g["name"] for g in service.list_games(self.db, NOW, **kw)["games"]]  # noqa: E731
        self.assertEqual(names(sort="name"), ["Alan Wake", "Counter-Strike 2", "Zelda"])
        self.assertEqual(names(sort="rating")[:2], ["Zelda", "Counter-Strike 2"])
        self.assertEqual(names(sort="playtime")[0], "Counter-Strike 2")
        self.assertEqual(names()[0], "Counter-Strike 2", "rozehrané nahoře")
        self.assertEqual(sorted(names(platform="PC")), ["Alan Wake", "Counter-Strike 2"], "bez velikosti písmen")
        self.assertEqual(names(q="nejlepsi"), ["Zelda"])
        self.assertEqual(names(status="wishlist"), ["Alan Wake"])
        body = service.list_games(self.db, NOW)
        self.assertEqual(body["platforms"], ["PC", "Switch"])
        cs = body["games"][0]
        self.assertEqual((cs["playtime"]["total_minutes"], cs["playtime"]["total_label"]), (90, "1 h 30 min"))
        self.assertIsNone(body["games"][1]["playtime"], "hra bez spojení nemá čas")
        off = service.list_games(self.db, NOW, time_available=False)["games"]
        self.assertTrue(all(g["playtime"] is None for g in off), "vypnutý Počítač = bez času, stav funguje")
        with self.assertRaises(service.GameError):
            service.list_games(self.db, NOW, sort="nope")

    def test_search_respects_flag(self):
        g = self._game("Stardew Valley", platform="PC", rating=8)
        hits = [r for r in ss.search(self.db, "stardew", access=ModuleAccess({}))["results"] if r["type"] == "game"]
        self.assertEqual(hits[0]["href"], f"/games?game={g.id}")
        off = ss.search(self.db, "stardew", access=ModuleAccess({"games": False}))["results"]
        self.assertFalse([r for r in off if r["type"] == "game"])


class GamesApiTestCase(unittest.TestCase):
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

    def test_crud_and_playtime(self):
        db = self.Session()
        pc = _device(db)
        _session_row(db, pc, "cs2", datetime(2026, 12, 1, 18, 0), 75)
        db.commit()
        db.close()
        self.assertEqual([a["id"] for a in self.client.get("/games/apps").json()["apps"]], ["cs2"])
        r = self.client.post("/games", json={"name": "Counter-Strike 2", "platform": "PC", "status": "playing",
                                             "app_id": "cs2"})
        self.assertEqual(r.status_code, 200, r.text)
        game = r.json()["game"]
        self.assertEqual((game["status_label"], game["playtime"]["total_minutes"]), ("hraju", 75))
        self.assertEqual(self.client.post("/games", json={"name": "X", "rating": 12}).status_code, 422)
        upd = self.client.put(f"/games/{game['id']}", json={"name": "CS2", "status": "shelved", "rating": 6,
                                                             "app_id": "cs2", "expected_updated_at": game["version"]})
        self.assertEqual(upd.json()["game"]["rating"], 6)
        stale = self.client.put(f"/games/{game['id']}", json={"name": "X", "expected_updated_at": game["version"]})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(self.client.get("/games?status=shelved").json()["games"][0]["name"], "CS2")
        self.assertEqual(self.client.get("/games?sort=bad").status_code, 422)
        self.assertEqual(self.client.get("/games/999").status_code, 404)
        self.assertTrue(self.client.post(f"/games/{game['id']}/archive").json()["game"]["archived"])
        self.assertEqual(self.client.post(f"/games/{game['id']}/restore").status_code, 200)

    def test_computer_off_keeps_library_without_time(self):
        r = self.client.post("/games", json={"name": "Celeste", "app_id": "celeste"})
        gid = r.json()["game"]["id"]
        self.assertIsNotNone(r.json()["game"]["playtime"], "spojená hra, jen zatím bez záznamu")
        self.assertEqual(self.client.put("/modules/computer", json={"enabled": False}).status_code, 200)
        body = self.client.get("/games").json()
        self.assertEqual((body["time_available"], body["games"][0]["playtime"]), (False, None))
        self.assertEqual(self.client.get("/games/apps").json(), {"apps": [], "time_available": False})
        ok = self.client.put(f"/games/{gid}", json={"name": "Celeste", "status": "finished", "rating": 9})
        self.assertEqual(ok.json()["game"]["status"], "finished", "stav a hodnocení bez PC agenta")

    def test_module_can_be_disabled_without_losing_data(self):
        self.client.post("/games", json={"name": "Hades"})
        self.assertEqual(self.client.put("/modules/games", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/games").status_code, 404)
        self.assertEqual(self.Session().query(Game).count(), 1)
        self.assertEqual(self.client.put("/modules/games", json={"enabled": True}).status_code, 200)
        self.assertEqual(self.client.get("/games").json()["counts"]["active"], 1)


if __name__ == "__main__":
    unittest.main()

"""MRK-236: sdílení do Inboxu – bez přihlášení 401 (nic se neuloží), po přihlášení zdroj `share`, opakované odeslání
téhož sdílení (stejný client_key) = jedna položka, odkaz jen http(s), limity textu. Žádný reálný Groq."""
import os
import sys
import unittest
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
from database import Base  # noqa: E402
from models import ActivityLog  # noqa: E402
from modules.inbox.models import InboxItem  # noqa: E402

PIN = "4821"
KEY = "share-1234abcd-ef56-7890"
MODULE_ENV = [m.env_name for m in mr.MODULES]


class InboxShareApiTestCase(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                                    poolclass=StaticPool)
        Base.metadata.create_all(bind=self.engine)
        self.Session = sessionmaker(bind=self.engine, autocommit=False, autoflush=False)
        self._orig = (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
                      auth_service._failed_attempts)
        auth_service.SessionLocal = main.SessionLocal = database.SessionLocal = self.Session
        auth_service._failed_attempts = {}
        auth_service.AUTH_PIN_HASH = bcrypt.hashpw(PIN.encode(), bcrypt.gensalt(rounds=4)).decode()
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

    def _share(self, text, key=KEY):
        return self.client.post("/inbox", json={"text": text, "source": "share", "client_key": key})

    def test_requires_session(self):
        self.assertEqual(self._share("Článek https://example.com/a").status_code, 401)
        self.assertEqual(self.Session().query(InboxItem).count(), 0)

    def test_share_saved_exactly_once(self):
        self.assertEqual(self.client.post("/auth/login", json={"pin": PIN}).status_code, 200)
        first = self._share("Článek\nhttps://example.com/a")
        again = self._share("Článek\nhttps://example.com/a")
        self.assertEqual((first.status_code, first.json()["created"], again.json()["created"]), (200, True, False))
        item = self.Session().query(InboxItem).one()
        self.assertEqual((item.source, item.url), ("share", "https://example.com/a"))
        log = self.Session().query(ActivityLog).filter_by(area="inbox").one()
        self.assertEqual(log.user_context, "manual")

    def test_unsafe_url_and_limits(self):
        self.client.post("/auth/login", json={"pin": PIN})
        r = self._share("klikni javascript:alert(1) data:text/html,x")
        self.assertIsNone(r.json()["item"]["url"], "odkaz se bere jen http(s)")
        self.assertEqual(self._share("x" * 2001, key="share-other-key-123").status_code, 422)
        self.assertEqual(self._share("ok text", key="bad key!").status_code, 422)


if __name__ == "__main__":
    unittest.main()

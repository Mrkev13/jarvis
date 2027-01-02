"""MRK-252: 3D tisk – evidence modelů a pokusů. Filtrování, historie pokusů, fakt dokončení a audit ve stejné
transakci, stale check, bezpečnost souborů (typ podle obsahu, limit, žádný traversal), ruční náklad mimo Aktivitu
a hledání, REST a feature flag (výchozí vypnutý). Žádný reálný Groq ani síť."""
import io
import os
import struct
import sys
import tempfile
import unittest
import zipfile
from datetime import date
from decimal import Decimal
from pathlib import Path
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
from modules.printing import service, storage  # noqa: E402
from modules.printing.models import Print3dModel, PrintAttempt  # noqa: E402

MODULE_ENV = [m.env_name for m in mr.MODULES]


def _session():
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


def binary_stl(triangles: int = 2, header: bytes = b"binary stl") -> bytes:
    return header.ljust(80, b" ") + struct.pack("<I", triangles) + b"\x00" * 50 * triangles


ASCII_STL = b"solid cube\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n  endloop\n endfacet\nendsolid cube\n"
OBJ = b"# krychle\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"


def three_mf(model_path: str = "3D/3dmodel.model") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr(model_path, "<model/>")
    return buf.getvalue()


class StorageTestCase(unittest.TestCase):
    def test_type_comes_from_content(self):
        self.assertEqual(storage.sniff(binary_stl()), "stl")
        self.assertEqual(storage.sniff(binary_stl(header=b"solid but binary")), "stl", "binární STL smí začínat solid")
        self.assertEqual(storage.sniff(ASCII_STL), "stl")
        self.assertEqual(storage.sniff(OBJ), "obj")
        self.assertEqual(storage.sniff(three_mf()), "3mf")
        self.assertIsNone(storage.sniff(three_mf("word/document.xml")), "ZIP bez modelu není 3MF")
        self.assertIsNone(storage.sniff(b"MZ\x90\x00" + b"\x00" * 200), "spustitelný soubor")
        self.assertIsNone(storage.sniff(b"PK\x03\x04broken"))
        self.assertIsNone(storage.sniff(b"<script>alert(1)</script>"))
        self.assertIsNone(storage.sniff(binary_stl()[:-1]), "useknuté binární STL")

    def test_validate_limits_and_extension(self):
        self.assertEqual(storage.validate(OBJ, "krychle.obj"), "obj")
        with self.assertRaises(storage.FileError):
            storage.validate(b"", "x.stl")
        with self.assertRaisesRegex(storage.FileError, "Přípona .stl"):
            storage.validate(OBJ, "podvrh.stl")
        with self.assertRaisesRegex(storage.FileError, "STL, 3MF a OBJ"):
            storage.validate(b"hello", "x.txt")
        with patch.object(storage, "MAX_BYTES", 10):
            with self.assertRaises(storage.FileError) as ctx:
                storage.validate(OBJ, "x.obj")
            self.assertEqual(ctx.exception.status, 413)

    def test_original_name_is_only_metadata(self):
        self.assertEqual(storage.clean_original_name("..\\..\\C:/tmp/evil\x00.stl"), "evil.stl")
        self.assertIsNone(storage.clean_original_name("   "))

    def test_paths_never_escape_the_folder(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(storage, "media_dir", lambda: tmp):
            for bad in ("../x.stl", "a" * 32 + ".exe", "/etc/passwd", "", None, "A" * 32 + ".stl"):
                with self.assertRaises(storage.FileError, msg=bad):
                    storage.path_for(bad)
            stored = storage.save(OBJ, "obj")
            self.assertRegex(stored, r"^[0-9a-f]{32}\.obj$")
            self.assertEqual(storage.path_for(stored).parent, (Path(tmp) / "printing").resolve())
            self.assertTrue(storage.delete(stored))
            self.assertFalse(storage.delete(stored))
            self.assertFalse(storage.delete("../../etc/passwd"))


class ServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = _session()
        self.db = self.Session()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _model(self, name="Držák na sluchátka", **kw):
        m = service.create_model(self.db, service.clean_model(name=name, **kw))
        self.db.commit()
        return m

    def test_validation(self):
        with self.assertRaises(service.PrintError):
            service.clean_model(name="  ")
        with self.assertRaisesRegex(service.PrintError, "http"):
            service.clean_model(name="X", source_url="javascript:alert(1)")
        self.assertEqual(service.clean_model(name=" a   b ", material=" PLA ").name, "a b")
        for bad in ({"quantity": 0}, {"estimated_minutes": -5}, {"status": "done"}, {"cost_czk": "-1"},
                    {"cost_czk": "abc"}, {"printed_on": "31.12."}, {"cost_czk": "NaN"}):
            with self.assertRaises(service.PrintError, msg=bad):
                service.clean_attempt(**bad)
        v = service.clean_attempt(cost_czk="12,5")
        self.assertEqual((v.cost_czk, v.quantity, v.status), (Decimal("12.50"), 1, "planned"))
        self.assertEqual(service.minutes_label(90), "1 h 30 min")
        self.assertEqual(service.minutes_label(120), "2 h")

    def test_filtering(self):
        self._model("Držák na sluchátka", material="PLA", status="ready")
        self._model("Krabička na SD karty", material="PETG", note="víčko na pant")
        self._model("Figurka draka", material="pla")
        names = lambda **f: [m["name"] for m in service.list_models(self.db, **f)["models"]]  # noqa: E731
        self.assertEqual(sorted(names(material="PLA")), ["Držák na sluchátka", "Figurka draka"], "bez velikosti písmen")
        self.assertEqual(names(status="ready"), ["Držák na sluchátka"])
        self.assertEqual(names(q="vicko"), ["Krabička na SD karty"], "bez diakritiky, i v poznámce")
        self.assertEqual(names(has_file=True), [])
        body = service.list_models(self.db)
        self.assertEqual(body["materials"], ["PETG", "PLA"], "bez duplicit podle velikosti písmen")
        self.assertEqual((body["counts"]["active"], body["counts"]["idea"], body["counts"]["ready"]), (3, 2, 1))
        with self.assertRaises(service.PrintError):
            service.list_models(self.db, status="nope")

    def test_attempt_history_and_finished_fact(self):
        m = self._model(material="PETG")
        a = service.create_attempt(self.db, m.id, service.clean_attempt(printed_on="2027-01-10", estimated_minutes=95))
        self.db.commit()
        self.assertEqual((a.material, a.status), ("PETG", "planned"), "materiál z modelu")
        self.assertEqual(self.db.query(DomainEvent).count(), 0, "naplánování není fakt")
        service.update_attempt(self.db, a.id, service.clean_attempt(
            printed_on="2027-01-10", status="failed", actual_minutes=40, result_note="odlepil se od podložky",
            cost_czk="8"), expected_updated_at=service.stamp(a))
        b = service.create_attempt(self.db, m.id, service.clean_attempt(
            printed_on="2027-01-11", status="success", quantity=2, actual_minutes=100, cost_czk="12.40"))
        self.db.commit()
        events = self.db.query(DomainEvent).order_by(DomainEvent.id).all()
        self.assertEqual([e.event_type for e in events], ["printing.attempt.finished"] * 2)
        self.assertEqual(self.db.get(Print3dModel, m.id).status, "printed", "úspěch = vytištěno (stejná transakce)")
        detail = service.model_detail(self.db, m.id)
        self.assertEqual([x["id"] for x in detail["attempts"]], [b.id, a.id], "nejnovější nahoře")
        self.assertEqual(detail["summary"], {
            "attempts": 2, "success": 1, "failed": 1, "success_pct": 50, "printed_pieces": 2, "actual_minutes": 140,
            "cost_czk": "20.40", "last_on": "2027-01-11", "last_status": "success"})
        # ruční náklad nikdy do Aktivity ani událostí
        for row in self.db.query(ActivityLog).all():
            self.assertNotIn("12.4", f"{row.summary} {row.delta_json}")
            self.assertNotIn("8.00", f"{row.summary} {row.delta_json}")
        self.assertTrue(all("cost" not in str(e.payload) for e in events))
        # stejný konečný stav podruhé = žádný nový fakt
        service.update_attempt(self.db, b.id, service.clean_attempt(printed_on="2027-01-11", status="success",
                                                                     quantity=3))
        self.db.commit()
        self.assertEqual(self.db.query(DomainEvent).count(), 2)

    def test_stale_check_and_archive(self):
        m = self._model()
        version = service.stamp(m)
        service.update_model(self.db, m.id, service.clean_model(name="Nový název"), expected_updated_at=version)
        self.db.commit()
        with self.assertRaises(service.PrintError) as ctx:
            service.update_model(self.db, m.id, service.clean_model(name="Jinak"), expected_updated_at=version)
        self.assertEqual(ctx.exception.status, 409)
        service.set_archived(self.db, m.id, True)
        self.db.commit()
        with self.assertRaises(service.PrintError) as ctx:
            service.create_attempt(self.db, m.id, service.clean_attempt())
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(service.list_models(self.db, view="archived")["models"][0]["name"], "Nový název")
        self.assertEqual(service.list_models(self.db)["models"], [])

    def test_every_real_edit_is_audited(self):
        """Review #317: dvě úpravy stejného modelu / pokusu se stejným souhrnem = dva záznamy Aktivity."""
        m = self._model()
        for material in ("PLA", "PETG", "ASA"):
            service.update_model(self.db, m.id, service.clean_model(name=m.name, material=material))
            self.db.commit()
        a = service.create_attempt(self.db, m.id, service.clean_attempt())
        self.db.commit()
        for note in ("první", "druhá"):
            service.update_attempt(self.db, a.id, service.clean_attempt(result_note=note))
            self.db.commit()
        logs = self.db.query(ActivityLog).filter_by(area="printing", action_type="update").all()
        self.assertEqual(sum(1 for x in logs if x.entity_type == service.MODEL_ENTITY), 3)
        self.assertEqual(sum(1 for x in logs if x.entity_type == service.ATTEMPT_ENTITY), 2)

    def test_delete_attempt_is_audited(self):
        m = self._model()
        a = service.create_attempt(self.db, m.id, service.clean_attempt(cost_czk="5"))
        self.db.commit()
        service.delete_attempt(self.db, a.id)
        self.db.commit()
        self.assertEqual(self.db.query(PrintAttempt).count(), 0)
        log = self.db.query(ActivityLog).filter_by(area="printing", action_type="delete").one()
        self.assertNotIn("5.00", log.delta_json or "")

    def test_search_shows_no_cost_and_respects_flag(self):
        m = self._model("Stojánek na telefon", material="PLA")
        service.create_attempt(self.db, m.id, service.clean_attempt(cost_czk="99.90"))
        self.db.commit()
        on = ss.search(self.db, "stojanek", access=ModuleAccess({"printing": True}))
        hit = [r for r in on["results"] if r["type"] == "print_model"]
        self.assertEqual(hit[0]["href"], f"/printing?model={m.id}")
        self.assertNotIn("99", str(hit))
        off = ss.search(self.db, "stojanek", access=ModuleAccess({}))
        self.assertFalse([r for r in off["results"] if r["type"] == "print_model"], "výchozí vypnutý")


class PrintingApiTestCase(unittest.TestCase):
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
        self._tmp = tempfile.TemporaryDirectory()
        self._media = patch.object(storage, "media_dir", lambda: self._tmp.name)
        self._media.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self._media.stop()
        self._tmp.cleanup()
        self._db_patch.stop()
        self._env.stop()
        mr.invalidate_cache()
        (auth_service.SessionLocal, main.SessionLocal, database.SessionLocal, auth_service.AUTH_PIN_HASH,
         auth_service._failed_attempts) = self._orig
        self.engine.dispose()

    def _enable(self):
        self.assertEqual(self.client.put("/modules/printing", json={"enabled": True}).status_code, 200)

    def _files(self):
        folder = Path(self._tmp.name) / "printing"
        return sorted(p.name for p in folder.iterdir()) if folder.exists() else []

    def test_default_off_and_disable_keeps_data(self):
        self.assertEqual(self.client.get("/printing/models").status_code, 404, "výchozí vypnutý modul")
        self._enable()
        self.client.post("/printing/models", json={"name": "Háček"})
        self.assertEqual(self.client.put("/modules/printing", json={"enabled": False}).status_code, 200)
        self.assertEqual(self.client.get("/printing/models").status_code, 404)
        self.assertEqual(self.Session().query(Print3dModel).count(), 1)
        self._enable()
        self.assertEqual(self.client.get("/printing/models").json()["counts"]["active"], 1)

    def test_crud_attempts_and_filters(self):
        self._enable()
        r = self.client.post("/printing/models", json={"name": "Držák", "material": "PLA",
                                                        "source_url": "https://example.com/model/1"})
        self.assertEqual(r.status_code, 200)
        model = r.json()["model"]
        self.assertEqual(self.client.post("/printing/models", json={"name": ""}).status_code, 422)
        upd = self.client.put(f"/printing/models/{model['id']}", json={"name": "Držák v2", "status": "ready",
                                                                        "expected_updated_at": model["version"]})
        self.assertEqual(upd.json()["model"]["status_label"], "připraveno k tisku")
        stale = self.client.put(f"/printing/models/{model['id']}", json={"name": "X", "expected_updated_at": model["version"]})
        self.assertEqual(stale.status_code, 409)
        att = self.client.post(f"/printing/models/{model['id']}/attempts", json={
            "printed_on": "2027-01-10", "status": "success", "actual_minutes": 75, "cost_czk": "7.5"})
        self.assertEqual(att.status_code, 200)
        detail = att.json()["model"]
        self.assertEqual((detail["status"], detail["attempts"][0]["cost_czk"], detail["attempts"][0]["actual_label"]),
                         ("printed", "7.50", "1 h 15 min"))
        attempt = detail["attempts"][0]
        self.assertEqual(self.client.delete(f"/printing/attempts/{attempt['id']}?expected_updated_at=old").status_code, 409)
        self.assertEqual(self.client.delete(f"/printing/attempts/{attempt['id']}").json()["model"]["attempts"], [])
        self.assertEqual([m["id"] for m in self.client.get("/printing/models?status=printed").json()["models"]],
                         [model["id"]])
        self.assertEqual(self.client.get("/printing/models?q=zzz").json()["models"], [])
        self.assertEqual(self.client.get("/printing/models?view=nope").status_code, 422)
        self.assertEqual(self.client.get("/printing/models/999").status_code, 404)
        self.assertEqual(self.client.post(f"/printing/models/{model['id']}/archive").json()["model"]["archived"], True)
        self.assertEqual(self.client.post(f"/printing/models/{model['id']}/archive").status_code, 409)
        self.assertEqual(self.client.post(f"/printing/models/{model['id']}/restore").status_code, 200)

    def test_file_upload_replace_download_and_remove(self):
        self._enable()
        mid = self.client.post("/printing/models", json={"name": "Krabička"}).json()["model"]["id"]
        bad = self.client.put(f"/printing/models/{mid}/file?filename=virus.exe", content=b"MZ" + b"\x00" * 100)
        self.assertEqual(bad.status_code, 400)
        mismatch = self.client.put(f"/printing/models/{mid}/file?filename=krabicka.stl", content=OBJ)
        self.assertEqual(mismatch.status_code, 400)
        self.assertEqual(self._files(), [], "odmítnutý soubor se neuloží")
        up = self.client.put(f"/printing/models/{mid}/file?filename=..%2F..%2Fkrabicka.stl", content=binary_stl(3))
        self.assertEqual(up.status_code, 200, up.text)
        f = up.json()["model"]["file"]
        self.assertEqual((f["name"], f["type"], f["size"]), ("krabicka.stl", "stl", 84 + 150))
        first = self._files()
        self.assertEqual(len(first), 1)
        dl = self.client.get(f"/printing/models/{mid}/file")
        self.assertEqual(dl.status_code, 200)
        self.assertEqual(dl.content, binary_stl(3))
        self.assertEqual(dl.headers["content-type"], "application/octet-stream")
        self.assertIn("attachment", dl.headers["content-disposition"])
        self.assertEqual(dl.headers["x-content-type-options"], "nosniff")
        # náhrada: starý soubor zmizí až po uložení nového
        self.assertEqual(self.client.put(f"/printing/models/{mid}/file?filename=k.3mf", content=three_mf()).status_code, 200)
        second = self._files()
        self.assertEqual(len(second), 1)
        self.assertNotEqual(first, second)
        self.assertTrue(second[0].endswith(".3mf"))
        with patch.object(storage, "MAX_BYTES", 50):
            big = self.client.put(f"/printing/models/{mid}/file?filename=k.obj", content=OBJ * 10)
        self.assertEqual(big.status_code, 413)
        self.assertEqual(self._files(), second)
        self.assertIsNone(self.client.delete(f"/printing/models/{mid}/file").json()["model"]["file"])
        self.assertEqual(self._files(), [])
        self.assertEqual(self.client.get(f"/printing/models/{mid}/file").status_code, 404)
        self.assertEqual(self.client.delete(f"/printing/models/{mid}/file").status_code, 409)

    def test_failed_commit_removes_new_file(self):
        self._enable()
        mid = self.client.post("/printing/models", json={"name": "Krabička"}).json()["model"]["id"]
        with patch.object(service, "log_activity", side_effect=RuntimeError("db down")):
            with self.assertRaises(RuntimeError):
                self.client.put(f"/printing/models/{mid}/file?filename=k.obj", content=OBJ)
        self.assertEqual(self._files(), [], "žádný osiřelý soubor")
        self.assertIsNone(self.Session().get(Print3dModel, mid).file_stored)

    def test_export_has_no_source_urls_or_stored_names(self):
        from modules.printing.exports import ATTEMPT_COLUMNS, MODEL_COLUMNS
        self.assertNotIn("source_url", MODEL_COLUMNS)
        self.assertNotIn("file_stored", MODEL_COLUMNS)
        self.assertIn("cost_czk", ATTEMPT_COLUMNS)
        self.assertEqual(date(2027, 1, 1).isoformat(), "2027-01-01")


if __name__ == "__main__":
    unittest.main()

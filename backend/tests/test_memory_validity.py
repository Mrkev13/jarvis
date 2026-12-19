"""MRK-111: stav platnosti, zdroj a nahrazení vzpomínky přes potvrzení.

- zrušená a nahrazená vzpomínka se nedostane do promptu, planneru, read toolu ani do vyhledávání;
- zvažovaná je v promptu se štítkem „zvažováno“, potvrzená bez štítku;
- „X nahrazuje Y“ jen přes pending akci (modify_records, supersede) → potvrzení → stale check → událost + Aktivita
  → undo;
- ruční změna stavu (PATCH /memory/{id}) s událostí a Aktivitou; nahrazenou ručně oživit nejde;
- zdroj: ruční zápis = manual, Jarvis = chat.
"""
import json
import os
import sys
import unittest
from datetime import datetime
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import bcrypt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import ai  # noqa: E402
import auth_service  # noqa: E402
import main  # noqa: E402
import memory_ai_tool  # noqa: E402
import memory_service  # noqa: E402
import mutation_service as ms  # noqa: E402
import planner_service  # noqa: E402
import search_service  # noqa: E402
import tools  # noqa: E402
from context_service import build_current_context  # noqa: E402
from models import ActivityLog, DomainEvent, Memory, PendingAction  # noqa: E402
from test_undo import UndoTestBase  # noqa: E402

NOW = datetime(2026, 12, 19, 10, 0)


class MemoryValidityBase(UndoTestBase):
    def add(self, content, **kw):
        def run(db):
            m = Memory(**{"area": "work", "category": "plan", "importance": 6, "active": True, "content": content,
                          **kw})
            db.add(m)
            db.commit()
            return m.id
        return self.q(run)

    def memory(self, mid):
        return self.q(lambda db: db.get(Memory, mid))

    def events(self, event_type=None):
        def run(db):
            rows = db.query(DomainEvent).order_by(DomainEvent.id)
            if event_type:
                rows = rows.filter(DomainEvent.event_type == event_type)
            return [(r.event_type, r.payload) for r in rows.all()]
        return self.q(run)

    def propose(self, target, changes):
        def store(db):
            plan = ms.resolve_mutation(db, "memory", "supersede", target, changes)
            return plan, ai._store_pending_action(db, "modify_records", {"plan": plan}, ttl_minutes=30)
        return self.q(store)


class PromptValidityTestCase(MemoryValidityBase):
    def test_cancelled_and_superseded_memories_never_reach_the_prompt(self):
        self.add("Projekt Atlas: nasazení v úterý ráno.", status="superseded", importance=9)
        self.add("Projekt Atlas: nasazení ve čtvrtek večer.", importance=6)
        self.add("Projekt Atlas: demo pro klienta v pondělí.", status="cancelled", importance=9)
        db = self.Session()
        try:
            ctx = build_current_context(db, "Kdy je nasazení projektu Atlas?", now_utc=NOW)
            planner = [m["content"] for m in planner_service._relevant_memories(db)]
            found = [r["title"] for r in search_service.search(db, "Atlas")["results"] if r["type"] == "memory"]
        finally:
            db.close()
        self.assertIn("ve čtvrtek večer", ctx.memory_text)
        self.assertNotIn("v úterý ráno", ctx.text)
        self.assertNotIn("demo pro klienta", ctx.text)
        self.assertNotIn("v úterý ráno", " ".join(planner))
        self.assertNotIn("demo pro klienta", " ".join(planner))
        self.assertEqual([m["content"] for m in tools.get_memories(area="work")],
                         ["Projekt Atlas: nasazení ve čtvrtek večer."])
        self.assertEqual(found, ["Projekt Atlas: nasazení ve čtvrtek večer."])

    def test_considered_memory_is_labelled_confirmed_is_not(self):
        self.add("Zvažuju přechod Atlasu na nové API.", status="considered")
        self.add("Atlas zůstává na staré verzi API.", status="confirmed")
        db = self.Session()
        try:
            ctx = build_current_context(db, "Jaké API používá Atlas?", now_utc=NOW)
        finally:
            db.close()
        lines = [line for line in ctx.memory_text.splitlines() if line.startswith("- ")]
        self.assertIn("- [work/plan] (zvažováno) Zvažuju přechod Atlasu na nové API.", lines)
        self.assertIn("- [work/plan] Atlas zůstává na staré verzi API.", lines)
        self.assertEqual(sum("zvažováno" in line for line in lines), 1)
        self.assertEqual({m["status"] for m in tools.get_memories(area="work")}, {"considered", "confirmed"})

    def test_cancelled_memory_is_not_a_duplicate(self):
        mid = self.add("V sobotu jedeme na chatu.", status="cancelled")
        saved = tools.save_memory(content="V sobotu jedeme na chatu.")
        self.assertNotEqual(saved["id"], mid)
        self.assertNotIn("deduplicated", saved)


class SupersedeFlowTestCase(MemoryValidityBase):
    def test_supersede_only_after_confirmation_then_closes_the_old_memory(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.", importance=7, kind="decision")
        plan, pid = self.propose({"text": "Atlasu dopoledne"}, {"content": "Na Atlasu pracuju jen odpoledne."})
        self.assertEqual(plan["preview"]["title"], "Nahradit: paměť")
        self.assertEqual(plan["preview"]["items"][0]["changes"][0]["label"], "Obsah")
        self.assertTrue(any("nahrazená" in w for w in plan["preview"]["warnings"]))
        self.assertEqual(self.q(lambda db: db.query(Memory).count()), 2, "návrh nic nezapisuje")
        self.assertEqual(self.memory(old).status, "confirmed")

        outcome = ai.execute_confirm_action(pid)
        self.assertTrue(outcome["ok"], outcome)
        self.assertTrue(outcome["result"]["undo_available"])
        new = self.q(lambda db: db.query(Memory).filter(Memory.supersedes_id == old).one())
        self.assertEqual((new.content, new.status, new.source, new.importance, new.kind, new.area),
                         ("Na Atlasu pracuju jen odpoledne.", "confirmed", "chat", 7, "decision", "work"))
        self.assertIsNotNone(new.source_at)
        self.assertEqual(self.memory(old).status, "superseded")
        self.assertEqual(self.events("system.memory.superseded"),
                         [("system.memory.superseded",
                           {"memory_id": old, "superseded_by_id": new.id, "previous_status": "confirmed"})])
        audit = self.q(lambda db: [(a.action_type, a.entity_id) for a in
                                   db.query(ActivityLog).filter(ActivityLog.area == "memory").all()])
        self.assertIn(("create", new.id), audit)
        self.assertIn(("update", old), audit)
        db = self.Session()
        try:
            ctx = build_current_context(db, "Kdy pracuju na Atlasu?", now_utc=NOW)
        finally:
            db.close()
        self.assertIn("odpoledne", ctx.memory_text)
        self.assertNotIn("jen dopoledne", ctx.memory_text)

    def test_stale_target_changes_nothing(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})

        def edit(db):
            db.get(Memory, old).importance = 9
            db.commit()
        self.q(edit)
        outcome = ai.execute_confirm_action(pid)
        self.assertFalse(outcome["ok"])
        self.assertEqual(self.q(lambda db: db.query(Memory).count()), 2)
        self.assertEqual(self.memory(old).status, "confirmed")
        self.assertEqual(self.events("system.memory.superseded"), [])

    def test_status_change_between_proposal_and_confirmation_is_stale(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})

        def cancel(db):
            db.get(Memory, old).status = "cancelled"
            db.commit()
        self.q(cancel)
        self.assertFalse(ai.execute_confirm_action(pid)["ok"])
        self.assertIsNone(self.q(lambda db: db.query(Memory).filter(Memory.supersedes_id == old).first()))

    def test_refusals(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        gone = self.add("Starý plán Atlasu.", status="superseded")
        db = self.Session()
        try:
            for target, changes, code in (
                ({"id": old}, None, "invalid_changes"),
                ({"id": old}, {"content": "  "}, "invalid_changes"),
                ({"id": old}, {"content": "Na Atlasu pracuju jen dopoledne."}, "no_change"),
                ({"id": gone}, {"content": "Nový plán"}, "target_not_found"),
                ({"id": old}, {"content": "x", "status": "confirmed"}, "invalid_changes"),
            ):
                with self.assertRaises(ms.MutationRefused) as cm:
                    ms.resolve_mutation(db, "memory", "supersede", target, changes)
                self.assertEqual(cm.exception.code, code, (target, changes))
            with self.assertRaises(ms.MutationRefused) as cm:
                ms.resolve_mutation(db, "goal", "supersede", {"text": "knihu"}, {"content": "x"})
            self.assertEqual(cm.exception.code, "unsupported_action")
        finally:
            db.close()

    def test_undo_restores_the_old_memory_and_removes_the_new(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.", status="considered")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})
        self.assertTrue(ai.execute_confirm_action(pid)["ok"])
        new_id = self.q(lambda db: db.query(Memory).filter(Memory.supersedes_id == old).one().id)
        proposal = ai.propose_undo_action(pid)
        self.assertTrue(proposal["ok"], proposal)
        changes = proposal["pending_action"]["preview"]["items"][0]["changes"]
        self.assertEqual(changes[0], {"label": "Stav", "old": "nahrazeno", "new": "considered"})
        self.assertIsNotNone(self.memory(new_id), "návrh undo nic nemění")
        outcome = ai.execute_confirm_action(proposal["pending_action"]["id"])
        self.assertTrue(outcome["ok"], outcome)
        self.assertIsNone(self.memory(new_id))
        self.assertEqual(self.memory(old).status, "considered")
        self.assertEqual(self.status_of(pid), "undone")
        self.assertEqual(self.events("system.memory.status_changed")[-1][1],
                         {"memory_id": old, "status": "considered", "previous_status": "superseded"})

    def test_undo_is_stale_when_the_new_memory_changed(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})
        self.assertTrue(ai.execute_confirm_action(pid)["ok"])

        def edit(db):
            db.query(Memory).filter(Memory.supersedes_id == old).one().content = "Na Atlasu pracuju večer."
            db.commit()
        self.q(edit)
        proposal = ai.propose_undo_action(pid)
        self.assertFalse(proposal["ok"])
        self.assertEqual(self.memory(old).status, "superseded")

    def test_undo_is_stale_when_the_new_memory_was_superseded_again(self):
        old = self.add("Plán A")
        _plan, pid = self.propose({"id": old}, {"content": "Plán B"})
        self.assertTrue(ai.execute_confirm_action(pid)["ok"])
        mid = self.q(lambda db: db.query(Memory).filter(Memory.supersedes_id == old).one().id)
        _plan2, pid2 = self.propose({"id": mid}, {"content": "Plán C"})
        self.assertTrue(ai.execute_confirm_action(pid2)["ok"])
        self.assertFalse(ai.propose_undo_action(pid)["ok"], "starší nahrazení nejde vrátit přes novější")
        self.assertTrue(self.propose_and_confirm_undo(pid2)[1]["ok"])
        self.assertEqual(self.memory(mid).status, "confirmed")
        self.assertEqual(self.memory(old).status, "superseded")

    def test_stored_plan_keeps_only_ids_and_snapshots(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})
        stored = self.q(lambda db: json.loads(db.get(PendingAction, int(pid)).arguments))["plan"]
        self.assertEqual(stored["action"], "supersede")
        self.assertEqual(stored["targets"][0]["snapshot"]["status"], "confirmed")


class AiSaveMemoryStatusTestCase(MemoryValidityBase):
    def test_considered_memory_from_chat_has_status_and_source(self):
        saved = memory_ai_tool.run_save_memory(content="Zvažuju kurz japonštiny.", status="considered",
                                               user_context="ai_confirm")
        row = self.memory(saved["id"])
        self.assertEqual((row.status, row.source), ("considered", "chat"))
        quick = memory_ai_tool.run_save_memory(content="Rychlá poznámka.", user_context="quick_add")
        self.assertEqual((self.memory(quick["id"]).status, self.memory(quick["id"]).source), ("confirmed", "manual"))

    def test_ai_cannot_create_cancelled_or_superseded(self):
        db = self.Session()
        try:
            for status in ("cancelled", "superseded", "rumour"):
                with self.assertRaises(ms.MutationRefused):
                    memory_ai_tool.prepare_save_memory(db, content="x", status=status)
        finally:
            db.close()


class MemoryEndpointTestCase(MemoryValidityBase):
    def setUp(self):
        super().setUp()
        extra = [
            patch.object(auth_service, "SessionLocal", self.Session),
            patch.object(auth_service, "_failed_attempts", {}),
            patch.object(auth_service, "AUTH_PIN_HASH",
                         bcrypt.hashpw(b"4821", bcrypt.gensalt(rounds=4)).decode("utf-8")),
        ]
        for p in extra:
            p.start()
        self._patches.extend(extra)
        self.client = TestClient(main.app)
        self.assertEqual(self.client.post("/auth/login", json={"pin": "4821"}).status_code, 200)

    def test_manual_create_has_manual_source_and_optional_status(self):
        body = self.client.post("/memory", json={"content": "Zvažuju nový notebook.", "status": "considered"}).json()
        row = self.memory(body["id"])
        self.assertEqual((row.status, row.source), ("considered", "manual"))
        self.assertIsNotNone(row.source_at)
        bad = self.client.post("/memory", json={"content": "x", "status": "superseded"})
        self.assertEqual(bad.status_code, 422)

    def test_manual_status_change_is_audited_with_event(self):
        mid = self.add("V sobotu jedeme na chatu.")
        res = self.client.patch(f"/memory/{mid}", json={"status": "cancelled"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["memory_status"], "cancelled")
        self.assertEqual(self.events("system.memory.status_changed"),
                         [("system.memory.status_changed",
                           {"memory_id": mid, "status": "cancelled", "previous_status": "confirmed"})])
        audit = self.q(lambda db: [a.summary for a in db.query(ActivityLog).filter(ActivityLog.entity_id == mid,
                                                                                  ActivityLog.area == "memory")])
        self.assertEqual(audit, ["Vzpomínka označena jako zrušená: V sobotu jedeme na chatu."])
        # beze změny = bez události
        self.client.patch(f"/memory/{mid}", json={"status": "cancelled"})
        self.assertEqual(len(self.events("system.memory.status_changed")), 1)

    def test_superseded_memory_cannot_be_revived_manually(self):
        mid = self.add("Starý plán.", status="superseded")
        for status in ("confirmed", "superseded"):
            res = self.client.patch(f"/memory/{mid}", json={"status": status})
            self.assertEqual(res.status_code, 422, status)
        self.assertEqual(self.memory(mid).status, "superseded")
        self.assertEqual(self.client.patch(f"/memory/{mid}", json={"status": "nonsense"}).status_code, 422)

    def test_list_shows_status_source_and_links(self):
        old = self.add("Na Atlasu pracuju jen dopoledne.")
        _plan, pid = self.propose({"id": old}, {"content": "Na Atlasu pracuju jen odpoledne."})
        self.assertTrue(ai.execute_confirm_action(pid)["ok"])
        rows = {r["id"]: r for r in self.client.get("/memories?area=work").json()}
        new = next(r for r in rows.values() if r["supersedes"])
        self.assertEqual(new["supersedes"], {"id": old, "content": "Na Atlasu pracuju jen dopoledne."})
        self.assertEqual((new["status"], new["source"]), ("confirmed", "chat"))
        self.assertEqual(rows[old]["status"], "superseded")
        self.assertEqual(rows[old]["superseded_by"]["id"], new["id"])
        self.assertIsNone(rows[old]["source"], "vzpomínka z doby před MRK-111 nemá zdroj")


class SelectionStatusTestCase(unittest.TestCase):
    def test_rank_memories_skips_invalid_statuses_even_unfiltered(self):
        from context_service import rank_memories
        mems = [Memory(area="fitness", category="plan", content="Trénuju na půlmaraton ráno.", importance=9,
                       active=True, status="superseded"),
                Memory(area="fitness", category="plan", content="Trénuju na půlmaraton večer.", importance=5,
                       active=True, status="cancelled"),
                Memory(area="fitness", category="plan", content="Půlmaraton: trénuju večer.", importance=5,
                       active=True)]
        chosen = rank_memories(mems, "Kdy trénuju na půlmaraton?", frozenset(), planner=False)
        self.assertEqual([m.content for m in chosen], ["Půlmaraton: trénuju večer."])
        self.assertTrue(memory_service.is_usable(mems[2], NOW))


if __name__ == "__main__":
    unittest.main()

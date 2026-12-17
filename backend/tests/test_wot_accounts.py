"""Další WoT účet (druhý účet hráče): přidání přes přezdívku, odznaky a statistiky odděleně po účtech, hodinová
synchronizace obou, párování replaye s M-kem podle hráče z hlavičky, AI kontext/tool a odebrání. Nikdy síť."""
import os
import sys
from datetime import timedelta

TESTS_DIR = os.path.dirname(__file__)
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

import replay_fixtures as fx  # noqa: E402
import tool_registry  # noqa: E402
import wot_accounts_service as accs  # noqa: E402
import wot_integrations  # noqa: E402
import wot_mastery_service as svc  # noqa: E402
import wot_replay_service as wrs  # noqa: E402
import wot_stats_service as stats  # noqa: E402
import wot_wargaming as wg  # noqa: E402
from models import ActivityLog, WotAccount, WotAccountMastery, WotMilestone, WotTankSnapshot, WotVehicleMastery  # noqa: E402
from test_wot_mastery_api import ACCOUNT2, APP_ID, NOW, MasteryBase  # noqa: E402


class AccountsBase(MasteryBase):
    def add(self, nickname="druhy_ucet"):
        def go(db):
            a = accs.add(db, nickname, wg.client(), now=self.clock[0])
            db.commit()
            return a.id
        return self.q(go)

    def mastery(self, ref):
        return self.q(lambda db: {r.tank_id: r.mark_of_mastery for r in svc.all_rows(db, ref)})


class AddAndSyncTestCase(AccountsBase):
    def test_add_syncs_baseline_separately_from_main_account(self):
        self.sync()
        ref = self.add()
        self.assertEqual(self.mastery(0), {1: 3, 2: 4, 3: 0})
        self.assertEqual(self.mastery(ref), {1: 4, 3: 2})
        a = self.q(lambda db: db.get(WotAccount, ref))
        self.assertEqual((a.nickname, a.wg_account_id, a.last_result), ("druhy_ucet", ACCOUNT2, "ok"))
        self.assertEqual(self.q(lambda db: db.query(WotMilestone).count()), 0)  # výchozí stav: stará M bez milníků
        snaps = self.q(lambda db: sorted((s.account_ref, s.tank_id) for s in db.query(WotTankSnapshot)))
        self.assertEqual(snaps, [(0, 1), (0, 2), (0, 3), (ref, 1), (ref, 3)])
        # MRK-173: hlavní účet ve wot_vehicle_mastery (unikát tank_id), další účty ve wot_account_mastery
        tables = self.q(lambda db: (sorted((r.account_ref, r.tank_id) for r in db.query(WotVehicleMastery)),
                                    sorted((r.account_ref, r.tank_id) for r in db.query(WotAccountMastery))))
        self.assertEqual(tables, ([(0, 1), (0, 2), (0, 3)], [(ref, 1), (ref, 3)]))

    def test_add_validates(self):
        cases = [("x", "invalid_nickname"), ("tester_1", "duplicate"), ("Nikdo_Takovy", "not_found")]
        for nick, code in cases:
            with self.subTest(nick=nick), self.assertRaises(accs.AccountsError) as cm:
                self.add(nick)
            self.assertEqual(cm.exception.code, code)
        self.add()
        with self.assertRaises(accs.AccountsError) as cm:
            self.add("DRUHY_UCET")
        self.assertEqual(cm.exception.code, "duplicate")

    def test_hourly_syncs_both_and_new_ace_on_second_account_is_a_milestone(self):
        self.sync()
        ref = self.add()
        self.api.marks2[3] = 4
        self.clock[0] = NOW + timedelta(hours=1)
        out = self.q(lambda db: (wot_integrations.hourly_mastery(db), db.commit())[0])
        self.assertEqual(out["accounts"], {"druhy_ucet": "ok"})
        self.assertEqual(self.mastery(ref)[3], 4)
        self.assertEqual(self.mastery(0)[3], 0)
        m = self.q(lambda db: db.query(WotMilestone).one())
        self.assertEqual(m.tank, "IS-3")
        self.assertIn("Účet: druhy_ucet.", m.notes)

    def test_api_error_is_stored_on_the_account(self):
        ref = self.add()
        self.api.error = "SOURCE_NOT_AVAILABLE"
        self.clock[0] = NOW + timedelta(hours=1)
        self.q(lambda db: (svc.sync_all(db, wg.client(), now=self.clock[0]), db.commit()))
        rows = self.q(lambda db: svc.accounts(db))
        self.assertEqual(rows[1]["id"], ref)
        self.assertEqual(rows[1]["last_result"], "unavailable")
        self.assertTrue(rows[1]["message"])


class PairingByPlayerTestCase(AccountsBase):
    def test_replay_pairs_with_the_ace_of_its_own_account(self):
        self.sync()
        ref = self.add()
        # Progetto (tank 1) má M na druhém účtu už od výchozího stavu; nové M Progetta na hlavním účtu:
        self.api.marks[1] = 4
        self.clock[0] = NOW + timedelta(hours=1)
        self.sync()
        pending = self.q(lambda db: db.query(WotVehicleMastery).filter_by(account_ref=0, tank_id=1).one().ace_milestone_id)
        self.assertIsNotNone(pending)

        def upload(player):
            def go(db):
                r = wrs.upload_replay(db, fx.build(fx.header(player=player), fx.results(damage=4000 + len(player))),
                                      "x.wotreplay")
                db.commit()
                return r.linked_milestone_id
            return self.q(go)
        self.assertIsNone(upload("Druhy_Ucet"))  # replay druhého účtu M hlavního účtu nespáruje
        self.assertEqual(upload("Tester_1"), pending)
        self.assertEqual(self.q(lambda db: svc.account_for_player(db, "DRUHY_UCET")), ref)


class ReadAndRemoveTestCase(AccountsBase):
    def test_overview_stats_context_and_tool_per_account(self):
        self.sync()
        ref = self.add()
        o = self.q(lambda db: svc.overview(db, ref))
        self.assertEqual((o["account"], o["summary"]["tanks"], o["summary"]["with_ace"]), (ref, 2, 1))
        self.assertEqual([a["label"] for a in o["accounts"]], ["Hlavní účet", "druhy_ucet"])
        self.api.battles2[3] = 90
        self.clock[0] = NOW + timedelta(hours=1)  # pořád týž den v Praze (NOW = 22:00 místního času)
        self.q(lambda db: (svc.sync_all(db, wg.client(), now=self.clock[0]), db.commit()))
        s2 = self.q(lambda db: stats.stats(db, "today", self.clock[0], ref))
        self.assertEqual(s2["summary"]["battles"], 10)
        main = self.q(lambda db: stats.stats(db, "today", self.clock[0]))
        self.assertEqual(main["summary"]["battles"], 0)
        self.assertEqual([(o["label"], o["battles"]) for o in main["other_accounts"]], [("druhy_ucet", 10)])
        self.assertEqual(s2["other_accounts"], [])
        lines = self.q(lambda db: wot_integrations.context_mastery(type("R", (), {"db": db})()))
        self.assertTrue(any("účtu druhy_ucet: 2 tanků, M 1" in x for x in lines), lines)
        self.assertTrue(any("WoT (účet druhy_ucet) dnes: 10 bitev" in x
                            for x in self.q(lambda db: stats.context_lines(db, self.clock[0]))))
        out = self.q(lambda db: tool_registry._wot_mastery(db, mastery="ace", account="Druhy_Ucet"))
        self.assertEqual((out["account"], [i["name"] for i in out["items"]]), ("druhy_ucet", ["Progetto M35 mod. 46"]))
        self.assertEqual(self.q(lambda db: tool_registry._wot_mastery(db, account="nikdo"))["error"], "unknown_account")

    def test_rest_add_list_switch_and_remove(self):
        self.login()
        self.sync()
        r = self.client.post("/wot/accounts", json={"nickname": "druhy_ucet"})
        self.assertEqual(r.status_code, 200, r.text)
        ref = r.json()["id"]
        bad = self.client.post("/wot/accounts", json={"nickname": "Nikdo_Takovy"})
        self.assertEqual((bad.status_code, bad.json()["detail"]["code"]), (404, "not_found"))
        self.assertEqual(self.client.get(f"/wot/mastery?account={ref}").json()["summary"]["tanks"], 2)
        self.assertEqual(self.client.get("/wot/mastery?account=999").json()["account"], 0)  # neznámý → hlavní
        self.assertEqual(self.client.get(f"/wot/stats?period=all&account={ref}").json()["account"], ref)
        self.assertEqual(self.client.post(f"/wot/mastery/refresh?account={ref}").json()["result"], "ok")
        body = self.client.get("/wot/accounts").text
        for secret in (APP_ID, str(ACCOUNT2)):
            self.assertNotIn(secret, body)
        self.assertEqual(self.client.delete(f"/wot/accounts/{ref}").status_code, 200)
        self.assertEqual(self.client.delete(f"/wot/accounts/{ref}").status_code, 404)
        left = self.q(lambda db: (db.query(WotAccountMastery).filter_by(account_ref=ref).count(),
                                  db.query(WotTankSnapshot).filter_by(account_ref=ref).count(),
                                  db.query(WotVehicleMastery).count()))
        self.assertEqual(left, (0, 0, 3))
        acts = self.q(lambda db: [a.summary for a in db.query(ActivityLog).filter_by(entity_type="wot_account")])
        self.assertEqual(acts, ["WoT: přidán další účet druhy_ucet", "WoT: odebrán další účet druhy_ucet"])


class CrossAccountDedupTestCase(AccountsBase):
    """Codex review #149: M z replaye druhého účtu nesmí spolknout pozdější M hlavního účtu (pořadí replay → API)."""

    def make_from_replay(self, player):
        data = fx.build(fx.header(player=player), fx.results())

        def go(db):
            r = wrs.upload_replay(db, data, "x.wotreplay", tank_name="Progetto M35 mod. 46")
            db.commit()
            _, m = wrs.create_milestone_from_replay(db, r.id)
            db.commit()
            return r.id, m.id
        return self.q(go)

    def test_second_account_replay_ace_is_not_reused_for_main_account(self):
        self.clock[0] = NOW - timedelta(hours=7)
        self.sync()                       # hlavní účet: Progetto I (3)
        self.add()                        # druhý účet: Progetto už M (4) – výchozí stav, bez milníku
        self.clock[0] = NOW
        rid, mid = self.make_from_replay("Druhy_Ucet")
        self.assertEqual(self.q(lambda db: db.get(wrs.WotReplay, rid).player_name), "Druhy_Ucet")
        self.clock[0] = NOW + timedelta(hours=1)
        self.api.marks[1] = 4             # teď M i na hlavním účtu
        self.sync()
        self.assertEqual(self.q(lambda db: db.query(WotMilestone).count()), 2, "dvě různá M dvou účtů")
        row = self.q(lambda db: db.query(WotVehicleMastery).filter_by(account_ref=0, tank_id=1).one())
        self.assertNotEqual(row.ace_milestone_id, mid, "hlavní účet nepřevezme M druhého účtu")
        self.assertEqual(self.aces_events(), 1)

    def test_main_account_replay_ace_is_still_reused(self):
        self.clock[0] = NOW - timedelta(hours=7)
        self.sync()
        self.add()
        self.clock[0] = NOW
        _, mid = self.make_from_replay("Tester_1")
        self.clock[0] = NOW + timedelta(hours=1)
        self.api.marks[1] = 4
        self.sync()
        self.assertEqual(self.q(lambda db: db.query(WotMilestone).count()), 1)
        row = self.q(lambda db: db.query(WotVehicleMastery).filter_by(account_ref=0, tank_id=1).one())
        self.assertEqual(row.ace_milestone_id, mid)

    def test_second_account_api_ace_reuses_its_own_replay(self):
        self.clock[0] = NOW - timedelta(hours=7)
        self.sync()
        self.api.marks2[3] = 2
        ref = self.add()                  # druhý účet: tank 3 má II
        self.clock[0] = NOW
        data = fx.build(fx.header(player="Druhy_Ucet"), fx.results())

        def go(db):
            r = wrs.upload_replay(db, data, "x.wotreplay", tank_name="IS-3")
            db.commit()
            _, m = wrs.create_milestone_from_replay(db, r.id)
            db.commit()
            return m.id
        mid = self.q(go)
        self.clock[0] = NOW + timedelta(hours=1)
        self.api.marks2[3] = 4
        self.q(lambda db: (svc.sync_all(db, wg.client(), now=self.clock[0], force=True), db.commit()))
        row = self.q(lambda db: db.query(WotAccountMastery).filter_by(account_ref=ref, tank_id=3).one())
        self.assertEqual(row.ace_milestone_id, mid, "M druhého účtu se připojí k jeho vlastnímu replayi")

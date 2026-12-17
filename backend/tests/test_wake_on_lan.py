"""MRK-161: zapnutí PC přes Wake-on-LAN – magický paket, MAC z heartbeatu, budíček s auditem a omezením, AI akce
přes pending action a relay pro Docker. Bez sítě: odeslání paketu je vždy podvržené."""
import os
import sys
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("GROQ_API_KEY", "x")
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.abspath(os.path.join(TESTS_DIR, ".."))
for _p in (BACKEND_DIR, TESTS_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import test_computer_ai as tca  # noqa: E402
import test_computer_devices as tcd  # noqa: E402
from models import ActivityLog  # noqa: E402
from modules.computer import ai_actions, service, wol  # noqa: E402
from mutation_service import MutationRefused, StaleTarget  # noqa: E402
from scripts import wol_relay  # noqa: E402
from time_utils import utc_now  # noqa: E402
from tool_router import route_tools  # noqa: E402

MAC = "A8:A1:59:12:34:56"
NOW = datetime(2026, 12, 17, 20, 0)


class MagicPacketTestCase(unittest.TestCase):
    def test_normalize_accepts_common_forms_and_rejects_bad(self):
        for raw in ("a8-a1-59-12-34-56", " A8:A1:59:12:34:56 ", "a8:a1:59:12:34:56"):
            self.assertEqual(wol.normalize_mac(raw), MAC, raw)
        for bad in (None, 12, "", "A8:A1:59:12:34", "A8A159123456", "00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF",
                    "01:00:5E:00:00:01", "A8:A1:59:12:34:5G", "A8:A1-59:12:34:56x"):
            self.assertIsNone(wol.normalize_mac(bad), bad)

    def test_packet_shape_and_roundtrip(self):
        packet = wol.magic_packet(MAC)
        self.assertEqual(len(packet), 102)
        self.assertEqual(packet[:6], b"\xff" * 6)
        self.assertEqual(packet[6:12], bytes.fromhex("A8A159123456"))
        self.assertEqual(wol.parse_magic_packet(packet), MAC)
        with self.assertRaises(ValueError):
            wol.magic_packet("nope")

    def test_parse_rejects_anything_else(self):
        good = wol.magic_packet(MAC)
        other = wol.magic_packet("A8:A1:59:12:34:57")
        for bad in (b"", good[:-1], good + b"\x00", b"\x00" + good[1:], good[:12] + other[12:],
                    wol.magic_packet(MAC)[:6] + bytes.fromhex("010203040506") * 16):
            self.assertIsNone(wol.parse_magic_packet(bad))

    def test_target_from_env(self):
        with patch.dict(os.environ, {"WOL_TARGET": ""}):
            self.assertEqual(wol.target(), ("255.255.255.255", 9))
        with patch.dict(os.environ, {"WOL_TARGET": "host.docker.internal:9009"}):
            self.assertEqual(wol.target(), ("host.docker.internal", 9009))
        for bad in ("relay", "relay:", ":9", "relay:0", "relay:70000", "relay:x"):
            with patch.dict(os.environ, {"WOL_TARGET": bad}), self.assertRaises(ValueError, msg=bad):
                wol.target()

    def test_send_uses_broadcast_socket(self):
        sent = []

        class FakeSocket:
            def __init__(self, *a):
                self.opts = []

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def setsockopt(self, *a):
                self.opts.append(a)

            def sendto(self, data, addr):
                sent.append((data, addr, self.opts))

        with patch.object(wol.socket, "socket", FakeSocket), patch.dict(os.environ, {"WOL_TARGET": "relay:9009"}):
            wol.send(MAC)
        [(data, addr, opts)] = sent
        self.assertEqual((data, addr), (wol.magic_packet(MAC), ("relay", 9009)))
        self.assertIn((wol.socket.SOL_SOCKET, wol.socket.SO_BROADCAST, 1), opts)


class WakeServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.engine, Session = tcd._session()
        self.db = Session()
        service._last_wake.clear()
        self.sent = []

    def tearDown(self):
        service._last_wake.clear()
        self.db.close()
        self.engine.dispose()

    def _paired(self, mac=MAC, seen=NOW - timedelta(hours=2)):
        code = service.create_pairing_code(self.db, seen)["code"]
        device, _ = service.pair(self.db, code, "Herní PC", "windows", "0.2.1", seen)
        service.heartbeat(self.db, device, {"cpu_percent": 5, "wol_mac": mac}, tcd.APPS, now=seen)
        self.db.commit()
        return device

    def wake(self, device, now=NOW, sender=None):
        return service.wake_device(self.db, device.id, now=now, sender=sender or self.sent.append)

    def audit(self):
        return [(a.action_type, a.summary, a.user_context)
                for a in self.db.query(ActivityLog).filter_by(area="computer", action_type="wake_sent")]

    def test_heartbeat_keeps_only_valid_mac(self):
        device = self._paired(mac="a8-a1-59-12-34-56")
        self.assertEqual(device.status["wol_mac"], MAC)
        self.assertTrue(service.device_dict(device, NOW)["wake_ready"])
        service.heartbeat(self.db, device, {"wol_mac": "01:00:5E:00:00:01"}, tcd.APPS, now=NOW)
        self.assertIsNone(device.status["wol_mac"])
        self.assertFalse(service.device_dict(device, NOW)["wake_ready"])

    def test_wake_sends_packet_and_audits(self):
        device = self._paired()
        out = self.wake(device)
        self.db.commit()
        self.assertEqual(self.sent, [MAC])
        self.assertEqual(out["name"], "Herní PC")
        self.assertEqual(self.audit(), [("wake_sent", "Počítač „Herní PC“: zapnout (Wake-on-LAN)", "manual")])

    def test_online_pc_or_missing_mac_is_refused(self):
        online = self._paired(seen=NOW - timedelta(seconds=20))
        with self.assertRaises(service.DeviceError) as ctx:
            self.wake(online)
        self.assertEqual(ctx.exception.status, 409)
        self.assertIn("už je zapnutý", ctx.exception.message)
        no_mac = self._paired(mac=None)
        with self.assertRaises(service.DeviceError) as ctx:
            self.wake(no_mac)
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(self.sent, [])

    def test_revoked_pc_cannot_be_woken(self):
        device = self._paired()
        device.revoked_at = NOW - timedelta(minutes=1)
        self.db.commit()
        with self.assertRaises(service.DeviceError) as ctx:
            self.wake(device)
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(self.sent, [])

    def test_one_wake_per_minute(self):
        device = self._paired()
        self.wake(device)
        with self.assertRaises(service.DeviceError) as ctx:
            self.wake(device, now=NOW + timedelta(seconds=30))
        self.assertEqual(ctx.exception.status, 429)
        self.wake(device, now=NOW + service.WAKE_COOLDOWN)
        self.assertEqual(self.sent, [MAC, MAC])

    def test_every_successful_wake_is_audited(self):
        device = self._paired()
        self.wake(device)
        self.db.commit()
        self.wake(device, now=NOW + timedelta(minutes=2))
        self.db.commit()
        self.assertEqual(self.sent, [MAC, MAC])
        self.assertEqual(len(self.audit()), 2, "každý odeslaný budíček má vlastní záznam")

    def test_send_failure_rolls_back_audit_and_allows_retry(self):
        device = self._paired()

        def broken(mac):
            raise OSError("Network is unreachable")
        with self.assertRaises(service.DeviceError) as ctx:
            self.wake(device, sender=broken)
        self.assertEqual(ctx.exception.status, 502)
        self.db.rollback()
        self.assertEqual(self.audit(), [], "budíček, který neodešel, se neaudituje")
        self.wake(device, now=NOW + timedelta(seconds=5))  # chyba nespotřebuje limit
        self.assertEqual(self.sent, [MAC])


class WakeApiTestCase(unittest.TestCase):
    setUp = tcd.DeviceApiTestCase.setUp
    tearDown = tcd.DeviceApiTestCase.tearDown
    _login = tcd.DeviceApiTestCase._login
    _pair = tcd.DeviceApiTestCase._pair
    PIN = tcd.DeviceApiTestCase.PIN

    def test_wake_endpoint(self):
        service._last_wake.clear()
        agent, device_id, auth = self._pair()
        hb = agent.post("/device/agent/heartbeat", headers=auth,
                        json={"status": {"cpu_percent": 3, "wol_mac": MAC}, "apps": tcd.APPS})
        self.assertEqual(hb.status_code, 200, hb.text)
        [listed] = self.client.get("/devices").json()["devices"]
        self.assertTrue(listed["wake_ready"])
        sent = []
        with patch.object(wol, "send", sent.append):
            self.assertEqual(self.client.post(f"/devices/{device_id}/wake").status_code, 409, "ještě je online")
            db = self.Session()
            db.get(tcd.Device, device_id).last_seen_at = utc_now() - timedelta(minutes=10)
            db.commit()
            db.close()
            r = self.client.post(f"/devices/{device_id}/wake")
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["name"], "Herní PC")
            self.assertEqual(self.client.post(f"/devices/{device_id}/wake").status_code, 429)
        self.assertEqual(sent, [MAC])
        self.assertEqual(agent.post(f"/devices/{device_id}/wake", headers=auth).status_code, 401,
                         "token zařízení na uživatelské endpointy neplatí")
        service._last_wake.clear()


class WakeAiTestCase(unittest.TestCase):
    """Půjčí si setUp (fake LLM, DB) z testů AI Počítače – bez dědění, ať se jejich testy nespouští dvakrát."""
    q = tca.ComputerAiTestCase.q
    _pair = tca.ComputerAiTestCase._pair
    ask = tca.ComputerAiTestCase.ask

    def setUp(self):
        tca.ComputerAiTestCase.setUp(self)
        service._last_wake.clear()
        self.sent = []
        self._send = patch.object(wol, "send", self.sent.append)
        self._send.start()

        def offline_with_mac(db):
            d = service.get_device(db, self.device_id)
            d.status = {**(d.status or {}), "wol_mac": MAC}
            d.last_seen_at = utc_now() - timedelta(hours=1)
        self.q(offline_with_mac)

    def tearDown(self):
        self._send.stop()
        service._last_wake.clear()
        tca.ComputerAiTestCase.tearDown(self)

    def test_wake_via_pending_action(self):
        result = self.ask("zapni počítač", "manage_computer", {"action": "wake"})
        [pending] = result["pending_actions"]
        self.assertEqual(self.sent, [], "bez potvrzení nic neodejde")
        self.assertTrue(tca.ai.execute_confirm_action(pending["id"])["ok"])
        self.assertEqual(self.sent, [MAC])
        audit = self.q(lambda db: [a.user_context for a in db.query(ActivityLog).filter_by(action_type="wake_sent")])
        self.assertEqual(audit, ["ai_confirm"])

    def test_wake_refused_when_online_or_without_mac(self):
        def online(db):
            service.get_device(db, self.device_id).last_seen_at = utc_now()
        self.q(online)
        with self.assertRaises(MutationRefused):
            self.q(lambda db: ai_actions.propose_manage_computer(db, "wake"))

        def no_mac(db):
            d = service.get_device(db, self.device_id)
            d.status = {**d.status, "wol_mac": None}
            d.last_seen_at = utc_now() - timedelta(hours=1)
        self.q(no_mac)
        with self.assertRaises(MutationRefused) as ctx:
            self.q(lambda db: ai_actions.propose_manage_computer(db, "wake"))
        self.assertIn("Jarvis pro PC", ctx.exception.detail)

    def test_confirm_after_pc_came_online_is_stale(self):
        plan = self.q(lambda db: ai_actions.propose_manage_computer(db, "wake"))
        self.assertEqual(plan["kind"], "computer_wake")
        self.assertEqual(plan["preview"]["items"][0]["label"], "Zapnout (Wake-on-LAN)")

        def online(db):
            service.get_device(db, self.device_id).last_seen_at = utc_now()
        self.q(online)
        with self.assertRaises(StaleTarget):
            ai_actions.execute_computer_command(plan)
        self.assertEqual(self.sent, [])

    def test_context_says_offline_pc_can_be_woken(self):
        lines = self.q(lambda db: tca.integrations.context_computer(
            tca.ContextRequest(db=db, today=None, local_now=None)))
        self.assertIn("offline (jde zapnout na dálku", lines[0])

    def test_wake_routing(self):
        for text in ("zapni počítač", "zapnout pc", "probuď počítač"):
            self.assertIn("manage_computer", route_tools([text]).names, text)


class RelayTestCase(unittest.TestCase):
    def test_relay_forwards_only_valid_allowed_packets_rate_limited(self):
        clock = [100.0]
        relay = wol_relay.Relay(wol_relay.allowed_macs(f"{MAC}, a8:a1:59:12:34:57"), clock=lambda: clock[0])
        self.assertEqual(relay.accept(wol.magic_packet(MAC))[0], MAC)
        self.assertIsNone(relay.accept(wol.magic_packet(MAC))[0], "hned znovu ne")
        clock[0] += wol_relay.PER_MAC_INTERVAL
        self.assertEqual(relay.accept(wol.magic_packet(MAC))[0], MAC)
        self.assertIsNone(relay.accept(wol.magic_packet("A8:A1:59:00:00:01"))[0], "MAC mimo allowlist")
        self.assertIsNone(relay.accept(b"GET / HTTP/1.1\r\n")[0])
        self.assertEqual(relay.accept(b"x")[1], "neplatný paket")

    def test_allowlist_parsing(self):
        self.assertIsNone(wol_relay.allowed_macs(None))
        self.assertIsNone(wol_relay.allowed_macs(" , "))
        for typo in ("A8:A1:59:12:34:5Z", f"{MAC}, junk", "FF:FF:FF:FF:FF:FF"):
            with self.assertRaises(ValueError, msg=typo):  # překlep nesmí relay otevřít všem
                wol_relay.allowed_macs(typo)
        self.assertEqual(wol_relay.allowed_macs("a8-a1-59-12-34-56"), frozenset({MAC}))
        self.assertEqual(wol_relay.short(MAC), "…34:56")


if __name__ == "__main__":
    unittest.main()

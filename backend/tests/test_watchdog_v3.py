"""MRK-162: deploy/v3/lib/watchdog-v3.py – hlídač serveru.

Falešné `ping`, `networkctl`, `netplan` a `iw` na PATH, falešný čas (`WATCHDOG_NOW`), malé lokální HTTP servery místo
backendu a frontendu. Ověřuje se: obnova Wi-Fi až po 5 min výpadku, střídání kroků s limitem, událost po návratu
sítě / Hubu, stav disku a zálohy, že soubor pro Hub neobsahuje nic mimo pevné klíče a že skript nikdy neselže.
Žádná skutečná síť (servery jen na 127.0.0.1), žádný systemd.
"""
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "deploy" / "v3" / "lib" / "watchdog-v3.py"
SYSTEMD = ROOT / "deploy" / "v3" / "systemd"
T0 = 1_766_000_000  # pevný čas běhu

HEALTHY = {"status": "healthy", "database": {"status": "reachable"}, "migrations": {"status": "current"}}


class Hub:
    """Backend /health a frontend /login: `python -m http.server` v podprocesu na 127.0.0.1 (pytest-socket v testu
    sokety blokuje, podproces je smí). Hub „spadne“ smazáním obsluhovaných souborů (404)."""

    def __init__(self, root: Path):
        self.root = root
        root.mkdir()
        self.up = True
        self.proc = subprocess.Popen([sys.executable, "-u", "-m", "http.server", "0", "--bind", "127.0.0.1",
                                      "--directory", str(root)], stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True)
        line = self.proc.stdout.readline()  # "Serving HTTP on 127.0.0.1 port N (...)"
        self.base = f"http://127.0.0.1:{int(line.split(' port ')[1].split()[0])}"

    @property
    def up(self):
        return (self.root / "health").exists()

    @up.setter
    def up(self, value):
        for name, body in (("health", json.dumps(HEALTHY)), ("login", "ok")):
            path = self.root / name
            if value:
                path.write_text(body)
            elif path.exists():
                path.unlink()

    def close(self):
        self.proc.terminate()
        self.proc.wait(timeout=10)


@pytest.fixture
def env(tmp_path):
    hub = Hub(tmp_path / "www")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    calls = tmp_path / "calls.log"
    for name in ("networkctl", "netplan", "iw"):
        fake = bin_dir / name
        fake.write_text(f'#!/usr/bin/env bash\necho "{name} $*" >> "{calls}"\n')
        fake.chmod(0o755)
    ping = bin_dir / "ping"
    ping.write_text(f'#!/usr/bin/env bash\n[[ -f "{tmp_path}/online" ]]\n')
    ping.chmod(0o755)
    sys_net = tmp_path / "sys_net"
    (sys_net / "wlp2s0" / "wireless").mkdir(parents=True)
    (sys_net / "eth0").mkdir()
    backups = tmp_path / "backups"
    (backups / "runs").mkdir(parents=True)
    values = {
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "WATCHDOG_STATE_DIR": str(tmp_path / "state"),
        "WATCHDOG_STATUS_DIR": str(tmp_path / "ops"),
        "WATCHDOG_BACKUP_ROOT": str(backups),
        "WATCHDOG_DISK_PATH": str(tmp_path),
        "WATCHDOG_SYS_NET": str(sys_net),
        "WATCHDOG_BACKEND_HEALTH": f"{hub.base}/health",
        "WATCHDOG_FRONTEND_URL": f"{hub.base}/login",
    }
    yield {"tmp": tmp_path, "values": values, "calls": calls, "hub": hub, "backups": backups}
    hub.close()


def run(env, at, *, online=True):
    flag = env["tmp"] / "online"
    if online:
        flag.write_text("")
    elif flag.exists():
        flag.unlink()
    r = subprocess.run([sys.executable, "-I", str(SCRIPT)], env={**os.environ, **env["values"],
                       "WATCHDOG_NOW": str(at)}, capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    assert r.stdout.startswith("WATCHDOG"), r.stdout
    status = json.loads((env["tmp"] / "ops" / "watchdog-status.json").read_text())
    return status, r.stdout


def calls(env):
    return env["calls"].read_text().splitlines() if env["calls"].exists() else []


def backup(env, *, status="success", age=3600, at=T0):
    path = env["backups"] / "runs" / "backup_1.json"
    path.write_text(json.dumps({"status": status}))
    os.utime(path, (at - age, at - age))


def test_all_ok(env):
    backup(env)
    status, out = run(env, T0)
    assert status["network"] == "ok" and status["hub"] == "ok" and status["backup"] == "ok"
    assert status["events"] == [] and isinstance(status["disk_percent"], int)
    assert set(status) == {"at", "network", "hub", "disk_percent", "backup", "events"}
    assert status["at"] == datetime.fromtimestamp(T0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    assert "NET_OK" in out and calls(env) == []
    assert (env["tmp"] / "ops" / "watchdog-status.json").stat().st_mode & 0o777 == 0o644
    assert (env["tmp"] / "state" / "state.json").stat().st_mode & 0o777 == 0o600


def test_wifi_repair_only_after_grace_then_alternates_and_is_capped(env):
    run(env, T0, online=False)
    status, out = run(env, T0 + 240, online=False)
    assert status["network"] == "down" and calls(env) == [], "před 5 minutami se nic nedělá"
    _, out = run(env, T0 + 300, online=False)
    assert "NET_ACTION wifi_reconfigure ok" in out
    assert calls(env) == ["iw dev wlp2s0 set power_save off", "networkctl reconfigure wlp2s0"]
    run(env, T0 + 360, online=False)
    assert len(calls(env)) == 2, "další krok nejdřív za 5 minut"
    _, out = run(env, T0 + 600, online=False)
    assert "NET_ACTION netplan_apply" in out and calls(env)[-1] == "netplan apply"
    for i in range(2, 12):
        run(env, T0 + 300 + i * 300, online=False)
    steps = [c for c in calls(env) if not c.startswith("iw ")]
    assert len(steps) == 6, "nejvýš 6 kroků za jeden výpadek"


def test_restore_event_reports_duration_and_what_helped(env):
    run(env, T0, online=False)
    run(env, T0 + 300, online=False)          # wifi_reconfigure
    status, out = run(env, T0 + 360)          # síť je zpět minutu po kroku
    assert status["network"] == "ok"
    assert status["events"] == [{"id": f"net-{T0}", "kind": "network_restored", "at": status["at"],
                                 "down_minutes": 6, "fixed_by": "wifi_reconfigure", "actions": 1}]
    assert "NET_RESTORED down_minutes=6 fixed_by=wifi_reconfigure" in out
    # událost zůstává v souboru (fronta pro Hub), další výpadek začne znovu od nuly
    status, _ = run(env, T0 + 420)
    assert [e["id"] for e in status["events"]] == [f"net-{T0}"]
    run(env, T0 + 480, online=False)
    _, out = run(env, T0 + 540, online=False)
    assert "NET_ACTION" not in out


def test_short_blip_and_self_recovery(env):
    run(env, T0, online=False)
    status, _ = run(env, T0 + 60)
    assert status["events"][0]["fixed_by"] == "self" and status["events"][0]["down_minutes"] == 1
    assert calls(env) == []


def test_late_recovery_is_not_credited_to_an_old_action(env):
    run(env, T0, online=False)
    for t in range(300, 3600 + 1, 300):
        run(env, T0 + t, online=False)
    status, _ = run(env, T0 + 7200)
    assert status["events"][-1]["fixed_by"] == "self"


def test_no_wifi_interface_falls_back_to_netplan(env):
    import shutil
    shutil.rmtree(env["tmp"] / "sys_net" / "wlp2s0")
    run(env, T0, online=False)
    _, out = run(env, T0 + 300, online=False)
    assert "NET_ACTION wifi_reconfigure failed" in out and calls(env) == []
    run(env, T0 + 600, online=False)
    assert calls(env) == ["netplan apply"]


def test_hub_restored_only_after_a_real_outage(env):
    env["hub"].up = False
    status, _ = run(env, T0)
    assert status["hub"] == "down"
    env["hub"].up = True
    status, _ = run(env, T0 + 120)
    assert status["hub"] == "ok" and status["events"] == [], "krátký restart při nasazení se nehlásí"
    env["hub"].up = False
    run(env, T0 + 180)
    run(env, T0 + 600)
    env["hub"].up = True
    status, out = run(env, T0 + 900)
    assert status["events"] == [{"id": f"hub-{T0 + 180}", "kind": "hub_restored", "at": status["at"],
                                 "down_minutes": 12}]
    assert "HUB_RESTORED down_minutes=12" in out


@pytest.mark.parametrize("kind,expected", [("ok", "ok"), ("failed", "failed"), ("stale", "stale"),
                                           ("missing", "missing"), ("broken", "failed")])
def test_backup_state(env, kind, expected):
    if kind == "ok":
        backup(env)
    elif kind == "failed":
        backup(env, status="error")
    elif kind == "stale":
        backup(env, age=27 * 3600)
    elif kind == "broken":
        (env["backups"] / "runs" / "backup_1.json").write_text("{nope")
    status, _ = run(env, T0)
    assert status["backup"] == expected


def test_events_are_capped_and_expire(env):
    for i in range(12):
        run(env, T0 + i * 120, online=False)
        run(env, T0 + i * 120 + 60)
    status, _ = run(env, T0 + 12 * 120)
    assert len(status["events"]) == 10
    status, _ = run(env, T0 + 8 * 86400)
    assert status["events"] == []


def test_corrupt_state_and_unwritable_output_never_fail(env):
    (env["tmp"] / "state").mkdir()
    (env["tmp"] / "state" / "state.json").write_text("not json")
    status, _ = run(env, T0)
    assert status["network"] == "ok"
    (env["tmp"] / "ops" / "watchdog-status.json").unlink()
    (env["tmp"] / "ops").chmod(0o500)
    try:
        r = subprocess.run([sys.executable, "-I", str(SCRIPT)], env={**os.environ, **env["values"],
                           "WATCHDOG_NOW": str(T0)}, capture_output=True, text=True, timeout=60)
        assert r.returncode == 0
        if os.geteuid() != 0:  # root zapisovat smí; jinak jen stavový řádek bez detailů
            assert r.stdout.strip() == "WATCHDOG_ERROR PermissionError"
    finally:
        (env["tmp"] / "ops").chmod(0o755)


def _load_module(tmp_path, monkeypatch):
    """Skript načtený v procesu: fake `repair`/`write_json` bez skutečných systémových příkazů (funguje i jako root)."""
    import importlib.util
    monkeypatch.setenv("WATCHDOG_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setenv("WATCHDOG_STATUS_DIR", str(tmp_path / "ops"))
    spec = importlib.util.spec_from_file_location("watchdog_v3_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_repair_is_not_run_when_its_reservation_cannot_be_saved(tmp_path, monkeypatch):
    """Regrese (review #193): stav s výpadkem nejde zapsat (plný disk / read-only FS) → žádný zásah, ne 8× za 8 minut."""
    wd = _load_module(tmp_path, monkeypatch)
    repairs = []
    persisted = {"net": {"down_since": 100, "actions": 0}}

    def broken_write(path, data, mode):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(wd, "repair", lambda action: repairs.append(action) or True)
    monkeypatch.setattr(wd, "write_json", broken_write)
    monkeypatch.setattr(wd, "load_state", lambda: json.loads(json.dumps(persisted)))
    monkeypatch.setattr(wd, "network_ok", lambda: False)
    monkeypatch.setattr(wd, "hub_ok", lambda: True)
    lines = []
    for at in range(1000, 1480, 60):
        monkeypatch.setattr(wd, "now_epoch", lambda at=at: at)
        state = wd.load_state()
        line, _ = wd.step_network(state, at, False)
        lines.append(line)
        with pytest.raises(OSError):
            wd.main()
    assert repairs == [], "bez uložené rezervace se systémový zásah nespouští"
    assert all(line.startswith("NET_ACTION_SKIPPED state_write_failed") for line in lines)


def test_reservation_is_persisted_before_repair(tmp_path, monkeypatch):
    wd = _load_module(tmp_path, monkeypatch)
    seen = []

    def fake_repair(action):
        seen.append(json.loads((tmp_path / "state" / "state.json").read_text())["net"])
        return True

    monkeypatch.setattr(wd, "repair", fake_repair)
    state = {"net": {"down_since": 100, "actions": 2, "last_action": "netplan_apply", "last_action_at": 400}}
    line, _ = wd.step_network(state, 1000, False)
    assert line.startswith("NET_ACTION wifi_reconfigure ok")
    assert seen == [{"down_since": 100, "actions": 3, "last_action": "wifi_reconfigure", "last_action_at": 1000}]
    assert state["net"] == seen[0]


def test_systemd_units():
    service = (SYSTEMD / "standa-hub-watchdog.service").read_text()
    timer = (SYSTEMD / "standa-hub-watchdog.timer").read_text()
    assert "ExecStart=/usr/bin/python3 -I /usr/local/lib/standa-hub/watchdog-v3.py" in service
    assert "Type=oneshot" in service
    assert "OnUnitActiveSec=1min" in timer and "Unit=standa-hub-watchdog.service" in timer
    assert "WantedBy=timers.target" in timer

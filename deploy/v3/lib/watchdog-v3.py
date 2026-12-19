#!/usr/bin/env python3
"""MRK-162: hlídač serveru – sám obnoví Wi-Fi a stav (výpadky, disk, záloha) předá Hubu.

Spouští ho systemd timer `standa-hub-watchdog.timer` každou minutu jako root (`python3 -I`). Jeden běh:

1. **Síť:** online = odpoví aspoň jeden z `WATCHDOG_PING_HOSTS`. Offline déle než `WATCHDOG_OFFLINE_GRACE_SEC`
   (5 min) → opravný krok, nejvýš jeden za `WATCHDOG_RETRY_SEC` (5 min) a nejvýš `WATCHDOG_MAX_ACTIONS` (6) za výpadek,
   střídavě `wifi_reconfigure` (`iw … power_save off` + `networkctl reconfigure <wifi>`) a `netplan_apply`.
   Krok se nejdřív zapíše do stavu; když zápis selže, zásah se neprovede (limit platí i při plném disku).
   Po návratu sítě vznikne událost `network_restored` (jak dlouho, co pomohlo).
2. **Hub:** backend `/health` (healthy, DB dostupná, migrace aktuální) a frontend `/login` na 127.0.0.1. Hub nic
   nerestartuje (to dělají jen skripty v3 pod zámkem nasazení) – jen po návratu z výpadku delšího než
   `WATCHDOG_HUB_GRACE_SEC` (5 min; restart při nasazení je kratší) vznikne událost `hub_restored`.
3. **Disk** (`WATCHDOG_DISK_PATH`, procenta) a **místní záloha** (nejnovější manifest `backups/runs/backup_*.json`:
   ok / failed / stale > 26 h / missing).

Výstup: `watchdog-status.json` v `WATCHDOG_STATUS_DIR` (výchozí `/srv/standa-hub-data/backups/ops` = v backendu
`/data/backups/ops`, už připojené). Backend ho čte (`backend/server_watchdog.py`) a pošle oznámení se Web Push – i
zprávu o výpadku sítě, protože soubor počká, až bude Hub zase online („fronta“ = posledních 10 událostí, 7 dní).
Formát bez tajemství: čísla, pevné kódy a ISO časy; žádné hostname, IP z konfigurace, SSID ani výstup příkazů.
Do journalu jde jen stavový řádek. Žádná chyba nesmí skončit nenulově (timer by jinak hlásil selhání) – exit 0.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

STATE_DIR = Path(os.environ.get("WATCHDOG_STATE_DIR", "/var/lib/standa-hub/watchdog"))
OUT_DIR = Path(os.environ.get("WATCHDOG_STATUS_DIR", "/srv/standa-hub-data/backups/ops"))
BACKUP_ROOT = Path(os.environ.get("WATCHDOG_BACKUP_ROOT", "/srv/standa-hub-data/backups"))
DISK_PATH = os.environ.get("WATCHDOG_DISK_PATH", "/srv")
SYS_NET = Path(os.environ.get("WATCHDOG_SYS_NET", "/sys/class/net"))
PING_HOSTS = os.environ.get("WATCHDOG_PING_HOSTS", "1.1.1.1 9.9.9.9").split()
BACKEND_HEALTH = os.environ.get("WATCHDOG_BACKEND_HEALTH", "http://127.0.0.1:8000/health")
FRONTEND_URL = os.environ.get("WATCHDOG_FRONTEND_URL", "http://127.0.0.1:3000/login")


def _int_env(name: str, default: int) -> int:
    try:
        return max(0, int(os.environ.get(name, default)))
    except ValueError:
        return default


GRACE = _int_env("WATCHDOG_OFFLINE_GRACE_SEC", 300)
RETRY = _int_env("WATCHDOG_RETRY_SEC", 300)
MAX_ACTIONS = _int_env("WATCHDOG_MAX_ACTIONS", 6)
HUB_GRACE = _int_env("WATCHDOG_HUB_GRACE_SEC", 300)
BACKUP_MAX_AGE = _int_env("WATCHDOG_BACKUP_MAX_AGE_SEC", 26 * 3600)
EVENT_KEEP, EVENT_MAX_AGE = 10, 7 * 86400
ACTIONS = ("wifi_reconfigure", "netplan_apply")


def now_epoch() -> int:
    # WATCHDOG_NOW: jen izolované testy (backend/tests/test_watchdog_v3.py)
    return int(os.environ.get("WATCHDOG_NOW") or time.time())


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run(cmd: list[str], timeout: int = 60) -> bool:
    try:
        return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def network_ok() -> bool:
    return any(run(["ping", "-c", "1", "-W", "2", host], timeout=5) for host in PING_HOSTS)


def wifi_iface() -> str | None:
    forced = os.environ.get("WATCHDOG_IFACE", "").strip()
    if forced:
        return forced
    try:
        return sorted(p.name for p in SYS_NET.iterdir() if (p / "wireless").is_dir())[0]
    except (OSError, IndexError):
        return None


def repair(action: str) -> bool:
    iface = wifi_iface()
    if action == "wifi_reconfigure":
        if iface is None:
            return False
        if shutil.which("iw"):
            run(["iw", "dev", iface, "set", "power_save", "off"], timeout=10)  # příčina výpadku 7. 12. 2026
        return run(["networkctl", "reconfigure", iface])
    return run(["netplan", "apply"], timeout=120)


def http_ok(url: str, check_json: bool = False) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:  # noqa: S310 - jen pevné 127.0.0.1 adresy
            if resp.status != 200:
                return False
            if not check_json:
                return True
            data = json.loads(resp.read(65536))
    except (OSError, ValueError):
        return False
    try:
        return (data["status"] == "healthy" and data["database"]["status"] == "reachable"
                and data["migrations"]["status"] == "current")
    except (KeyError, TypeError):
        return False


def hub_ok() -> bool:
    return http_ok(BACKEND_HEALTH, check_json=True) and http_ok(FRONTEND_URL)


def disk_percent() -> int | None:
    try:
        usage = shutil.disk_usage(DISK_PATH)
    except OSError:
        return None
    return round(usage.used * 100 / usage.total) if usage.total else None


def backup_state(now: int) -> str:
    try:
        manifests = sorted((BACKUP_ROOT / "runs").glob("backup_*.json"), key=lambda p: p.stat().st_mtime,
                           reverse=True)
        if not manifests:
            return "missing"
        data = json.loads(manifests[0].read_text())
        if data.get("status") != "success":
            return "failed"
        return "ok" if now - int(manifests[0].stat().st_mtime) <= BACKUP_MAX_AGE else "stale"
    except (OSError, ValueError, TypeError):
        return "failed"


def load_state() -> dict:
    try:
        data = json.loads((STATE_DIR / "state.json").read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_json(path: Path, data: dict, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".watchdog.")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, sort_keys=True)
            f.write("\n")
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def step_network(state: dict, now: int, online: bool) -> tuple[str, dict | None]:
    """Vrací (řádek do journalu, nová událost nebo None). Mění `state`."""
    net = state.setdefault("net", {})
    since = net.get("down_since")
    if online:
        state["net"] = {}
        if since is None:
            return "NET_OK", None
        minutes = max(1, round((now - since) / 60))
        # „co pomohlo“ = poslední opravný krok, jen když síť naskočila brzy po něm; jinak se vrátila sama
        last_at = net.get("last_action_at")
        fixed_by = net["last_action"] if last_at is not None and now - int(last_at) <= RETRY + 120 else "self"
        event = {"id": f"net-{since}", "kind": "network_restored", "at": iso(now), "down_minutes": minutes,
                 "fixed_by": fixed_by, "actions": int(net.get("actions", 0))}
        return f"NET_RESTORED down_minutes={minutes} fixed_by={fixed_by}", event
    if since is None:
        net.update(down_since=now, actions=0)
        return "NET_DOWN start", None
    elapsed, actions = now - since, int(net.get("actions", 0))
    if elapsed < GRACE or actions >= MAX_ACTIONS or now - int(net.get("last_action_at", 0)) < RETRY:
        return f"NET_DOWN seconds={elapsed} actions={actions}", None
    action = ACTIONS[actions % len(ACTIONS)]
    # Rezervace kroku se musí uložit PŘED zásahem: jinak by při plném disku / read-only FS každý další běh načetl
    # starý čítač a opravoval každou minutu bez limitu. Když ji uložit nejde, systémový zásah se nespouští.
    reserved = {**net, "actions": actions + 1, "last_action": action, "last_action_at": now}
    try:
        write_json(STATE_DIR / "state.json", {**state, "net": reserved}, 0o600)
    except OSError:
        return f"NET_ACTION_SKIPPED state_write_failed seconds={elapsed}", None
    net.update(reserved)
    ok = repair(action)
    return f"NET_ACTION {action} {'ok' if ok else 'failed'} seconds={elapsed}", None


def step_hub(state: dict, now: int, healthy: bool) -> tuple[str, dict | None]:
    since = state.get("hub_down_since")
    if healthy:
        state.pop("hub_down_since", None)
        if since is None or now - since < HUB_GRACE:
            return "HUB_OK", None
        minutes = max(1, round((now - since) / 60))
        return f"HUB_RESTORED down_minutes={minutes}", {"id": f"hub-{since}", "kind": "hub_restored", "at": iso(now),
                                                        "down_minutes": minutes}
    if since is None:
        state["hub_down_since"] = now
        return "HUB_DOWN start", None
    return f"HUB_DOWN seconds={now - since}", None


def main() -> int:
    now = now_epoch()
    state = load_state()
    net_line, net_event = step_network(state, now, network_ok())
    hub_line, hub_event = step_hub(state, now, hub_ok())
    events = [e for e in state.get("events", []) if isinstance(e, dict) and isinstance(e.get("id"), str)]
    events += [e for e in (net_event, hub_event) if e]
    events = [e for e in events if now - _event_epoch(e) <= EVENT_MAX_AGE][-EVENT_KEEP:]
    state["events"] = events
    disk, backup = disk_percent(), backup_state(now)
    status = {
        "at": iso(now),
        "network": "down" if state.get("net", {}).get("down_since") is not None else "ok",
        "hub": "down" if state.get("hub_down_since") is not None else "ok",
        "disk_percent": disk,
        "backup": backup,
        "events": events,
    }
    write_json(STATE_DIR / "state.json", state, 0o600)
    write_json(OUT_DIR / "watchdog-status.json", status, 0o644)
    print(f"WATCHDOG {net_line} | {hub_line} | disk={disk}% backup={backup}")
    return 0


def _event_epoch(event: dict) -> int:
    try:
        return int(datetime.strptime(event["at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp())
    except (KeyError, TypeError, ValueError):
        return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 - hlídač nikdy nesmí selhat; jen typ chyby, žádné detaily
        print(f"WATCHDOG_ERROR {type(exc).__name__}")
        sys.exit(0)

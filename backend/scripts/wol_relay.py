"""Wake-on-LAN relay (MRK-161): přepošle budíček z backend kontejneru do domácí sítě.

Proč: backend běží v Docker bridge síti a broadcast z ní do LAN neprojde (Linux nepřeposílá směrované broadcasty).
Relay běží na serveru v síti hostitele (`network_mode: host`, stejný image jako backend) a dělá jen tohle:
- poslouchá UDP na `WOL_RELAY_LISTEN` (výchozí `0.0.0.0:9009`; v produkci jen adresa docker bridge brány);
- přijme jen přesně tvarovaný magický paket (102 B, 6× FF + 16× tatáž unicast MAC) – nic jiného nepřepošle;
- volitelně jen MAC z `WOL_RELAY_ALLOWED_MACS` (čárkami oddělený seznam);
- přepošle ho jako broadcast na `WOL_RELAY_BROADCAST` (výchozí `255.255.255.255:9`), nejvýš jednou za 10 s na MAC.

Nic nečte ani nezapisuje do DB a nemá žádná tajemství. Log: jen stavové řádky (MAC se zkrátí na poslední 2 bajty).

Spuštění (backend kontejner, host síť):
    python scripts/wol_relay.py
Backend pak má `WOL_TARGET=<adresa hostitele z kontejneru>:9009` (např. `host.docker.internal:9009`).
"""
from __future__ import annotations

import os
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from modules.computer.wol import normalize_mac, parse_magic_packet  # noqa: E402

PER_MAC_INTERVAL = 10.0


def _addr(raw: str, default: tuple[str, int]) -> tuple[str, int]:
    raw = (raw or "").strip()
    if not raw:
        return default
    host, _, port = raw.rpartition(":")
    if not host or not port.isdigit() or not 0 < int(port) < 65536:
        raise SystemExit(f"Neplatná adresa {raw!r} – čekám host:port.")
    return host, int(port)


def allowed_macs(raw: str | None) -> frozenset[str] | None:
    """None = allowlist nenastaven (povolena jakákoli platná MAC); jinak jen vyjmenované.
    Neplatná položka je chyba (ValueError) – překlep nesmí allowlist potichu vypnout."""
    items = [x.strip() for x in (raw or "").split(",") if x.strip()]
    if not items:
        return None
    clean = [normalize_mac(x) for x in items]
    bad = [x for x, m in zip(items, clean) if not m]
    if bad:
        raise ValueError(f"WOL_RELAY_ALLOWED_MACS: neplatná MAC {', '.join(bad)}")
    return frozenset(clean)


def short(mac: str) -> str:
    return "…" + mac[-5:]


class Relay:
    """Rozhodnutí bez sítě (testovatelné): vrací MAC k přeposlání, nebo None a důvod."""

    def __init__(self, allowed: frozenset[str] | None, clock=time.monotonic):
        self.allowed = allowed
        self.clock = clock
        self.last: dict[str, float] = {}

    def accept(self, data: bytes) -> tuple[str | None, str]:
        mac = parse_magic_packet(data)
        if mac is None:
            return None, "neplatný paket"
        if self.allowed is not None and mac not in self.allowed:
            return None, f"MAC {short(mac)} není povolená"
        now = self.clock()
        if now - self.last.get(mac, -1e9) < PER_MAC_INTERVAL:
            return None, f"MAC {short(mac)} – příliš často"
        self.last[mac] = now
        return mac, f"přeposláno pro {short(mac)}"


def main() -> None:
    listen = _addr(os.environ.get("WOL_RELAY_LISTEN", ""), ("0.0.0.0", 9009))
    broadcast = _addr(os.environ.get("WOL_RELAY_BROADCAST", ""), ("255.255.255.255", 9))
    try:
        relay = Relay(allowed_macs(os.environ.get("WOL_RELAY_ALLOWED_MACS")))
    except ValueError as err:
        raise SystemExit(f"WOL_RELAY_CONFIG_INVALID {err}") from None
    rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    rx.bind(listen)
    tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    tx.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    print(f"WOL_RELAY_READY listen={listen[0]}:{listen[1]} allowlist={'ano' if relay.allowed else 'ne'}", flush=True)
    while True:
        data, _src = rx.recvfrom(512)
        mac, reason = relay.accept(data)
        if mac is not None:
            try:
                tx.sendto(data, broadcast)
            except OSError as err:
                reason = f"odeslání selhalo: {err.strerror or err}"
        print(f"WOL_RELAY {reason}", flush=True)


if __name__ == "__main__":
    main()

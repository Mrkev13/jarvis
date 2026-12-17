"""Wake-on-LAN (MRK-161): Hub probudí vypnuté / uspané PC „magickým paketem“ v domácí síti.

- MAC adresu kabelové síťovky nahlásí agent v heartbeatu (`status.wol_mac`); Hub ji nikdy nebere od uživatele ani
  z AI. Probudit jde jen spárované, neodvolané PC, které poslalo MAC.
- Paket = 6× 0xFF + 16× MAC, UDP port 9. Kam se posílá, řídí `WOL_TARGET` (`host:port`):
  - prázdné = broadcast `255.255.255.255:9` (backend běží přímo v domácí síti);
  - v Dockeru (produkce) se broadcast z bridge sítě do LAN nedostane, proto `WOL_TARGET` míří na relay
    (`scripts/wol_relay.py`) na hostiteli s host sítí – ten paket ověří a rozešle do LAN.
- Paket nic neprovádí ani nepřenáší data; nejhorší zneužití je zapnutí PC. Přesto ho Hub posílá jen na potvrzený
  pokyn (tlačítko / pending akce) a nejvýš jednou za `WAKE_COOLDOWN`.
"""
from __future__ import annotations

import re
import socket

from env_config import env_str

MAC_RE = re.compile(r"^[0-9A-F]{2}([:-][0-9A-F]{2}){5}$")
DEFAULT_TARGET = ("255.255.255.255", 9)


def normalize_mac(raw) -> str | None:
    """`aa-bb-cc-dd-ee-ff` → `AA:BB:CC:DD:EE:FF`; neplatná, nulová nebo skupinová (multicast) adresa = None."""
    if not isinstance(raw, str):
        return None
    mac = raw.strip().upper()
    if not MAC_RE.match(mac):
        return None
    mac = mac.replace("-", ":")
    octets = bytes.fromhex(mac.replace(":", ""))
    if octets == b"\x00" * 6 or octets == b"\xff" * 6 or octets[0] & 1:
        return None
    return mac


def magic_packet(mac: str) -> bytes:
    clean = normalize_mac(mac)
    if clean is None:
        raise ValueError("Neplatná MAC adresa.")
    return b"\xff" * 6 + bytes.fromhex(clean.replace(":", "")) * 16


def parse_magic_packet(data: bytes) -> str | None:
    """Opak `magic_packet` (pro relay): MAC z platného paketu, jinak None. Nic jiného než přesný tvar neprojde."""
    if len(data) != 102 or data[:6] != b"\xff" * 6:
        return None
    mac = data[6:12]
    if data[6:] != mac * 16:
        return None
    return normalize_mac(":".join(f"{b:02X}" for b in mac))


def target() -> tuple[str, int]:
    raw = env_str("WOL_TARGET").strip()
    if not raw:
        return DEFAULT_TARGET
    host, _, port = raw.rpartition(":")
    if not host or not port.isdigit() or not 0 < int(port) < 65536:
        raise ValueError("WOL_TARGET musí být host:port.")
    return host, int(port)


def send(mac: str) -> None:
    """Pošle paket (bez čekání na odpověď – WoL žádnou nemá). Chyba sítě / konfigurace → OSError / ValueError."""
    packet = magic_packet(mac)
    host, port = target()
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.sendto(packet, (host, port))

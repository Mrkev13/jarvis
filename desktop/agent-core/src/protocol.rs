//! Tvary požadavků a odpovědí `/device/agent/*` (backend: `backend/modules/computer/router.py`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
pub struct PairRequest {
    pub code: String,
    pub name: String,
    pub platform: String,
    pub agent_version: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairResponse {
    pub device_id: i64,
    pub name: String,
    pub token: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Disk {
    pub name: String,
    pub free_gb: f64,
    pub total_gb: f64,
}

/// Stav PC pro heartbeat – backend si z něj bere jen tahle pole (sanitize_status).
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Status {
    pub cpu_percent: Option<f32>,
    pub ram_percent: Option<f32>,
    pub disks: Vec<Disk>,
    /// id aplikací ze seznamu agenta, které právě běží
    pub running: Vec<String>,
    pub uptime_minutes: Option<u64>,
    /// MRK-158: automatické nahrávání WoT replayů (zapnuto, počet nahraných)
    pub replays_enabled: bool,
    pub replays_uploaded: u64,
    /// MRK-161: MAC kabelové síťovky – Hub podle ní vypnuté PC probudí (Wake-on-LAN)
    pub wol_mac: Option<String>,
}

/// MRK-161: síťové rozhraní, jak ho vidí systém (název, MAC, přijaté bajty).
#[derive(Debug, Clone, PartialEq)]
pub struct NetIface {
    pub name: String,
    pub mac: String,
    pub received: u64,
}

/// MRK-161: MAC kabelové síťovky pro Wake-on-LAN. Windows pojmenuje kabelové adaptéry „Ethernet“, „Ethernet 2“…;
/// virtuální (vEthernet, VPN, VirtualBox…), Wi-Fi ani Bluetooth se nepočítají – přes Wi-Fi WoL spolehlivě nejde.
/// Z kabelových vyhraje ten s největším provozem (zapojený). Výstup `AA:BB:CC:DD:EE:FF`, jinak None.
pub fn wired_mac(ifaces: &[NetIface]) -> Option<String> {
    const VIRTUAL: [&str; 6] = [
        "virtual",
        "vmware",
        "hyper-v",
        "vpn",
        "bluetooth",
        "loopback",
    ];
    ifaces
        .iter()
        .filter(|i| {
            let n = i.name.to_lowercase();
            n.starts_with("ethernet") && !VIRTUAL.iter().any(|v| n.contains(v))
        })
        .filter_map(|i| normalize_mac(&i.mac).map(|m| (i.received, m)))
        .max_by_key(|(received, _)| *received)
        .map(|(_, m)| m)
}

fn normalize_mac(raw: &str) -> Option<String> {
    let hex: Vec<u8> = raw
        .split([':', '-'])
        .map(|p| u8::from_str_radix(p, 16).ok().filter(|_| p.len() == 2))
        .collect::<Option<_>>()?;
    // nulová, broadcast a skupinová (multicast) adresa nejde probudit
    if hex.len() != 6
        || hex.iter().all(|b| *b == 0)
        || hex.iter().all(|b| *b == 0xff)
        || hex[0] & 1 == 1
    {
        return None;
    }
    Some(
        hex.iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":"),
    )
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AppRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Heartbeat {
    pub status: Status,
    pub apps: Vec<AppRef>,
    pub agent_version: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Command {
    pub id: i64,
    pub kind: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommandsResponse {
    pub commands: Vec<Command>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommandResult {
    pub ok: bool,
    pub message: Option<String>,
}

/// MRK-163: ranní pozdrav z Hubu (`GET /device/agent/greeting`). `text` = None → ještě moc brzy, zkusit později.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Greeting {
    pub date: String,
    #[serde(default)]
    pub text: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iface(name: &str, mac: &str, received: u64) -> NetIface {
        NetIface {
            name: name.into(),
            mac: mac.into(),
            received,
        }
    }

    #[test]
    fn picks_the_busiest_wired_adapter() {
        let ifaces = [
            iface("Wi-Fi", "aa:bb:cc:00:00:01", 9_000_000),
            iface("vEthernet (WSL)", "00:15:5d:00:00:02", 5_000_000),
            iface("Ethernet 2", "a8:a1:59:00:00:03", 10),
            iface("Ethernet", "a8-a1-59-12-34-56", 4_000_000),
            iface(
                "Ethernet 3 (VirtualBox Host-Only)",
                "0a:00:27:00:00:04",
                8_000_000,
            ),
        ];
        assert_eq!(wired_mac(&ifaces).as_deref(), Some("A8:A1:59:12:34:56"));
    }

    #[test]
    fn no_wired_adapter_means_no_mac() {
        assert_eq!(wired_mac(&[]), None);
        assert_eq!(
            wired_mac(&[iface("Wi-Fi", "aa:bb:cc:00:00:01", 1)]),
            None,
            "přes Wi-Fi WoL nehlásíme"
        );
        for bad in [
            "00:00:00:00:00:00",
            "ff:ff:ff:ff:ff:ff",
            "01:00:5e:00:00:01",
            "a8:a1:59",
            "zz:a1:59:12:34:56",
            "a8:a1:59:12:34:5",
        ] {
            assert_eq!(wired_mac(&[iface("Ethernet", bad, 1)]), None, "{bad}");
        }
    }

    #[test]
    fn status_serializes_wol_mac() {
        let s = Status {
            wol_mac: Some("A8:A1:59:12:34:56".into()),
            ..Default::default()
        };
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["wol_mac"], "A8:A1:59:12:34:56");
    }
}

//! Jádro agenta Jarvise pro PC (MRK-156): protokol `/device/agent/*`, konfigurace, zpracování příkazů a smyčka.
//! Bez závislosti na Windows ani Tauri – testuje se `cargo test -p agent-core` i na Linuxu.

pub mod agent;
pub mod chat;
pub mod client;
pub mod coach;
pub mod config;
pub mod desk;
pub mod events;
pub mod focus;
pub mod greeting;
pub mod history;
pub mod hitmask;
pub mod life;
pub mod look;
pub mod mascot;
pub mod minitimer;
pub mod perf;
pub mod personality;
pub mod profiles;
pub mod protocol;
pub mod replays;
pub mod roam;
pub mod shortcuts;
pub mod update;
pub mod vision;
pub mod wardrobe;

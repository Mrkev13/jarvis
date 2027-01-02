//! MRK-188 (část 1): volný pohyb draka po ploše jednoho monitoru – krátké výlety z bidýlka (chůze po „zemi“ nebo
//! přelet se vzletem a přistáním) a návrat. Čistá logika bez Tauri a bez Windows API: aplikace dodá pracovní
//! plochu monitoru, velikost okna, bidýlko a čas, tady se spočítá, kde má okno postavičky v daném okamžiku být.
//!
//! Pravidla (z issue):
//! - ruční příkazy (zpět na bidýlko, skrytí, ukotvení) mají přednost před osobností i rozběhnutým výletem;
//! - ruční přesun myší má přednost – jakmile okno není tam, kam ho výlet poslal, výlet končí a nové místo je
//!   bidýlko (stejně jako dřív po přetažení);
//! - samostatnost a hravost mění jen četnost a druh výletů; pod `MIN_AUTONOMY` drak sám nikam nechodí;
//! - nic se nečte z obsahu obrazovky ani oken, jen geometrie pracovní plochy.

use serde::Serialize;

use crate::desk::{self, Monitor};
use crate::personality::Personality;

/// Pod touhle samostatností se drak sám nehýbe (jen ruční přesun).
pub const MIN_AUTONOMY: u8 = 15;
/// Okno je „tam, kam ho výlet poslal“ s touhle tolerancí (zaokrouhlení DPI); větší odchylka = přesunul ho uživatel.
pub const GRAB_TOLERANCE: i32 = 3;
/// Bidýlko je „na zemi“ (u spodního okraje pracovní plochy), když je k němu blíž než tohle (× měřítko DPI).
const GROUND_SNAP: f64 = 48.0;
/// Rychlost chůze a letu v px/s při měřítku 1. Chůze musí sedět s délkou kroku klipu Move_Walk
/// (`WALK.speed` v scripts/dragon/animations.mjs × měřítko kamery), jinak tlapy po ploše kloužou – hlídá test draka.
const WALK_SPEED: f64 = 42.0;
const FLY_SPEED: f64 = 320.0;
/// Vzlet a přistání (s): okno stojí, model se odrazí / dosedne.
pub const TAKEOFF: f64 = 0.7;
pub const LANDING: f64 = 0.7;
/// Když výlet nejde začít (drak spí, mluví, uživatel není u PC…), zkusí se znovu za tolik sekund.
const RETRY_BLOCKED: f64 = 90.0;
/// MRK-195: okno, na které si drak sedá, musí být aspoň tolikrát širší než okno postavičky a aspoň tak vysoké (px × DPI).
const SEAT_MIN_WIDTH: f64 = 1.3;
const SEAT_MIN_HEIGHT: f64 = 120.0;
/// Pod hranou okna musí být vidět ještě pruh této výšky (px × DPI) – drak nesedí na hraně zakryté jiným oknem.
const SEAT_EDGE: f64 = 8.0;
/// Okno se „nepohnulo“, když se jeho horní hrana a šířka liší nejvýš o tolik px (zaokrouhlení DWM).
const SEAT_TOLERANCE: i32 = 2;
/// MRK-201: horní pruh okna (px × DPI) s ovládáním – titulek, tlačítka, záložky, adresní řádek. Drak ho nezakryje.
const CONTROL_BAND: f64 = 56.0;
/// MRK-201: let delší než tohle (s, bez vzletu a přistání) má uprostřed plachtění; kratší jen mává.
const GLIDE_MIN: f64 = 1.4;
/// MRK-201: rozjezd a brzdění letu (podíl délky letu); mezi nimi stálá rychlost.
const FLY_ACCEL: f64 = 0.22;
const FLY_BRAKE: f64 = 0.3;
/// MRK-201: po návratu z výletu aspoň tolik s klidu, než ho zvědavost nebo událost zase zvedne.
const SETTLE: f64 = 45.0;
/// Zvědavost: nové okno v popředí musí zůstat aspoň tolik s (uživatel se k němu opravdu přepnul).
const CURIOUS_SETTLE: f64 = 4.0;
/// Zvědavost nejvýš jednou za tolik s.
const CURIOUS_COOLDOWN: f64 = 180.0;
/// Událost z Hubu starší než tohle (s od chvíle, kdy ji agent viděl) už drakovi nestojí za přelet.
const EVENT_WINDOW: f64 = 180.0;
/// Únava: od této únavy (0–100) nebo v noci si drak místo výletu z nudy hledá klidné místo na spánek.
const TIRED_FATIGUE: u8 = 70;
/// Hledání místa na spánek nejvýš jednou za tolik s.
const TIRED_COOLDOWN: f64 = 30.0 * 60.0;
/// Událost: blíž k uživateli = do střední části spodního okraje; když už je blíž než tohle (px × DPI), neletí.
const EVENT_NEAR: f64 = 260.0;
/// MRK-197: jak dlouho (s) musí drak zakrývat okno, se kterým uživatel pracuje, než uhne
const DODGE_DELAY: f64 = 6.0;
/// MRK-197: nejdřív za kolik s smí uhnout znovu
const DODGE_COOLDOWN: f64 = 120.0;
/// MRK-197: od jaké části své plochy (0–1) drak okno „zakrývá“ (roh okna pod křídlem nevadí)
const DODGE_OVERLAP: f64 = 0.15;
/// MRK-197: do jaké vzdálenosti (px při 100 %) uhne pěšky, dál přeletí
const DODGE_WALK: f64 = 420.0;
/// MRK-196: posezení na sousedním monitoru (s)
const CROSS_REST: (f64, f64) = (20.0, 60.0);
/// MRK-196: jak dlouho musí okno stát na místě mimo připojené plochy, než ho drak zachrání (s). Ruční přetažení
/// mezi monitory nebo přes okraj plochy se hýbe, odpojený monitor ne.
pub const RESCUE_SETTLE: f64 = 1.5;

/// Co model právě dělá (posílá se postavičce, ta podle toho přehraje klip).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Rest,
    Walk,
    TakeOff,
    Fly,
    /// MRK-201: uprostřed delšího letu plachtí (křídla roztažená, mávne jen občas)
    Glide,
    Land,
}

/// MRK-201: proč drak letí. Rozhoduje o tom jen `Roamer::decide` (jeden řadič chování) a podle důvodu se vybírá
/// místo; postavička důvod dostane spolu s fází (výraz, natočení).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// nuda po delším klidu – krátký výlet po zemi nebo na okno
    Boredom,
    /// zvědavost – uživatel se přepnul do jiného okna, drak se jde podívat (sedne si na jeho hranu)
    Curiosity,
    /// únava / noc – hledá klidné místo na spánek
    Tired,
    /// událost z Hubu – přiletí blíž k uživateli
    Event,
    /// návrat domů na bidýlko
    Home,
    /// MRK-197: uhýbá z okna, se kterým uživatel pracuje (nové místo se stane bidýlkem)
    Dodge,
}

mod motion;
mod roamer;
mod spots;

pub use motion::*;
pub use roamer::*;
pub use spots::*;

#[cfg(test)]
mod tests;

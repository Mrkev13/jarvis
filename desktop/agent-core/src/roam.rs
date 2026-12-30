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

/// Pravoúhelník ve fyzických pixelech obrazovky.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// Kde se drak smí hýbat: pracovní plocha monitoru (bez hlavního panelu), velikost okna postavičky a měřítko DPI.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Geometry {
    pub area: Rect,
    pub size: (i32, i32),
    pub scale: f64,
}

impl Geometry {
    /// Nejmenší a největší x / y levého horního rohu okna, aby celé zůstalo na pracovní ploše.
    pub(crate) fn bounds(&self) -> (i32, i32, i32, i32) {
        let a = self.area;
        let max_x = (a.x + a.w - self.size.0).max(a.x);
        let max_y = (a.y + a.h - self.size.1).max(a.y);
        (a.x, max_x, a.y, max_y)
    }

    /// Bezpečná pozice: bod posunutý dovnitř pracovní plochy.
    pub fn clamp(&self, (x, y): (i32, i32)) -> (i32, i32) {
        let (x0, x1, y0, y1) = self.bounds();
        (x.clamp(x0, x1), y.clamp(y0, y1))
    }

    /// MRK-205: velikost draka vůči základnímu oknu 170 px (DPI × velikost z nastavení) – rychlost chůze se jí
    /// přizpůsobí, aby tlapy po ploše neklouzaly.
    pub(crate) fn body(&self) -> f64 {
        if self.size.0 > 0 {
            f64::from(self.size.0) / 170.0
        } else {
            self.scale
        }
    }

    /// Výchozí bidýlko: vpravo dole nad hlavním panelem.
    pub fn default_perch(&self) -> (i32, i32) {
        let (_, x1, _, y1) = self.bounds();
        (x1 - (24.0 * self.scale) as i32, y1)
    }

    /// Leží pozice na zemi (spodní okraj pracovní plochy = horní hrana hlavního panelu)?
    fn on_ground(&self, (_, y): (i32, i32)) -> bool {
        let (_, _, _, y1) = self.bounds();
        f64::from(y1 - y).abs() <= GROUND_SNAP * self.scale
    }
}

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

/// MRK-201: co drak ví o svém okolí a stavu (jen geometrie a stav agenta, žádný obsah oken).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Drives {
    /// únava 0–100 (MRK-180)
    pub fatigue: u8,
    /// noc podle místní hodiny PC
    pub night: bool,
    /// okno v popředí (HWND); `None` = teď neznámé (aplikace se během výletu neptá)
    pub foreground: Option<u64>,
    /// událost z Hubu, kterou drak ukazuje nebo ukázal (identita = čas objevení, unix s)
    pub event: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegKind {
    Walk,
    Fly,
    Rest,
}

/// Úsek výletu (časy v sekundách od začátku výletu).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Leg {
    pub kind: LegKind,
    pub from: (i32, i32),
    pub to: (i32, i32),
    pub start: f64,
    pub duration: f64,
    /// výška oblouku letu v px
    pub arc: f64,
}

/// Snímek: kam posunout okno, co hraje model a kam se dívá (-1 vlevo, 1 vpravo, 0 k divákovi).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Frame {
    pub pos: (i32, i32),
    pub phase: Phase,
    pub dir: i8,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Trip {
    pub legs: Vec<Leg>,
}

fn lerp(a: i32, b: i32, k: f64) -> f64 {
    f64::from(a) + f64::from(b - a) * k
}

/// MRK-201: ujetá část dráhy letu v čase `p` (0–1): rovnoměrně zrychlí, letí stálou rychlostí a rovnoměrně
/// zabrzdí před přistáním (lichoběžníkový průběh rychlosti, rychlost je spojitá).
fn fly_progress(p: f64) -> f64 {
    let p = p.clamp(0.0, 1.0);
    let (a, b) = (FLY_ACCEL, FLY_BRAKE);
    let v = 1.0 / (1.0 - a / 2.0 - b / 2.0); // stálá rychlost
    if p < a {
        v * p * p / (2.0 * a)
    } else if p <= 1.0 - b {
        v * (a / 2.0 + (p - a))
    } else {
        let q = 1.0 - p;
        1.0 - v * q * q / (2.0 * b)
    }
}

/// MRK-201: bod kubické Bézierovy křivky letu: obě řídicí body jsou o `lift` nad startem / cílem a čtvrtinu cesty
/// od nich – dráha stoupá, nese se a klesá k místu přistání; vrchol leží `0.75 × lift` nad nižším koncem.
fn bezier(from: (i32, i32), to: (i32, i32), lift: f64, s: f64) -> (f64, f64) {
    let (x0, y0) = (f64::from(from.0), f64::from(from.1));
    let (x3, y3) = (f64::from(to.0), f64::from(to.1));
    let dx = x3 - x0;
    let (x1, y1) = (x0 + dx * 0.25, y0 - lift);
    let (x2, y2) = (x3 - dx * 0.25, y3 - lift);
    let u = 1.0 - s;
    let (a, b, c, d) = (u * u * u, 3.0 * u * u * s, 3.0 * u * s * s, s * s * s);
    (
        a * x0 + b * x1 + c * x2 + d * x3,
        a * y0 + b * y1 + c * y2 + d * y3,
    )
}

fn dir_of(from: (i32, i32), to: (i32, i32)) -> i8 {
    match to.0.cmp(&from.0) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Greater => 1,
        std::cmp::Ordering::Equal => 0,
    }
}

impl Leg {
    fn sample(&self, t: f64) -> Frame {
        let local = (t - self.start).clamp(0.0, self.duration);
        let dir = dir_of(self.from, self.to);
        match self.kind {
            LegKind::Rest => Frame {
                pos: self.from,
                phase: Phase::Rest,
                dir: 0,
            },
            LegKind::Walk => {
                // rozejde se a zastaví plynule, jinak rovnoměrně
                let k = if self.duration <= 0.0 {
                    1.0
                } else {
                    let p = local / self.duration;
                    let ramp = 0.12;
                    if p < ramp {
                        p * p / (2.0 * ramp * (1.0 - ramp))
                    } else if p > 1.0 - ramp {
                        1.0 - (1.0 - p) * (1.0 - p) / (2.0 * ramp * (1.0 - ramp))
                    } else {
                        (p - ramp / 2.0) / (1.0 - ramp)
                    }
                };
                Frame {
                    pos: (
                        lerp(self.from.0, self.to.0, k).round() as i32,
                        lerp(self.from.1, self.to.1, k).round() as i32,
                    ),
                    phase: Phase::Walk,
                    dir,
                }
            }
            LegKind::Fly => {
                let flight = (self.duration - TAKEOFF - LANDING).max(0.0);
                if local < TAKEOFF {
                    return Frame {
                        pos: self.from,
                        phase: Phase::TakeOff,
                        dir,
                    };
                }
                if local >= TAKEOFF + flight {
                    let phase = if local >= self.duration {
                        Phase::Rest
                    } else {
                        Phase::Land
                    };
                    return Frame {
                        pos: self.to,
                        phase,
                        dir,
                    };
                }
                let p = if flight > 0.0 {
                    (local - TAKEOFF) / flight
                } else {
                    1.0
                };
                // MRK-201: rozjezd (mává), plachtění, brzdění před přistáním (mává proti směru)
                let (x, y) = bezier(self.from, self.to, self.arc / 0.75, fly_progress(p));
                let glide = flight >= GLIDE_MIN && p > FLY_ACCEL && p < 1.0 - FLY_BRAKE;
                Frame {
                    pos: (x.round() as i32, y.round() as i32),
                    phase: if glide { Phase::Glide } else { Phase::Fly },
                    dir,
                }
            }
        }
    }
}

impl Trip {
    pub fn duration(&self) -> f64 {
        self.legs
            .last()
            .map(|l| l.start + l.duration)
            .unwrap_or(0.0)
    }

    /// Snímek v čase `t` od začátku výletu (po konci = poslední místo v klidu).
    pub fn sample(&self, t: f64) -> Frame {
        let Some(last) = self.legs.last() else {
            return Frame {
                pos: (0, 0),
                phase: Phase::Rest,
                dir: 0,
            };
        };
        if t >= self.duration() {
            return Frame {
                pos: last.to,
                phase: Phase::Rest,
                dir: 0,
            };
        }
        let leg = self
            .legs
            .iter()
            .find(|l| t < l.start + l.duration)
            .unwrap_or(last);
        leg.sample(t)
    }

    /// Každý bod výletu leží na pracovní ploše (i vrchol oblouku letu).
    pub fn inside(&self, g: &Geometry) -> bool {
        let (x0, x1, y0, y1) = g.bounds();
        let steps = (self.duration() * 30.0).ceil().max(1.0) as usize;
        (0..=steps).all(|i| {
            let (x, y) = self.sample(self.duration() * i as f64 / steps as f64).pos;
            x >= x0 && x <= x1 && y >= y0 && y <= y1
        })
    }
}

/// Malý deterministický generátor (xorshift) – testy dosadí pevné semínko.
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    /// 0..1
    pub fn unit(&mut self) -> f64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        (x >> 11) as f64 / (1u64 << 53) as f64
    }
    fn range(&mut self, a: f64, b: f64) -> f64 {
        a + (b - a) * self.unit()
    }
}

/// Pauza do dalšího výletu (s) podle osobnosti; `None` = drak se sám nehýbe (nízká samostatnost).
/// Výchozí profil (samostatnost 85, hravost 65) ≈ jednou za 8–12 min, maximum ≈ za 4–6 min, minimum za 20+ min.
pub fn trip_gap(p: &Personality, rng: &mut Rng) -> Option<f64> {
    let p = p.clamped();
    if p.autonomy < MIN_AUTONOMY {
        return None;
    }
    let a = f64::from(p.autonomy - MIN_AUTONOMY) / f64::from(100 - MIN_AUTONOMY);
    let base = 30.0 * 60.0 * (1.0 - a) + 7.0 * 60.0 * a; // 30 min → 7 min
    let play = 1.25 - 0.5 * f64::from(p.playfulness) / 100.0; // hravější = častěji
    Some(base * play * rng.range(0.7, 1.3))
}

/// Pravděpodobnost, že drak úsek přeletí místo chůze (hravost).
pub fn fly_chance(p: &Personality) -> f64 {
    0.15 + 0.5 * f64::from(p.clamped().playfulness) / 100.0
}

/// Úsek z `from` do `to`: chůze jen po zemi, jinak let.
fn leg(kind: LegKind, from: (i32, i32), to: (i32, i32), start: f64, g: &Geometry) -> Leg {
    let dist = f64::from((to.0 - from.0).abs()).hypot(f64::from((to.1 - from.1).abs()));
    match kind {
        LegKind::Walk => Leg {
            kind,
            from,
            to,
            start,
            duration: dist / (WALK_SPEED * g.body()),
            arc: 0.0,
        },
        LegKind::Fly => {
            let (_, _, y0, _) = g.bounds();
            let headroom = f64::from(from.1.min(to.1) - y0).max(0.0);
            let arc = (90.0 * g.scale + dist * 0.15).min(headroom);
            Leg {
                kind,
                from,
                to,
                start,
                duration: TAKEOFF + (dist / (FLY_SPEED * g.scale)).max(0.8) + LANDING,
                arc,
            }
        }
        LegKind::Rest => Leg {
            kind,
            from,
            to: from,
            start,
            duration: 0.0,
            arc: 0.0,
        },
    }
}

/// MRK-195: okno jiné aplikace (geometrie z Windows API, pořadí odshora podle z-order, bez obsahu).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinInfo {
    /// identifikátor okna (HWND) – jen pro pozdější dotaz na jeho polohu
    pub id: u64,
    pub rect: Rect,
    /// smí si na něj sednout (běžné okno aplikace s titulkem); ostatní jen zakrývají hrany oken pod sebou
    pub seatable: bool,
}

/// Místo na horní hraně okna: to okno a pozice okna postavičky (spodní hrana = hrana okna).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seat {
    pub window: WinInfo,
    pub pos: (i32, i32),
}

fn intersects(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// Kam si jde sednout: horní hrany oken, nad kterými je na pracovní ploše místo pro postavičku a které nezakrývá
/// žádné okno výš v pořadí (`windows` jsou seřazená odshora). Maximalizovaná a celoobrazovková okna nemají nad
/// sebou místo, takže vypadnou sama. Pro každé okno několik míst podél hrany.
pub fn window_seats(windows: &[WinInfo], g: &Geometry) -> Vec<Seat> {
    let (w, h) = g.size;
    let min_w = (f64::from(w) * SEAT_MIN_WIDTH).round() as i32;
    let min_h = (SEAT_MIN_HEIGHT * g.scale).round() as i32;
    let edge = (SEAT_EDGE * g.scale).round() as i32;
    let margin = (16.0 * g.scale).round() as i32;
    let mut seats = Vec::new();
    for (i, win) in windows.iter().enumerate() {
        let r = win.rect;
        if !win.seatable || r.w < min_w || r.h < min_h {
            continue;
        }
        let y = r.y - h;
        let (x0, x1) = (r.x + margin, r.x + r.w - w - margin);
        if x1 < x0 {
            continue;
        }
        for k in 0..5 {
            let x = x0 + (x1 - x0) * k / 4;
            let pos = (x, y);
            if g.clamp(pos) != pos {
                continue; // nad oknem není místo (maximalizované, u horního okraje) nebo je mimo plochu
            }
            let body = Rect {
                x,
                y,
                w,
                h: h + edge,
            };
            if windows[..i].iter().any(|o| intersects(o.rect, body)) {
                continue;
            }
            // MRK-201: ani na hraně okna nesmí zakrýt ovládání okna pod sebou (titulek, tlačítka, záložky)
            if covers_controls((x, y), g, windows) {
                continue;
            }
            seats.push(Seat { window: *win, pos });
        }
    }
    seats
}

/// MRK-201: postavička na `pos` by zakryla horní pruh s ovládáním některého okna (titulek, tlačítka zavřít /
/// minimalizovat, záložky, adresní řádek). Seznam oken je prázdný, když je aplikace nezjišťuje – pak nic neví.
pub fn covers_controls(pos: (i32, i32), g: &Geometry, windows: &[WinInfo]) -> bool {
    let body = Rect {
        x: pos.0,
        y: pos.1,
        w: g.size.0,
        h: g.size.1,
    };
    let band = (CONTROL_BAND * g.scale).round() as i32;
    windows.iter().any(|w| {
        intersects(
            body,
            Rect {
                h: band.min(w.rect.h),
                ..w.rect
            },
        )
    })
}

/// MRK-201: místo na zemi (spodní okraj plochy) co nejblíž `x`, které nezakrývá ovládání oken; zkouší posuny
/// doleva i doprava po krocích. `None`, když takové místo není.
fn ground_spot(x: i32, g: &Geometry, windows: &[WinInfo]) -> Option<(i32, i32)> {
    let (x0, x1, _, y1) = g.bounds();
    let step = (40.0 * g.scale).round().max(1.0) as i32;
    (0..=(x1 - x0) / step + 1).find_map(|k| {
        [x - k * step, x + k * step]
            .into_iter()
            .filter(|cx| (x0..=x1).contains(cx))
            .map(|cx| (cx, y1))
            .find(|p| !covers_controls(*p, g, windows))
    })
}

fn overlap(a: Rect, b: Rect) -> i64 {
    let w = (a.x + a.w).min(b.x + b.w) - a.x.max(b.x);
    let h = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    if w <= 0 || h <= 0 {
        0
    } else {
        i64::from(w) * i64::from(h)
    }
}

fn body_at(pos: (i32, i32), g: &Geometry) -> Rect {
    Rect {
        x: pos.0,
        y: pos.1,
        w: g.size.0,
        h: g.size.1,
    }
}

/// MRK-197: zakrývá drak na `pos` podstatnou část okna `win`?
pub fn blocks(pos: (i32, i32), g: &Geometry, win: Rect) -> bool {
    let body = body_at(pos, g);
    overlap(body, win) as f64 >= DODGE_OVERLAP * f64::from(body.w) * f64::from(body.h)
}

/// MRK-197: nejbližší místo na zemi, kde drak okno `win` vůbec nezakrývá ani nesedí na ovládání jiných oken.
/// `None`, když takové místo na ploše není (okno přes celou plochu) – pak drak zůstane, kde je.
pub fn dodge_spot(
    pos: (i32, i32),
    g: &Geometry,
    win: Rect,
    windows: &[WinInfo],
) -> Option<(i32, i32)> {
    let (x0, x1, _, y1) = g.bounds();
    let step = (20.0 * g.scale).round().max(1.0) as i32;
    (1..=(x1 - x0) / step + 1).find_map(|k| {
        [pos.0 - k * step, pos.0 + k * step]
            .into_iter()
            .filter(|cx| (x0..=x1).contains(cx))
            .map(|cx| (cx, y1))
            .find(|p| overlap(body_at(*p, g), win) == 0 && !covers_controls(*p, g, windows))
    })
}

/// Pravděpodobnost, že si drak na výlet vybere okno (zvědavost), když nějaké vhodné je.
pub fn window_chance(p: &Personality) -> f64 {
    0.2 + 0.4 * f64::from(p.clamped().curiosity) / 100.0
}

/// Výlet na okno: přelet na hranu okna, delší posezení, přelet zpět.
pub fn plan_window_trip(perch: (i32, i32), seat: &Seat, g: &Geometry, rng: &mut Rng) -> Trip {
    let out = leg(LegKind::Fly, perch, seat.pos, 0.0, g);
    let rest = Leg {
        duration: rng.range(20.0, 60.0),
        ..leg(LegKind::Rest, seat.pos, seat.pos, out.duration, g)
    };
    let back = leg(LegKind::Fly, seat.pos, perch, rest.start + rest.duration, g);
    Trip {
        legs: vec![out, rest, back],
    }
}

/// Okno je pořád tam, kde si na něj drak sedl (hrana a šířka v toleranci)?
fn same_seat(a: Rect, b: Rect) -> bool {
    (a.x - b.x).abs() <= SEAT_TOLERANCE
        && (a.y - b.y).abs() <= SEAT_TOLERANCE
        && (a.w - b.w).abs() <= SEAT_TOLERANCE
}

/// MRK-201: výlet na dané místo, posezení `rest` s a návrat. Pěšky jen když `fly` není a obě místa leží na zemi.
pub fn plan_visit(
    perch: (i32, i32),
    spot: (i32, i32),
    rest: f64,
    fly: bool,
    g: &Geometry,
) -> Option<Trip> {
    if spot == perch {
        return None;
    }
    let kind = if fly || !g.on_ground(perch) || !g.on_ground(spot) {
        LegKind::Fly
    } else {
        LegKind::Walk
    };
    let out = leg(kind, perch, spot, 0.0, g);
    let rest = Leg {
        duration: rest,
        ..leg(LegKind::Rest, spot, spot, out.duration, g)
    };
    let back = leg(kind, spot, perch, rest.start + rest.duration, g);
    Some(Trip {
        legs: vec![out, rest, back],
    })
}

/// MRK-201: únava – klidné místo na spánek: roh na zemi u bližšího okraje plochy (mimo ovládání oken). Když už
/// drak u okraje sedí, nikam nejde (`None`) – usne tam, kde je.
pub fn tired_spot(perch: (i32, i32), g: &Geometry, windows: &[WinInfo]) -> Option<(i32, i32)> {
    let (x0, x1, _, _) = g.bounds();
    let edge = if perch.0 - x0 <= x1 - perch.0 { x0 } else { x1 };
    if f64::from((perch.0 - edge).abs()) < 200.0 * g.scale && g.on_ground(perch) {
        return None;
    }
    ground_spot(edge, g, windows)
}

/// MRK-201: událost z Hubu – blíž k uživateli: střed spodního okraje plochy (tam, kam se při práci dívá a kam
/// sahá myší nejčastěji), mimo ovládání oken. `None`, když už je blízko.
pub fn event_spot(perch: (i32, i32), g: &Geometry, windows: &[WinInfo]) -> Option<(i32, i32)> {
    let a = g.area;
    let spot = ground_spot(a.x + (a.w - g.size.0) / 2, g, windows)?;
    let dist = f64::from(spot.0 - perch.0).hypot(f64::from(spot.1 - perch.1));
    (dist >= EVENT_NEAR * g.scale).then_some(spot)
}

/// Výlet z bidýlka a zpět: tam (chůze nebo let), chvíli posedí, zpátky. `None`, když na ploše není kam jít.
pub fn plan_trip(perch: (i32, i32), g: &Geometry, p: &Personality, rng: &mut Rng) -> Option<Trip> {
    let perch = g.clamp(perch);
    let (x0, x1, _, _) = g.bounds();
    let scale = g.scale;
    let dist = rng.range(140.0, 420.0) * scale;
    let room_left = f64::from(perch.0 - x0);
    let room_right = f64::from(x1 - perch.0);
    let go_left = if room_left < 60.0 * scale {
        false
    } else if room_right < 60.0 * scale {
        true
    } else {
        rng.unit() < room_left / (room_left + room_right)
    };
    let dx = if go_left {
        -dist.min(room_left)
    } else {
        dist.min(room_right)
    };
    if dx.abs() < 60.0 * scale {
        return None;
    }
    let spot = g.clamp((perch.0 + dx.round() as i32, perch.1));
    let ground = g.on_ground(perch);
    let chance = fly_chance(p);
    let mut kind = || {
        if !ground || rng.unit() < chance {
            LegKind::Fly
        } else {
            LegKind::Walk
        }
    };
    let (k_out, k_back) = (kind(), kind());
    let out = leg(k_out, perch, spot, 0.0, g);
    let rest = Leg {
        duration: rng.range(8.0, 25.0),
        ..leg(LegKind::Rest, spot, spot, out.duration, g)
    };
    let back = leg(k_back, spot, perch, rest.start + rest.duration, g);
    Some(Trip {
        legs: vec![out, rest, back],
    })
}

/// MRK-196: pravděpodobnost, že se drak z nudy vydá na sousední monitor (zvědavost osobnosti).
pub fn cross_chance(p: &Personality) -> f64 {
    0.1 + 0.3 * f64::from(p.clamped().curiosity) / 100.0
}

/// MRK-196: let mezi dvěma monitory – oblouk se vejde pod horní okraj obou ploch, rychlost podle hustšího DPI.
fn cross_leg(from: (i32, i32), to: (i32, i32), start: f64, a: &Geometry, b: &Geometry) -> Leg {
    let fast = if a.scale >= b.scale { a } else { b };
    let mut l = leg(LegKind::Fly, from, to, start, fast);
    let top = a.area.y.max(b.area.y);
    let headroom = f64::from(from.1.min(to.1) - top).max(0.0);
    let dist = f64::from((to.0 - from.0).abs()).hypot(f64::from((to.1 - from.1).abs()));
    l.arc = (90.0 * fast.scale + dist * 0.15).min(headroom);
    l
}

/// MRK-196: každý bod výletu leží na pracovních plochách monitorů (i při přechodu přes hranici).
pub fn trip_on_desk(trip: &Trip, g: &Geometry, monitors: &[Monitor]) -> bool {
    let steps = (trip.duration() * 30.0).ceil().max(1.0) as usize;
    (0..=steps).all(|i| {
        let pos = trip.sample(trip.duration() * i as f64 / steps as f64).pos;
        desk::covered(pos, g, monitors)
    })
}

/// MRK-196: výlet na sousední monitor (vlevo, vpravo, nad / pod): přelet kus za hranici na „zem“ toho monitoru
/// (velikost okna podle jeho DPI, mimo ovládání oken), posezení a návrat. `None`, když žádný soused není nebo by
/// dráha vedla mimo plochy (mezera mezi monitory, roh, který chybí).
pub fn plan_cross(
    start: (i32, i32),
    g: &Geometry,
    monitors: &[Monitor],
    avoid: Option<Rect>,
    windows: &[WinInfo],
    rng: &mut Rng,
) -> Option<Trip> {
    let cur = desk::monitor_of(start, g, monitors)?;
    let near: Vec<(Monitor, i8)> = monitors
        .iter()
        .filter(|m| m.area != cur.area)
        .filter(|m| avoid.is_none_or(|r| !intersects(r, m.area)))
        .filter_map(|m| desk::side(&cur, m).map(|s| (*m, s)))
        .collect();
    if near.is_empty() {
        return None;
    }
    let i = ((rng.unit() * near.len() as f64) as usize).min(near.len() - 1);
    let (m, side) = near[i];
    let gt = desk::geometry_on(&m, g);
    let (x0, x1, _, _) = gt.bounds();
    let k = rng.range(0.15, 0.45);
    let reach = (f64::from(x1 - x0) * k).round() as i32;
    let x = match side {
        1 => x0 + reach,
        -1 => x1 - reach,
        _ => start.0.clamp(x0, x1),
    };
    let spot = ground_spot(x, &gt, windows)?;
    let out = cross_leg(start, spot, 0.0, g, &gt);
    let rest = Leg {
        duration: rng.range(CROSS_REST.0, CROSS_REST.1),
        ..leg(LegKind::Rest, spot, spot, out.duration, &gt)
    };
    let back = cross_leg(spot, start, rest.start + rest.duration, &gt, g);
    let trip = Trip {
        legs: vec![out, rest, back],
    };
    trip_on_desk(&trip, g, monitors).then_some(trip)
}

/// Vstup jednoho kroku pohybu.
#[derive(Debug, Clone)]
pub struct RoamInput {
    /// monotónní čas v s
    pub now: f64,
    /// skutečná pozice okna (kvůli rozpoznání ručního přesunu)
    pub pos: (i32, i32),
    /// bidýlko z nastavení (pozice po posledním přetažení), `None` = výchozí
    pub perch: Option<(i32, i32)>,
    pub geometry: Geometry,
    /// postavička je vidět (zapnutá, neběží hra / celá obrazovka)
    pub visible: bool,
    /// smí začít nový výlet: pohyb zapnutý, neukotveno, bez omezeného pohybu, klidný výraz, uživatel u PC
    pub may_start: bool,
    pub personality: Personality,
    /// MRK-195: okna, na která si drak může sednout (odshora podle z-order). Aplikace je zjišťuje jen tehdy, když
    /// o ně `Roamer::wants_windows` požádá (těsně před výletem) a sezení na oknech je zapnuté; jinak prázdné.
    pub windows: Vec<WinInfo>,
    /// MRK-195: aktuální poloha okna, na kterém drak sedí (`Roamer::seat_window`); `None` = zavřené, minimalizované
    /// nebo skryté.
    pub seat_rect: Option<Rect>,
    /// MRK-201: únava, noc, okno v popředí a událost z Hubu – podklad pro důvod výletu
    pub drives: Drives,
    /// MRK-196: všechny připojené monitory (pracovní plochy a DPI); prázdné = aplikace je nezná, drak zůstává
    /// na monitoru z `geometry`
    pub monitors: Vec<Monitor>,
    /// MRK-196: monitor, na kterém něco běží přes celou obrazovku – drak tam neletí (na ostatních žije dál)
    pub avoid: Option<Rect>,
    /// MRK-197: okno, se kterým uživatel právě pracuje. Aplikace ho dodá jen se zapnutým uhýbáním, když je
    /// uživatel aktivní a kurzor není na drakovi (přiblížení myši / pohlazení nikdy nevyvolá útěk).
    pub obstacle: Option<Rect>,
    /// MRK-197: smí si drak sednout na okno (volba „sedat na okna“)? Seznam oken (`windows`) chodí i bez ní –
    /// slouží i k tomu, aby drak při uhýbání a dalších cestách nezakryl ovládání jiného okna.
    pub seats: bool,
}

/// Výsledek kroku: posunout okno a/nebo změnit klip modelu.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RoamStep {
    /// nic se neděje (okno zůstává, kde je)
    Still,
    /// posunout okno / přehrát fázi
    Move(Frame),
    /// výlet skončil nebo byl zrušen; okno je na `pos` a model v klidu
    Stop { pos: (i32, i32), grabbed: bool },
}

/// Stav pohybu draka. Mezi výlety sedí na bidýlku a nic nepočítá (jen čeká na čas dalšího výletu).
#[derive(Debug, Clone)]
pub struct Roamer {
    trip: Option<(Trip, f64)>,
    /// kam okno poslal poslední snímek (rozpoznání ručního přesunu)
    last_set: Option<(i32, i32)>,
    next_trip_at: Option<f64>,
    rng: Rng,
    /// MRK-195: okno, na které výlet míří, a do kdy (s od začátku výletu) se hlídá, že je pořád na místě
    seat: Option<(Seat, f64)>,
    /// MRK-201: důvod rozběhnutého výletu (poslední úsek je vždy návrat domů)
    reason: Option<Reason>,
    /// kdy skončil poslední výlet (klid po návratu)
    last_end: Option<f64>,
    /// okno v popředí a od kdy tam je
    foreground: Option<(u64, f64)>,
    /// okno v popředí, na které už zvědavost reagovala (nebo které tam bylo od začátku)
    foreground_done: Option<u64>,
    last_curious: Option<f64>,
    last_tired: Option<f64>,
    /// poslední událost z Hubu, kterou drak zaznamenal, a kdy; `event_pending` = ještě na ni nereagoval
    event_seen: Option<u64>,
    event_pending: Option<f64>,
    /// MRK-196: měřítko DPI monitoru v minulém kroku – při přechodu na monitor s jiným DPI Windows okno samo
    /// přepočítá a posune, to není ruční přesun
    last_scale: Option<f64>,
    /// MRK-197: od kdy drak zakrývá okno, se kterým uživatel pracuje, a kdy naposledy uhnul
    blocking_since: Option<f64>,
    last_dodge: Option<f64>,
    /// MRK-196: poslední pozice okna, jak ji drak viděl, a od kdy se nehýbe (záchrana jen u stojícího okna)
    still_at: Option<((i32, i32), f64)>,
}

impl Roamer {
    pub fn new(seed: u64) -> Self {
        Self {
            trip: None,
            last_set: None,
            next_trip_at: None,
            rng: Rng::new(seed),
            seat: None,
            reason: None,
            last_end: None,
            foreground: None,
            foreground_done: None,
            last_curious: None,
            last_tired: None,
            event_seen: None,
            still_at: None,
            event_pending: None,
            last_scale: None,
            blocking_since: None,
            last_dodge: None,
        }
    }

    /// MRK-201: proč drak právě letí / jde (`None` = sedí na bidýlku). Poslední úsek výletu je návrat domů.
    pub fn reason(&self, now: f64) -> Option<Reason> {
        let (trip, started) = self.trip.as_ref()?;
        let back = trip.legs.last().map(|l| l.start).unwrap_or(0.0);
        if trip.legs.len() > 1 && now - started >= back {
            Some(Reason::Home)
        } else {
            self.reason
        }
    }

    /// MRK-201: zapamatuje si, co se kolem děje (okno v popředí, událost) – i během výletu a když nesmí vyrazit,
    /// aby na to mohl zareagovat, až bude moct.
    fn observe(&mut self, now: f64, d: &Drives) {
        if let Some(fg) = d.foreground {
            match self.foreground {
                Some((id, _)) if id == fg => {}
                None => {
                    // první okno po startu není „nové“
                    self.foreground = Some((fg, now));
                    self.foreground_done = Some(fg);
                }
                Some(_) => self.foreground = Some((fg, now)),
            }
        }
        if let Some(ev) = d.event {
            if self.event_seen != Some(ev) {
                self.event_seen = Some(ev);
                self.event_pending = Some(now);
            }
        }
        if self.event_pending.is_some_and(|at| now - at > EVENT_WINDOW) {
            self.event_pending = None;
        }
    }

    fn settled(&self, now: f64) -> bool {
        self.last_end.is_none_or(|end| now - end >= SETTLE)
    }

    fn curiosity_due(&self, now: f64) -> bool {
        matches!(self.foreground, Some((id, since))
            if Some(id) != self.foreground_done && now - since >= CURIOUS_SETTLE)
            && self
                .last_curious
                .is_none_or(|t| now - t >= CURIOUS_COOLDOWN)
            && self.settled(now)
    }

    fn event_due(&self, now: f64) -> bool {
        self.event_pending.is_some() && self.settled(now)
    }

    fn boredom_due(&self, now: f64) -> bool {
        self.next_trip_at.is_some_and(|at| now >= at)
    }

    /// MRK-201: jediné místo, kde se rozhoduje, jestli a proč vyrazit (osobnost, únava, okolí, poslední výlet).
    /// Volá se jen mezi výlety, když drak smí sám vyrazit. Pořadí: událost z Hubu, zvědavost, a když přišel čas
    /// výletu z nudy, při únavě / v noci místo něj hledání místa na spánek.
    fn decide(&mut self, inp: &RoamInput) -> Option<Reason> {
        let now = inp.now;
        if self.event_due(now) {
            self.event_pending = None;
            return Some(Reason::Event);
        }
        if self.curiosity_due(now) {
            self.foreground_done = self.foreground.map(|(id, _)| id);
            self.last_curious = Some(now);
            // zvědavost osobnosti rozhodne, jestli ho nové okno vůbec zajímá
            if self.rng.unit() < window_chance(&inp.personality) {
                return Some(Reason::Curiosity);
            }
        }
        if !self.boredom_due(now) {
            return None;
        }
        self.next_trip_at = None;
        let d = inp.drives;
        let tired = d.fatigue >= TIRED_FATIGUE || d.night;
        if tired && self.last_tired.is_none_or(|t| now - t >= TIRED_COOLDOWN) {
            self.last_tired = Some(now);
            return Some(Reason::Tired);
        }
        Some(Reason::Boredom)
    }

    /// MRK-197: uhnout? Drak zakrývá okno, se kterým uživatel pracuje, déle než `DODGE_DELAY` (a od posledního
    /// uhnutí uběhl cooldown) → přejde / přeletí na nejbližší volné místo a zůstane tam (nové bidýlko).
    fn dodge(&mut self, start: (i32, i32), inp: &RoamInput) -> Option<Trip> {
        let g = &inp.geometry;
        let Some(win) = inp.obstacle.filter(|w| blocks(start, g, *w)) else {
            self.blocking_since = None;
            return None;
        };
        let since = *self.blocking_since.get_or_insert(inp.now);
        if inp.now - since < DODGE_DELAY
            || self
                .last_dodge
                .is_some_and(|t| inp.now - t < DODGE_COOLDOWN)
        {
            return None;
        }
        self.blocking_since = None;
        self.last_dodge = Some(inp.now);
        let spot = dodge_spot(start, g, win, &inp.windows)?;
        let dist = f64::from(spot.0 - start.0).hypot(f64::from(spot.1 - start.1));
        let kind = if g.on_ground(start) && dist <= DODGE_WALK * g.scale {
            LegKind::Walk
        } else {
            LegKind::Fly
        };
        Some(Trip {
            legs: vec![leg(kind, start, spot, 0.0, g)],
        })
        .filter(|t| t.inside(g))
    }

    /// MRK-201: výlet podle důvodu – výběr místa a způsobu cesty.
    fn plan_for(&mut self, reason: Reason, start: (i32, i32), inp: &RoamInput) -> Option<Trip> {
        let g = &inp.geometry;
        let p = &inp.personality;
        let trip = match reason {
            Reason::Boredom => {
                // MRK-196: občas na sousední monitor (vlastní kontrola dráhy přes víc ploch)
                if inp.monitors.len() > 1 && self.rng.unit() < cross_chance(p) {
                    if let Some(t) = plan_cross(
                        start,
                        g,
                        &inp.monitors,
                        inp.avoid,
                        &inp.windows,
                        &mut self.rng,
                    ) {
                        return Some(t);
                    }
                }
                self.plan_window(start, inp, None).or_else(|| {
                    plan_trip(start, g, p, &mut self.rng)
                        .filter(|t| !covers_controls(t.legs[0].to, g, &inp.windows))
                })
            }
            Reason::Curiosity => {
                let fg = self.foreground.map(|(id, _)| id)?;
                self.plan_window(start, inp, Some(fg))
            }
            Reason::Tired => {
                let spot = tired_spot(start, g, &inp.windows)?;
                let rest = self.rng.range(120.0, 240.0);
                plan_visit(start, spot, rest, false, g)
            }
            Reason::Event => {
                let spot = event_spot(start, g, &inp.windows)?;
                let rest = self.rng.range(20.0, 40.0);
                plan_visit(start, spot, rest, true, g)
            }
            Reason::Home | Reason::Dodge => None,
        };
        trip.filter(|t| t.inside(g))
    }

    /// Běží výlet (okno je mimo bidýlko nebo se hýbe)? Mezitím se pozice okna neukládá jako bidýlko.
    pub fn busy(&self) -> bool {
        self.trip.is_some()
    }

    /// MRK-195: chce teď seznam oken? Jen když je čas vyrazit – aplikace okna neprochází průběžně.
    ///
    /// MRK-197: i když drak zakrývá okno, se kterým uživatel pracuje (`blocking_since`) – uhnutí přijde nejdřív po
    /// `DODGE_DELAY`, takže v kroku, kdy uhýbá, už seznam má a nezakryje ovládání jiného okna.
    pub fn wants_windows(&self, now: f64) -> bool {
        self.trip.is_none()
            && (self.blocking_since.is_some()
                || self.boredom_due(now)
                || self.curiosity_due(now)
                || self.event_due(now))
    }

    /// MRK-195: okno, jehož polohu má aplikace v každém kroku dodat (`RoamInput::seat_rect`).
    pub fn seat_window(&self) -> Option<u64> {
        self.seat.map(|(s, _)| s.window.id)
    }

    fn end_trip(&mut self) {
        self.trip = None;
        self.seat = None;
        self.next_trip_at = None;
        self.reason = None;
    }

    /// Okno, na které drak letí nebo na kterém sedí, se pohnulo / zmizelo: přeletí z místa, kde právě je, zpátky
    /// na bidýlko. Ve vzduchu bez nového vzletu.
    fn fly_home_from(&mut self, trip: &Trip, t: f64, now: f64, g: &Geometry) -> RoamStep {
        self.seat = None;
        self.reason = Some(Reason::Home);
        let frame = trip.sample(t);
        let home = trip.legs.last().map(|l| l.to).unwrap_or(frame.pos);
        if frame.pos == home {
            // ještě se neodlepil od bidýlka (vzlet) – nikam neletí
            self.end_trip();
            self.last_set = Some(home);
            return RoamStep::Stop {
                pos: home,
                grabbed: false,
            };
        }
        let back = Trip {
            legs: vec![leg(LegKind::Fly, frame.pos, home, 0.0, g)],
        };
        let started = if frame.phase == Phase::Fly {
            now - TAKEOFF
        } else {
            now
        };
        let f = back.sample(now - started);
        self.last_set = Some(f.pos);
        self.trip = Some((back, started));
        RoamStep::Move(f)
    }

    /// Výlet na okno: z nudy podle zvědavosti osobnosti na kterékoli vhodné okno, ze zvědavosti (`only`) vždy na
    /// okno v popředí, když na jeho hraně je místo.
    fn plan_window(
        &mut self,
        start: (i32, i32),
        inp: &RoamInput,
        only: Option<u64>,
    ) -> Option<Trip> {
        if !inp.seats
            || inp.windows.is_empty()
            || (only.is_none() && self.rng.unit() >= window_chance(&inp.personality))
        {
            return None;
        }
        let g = &inp.geometry;
        let mut seats = window_seats(&inp.windows, g);
        if let Some(id) = only {
            seats.retain(|s| s.window.id == id);
        }
        if seats.is_empty() {
            return None;
        }
        let i = ((self.rng.unit() * seats.len() as f64) as usize).min(seats.len() - 1);
        let seat = seats[i];
        let trip = plan_window_trip(start, &seat, g, &mut self.rng);
        if !trip.inside(g) {
            return None;
        }
        self.seat = Some((seat, trip.legs[2].start));
        Some(trip)
    }

    /// Ruční „zpět na bidýlko“ (menu, zkratka) i nouzové skrytí: okamžitě zruší výlet bez dohrání animace.
    /// Vrací bezpečnou pozici bidýlka na připojených monitorech (MRK-196: i když je drak zrovna na jiném monitoru
    /// nebo bidýlko zůstalo na odpojeném). Další výlet až po nové pauze.
    pub fn go_home(
        &mut self,
        perch: Option<(i32, i32)>,
        g: &Geometry,
        monitors: &[Monitor],
    ) -> (i32, i32) {
        self.end_trip();
        let home = desk::safe_home(perch, g, monitors);
        self.last_set = Some(home);
        home
    }

    /// Jeden krok (aplikace volá ~30× za s během výletu, jinak jednou za s).
    pub fn step(&mut self, inp: &RoamInput) -> RoamStep {
        let g = &inp.geometry;
        self.observe(inp.now, &inp.drives);
        // MRK-196: změna DPI (přechod na jiný monitor) – Windows okno přepočítá a posune samo
        let dpi_jump = self.last_scale.is_some_and(|s| (s - g.scale).abs() > 1e-6);
        self.last_scale = Some(g.scale);
        if let Some((trip, started)) = self.trip.clone() {
            // ruční přesun má přednost: okno není tam, kam ho výlet naposledy poslal
            if let Some(set) = self.last_set.filter(|_| !dpi_jump) {
                let moved = (inp.pos.0 - set.0).abs() > GRAB_TOLERANCE
                    || (inp.pos.1 - set.1).abs() > GRAB_TOLERANCE;
                if moved {
                    self.end_trip();
                    self.last_set = None;
                    return RoamStep::Stop {
                        pos: inp.pos,
                        grabbed: true,
                    };
                }
            }
            if !inp.visible {
                // hra / celá obrazovka / skrytí: výlet končí hned, okno zpátky na bidýlko
                let home = self.go_home(inp.perch, g, &inp.monitors);
                return RoamStep::Stop {
                    pos: home,
                    grabbed: false,
                };
            }
            let t = inp.now - started;
            // MRK-196: monitor, na který výlet míří nebo kam se vrací, se odpojil nebo na něm začala celá obrazovka
            // → hned na bezpečné místo
            let lost = trip
                .legs
                .iter()
                .filter(|l| l.start + l.duration > t)
                .any(|l| {
                    !desk::on_desk(l.to, g, &inp.monitors)
                        || inp.avoid.is_some_and(|r| {
                            let body = Rect {
                                x: l.to.0,
                                y: l.to.1,
                                w: g.size.0,
                                h: g.size.1,
                            };
                            desk::Fullscreen::On(r).hides(body)
                        })
                });
            if lost {
                let home = self.go_home(inp.perch, g, &inp.monitors);
                return RoamStep::Stop {
                    pos: home,
                    grabbed: false,
                };
            }
            if let Some((seat, until)) = self.seat {
                if t < until {
                    let there = inp
                        .seat_rect
                        .is_some_and(|r| same_seat(r, seat.window.rect));
                    if !there {
                        return self.fly_home_from(&trip, t, inp.now, g);
                    }
                } else {
                    self.seat = None; // cesta zpátky: okno už nehlídat
                }
            }
            if t >= trip.duration() {
                let end = trip.sample(trip.duration()).pos;
                self.end_trip();
                self.last_end = Some(inp.now);
                self.last_set = Some(end);
                return RoamStep::Stop {
                    pos: end,
                    grabbed: false,
                };
            }
            let frame = trip.sample(t);
            self.last_set = Some(frame.pos);
            return RoamStep::Move(frame);
        }

        // MRK-196: okno zůstalo na odpojeném monitoru (nebo ho změna rozlišení vystrčila mimo plochu) → zpět na
        // bezpečné místo, i když drak teď nesmí sám vyrazit. Okno přes dva připojené monitory je v pořádku
        // (`covered` = celé na sjednocení ploch) a záchrana čeká, až okno chvíli stojí: ruční přetažení přes
        // hranici nebo okraj se hýbe a drak se uživateli nevytrhne z ruky.
        let since = match self.still_at {
            Some((p, t)) if p == inp.pos => t,
            _ => {
                self.still_at = Some((inp.pos, inp.now));
                inp.now
            }
        };
        if inp.visible
            && !inp.monitors.is_empty()
            && !desk::covered(inp.pos, g, &inp.monitors)
            && inp.now - since >= RESCUE_SETTLE
        {
            let home = self.go_home(inp.perch, g, &inp.monitors);
            if home != inp.pos {
                return RoamStep::Stop {
                    pos: home,
                    grabbed: false,
                };
            }
        }
        // mezi výlety: naplánovat další, nebo počkat
        if !inp.visible || !inp.may_start {
            if let Some(at) = self.next_trip_at {
                if inp.now >= at {
                    self.next_trip_at = Some(inp.now + RETRY_BLOCKED);
                }
            }
            return RoamStep::Still;
        }
        // profil se může změnit i během čekání: pod limitem samostatnosti naplánovaný výlet zrušit
        if inp.personality.autonomy < MIN_AUTONOMY {
            self.next_trip_at = None;
            return RoamStep::Still;
        }
        if self.next_trip_at.is_none() {
            self.next_trip_at = trip_gap(&inp.personality, &mut self.rng).map(|g| inp.now + g);
        }
        // bidýlko na odpojeném monitoru neplatí (aplikace uloží nové po `Stop`)
        let perch = inp
            .perch
            .filter(|p| desk::on_desk(*p, g, &inp.monitors))
            .unwrap_or(inp.pos);
        // výlet začíná tam, kde drak opravdu sedí (bidýlko je jen uložená hodnota)
        let start = g.clamp(inp.pos);
        if start != g.clamp(perch) {
            // není na bidýlku (např. těsně po přetažení): co by ho teď zvedlo, propadne
            let _ = self.decide(inp);
            return RoamStep::Still;
        }
        // MRK-197: překáží-li, uhnout má přednost před výletem
        let planned = match self.dodge(start, inp) {
            Some(trip) => Some((Reason::Dodge, Some(trip))),
            None => self.decide(inp).map(|r| (r, None)),
        };
        let Some((reason, trip)) = planned else {
            return RoamStep::Still;
        };
        match trip.or_else(|| self.plan_for(reason, start, inp)) {
            Some(trip) => {
                let frame = trip.sample(0.0);
                self.last_set = Some(frame.pos);
                self.trip = Some((trip, inp.now));
                self.reason = Some(reason);
                RoamStep::Move(frame)
            }
            None => RoamStep::Still,
        }
    }

    /// Jen pro testy / ruční vyzkoušení: výlet hned teď.
    pub fn trip_now(&mut self) {
        self.next_trip_at = Some(f64::MIN);
    }
}

#[cfg(test)]
mod tests;

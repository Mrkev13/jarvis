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
    fn bounds(&self) -> (i32, i32, i32, i32) {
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
    Land,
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

fn smooth(x: f64) -> f64 {
    let c = x.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

fn lerp(a: i32, b: i32, k: f64) -> f64 {
    f64::from(a) + f64::from(b - a) * k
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
                let k = smooth(p);
                let lift = self.arc * 4.0 * p * (1.0 - p);
                Frame {
                    pos: (
                        lerp(self.from.0, self.to.0, k).round() as i32,
                        (lerp(self.from.1, self.to.1, k) - lift).round() as i32,
                    ),
                    phase: Phase::Fly,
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
            duration: dist / (WALK_SPEED * g.scale),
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
            seats.push(Seat { window: *win, pos });
        }
    }
    seats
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
}

impl Roamer {
    pub fn new(seed: u64) -> Self {
        Self {
            trip: None,
            last_set: None,
            next_trip_at: None,
            rng: Rng::new(seed),
            seat: None,
        }
    }

    /// Běží výlet (okno je mimo bidýlko nebo se hýbe)? Mezitím se pozice okna neukládá jako bidýlko.
    pub fn busy(&self) -> bool {
        self.trip.is_some()
    }

    /// MRK-195: chce teď seznam oken? Jen když je čas vyrazit – aplikace okna neprochází průběžně.
    pub fn wants_windows(&self, now: f64) -> bool {
        self.trip.is_none() && self.next_trip_at.is_some_and(|at| now >= at)
    }

    /// MRK-195: okno, jehož polohu má aplikace v každém kroku dodat (`RoamInput::seat_rect`).
    pub fn seat_window(&self) -> Option<u64> {
        self.seat.map(|(s, _)| s.window.id)
    }

    fn end_trip(&mut self) {
        self.trip = None;
        self.seat = None;
        self.next_trip_at = None;
    }

    /// Okno, na které drak letí nebo na kterém sedí, se pohnulo / zmizelo: přeletí z místa, kde právě je, zpátky
    /// na bidýlko. Ve vzduchu bez nového vzletu.
    fn fly_home_from(&mut self, trip: &Trip, t: f64, now: f64, g: &Geometry) -> RoamStep {
        self.seat = None;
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

    /// Výlet na okno (zvědavost), když nějaké vhodné je.
    fn plan_window(&mut self, start: (i32, i32), inp: &RoamInput) -> Option<Trip> {
        if inp.windows.is_empty() || self.rng.unit() >= window_chance(&inp.personality) {
            return None;
        }
        let g = &inp.geometry;
        let seats = window_seats(&inp.windows, g);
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
    /// Vrací bezpečnou pozici bidýlka na dané ploše. Další výlet až po nové pauze.
    pub fn go_home(&mut self, perch: Option<(i32, i32)>, g: &Geometry) -> (i32, i32) {
        self.end_trip();
        let home = g.clamp(perch.unwrap_or_else(|| g.default_perch()));
        self.last_set = Some(home);
        home
    }

    /// Jeden krok (aplikace volá ~30× za s během výletu, jinak jednou za s).
    pub fn step(&mut self, inp: &RoamInput) -> RoamStep {
        let g = &inp.geometry;
        if let Some((trip, started)) = self.trip.clone() {
            // ruční přesun má přednost: okno není tam, kam ho výlet naposledy poslal
            if let Some(set) = self.last_set {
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
                let home = self.go_home(inp.perch, g);
                return RoamStep::Stop {
                    pos: home,
                    grabbed: false,
                };
            }
            let t = inp.now - started;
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
        let Some(at) = self.next_trip_at else {
            self.next_trip_at = trip_gap(&inp.personality, &mut self.rng).map(|g| inp.now + g);
            return RoamStep::Still;
        };
        if inp.now < at {
            return RoamStep::Still;
        }
        self.next_trip_at = None;
        let perch = inp.perch.unwrap_or(inp.pos);
        // výlet začíná tam, kde drak opravdu sedí (bidýlko je jen uložená hodnota)
        let start = g.clamp(inp.pos);
        if start != g.clamp(perch) {
            return RoamStep::Still;
        }
        let trip = self.plan_window(start, inp).or_else(|| {
            plan_trip(start, g, &inp.personality, &mut self.rng).filter(|t| t.inside(g))
        });
        match trip {
            Some(trip) => {
                let frame = trip.sample(0.0);
                self.last_set = Some(frame.pos);
                self.trip = Some((trip, inp.now));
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
mod tests {
    use super::*;

    fn geo() -> Geometry {
        Geometry {
            area: Rect {
                x: 0,
                y: 0,
                w: 1920,
                h: 1032,
            },
            size: (170, 250),
            scale: 1.0,
        }
    }

    fn input(now: f64, pos: (i32, i32)) -> RoamInput {
        RoamInput {
            now,
            pos,
            perch: Some(pos),
            geometry: geo(),
            visible: true,
            may_start: true,
            personality: Personality::default(),
            windows: Vec::new(),
            seat_rect: None,
        }
    }

    /// Simulace: krok po kroku, okno jde přesně tam, kam ho výlet pošle. Vrací všechny snímky.
    fn run_trip(r: &mut Roamer, perch: (i32, i32), t0: f64) -> Vec<Frame> {
        let mut pos = perch;
        let mut frames = Vec::new();
        let mut t = t0;
        loop {
            let mut inp = input(t, pos);
            inp.perch = Some(perch);
            match r.step(&inp) {
                RoamStep::Move(f) => {
                    pos = f.pos;
                    frames.push(f);
                }
                RoamStep::Stop { pos: p, .. } => {
                    pos = p;
                    frames.push(Frame {
                        pos,
                        phase: Phase::Rest,
                        dir: 0,
                    });
                    break;
                }
                RoamStep::Still => {
                    if !r.busy() && !frames.is_empty() {
                        break;
                    }
                }
            }
            t += 1.0 / 30.0;
            assert!(t - t0 < 600.0, "výlet nikdy neskončil");
        }
        frames
    }

    #[test]
    fn default_perch_is_bottom_right_inside_work_area() {
        let g = geo();
        let p = g.default_perch();
        assert_eq!(p, (1920 - 170 - 24, 1032 - 250));
        assert_eq!(g.clamp(p), p);
        assert!(g.on_ground(p));
    }

    #[test]
    fn clamp_keeps_whole_window_on_work_area() {
        let g = geo();
        assert_eq!(g.clamp((-50, 5000)), (0, 1032 - 250));
        assert_eq!(g.clamp((5000, -10)), (1920 - 170, 0));
    }

    #[test]
    fn trip_goes_out_rests_and_returns_to_perch_inside_area() {
        let g = geo();
        let perch = g.default_perch();
        let mut rng = Rng::new(7);
        for _ in 0..200 {
            let trip = plan_trip(perch, &g, &Personality::default(), &mut rng).expect("je kam jít");
            assert!(trip.inside(&g), "výlet opustil pracovní plochu: {trip:?}");
            assert_eq!(trip.legs.len(), 3);
            assert_eq!(trip.legs[0].from, perch);
            assert_eq!(trip.legs[2].to, perch, "návrat na bidýlko");
            assert_eq!(trip.legs[1].kind, LegKind::Rest);
            assert!(trip.duration() < 90.0);
            assert_eq!(trip.sample(trip.duration() + 1.0).pos, perch);
        }
    }

    #[test]
    fn walking_stays_on_the_ground_and_flight_arcs_above_it() {
        let g = geo();
        let perch = g.default_perch();
        let mut rng = Rng::new(3);
        let (mut walks, mut flights) = (0, 0);
        for _ in 0..300 {
            let trip = plan_trip(perch, &g, &Personality::default(), &mut rng).unwrap();
            let out = trip.legs[0];
            let mid = trip.sample(out.duration / 2.0);
            match out.kind {
                LegKind::Walk => {
                    walks += 1;
                    assert_eq!(mid.pos.1, perch.1, "chůze jen po zemi");
                    assert_eq!(mid.phase, Phase::Walk);
                }
                LegKind::Fly => {
                    flights += 1;
                    assert!(mid.pos.1 < perch.1 - 40, "let jde obloukem nahoru");
                    assert_eq!(mid.phase, Phase::Fly);
                    assert_eq!(trip.sample(0.1).phase, Phase::TakeOff);
                    assert_eq!(trip.sample(0.1).pos, perch, "při vzletu okno stojí");
                    assert_eq!(trip.sample(out.duration - 0.1).phase, Phase::Land);
                }
                LegKind::Rest => unreachable!(),
            }
            assert_ne!(mid.dir, 0, "při pohybu se dívá směrem cesty");
        }
        assert!(walks > 50 && flights > 50, "chůze {walks}, let {flights}");
    }

    #[test]
    fn perch_in_the_air_only_flies() {
        let g = geo();
        let perch = (800, 300);
        let mut rng = Rng::new(11);
        for _ in 0..50 {
            let trip = plan_trip(perch, &g, &Personality::default(), &mut rng).unwrap();
            assert!(trip.legs.iter().all(|l| l.kind != LegKind::Walk));
            assert!(trip.inside(&g));
        }
    }

    #[test]
    fn flight_arc_never_leaves_top_of_work_area() {
        let g = geo();
        let perch = (800, 10);
        let mut rng = Rng::new(5);
        for _ in 0..50 {
            let trip = plan_trip(perch, &g, &Personality::default(), &mut rng).unwrap();
            assert!(trip.inside(&g));
        }
    }

    #[test]
    fn narrow_work_area_has_nowhere_to_go() {
        let mut g = geo();
        g.area.w = 200;
        let mut rng = Rng::new(1);
        assert!(plan_trip(g.default_perch(), &g, &Personality::default(), &mut rng).is_none());
    }

    #[test]
    fn personality_changes_frequency_and_low_autonomy_disables_roaming() {
        let mut rng = Rng::new(9);
        let mut avg = |p: Personality| {
            let gaps: Vec<f64> = (0..200).map(|_| trip_gap(&p, &mut rng).unwrap()).collect();
            gaps.iter().sum::<f64>() / gaps.len() as f64
        };
        let default = avg(Personality::default());
        assert!(
            (6.0 * 60.0..14.0 * 60.0).contains(&default),
            "výchozí ≈ 10 min, je {default}"
        );
        let lively = avg(Personality {
            autonomy: 100,
            playfulness: 100,
            ..Default::default()
        });
        let calm = avg(Personality {
            autonomy: 20,
            playfulness: 0,
            ..Default::default()
        });
        assert!(lively < default && default < calm);
        let still = Personality {
            autonomy: MIN_AUTONOMY - 1,
            ..Default::default()
        };
        assert_eq!(trip_gap(&still, &mut Rng::new(1)), None);
        assert!(
            fly_chance(&Personality {
                playfulness: 100,
                ..Default::default()
            }) > fly_chance(&Personality {
                playfulness: 0,
                ..Default::default()
            })
        );
    }

    #[test]
    fn lowering_autonomy_while_waiting_cancels_planned_trip() {
        // review #199: termín naplánovaný s výchozím profilem nesmí po stažení samostatnosti pod limit vyrazit
        let perch = geo().default_perch();
        let mut r = Roamer::new(42);
        assert_eq!(r.step(&input(0.0, perch)), RoamStep::Still, "naplánuje");
        let mut calm = input(10_000.0, perch);
        calm.personality.autonomy = 0;
        assert_eq!(r.step(&calm), RoamStep::Still, "pod limitem nikam");
        assert!(!r.busy());
        // po vrácení samostatnosti se termín plánuje znovu, neodejde hned
        assert_eq!(r.step(&input(10_001.0, perch)), RoamStep::Still);
        assert!(matches!(
            r.step(&input(100_000.0, perch)),
            RoamStep::Move(_)
        ));
    }

    #[test]
    fn roamer_waits_for_gap_then_runs_whole_trip_and_ends_on_perch() {
        let g = geo();
        let perch = g.default_perch();
        let mut r = Roamer::new(42);
        assert_eq!(
            r.step(&input(0.0, perch)),
            RoamStep::Still,
            "první krok jen naplánuje"
        );
        assert_eq!(
            r.step(&input(60.0, perch)),
            RoamStep::Still,
            "pauza ještě neuběhla"
        );
        r.trip_now();
        let frames = run_trip(&mut r, perch, 100.0);
        assert!(frames.len() > 30);
        assert_eq!(frames.last().unwrap().pos, perch);
        assert!(!r.busy());
        assert!(
            frames.iter().any(|f| f.pos != perch),
            "drak se opravdu pohnul"
        );
    }

    #[test]
    fn manual_drag_during_trip_wins_and_stops_trip() {
        let g = geo();
        let perch = g.default_perch();
        let mut r = Roamer::new(42);
        r.trip_now();
        let RoamStep::Move(f) = r.step(&input(0.0, perch)) else {
            panic!("výlet měl začít");
        };
        assert!(r.busy());
        let mut inp = input(0.5, (f.pos.0 - 300, f.pos.1 - 200));
        inp.perch = Some(perch);
        assert_eq!(
            r.step(&inp),
            RoamStep::Stop {
                pos: (f.pos.0 - 300, f.pos.1 - 200),
                grabbed: true
            }
        );
        assert!(!r.busy());
    }

    #[test]
    fn go_home_cancels_trip_immediately_even_mid_flight() {
        let g = geo();
        let perch = g.default_perch();
        let mut r = Roamer::new(42);
        r.trip_now();
        let mut pos = perch;
        let mut t = 0.0;
        while t < 3.0 {
            if let RoamStep::Move(f) = r.step(&RoamInput {
                perch: Some(perch),
                ..input(t, pos)
            }) {
                pos = f.pos;
            }
            t += 1.0 / 30.0;
        }
        assert!(r.busy());
        assert_eq!(r.go_home(Some(perch), &g), perch);
        assert!(!r.busy());
        // po návratu nic nepokračuje – další krok jen naplánuje novou pauzu
        assert_eq!(
            r.step(&RoamInput {
                perch: Some(perch),
                ..input(t, perch)
            }),
            RoamStep::Still
        );
    }

    #[test]
    fn go_home_uses_safe_position_when_saved_perch_is_off_screen() {
        let g = geo();
        let mut r = Roamer::new(1);
        // bidýlko na odpojeném monitoru vpravo → nejbližší bezpečné místo na dostupné ploše
        assert_eq!(r.go_home(Some((3000, 900)), &g), (1920 - 170, 1032 - 250));
        assert_eq!(r.go_home(None, &g), g.default_perch());
    }

    #[test]
    fn hidden_or_fullscreen_ends_trip_on_perch() {
        let g = geo();
        let perch = g.default_perch();
        let mut r = Roamer::new(42);
        r.trip_now();
        let RoamStep::Move(f) = r.step(&input(0.0, perch)) else {
            panic!();
        };
        let mut inp = input(0.1, f.pos);
        inp.perch = Some(perch);
        inp.visible = false;
        assert_eq!(
            r.step(&inp),
            RoamStep::Stop {
                pos: perch,
                grabbed: false
            }
        );
    }

    #[test]
    fn no_trip_when_not_allowed_or_away_from_perch() {
        let g = geo();
        let perch = g.default_perch();
        let mut r = Roamer::new(42);
        r.trip_now();
        let mut inp = input(0.0, perch);
        inp.may_start = false; // ukotveno / pohyb vypnutý / spí / mluví
        assert_eq!(r.step(&inp), RoamStep::Still);
        assert!(!r.busy());
        // okno není na bidýlku (uživatel ho právě táhne) → výlet nezačne
        r.trip_now();
        let mut inp = input(1.0, (100, 100));
        inp.perch = Some(perch);
        assert_eq!(r.step(&inp), RoamStep::Still);
        assert!(!r.busy());
    }

    #[test]
    fn hidpi_scales_distances() {
        let mut g = geo();
        g.area = Rect {
            x: -2560,
            y: 0,
            w: 2560,
            h: 1380,
        };
        g.size = (340, 500);
        g.scale = 2.0;
        let perch = g.default_perch();
        let mut rng = Rng::new(2);
        for _ in 0..50 {
            let trip = plan_trip(perch, &g, &Personality::default(), &mut rng).unwrap();
            assert!(trip.inside(&g));
            let d = (trip.legs[0].to.0 - perch.0).abs();
            assert!(d >= 120, "vzdálenost se násobí měřítkem: {d}");
        }
    }

    // ---------- MRK-195: sezení na oknech ----------

    fn win(id: u64, x: i32, y: i32, w: i32, h: i32) -> WinInfo {
        WinInfo {
            id,
            rect: Rect { x, y, w, h },
            seatable: true,
        }
    }

    #[test]
    fn seats_sit_on_top_edge_with_room_above() {
        let g = geo();
        let seats = window_seats(&[win(1, 400, 500, 800, 400)], &g);
        assert!(!seats.is_empty());
        for s in &seats {
            assert_eq!(
                s.pos.1 + g.size.1,
                500,
                "spodní hrana postavičky = hrana okna"
            );
            assert!(
                s.pos.0 >= 400 && s.pos.0 + g.size.0 <= 1200,
                "celý drak nad oknem"
            );
            assert_eq!(g.clamp(s.pos), s.pos);
        }
    }

    #[test]
    fn no_seat_on_maximized_small_or_covered_windows() {
        let g = geo();
        // maximalizované / u horního okraje: nad hranou není místo
        assert!(window_seats(&[win(1, 0, 0, 1920, 1032)], &g).is_empty());
        assert!(window_seats(&[win(1, 300, 100, 800, 600)], &g).is_empty());
        // úzké a nízké okno
        assert!(window_seats(&[win(1, 400, 500, 180, 400)], &g).is_empty());
        assert!(window_seats(&[win(1, 400, 500, 800, 60)], &g).is_empty());
        // hranu celou zakrývá okno výš v pořadí
        let covered = [win(2, 300, 200, 1000, 400), win(1, 400, 500, 800, 400)];
        assert!(window_seats(&covered, &g).iter().all(|s| s.window.id != 1));
        // částečně zakryté: jen místa mimo horní okno
        // nástrojové / překryvné okno se nepočítá jako sedátko, ale zakrývá
        let tool = [
            WinInfo {
                seatable: false,
                ..win(3, 300, 200, 1000, 400)
            },
            win(1, 400, 500, 800, 400),
        ];
        assert!(window_seats(&tool, &g).is_empty());
        assert!(window_seats(&tool[..1], &g).is_empty());
        let partly = [win(2, 300, 300, 400, 400), win(1, 400, 500, 1000, 400)];
        let seats = window_seats(&partly, &g);
        assert!(seats.iter().any(|s| s.window.id == 1));
        for s in seats.iter().filter(|s| s.window.id == 1) {
            assert!(
                s.pos.0 >= 700,
                "místo mimo zakrývající okno, je {:?}",
                s.pos
            );
        }
    }

    fn curious() -> Personality {
        Personality {
            curiosity: 100,
            ..Default::default()
        }
    }

    /// Spustí výlet na okno (semínko, které okno vybere) a vrátí první snímek.
    fn start_window_trip(r: &mut Roamer, perch: (i32, i32), w: WinInfo) -> Frame {
        for seed in 1..200 {
            *r = Roamer::new(seed);
            r.trip_now();
            assert!(r.wants_windows(0.0));
            let mut inp = input(0.0, perch);
            inp.personality = curious();
            inp.windows = vec![w];
            if let RoamStep::Move(f) = r.step(&inp) {
                if r.seat_window() == Some(w.id) {
                    return f;
                }
            }
        }
        panic!("žádné semínko nevybralo okno");
    }

    #[test]
    fn window_trip_lands_on_edge_sits_and_returns_home() {
        let g = geo();
        let perch = g.default_perch();
        let w = win(7, 400, 500, 800, 400);
        let mut r = Roamer::new(1);
        start_window_trip(&mut r, perch, w);
        let (mut t, mut pos, mut sat) = (0.0, perch, false);
        loop {
            t += 1.0 / 30.0;
            let mut inp = input(t, pos);
            inp.perch = Some(perch);
            inp.seat_rect = r.seat_window().map(|_| w.rect);
            match r.step(&inp) {
                RoamStep::Move(f) => {
                    pos = f.pos;
                    if f.phase == Phase::Rest && f.pos.1 + g.size.1 == 500 {
                        sat = true;
                    }
                }
                RoamStep::Stop { pos: p, .. } => {
                    assert_eq!(p, perch);
                    break;
                }
                RoamStep::Still => {}
            }
            assert!(t < 300.0);
        }
        assert!(sat, "posadil se na hranu okna");
        assert_eq!(r.seat_window(), None);
    }

    #[test]
    fn moved_or_closed_window_sends_dragon_home_by_air() {
        let g = geo();
        let perch = g.default_perch();
        let w = win(7, 400, 500, 800, 400);
        for gone in [None, Some(Rect { x: 450, ..w.rect })] {
            let mut r = Roamer::new(1);
            start_window_trip(&mut r, perch, w);
            // doletí a sedí
            let mut pos = perch;
            let mut t = 0.0;
            while t < 6.0 {
                t += 1.0 / 30.0;
                let mut inp = input(t, pos);
                inp.perch = Some(perch);
                inp.seat_rect = Some(w.rect);
                if let RoamStep::Move(f) = r.step(&inp) {
                    pos = f.pos;
                }
            }
            assert_eq!(pos.1 + g.size.1, 500, "sedí na okně");
            // okno zmizelo / pohnulo se → hned vzlet domů, bez čekání na konec posezení
            let mut inp = input(t + 0.1, pos);
            inp.perch = Some(perch);
            inp.seat_rect = gone;
            let RoamStep::Move(f) = r.step(&inp) else {
                panic!("má odletět");
            };
            assert_eq!(f.phase, Phase::TakeOff);
            assert_eq!(r.seat_window(), None, "okno už nehlídá");
            let frames = run_trip(&mut r, perch, t + 0.2);
            assert_eq!(frames.last().unwrap().pos, perch);
            assert!(frames.iter().all(|f| f.phase != Phase::Walk));
        }
    }

    #[test]
    fn window_closed_mid_flight_turns_back_without_new_takeoff() {
        let g = geo();
        let perch = g.default_perch();
        let w = win(7, 400, 500, 800, 400);
        let mut r = Roamer::new(1);
        start_window_trip(&mut r, perch, w);
        let mut pos = perch;
        let mut t = 0.0;
        let mut last = None;
        while t < TAKEOFF + 0.4 {
            t += 1.0 / 30.0;
            let mut inp = input(t, pos);
            inp.perch = Some(perch);
            inp.seat_rect = Some(w.rect);
            if let RoamStep::Move(f) = r.step(&inp) {
                pos = f.pos;
                last = Some(f);
            }
        }
        assert_eq!(last.unwrap().phase, Phase::Fly);
        let mut inp = input(t + 1.0 / 30.0, pos);
        inp.perch = Some(perch);
        let RoamStep::Move(f) = r.step(&inp) else {
            panic!("letí zpět");
        };
        assert_eq!(f.phase, Phase::Fly, "ve vzduchu se otočí, nevzlétá znovu");
        assert!(
            (f.pos.0 - pos.0).abs() <= 20 && (f.pos.1 - pos.1).abs() <= 20,
            "bez skoku (jeden snímek letu)"
        );
    }

    #[test]
    fn windows_are_asked_for_only_when_a_trip_is_due() {
        let perch = geo().default_perch();
        let mut r = Roamer::new(3);
        assert!(!r.wants_windows(0.0));
        assert_eq!(r.step(&input(0.0, perch)), RoamStep::Still);
        assert!(!r.wants_windows(1.0), "čeká na termín");
        assert!(r.wants_windows(100_000.0));
    }
}

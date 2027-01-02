//! Pohyb draka (vyčleněno z `roam.rs`, P16): geometrie, úseky cesty, výlety a náhoda.

use super::*;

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
    pub(super) fn on_ground(&self, (_, y): (i32, i32)) -> bool {
        let (_, _, _, y1) = self.bounds();
        f64::from(y1 - y).abs() <= GROUND_SNAP * self.scale
    }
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

pub(super) fn lerp(a: i32, b: i32, k: f64) -> f64 {
    f64::from(a) + f64::from(b - a) * k
}

/// MRK-201: ujetá část dráhy letu v čase `p` (0–1): rovnoměrně zrychlí, letí stálou rychlostí a rovnoměrně
/// zabrzdí před přistáním (lichoběžníkový průběh rychlosti, rychlost je spojitá).
pub(super) fn fly_progress(p: f64) -> f64 {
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
pub(super) fn bezier(from: (i32, i32), to: (i32, i32), lift: f64, s: f64) -> (f64, f64) {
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

pub(super) fn dir_of(from: (i32, i32), to: (i32, i32)) -> i8 {
    match to.0.cmp(&from.0) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Greater => 1,
        std::cmp::Ordering::Equal => 0,
    }
}

impl Leg {
    pub(super) fn sample(&self, t: f64) -> Frame {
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
    pub(super) fn range(&mut self, a: f64, b: f64) -> f64 {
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
pub(super) fn leg(
    kind: LegKind,
    from: (i32, i32),
    to: (i32, i32),
    start: f64,
    g: &Geometry,
) -> Leg {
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

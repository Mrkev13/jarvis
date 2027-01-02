//! Stavový automat pohybu draka (vyčleněno z `roam.rs`, P16).

use super::*;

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
    pub(super) trip: Option<(Trip, f64)>,
    /// kam okno poslal poslední snímek (rozpoznání ručního přesunu)
    pub(super) last_set: Option<(i32, i32)>,
    pub(super) next_trip_at: Option<f64>,
    pub(super) rng: Rng,
    /// MRK-195: okno, na které výlet míří, a do kdy (s od začátku výletu) se hlídá, že je pořád na místě
    pub(super) seat: Option<(Seat, f64)>,
    /// MRK-201: důvod rozběhnutého výletu (poslední úsek je vždy návrat domů)
    pub(super) reason: Option<Reason>,
    /// kdy skončil poslední výlet (klid po návratu)
    pub(super) last_end: Option<f64>,
    /// okno v popředí a od kdy tam je
    pub(super) foreground: Option<(u64, f64)>,
    /// okno v popředí, na které už zvědavost reagovala (nebo které tam bylo od začátku)
    pub(super) foreground_done: Option<u64>,
    pub(super) last_curious: Option<f64>,
    pub(super) last_tired: Option<f64>,
    /// poslední událost z Hubu, kterou drak zaznamenal, a kdy; `event_pending` = ještě na ni nereagoval
    pub(super) event_seen: Option<u64>,
    pub(super) event_pending: Option<f64>,
    /// MRK-196: měřítko DPI monitoru v minulém kroku – při přechodu na monitor s jiným DPI Windows okno samo
    /// přepočítá a posune, to není ruční přesun
    pub(super) last_scale: Option<f64>,
    /// MRK-197: od kdy drak zakrývá okno, se kterým uživatel pracuje, a kdy naposledy uhnul
    pub(super) blocking_since: Option<f64>,
    pub(super) last_dodge: Option<f64>,
    /// MRK-196: poslední pozice okna, jak ji drak viděl, a od kdy se nehýbe (záchrana jen u stojícího okna)
    pub(super) still_at: Option<((i32, i32), f64)>,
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
    pub(super) fn observe(&mut self, now: f64, d: &Drives) {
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

    pub(super) fn settled(&self, now: f64) -> bool {
        self.last_end.is_none_or(|end| now - end >= SETTLE)
    }

    pub(super) fn curiosity_due(&self, now: f64) -> bool {
        matches!(self.foreground, Some((id, since))
            if Some(id) != self.foreground_done && now - since >= CURIOUS_SETTLE)
            && self
                .last_curious
                .is_none_or(|t| now - t >= CURIOUS_COOLDOWN)
            && self.settled(now)
    }

    pub(super) fn event_due(&self, now: f64) -> bool {
        self.event_pending.is_some() && self.settled(now)
    }

    pub(super) fn boredom_due(&self, now: f64) -> bool {
        self.next_trip_at.is_some_and(|at| now >= at)
    }

    /// MRK-201: jediné místo, kde se rozhoduje, jestli a proč vyrazit (osobnost, únava, okolí, poslední výlet).
    /// Volá se jen mezi výlety, když drak smí sám vyrazit. Pořadí: událost z Hubu, zvědavost, a když přišel čas
    /// výletu z nudy, při únavě / v noci místo něj hledání místa na spánek.
    pub(super) fn decide(&mut self, inp: &RoamInput) -> Option<Reason> {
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
    pub(super) fn dodge(&mut self, start: (i32, i32), inp: &RoamInput) -> Option<Trip> {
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
    pub(super) fn plan_for(
        &mut self,
        reason: Reason,
        start: (i32, i32),
        inp: &RoamInput,
    ) -> Option<Trip> {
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

    pub(super) fn end_trip(&mut self) {
        self.trip = None;
        self.seat = None;
        self.next_trip_at = None;
        self.reason = None;
    }

    /// Okno, na které drak letí nebo na kterém sedí, se pohnulo / zmizelo: přeletí z místa, kde právě je, zpátky
    /// na bidýlko. Ve vzduchu bez nového vzletu.
    pub(super) fn fly_home_from(
        &mut self,
        trip: &Trip,
        t: f64,
        now: f64,
        g: &Geometry,
    ) -> RoamStep {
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
    pub(super) fn plan_window(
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

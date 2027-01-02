//! Kam drak může (vyčleněno z `roam.rs`, P16): okna, místa k sezení, uhýbání a plánování výletů.

use super::*;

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

pub(super) fn intersects(a: Rect, b: Rect) -> bool {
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
pub(super) fn ground_spot(x: i32, g: &Geometry, windows: &[WinInfo]) -> Option<(i32, i32)> {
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

pub(super) fn overlap(a: Rect, b: Rect) -> i64 {
    let w = (a.x + a.w).min(b.x + b.w) - a.x.max(b.x);
    let h = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    if w <= 0 || h <= 0 {
        0
    } else {
        i64::from(w) * i64::from(h)
    }
}

pub(super) fn body_at(pos: (i32, i32), g: &Geometry) -> Rect {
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
pub(super) fn same_seat(a: Rect, b: Rect) -> bool {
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
pub(super) fn cross_leg(
    from: (i32, i32),
    to: (i32, i32),
    start: f64,
    a: &Geometry,
    b: &Geometry,
) -> Leg {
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

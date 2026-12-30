//! Testy modulu `roam` (MRK-226: vyčleněno z `roam.rs`, aby soubor s logikou nerostl nad strop P16).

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
        drives: Drives::default(),
        monitors: Vec::new(),
        avoid: None,
        obstacle: None,
        seats: true,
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
    assert_eq!(r.go_home(Some(perch), &g, &[]), perch);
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
    assert_eq!(
        r.go_home(Some((3000, 900)), &g, &[]),
        (1920 - 170, 1032 - 250)
    );
    assert_eq!(r.go_home(None, &g, &[]), g.default_perch());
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

// ——— MRK-201: důvody, výběr místa, dráha letu ———

#[test]
fn flight_accelerates_cruises_and_brakes_before_landing() {
    assert_eq!(fly_progress(0.0), 0.0);
    assert!((fly_progress(1.0) - 1.0).abs() < 1e-9);
    let n = 200;
    let speed: Vec<f64> = (0..n)
        .map(|i| fly_progress((i + 1) as f64 / n as f64) - fly_progress(i as f64 / n as f64))
        .collect();
    assert!(speed.iter().all(|v| *v >= 0.0), "nikdy necouvá");
    let top = speed.iter().cloned().fold(0.0, f64::max);
    assert!(speed[0] < top * 0.1, "rozjíždí se");
    assert!(speed[n - 1] < top * 0.1, "před přistáním zpomalí");
    assert!(
        (speed[n / 2] - top).abs() < top * 0.02,
        "uprostřed stálá rychlost"
    );
    // rychlost je spojitá (bez skoku na hranách úseků)
    assert!(speed.windows(2).all(|w| (w[1] - w[0]).abs() < top * 0.05));
}

#[test]
fn long_flight_glides_in_the_middle_short_one_only_flaps() {
    let g = geo();
    let long = leg(LegKind::Fly, (1700, 782), (100, 782), 0.0, &g);
    let phases: Vec<Phase> = (0..=300)
        .map(|i| long.sample(long.duration * i as f64 / 300.0).phase)
        .collect();
    let first_air = phases.iter().position(|p| *p == Phase::Fly).unwrap();
    let first_glide = phases
        .iter()
        .position(|p| *p == Phase::Glide)
        .expect("plachtí");
    let last_glide = phases.iter().rposition(|p| *p == Phase::Glide).unwrap();
    assert!(first_air < first_glide, "nejdřív mává (rozjezd)");
    assert!(
        phases[last_glide..].contains(&Phase::Fly),
        "před přistáním zase mává (brzdí)"
    );
    assert_eq!(phases.last(), Some(&Phase::Rest));
    let short = leg(LegKind::Fly, (1700, 782), (1550, 782), 0.0, &g);
    assert!(
        (0..=100).all(|i| short.sample(short.duration * i as f64 / 100.0).phase != Phase::Glide)
    );
}

#[test]
fn flight_path_is_a_smooth_curve_above_both_ends() {
    let g = geo();
    let l = leg(LegKind::Fly, (1500, 782), (300, 500), 0.0, &g);
    let pts: Vec<(i32, i32)> = (0..=200)
        .map(|i| {
            l.sample(TAKEOFF + (l.duration - TAKEOFF - LANDING) * i as f64 / 200.0)
                .pos
        })
        .collect();
    let top = pts.iter().map(|p| p.1).min().unwrap();
    assert!(top < 500, "stoupá nad cíl");
    assert!(
        f64::from(500 - top) <= l.arc + 1.0,
        "nevyletí výš než oblouk"
    );
    // bez skoků mezi sousedními vzorky
    assert!(pts
        .windows(2)
        .all(|w| (w[1].0 - w[0].0).abs() <= 25 && (w[1].1 - w[0].1).abs() <= 25));
    assert_eq!(*pts.last().unwrap(), (300, 500));
}

#[test]
fn spots_never_cover_window_controls() {
    let g = geo();
    // okno pod místem na hraně jiného okna: jeho titulek by drak zakryl
    let lower = win(2, 700, 180, 600, 600);
    let seat_win = win(1, 250, 400, 1000, 500);
    let seats = window_seats(&[seat_win, lower], &g);
    let all = window_seats(&[seat_win], &g).len();
    assert!(
        !seats.is_empty() && seats.len() < all,
        "{} z {all}",
        seats.len()
    );
    for s in &seats {
        assert!(!covers_controls(s.pos, &g, &[seat_win, lower]));
    }
    // místo na zemi uhne z dosahu titulku nízkého okna
    let low = win(3, 0, 800, 900, 232);
    let spot = ground_spot(100, &g, &[low]).expect("je kam");
    assert!(spot.0 >= 900, "mimo titulek okna: {spot:?}");
    assert_eq!(ground_spot(100, &g, &[]), Some((100, 782)));
}

fn drives_input(now: f64, pos: (i32, i32), d: Drives) -> RoamInput {
    let mut inp = input(now, pos);
    inp.drives = d;
    inp
}

#[test]
fn curiosity_flies_to_newly_focused_window_after_user_settles() {
    let perch = geo().default_perch();
    let a = win(10, 200, 500, 900, 400);
    let b = win(11, 300, 400, 800, 500);
    let mut started = None;
    for seed in 1..50 {
        let mut r = Roamer::new(seed);
        let fg = |id| Drives {
            foreground: Some(id),
            ..Default::default()
        };
        let mut inp = drives_input(0.0, perch, fg(a.id));
        inp.personality = curious();
        assert_eq!(r.step(&inp), RoamStep::Still, "okno od začátku není nové");
        inp = drives_input(1.0, perch, fg(b.id));
        inp.personality = curious();
        assert_eq!(r.step(&inp), RoamStep::Still);
        assert!(
            !r.wants_windows(2.0),
            "čeká, jestli uživatel u okna zůstane"
        );
        assert!(r.wants_windows(1.0 + CURIOUS_SETTLE));
        inp = drives_input(1.0 + CURIOUS_SETTLE, perch, fg(b.id));
        inp.personality = curious();
        inp.windows = vec![b, a];
        if let RoamStep::Move(f) = r.step(&inp) {
            assert_eq!(f.phase, Phase::TakeOff);
            assert_eq!(r.seat_window(), Some(b.id), "letí na okno v popředí");
            assert_eq!(r.reason(1.0 + CURIOUS_SETTLE), Some(Reason::Curiosity));
            started = Some(r);
            break;
        }
    }
    let mut r = started.expect("zvědavý drak se jde podívat");
    // na zpáteční cestě je důvod „domů“
    let (trip, t0) = r.trip.clone().unwrap();
    assert_eq!(r.reason(t0 + trip.legs[2].start + 0.1), Some(Reason::Home));
    // stejné okno ho podruhé nezvedne
    r.go_home(Some(perch), &geo(), &[]);
    assert!(!r.curiosity_due(1000.0));
}

#[test]
fn hub_event_brings_dragon_closer_once_even_if_seen_during_bubble() {
    let g = geo();
    let perch = g.default_perch();
    let mut r = Roamer::new(5);
    let ev = Drives {
        event: Some(1_700_000_000),
        ..Default::default()
    };
    // bublina: nesmí vyrazit, ale událost si zapamatuje
    let mut inp = drives_input(0.0, perch, ev);
    inp.may_start = false;
    assert_eq!(r.step(&inp), RoamStep::Still);
    // bublina zmizela a s ní i událost ve stavu agenta
    let RoamStep::Move(f) = r.step(&drives_input(10.0, perch, Drives::default())) else {
        panic!("přiletí blíž");
    };
    assert_eq!(f.phase, Phase::TakeOff);
    assert_eq!(r.reason(10.0), Some(Reason::Event));
    let (trip, _) = r.trip.clone().unwrap();
    let spot = trip.legs[0].to;
    assert!(
        (spot.0 + g.size.0 / 2 - 960).abs() < 60,
        "doprostřed: {spot:?}"
    );
    assert!(g.on_ground(spot));
    assert!(
        trip.legs.iter().all(|l| l.kind != LegKind::Walk),
        "spěchá – letí"
    );
    // stejná událost znovu nic nespustí
    r.go_home(Some(perch), &g, &[]);
    assert!(!r.event_due(10_000.0));
}

#[test]
fn old_event_or_dragon_already_near_does_not_fly() {
    let g = geo();
    let mut r = Roamer::new(5);
    let ev = Drives {
        event: Some(42),
        ..Default::default()
    };
    let mut inp = drives_input(0.0, g.default_perch(), ev);
    inp.may_start = false;
    r.step(&inp);
    assert_eq!(
        r.step(&drives_input(EVENT_WINDOW + 1.0, g.default_perch(), ev)),
        RoamStep::Still,
        "na starou událost už nereaguje"
    );
    let center = (960 - 85, 782);
    assert_eq!(event_spot(center, &g, &[]), None);
}

#[test]
fn tired_dragon_looks_for_quiet_corner_instead_of_boredom_trip() {
    let g = geo();
    let perch = (1100, 782);
    let mut r = Roamer::new(9);
    r.trip_now();
    let d = Drives {
        fatigue: 90,
        ..Default::default()
    };
    let RoamStep::Move(_) = r.step(&drives_input(0.0, perch, d)) else {
        panic!("jde si lehnout");
    };
    assert_eq!(r.reason(0.0), Some(Reason::Tired));
    let (trip, _) = r.trip.clone().unwrap();
    assert_eq!(trip.legs[0].to, (1920 - 170, 782), "do bližšího rohu");
    assert!(trip.legs[1].duration >= 120.0, "dlouhé posezení");
    assert_eq!(
        trip.legs[0].kind,
        LegKind::Walk,
        "unavený na zemi jde pěšky"
    );
    // v rohu už sedí → nikam nejde
    assert_eq!(tired_spot((1920 - 170, 782), &g, &[]), None);
    // podruhé hned po sobě se už neunavuje (výlet z nudy)
    r.go_home(Some(perch), &g, &[]);
    r.trip_now();
    let _ = r.step(&drives_input(10.0, perch, d));
    assert_eq!(r.reason(10.0), Some(Reason::Boredom));
}

#[test]
fn after_a_trip_dragon_settles_before_curiosity_or_event() {
    let perch = geo().default_perch();
    let mut r = Roamer::new(2);
    r.last_end = Some(100.0);
    r.event_pending = Some(100.0);
    assert!(!r.event_due(120.0));
    assert!(r.event_due(100.0 + SETTLE));
    r.foreground = Some((5, 0.0));
    assert!(!r.curiosity_due(120.0));
    assert!(r.curiosity_due(100.0 + SETTLE));
    let _ = perch;
}

// ---------- MRK-196: více monitorů ----------

fn mon(x: i32, y: i32, w: i32, h: i32, scale: f64) -> Monitor {
    Monitor {
        area: Rect { x, y, w, h },
        scale,
    }
}

/// Hlavní monitor 1920×1032 a druhý vpravo / vlevo / nad.
fn desk_input(now: f64, pos: (i32, i32), perch: (i32, i32), monitors: &[Monitor]) -> RoamInput {
    let mut inp = input(now, pos);
    inp.perch = Some(perch);
    inp.monitors = monitors.to_vec();
    inp.personality.curiosity = 100;
    // geometrie monitoru, na kterém okno je (jako `roaming::geometry`)
    if let Some(m) = desk::monitor_of(pos, &geo(), monitors).or_else(|| {
        monitors
            .iter()
            .copied()
            .find(|m| desk::covered(pos, &geo(), &[*m]))
    }) {
        inp.geometry = desk::geometry_on(&m, &geo());
    }
    inp
}

/// Simulace výletu přes monitory: geometrie se mění podle monitoru pod oknem. Vrací snímky.
fn run_desk_trip(r: &mut Roamer, perch: (i32, i32), monitors: &[Monitor]) -> Vec<Frame> {
    let mut pos = perch;
    let mut frames = Vec::new();
    let mut t = 0.0;
    loop {
        let mut inp = desk_input(t, pos, perch, monitors);
        // během přechodu je pod středem okna jiný monitor
        let centre = (pos.0 + 85, pos.1 + 125);
        if let Some(m) = monitors.iter().find(|m| {
            centre.0 >= m.area.x
                && centre.0 < m.area.x + m.area.w
                && centre.1 >= m.area.y
                && centre.1 < m.area.y + m.area.h
        }) {
            inp.geometry = desk::geometry_on(m, &geo());
        }
        match r.step(&inp) {
            RoamStep::Move(f) => {
                pos = f.pos;
                frames.push(f);
            }
            RoamStep::Stop { pos: p, grabbed } => {
                assert!(!grabbed, "přechod mezi monitory není ruční přesun");
                frames.push(Frame {
                    pos: p,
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
        assert!(t < 600.0, "výlet nikdy neskončil");
    }
    frames
}

/// Najde semínko, se kterým drak z nudy vyrazí na sousední monitor.
fn cross_roamer(perch: (i32, i32), monitors: &[Monitor]) -> Roamer {
    for seed in 1..200 {
        let mut r = Roamer::new(seed);
        r.trip_now();
        let inp = desk_input(0.0, perch, perch, monitors);
        let mut probe = r.clone();
        if let RoamStep::Move(_) = probe.step(&inp) {
            let (trip, _) = probe.trip.clone().unwrap();
            let to = trip.legs[0].to;
            if desk::monitor_of(to, &geo(), monitors).map(|m| m.area) != Some(monitors[0].area) {
                return r;
            }
        }
    }
    panic!("žádné semínko nevyrazilo na sousední monitor");
}

#[test]
fn bored_dragon_visits_monitor_on_the_right_and_comes_back() {
    let ms = [mon(0, 0, 1920, 1032, 1.0), mon(1920, 0, 1920, 1032, 1.0)];
    let perch = geo().default_perch();
    let mut r = cross_roamer(perch, &ms);
    let frames = run_desk_trip(&mut r, perch, &ms);
    let far = frames.iter().map(|f| f.pos.0).max().unwrap();
    assert!(far > 1920 + 100, "doletěl kus za hranici: {far}");
    // přistál na zemi druhého monitoru
    let landed = frames
        .iter()
        .find(|f| f.pos.0 > 1920 && f.phase == Phase::Rest)
        .expect("posezení na druhém monitoru");
    assert_eq!(landed.pos.1, 1032 - 250);
    // celé okno vždy na plochách, na konci zpátky na bidýlku
    assert!(frames.iter().all(|f| desk::covered(f.pos, &geo(), &ms)));
    assert_eq!(frames.last().unwrap().pos, perch);
}

#[test]
fn monitor_on_the_left_with_negative_coordinates_and_higher_dpi() {
    // levý monitor 2560×1392 při 150 % je posunutý nahoru (záporné x i y)
    let left = mon(-2560, -200, 2560, 1392, 1.5);
    let ms = [mon(0, 0, 1920, 1032, 1.0), left];
    let perch = (40, 1032 - 250);
    let mut r = cross_roamer(perch, &ms);
    let frames = run_desk_trip(&mut r, perch, &ms);
    let landed = frames
        .iter()
        .find(|f| f.pos.0 < 0 && f.phase == Phase::Rest)
        .expect("posezení na levém monitoru");
    // okno je tam 255×375 px (150 %) a stojí na spodním okraji pracovní plochy
    assert_eq!(landed.pos.1, -200 + 1392 - 375);
    assert!(landed.pos.0 + 255 <= 0);
    assert!(frames.iter().all(|f| desk::covered(f.pos, &geo(), &ms)));
    assert_eq!(frames.last().unwrap().pos, perch);
}

#[test]
fn monitor_above_main_is_reachable() {
    let ms = [mon(0, 0, 1920, 1032, 1.0), mon(0, -1080, 1920, 1080, 1.0)];
    let perch = geo().default_perch();
    let mut r = cross_roamer(perch, &ms);
    let frames = run_desk_trip(&mut r, perch, &ms);
    let landed = frames
        .iter()
        .find(|f| f.pos.1 < 0 && f.phase == Phase::Rest)
        .expect("posezení na horním monitoru");
    assert_eq!(landed.pos.1, -250);
    assert!(frames.iter().all(|f| desk::covered(f.pos, &geo(), &ms)));
}

#[test]
fn no_cross_trip_over_gap_or_with_single_monitor() {
    let perch = geo().default_perch();
    // mezera mezi monitory → žádný soused
    let gap = [mon(0, 0, 1920, 1032, 1.0), mon(2100, 0, 1920, 1032, 1.0)];
    // jen jeden monitor
    let one = [mon(0, 0, 1920, 1032, 1.0)];
    for ms in [&gap[..], &one[..]] {
        for seed in 1..60 {
            let mut r = Roamer::new(seed);
            r.trip_now();
            if let RoamStep::Move(_) = r.step(&desk_input(0.0, perch, perch, ms)) {
                let (trip, _) = r.trip.clone().unwrap();
                assert!(
                    trip.inside(&geo()),
                    "semínko {seed}: výlet mimo hlavní monitor"
                );
            }
        }
    }
}

#[test]
fn dpi_change_while_crossing_is_not_a_manual_move() {
    let right = mon(1920, 0, 2560, 1392, 1.5);
    let ms = [mon(0, 0, 1920, 1032, 1.0), right];
    let perch = geo().default_perch();
    let mut r = cross_roamer(perch, &ms);
    let RoamStep::Move(f) = r.step(&desk_input(0.0, perch, perch, &ms)) else {
        panic!();
    };
    // Windows při přechodu přepočítá velikost a okno posune o desítky px – drak letí dál
    let mut inp = desk_input(0.1, (f.pos.0 + 40, f.pos.1 - 30), perch, &ms);
    inp.geometry = desk::geometry_on(&right, &geo());
    assert!(matches!(r.step(&inp), RoamStep::Move(_)));
    assert!(r.busy());
    // stejný posun bez změny DPI je ruční přesun
    let mut inp = desk_input(0.2, (f.pos.0 + 140, f.pos.1 - 30), perch, &ms);
    inp.geometry = desk::geometry_on(&right, &geo());
    assert!(matches!(r.step(&inp), RoamStep::Stop { grabbed: true, .. }));
}

#[test]
fn monitor_unplugged_mid_trip_ends_on_safe_spot() {
    let ms = [mon(0, 0, 1920, 1032, 1.0), mon(1920, 0, 1920, 1032, 1.0)];
    let perch = geo().default_perch();
    let mut r = cross_roamer(perch, &ms);
    let RoamStep::Move(f) = r.step(&desk_input(0.0, perch, perch, &ms)) else {
        panic!();
    };
    // pravý monitor zmizel (cíl výletu) → hned zpátky na bidýlko na hlavním
    let only = [ms[0]];
    let step = r.step(&desk_input(0.1, f.pos, perch, &only));
    assert_eq!(
        step,
        RoamStep::Stop {
            pos: perch,
            grabbed: false
        }
    );
    assert!(!r.busy());
}

#[test]
fn perch_on_unplugged_monitor_moves_dragon_to_nearest_screen() {
    // drak sedí na pravém monitoru, který se odpojil (Windows okno nepřesunul)
    let only = [mon(0, 0, 1920, 1032, 1.0)];
    let perch = (2500, 782);
    let mut r = Roamer::new(3);
    let mut inp = input(0.0, perch);
    inp.perch = Some(perch);
    inp.monitors = only.to_vec();
    inp.may_start = false; // i když teď nesmí sám vyrazit
    assert_eq!(
        r.step(&inp),
        RoamStep::Still,
        "nejdřív chvíli počká, jestli to není přetahování"
    );
    inp.now = RESCUE_SETTLE;
    assert_eq!(
        r.step(&inp),
        RoamStep::Stop {
            pos: (1920 - 170, 782),
            grabbed: false
        }
    );
    // bidýlko z odpojeného monitoru neblokuje další výlety: start je tam, kde drak opravdu je
    let mut inp = input(RESCUE_SETTLE + 1.0, (1750, 782));
    inp.perch = Some(perch);
    inp.monitors = only.to_vec();
    r.trip_now();
    assert!(matches!(r.step(&inp), RoamStep::Move(_)));
}

#[test]
fn manual_drag_across_monitor_border_is_not_a_rescue() {
    // Codex P2 (#215): okno přes hranici dvou připojených monitorů (stejné DPI) není „mimo plochu“
    let ms = [mon(0, 0, 1920, 1032, 1.0), mon(1920, 0, 1920, 1032, 1.0)];
    let mut r = Roamer::new(5);
    for (i, x) in [1700, 1780, 1850, 1850, 1850].into_iter().enumerate() {
        let mut inp = input(i as f64, (x, 400));
        inp.perch = Some((1700, 782));
        inp.monitors = ms.to_vec();
        inp.may_start = false;
        assert!(
            !matches!(r.step(&inp), RoamStep::Stop { grabbed: false, .. }),
            "krok {i}: drak se nevrací na bidýlko"
        );
    }
    // přes okraj plochy (mimo všechny monitory): dokud se hýbe, nic; až stojí, záchrana
    let mut r = Roamer::new(6);
    let mut out = input(0.0, (3800, 400));
    out.monitors = ms.to_vec();
    out.may_start = false;
    assert_eq!(r.step(&out), RoamStep::Still);
    out.pos = (3820, 400);
    out.now = 1.0;
    assert_eq!(r.step(&out), RoamStep::Still, "pořád se táhne");
    out.now = 1.0 + RESCUE_SETTLE;
    assert!(matches!(
        r.step(&out),
        RoamStep::Stop { grabbed: false, .. }
    ));
}

#[test]
fn go_home_from_other_monitor_returns_to_perch_monitor() {
    let left = mon(-1920, 0, 1920, 1032, 1.25);
    let ms = [mon(0, 0, 1920, 1032, 1.0), left];
    let perch = geo().default_perch();
    let mut r = Roamer::new(1);
    // drak je zrovna na levém monitoru (geometrie levého), bidýlko je na hlavním
    let g = desk::geometry_on(&left, &geo());
    assert_eq!(r.go_home(Some(perch), &g, &ms), perch);
    // bez seznamu monitorů by se bidýlko „přimáčklo“ na levý monitor
    assert_ne!(r.go_home(Some(perch), &g, &[]), perch);
}

#[test]
fn fullscreen_on_other_monitor_keeps_dragon_home_side() {
    let right = mon(1920, 0, 1920, 1032, 1.0);
    let ms = [mon(0, 0, 1920, 1032, 1.0), right];
    let perch = geo().default_perch();
    let full = Rect {
        x: 1920,
        y: 0,
        w: 1920,
        h: 1080,
    };
    // s celou obrazovkou vpravo žádný výlet na pravý monitor (ale výlety po hlavním dál)
    let mut trips = 0;
    for seed in 1..80 {
        let mut r = Roamer::new(seed);
        r.trip_now();
        let mut inp = desk_input(0.0, perch, perch, &ms);
        inp.avoid = Some(full);
        if let RoamStep::Move(_) = r.step(&inp) {
            trips += 1;
            let (trip, _) = r.trip.clone().unwrap();
            assert!(
                trip.inside(&geo()),
                "semínko {seed}: výlet na monitor s celou obrazovkou"
            );
        }
    }
    assert!(trips > 0);
    // celá obrazovka začne na monitoru, kam drak zrovna letí → hned zpátky na bidýlko
    let mut r = cross_roamer(perch, &ms);
    let RoamStep::Move(f) = r.step(&desk_input(0.0, perch, perch, &ms)) else {
        panic!();
    };
    let mut inp = desk_input(0.1, f.pos, perch, &ms);
    inp.avoid = Some(full);
    assert_eq!(
        r.step(&inp),
        RoamStep::Stop {
            pos: perch,
            grabbed: false
        }
    );
}

// ---------- MRK-197: uhnutí, když překáží ----------

/// Okno uživatele přes pravou dolní část plochy (drak na výchozím bidýlku ho zakrývá).
fn work_window() -> Rect {
    Rect {
        x: 1500,
        y: 300,
        w: 420,
        h: 732,
    }
}

fn blocked_input(now: f64, perch: (i32, i32)) -> RoamInput {
    let mut inp = input(now, perch);
    inp.obstacle = Some(work_window());
    inp
}

#[test]
fn dragon_dodges_window_it_covers_after_delay_and_stays_there() {
    let perch = geo().default_perch();
    let mut r = Roamer::new(5);
    // prvních pár sekund nic (uživatel jen přepnul okno)
    for k in 0..12 {
        assert_eq!(
            r.step(&blocked_input(k as f64 * 0.5, perch)),
            RoamStep::Still
        );
    }
    let RoamStep::Move(f) = r.step(&blocked_input(6.0, perch)) else {
        panic!("po prodlevě uhne");
    };
    assert_eq!(r.reason(6.0), Some(Reason::Dodge));
    assert_eq!(f.dir, -1, "uhne na bližší volnou stranu");
    // dojde na nejbližší místo, kde okno vůbec nezakrývá, a zůstane tam (žádný návrat)
    let mut pos = f.pos;
    let mut t = 6.0;
    let end = loop {
        t += 1.0 / 30.0;
        let mut inp = blocked_input(t, pos);
        inp.perch = Some(perch);
        match r.step(&inp) {
            RoamStep::Move(f) => {
                assert_ne!(f.phase, Phase::Fly, "kousek vedle jde pěšky");
                pos = f.pos;
            }
            RoamStep::Stop { pos, grabbed } => {
                assert!(!grabbed);
                break pos;
            }
            RoamStep::Still => panic!("uhnutí skončilo bez zastavení"),
        }
    };
    assert_eq!(end.1, perch.1);
    assert!(
        end.0 + 170 <= 1500 && end.0 + 170 > 1500 - 20,
        "těsně vedle okna: {end:?}"
    );
    assert!(!blocks(end, &geo(), work_window()));
}

#[test]
fn dodge_gets_window_list_like_the_app_loop_and_spares_other_controls() {
    // Codex P2 (#216): aplikace dodá seznam oken, jen když o něj řadič řekne (wants_windows) – uhnutí ho
    // potřebuje, aby nezakrylo ovládání dalšího okna
    let perch = geo().default_perch();
    let other = win(2, 1300, 800, 200, 232);
    let all = vec![other];
    let mut r = Roamer::new(5);
    assert!(!r.wants_windows(0.0), "bez překážky seznam netřeba");
    let mut pos = perch;
    let mut t = 0.0;
    let end = loop {
        let mut inp = blocked_input(t, pos);
        inp.perch = Some(perch);
        inp.seats = false; // sezení na oknech vypnuté – na uhnutí nemá vliv
        if r.wants_windows(t) {
            inp.windows = all.clone();
        }
        match r.step(&inp) {
            RoamStep::Move(f) => pos = f.pos,
            RoamStep::Stop { pos, .. } => break pos,
            RoamStep::Still => assert!(t < 30.0, "uhnutí nepřišlo"),
        }
        t += 1.0 / 30.0;
    };
    assert!(!blocks(end, &geo(), work_window()));
    assert!(
        !covers_controls(end, &geo(), &all),
        "nezakryje ovládání okna vedle: {end:?}"
    );
}

#[test]
fn window_list_without_seat_option_never_seats() {
    let perch = geo().default_perch();
    let mut r = Roamer::new(1);
    let mut inp = input(0.0, perch);
    inp.windows = vec![win(1, 400, 500, 800, 400)];
    inp.personality.curiosity = 100;
    inp.seats = false;
    assert!((0..50).all(|_| r.plan_window(perch, &inp, Some(1)).is_none()));
    inp.seats = true;
    assert!(r.plan_window(perch, &inp, Some(1)).is_some());
}

#[test]
fn no_dodge_without_obstacle_small_overlap_or_within_cooldown() {
    let perch = geo().default_perch();
    // bez okna (vypnuté uhýbání / kurzor na drakovi / uživatel neaktivní) nic
    let mut r = Roamer::new(5);
    for k in 0..40 {
        assert_eq!(r.step(&input(k as f64 * 0.5, perch)), RoamStep::Still);
    }
    // okno zakrývá jen roh draka → nevadí
    let corner = Rect {
        x: perch.0 + 150,
        y: perch.1 - 300,
        w: 400,
        h: 320,
    };
    assert!(!blocks(perch, &geo(), corner));
    // přerušení (kurzor na drakovi) prodlevu nuluje
    let mut r = Roamer::new(5);
    for k in 0..10 {
        r.step(&blocked_input(k as f64 * 0.5, perch));
    }
    assert_eq!(r.step(&input(5.0, perch)), RoamStep::Still);
    assert_eq!(r.step(&blocked_input(6.0, perch)), RoamStep::Still);
    assert_eq!(r.step(&blocked_input(11.5, perch)), RoamStep::Still);
    assert!(matches!(
        r.step(&blocked_input(12.0, perch)),
        RoamStep::Move(_)
    ));
    // cooldown: po uhnutí (a přetažení zpátky) dvě minuty nic
    r.go_home(Some(perch), &geo(), &[]);
    for k in 0..200 {
        let t = 13.0 + k as f64 * 0.5;
        assert_eq!(r.step(&blocked_input(t, perch)), RoamStep::Still, "t = {t}");
    }
}

#[test]
fn maximized_window_or_anchored_dragon_does_not_dodge() {
    let perch = geo().default_perch();
    // okno přes celou plochu → není kam uhnout, drak zůstane
    let mut r = Roamer::new(5);
    for k in 0..30 {
        let mut inp = input(k as f64 * 0.5, perch);
        inp.obstacle = Some(geo().area);
        assert_eq!(r.step(&inp), RoamStep::Still);
    }
    // nesmí sám vyrazit (ukotveno, bublina, omezený pohyb) → neuhýbá
    let mut r = Roamer::new(5);
    for k in 0..30 {
        let mut inp = blocked_input(k as f64 * 0.5, perch);
        inp.may_start = false;
        assert_eq!(r.step(&inp), RoamStep::Still);
    }
}

#[test]
fn far_dodge_flies() {
    // okno přes skoro celou šířku, volno jen vlevo
    let perch = geo().default_perch();
    let wide = Rect {
        x: 200,
        y: 300,
        w: 1720,
        h: 732,
    };
    let mut r = Roamer::new(5);
    r.step(&{
        let mut i = input(0.0, perch);
        i.obstacle = Some(wide);
        i
    });
    let mut inp = input(6.0, perch);
    inp.obstacle = Some(wide);
    let RoamStep::Move(f) = r.step(&inp) else {
        panic!();
    };
    assert_eq!(f.phase, Phase::TakeOff);
    let (trip, _) = r.trip.clone().unwrap();
    assert_eq!(trip.legs.len(), 1);
    assert!(trip.legs[0].to.0 + 170 <= 200);
}

#[test]
fn bigger_dragon_walks_faster_so_paws_do_not_slip() {
    // MRK-205: okno 120 % (204 px) – chůze o 20 % rychlejší než při 100 %, let beze změny
    let g = geo();
    let big = Geometry {
        size: (204, 300),
        ..g
    };
    let w100 = leg(LegKind::Walk, (100, 782), (520, 782), 0.0, &g).duration;
    let w120 = leg(LegKind::Walk, (100, 782), (520, 782), 0.0, &big).duration;
    assert!((w100 / w120 - 1.2).abs() < 1e-9, "{w100} / {w120}");
    assert_eq!(
        leg(LegKind::Fly, (100, 782), (520, 782), 0.0, &g).duration,
        leg(LegKind::Fly, (100, 782), (520, 782), 0.0, &big).duration
    );
}

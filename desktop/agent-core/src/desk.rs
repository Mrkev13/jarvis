//! MRK-196: plocha z více monitorů – kde smí okno postavičky být, když monitory mají různé pracovní plochy a DPI,
//! leží vlevo / nad hlavním (záporné souřadnice) nebo se během výletu odpojí.
//!
//! Všechno ve fyzických pixelech obrazovky (stejně jako `roam`). Okno postavičky má stejnou logickou velikost na
//! každém monitoru, takže jeho fyzická velikost se mění s měřítkem DPI monitoru, na kterém je.

use crate::roam::{Geometry, Rect};

/// Monitor: pracovní plocha (bez hlavního panelu) a měřítko DPI.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Monitor {
    pub area: Rect,
    pub scale: f64,
}

/// MRK-196: co běží přes celou obrazovku. Hra / video / aplikace na celé obrazovce zakrývá jen svůj monitor;
/// prezentační režim (nebo když nejde zjistit, kde je) platí všude.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Fullscreen {
    #[default]
    None,
    Everywhere,
    /// celý obdélník monitoru (včetně hlavního panelu), na kterém celá obrazovka běží
    On(Rect),
}

impl Fullscreen {
    /// Má se postavička v okně `window` schovat? Na monitoru s celou obrazovkou ano (rozhoduje střed okna),
    /// na ostatních monitorech zůstává.
    pub fn hides(&self, window: Rect) -> bool {
        match self {
            Fullscreen::None => false,
            Fullscreen::Everywhere => true,
            Fullscreen::On(r) => contains(*r, (window.x + window.w / 2, window.y + window.h / 2)),
        }
    }

    /// Monitor, kam drak nesmí (výlety na sousední monitor, cíl rozběhnutého výletu).
    pub fn avoid(&self) -> Option<Rect> {
        match self {
            Fullscreen::On(r) => Some(*r),
            _ => None,
        }
    }
}

/// Odchylka (px), se kterou pozice ještě „sedí“ na monitoru – zaokrouhlení velikosti okna při přepočtu DPI.
const FIT: i32 = 4;
/// Monitory, jejichž hrany jsou od sebe nejvýš tolik px, na sebe navazují.
const ADJACENT: i32 = 2;

/// Geometrie pro monitor `m`: velikost okna přepočtená z `base` (monitor, na kterém okno teď je) podle DPI.
pub fn geometry_on(m: &Monitor, base: &Geometry) -> Geometry {
    let k = if base.scale > 0.0 {
        m.scale / base.scale
    } else {
        1.0
    };
    Geometry {
        area: m.area,
        size: (
            (f64::from(base.size.0) * k).round() as i32,
            (f64::from(base.size.1) * k).round() as i32,
        ),
        scale: m.scale,
    }
}

fn fits(g: &Geometry, p: (i32, i32)) -> bool {
    let c = g.clamp(p);
    (c.0 - p.0).abs() <= FIT && (c.1 - p.1).abs() <= FIT
}

/// Monitor, na jehož pracovní ploše leží celé okno postavičky s levým horním rohem v `p`.
pub fn monitor_of(p: (i32, i32), base: &Geometry, monitors: &[Monitor]) -> Option<Monitor> {
    monitors
        .iter()
        .copied()
        .find(|m| fits(&geometry_on(m, base), p))
}

/// Je pozice na některém připojeném monitoru? Bez seznamu monitorů (aplikace ho nezná) se nic netvrdí → ano.
pub fn on_desk(p: (i32, i32), base: &Geometry, monitors: &[Monitor]) -> bool {
    monitors.is_empty() || monitor_of(p, base, monitors).is_some()
}

/// Bezpečné místo pro bidýlko: uložené, když se celé vejde na některý monitor; jinak nejbližší místo na
/// nejbližším připojeném monitoru (odpojený monitor, změna rozlišení). Bez uloženého bidýlka výchozí na `base`.
pub fn safe_home(perch: Option<(i32, i32)>, base: &Geometry, monitors: &[Monitor]) -> (i32, i32) {
    let Some(p) = perch else {
        return base.default_perch();
    };
    if monitors.is_empty() {
        return base.clamp(p);
    }
    monitors
        .iter()
        .map(|m| geometry_on(m, base).clamp(p))
        .min_by_key(|c| {
            let (dx, dy) = (i64::from(c.0 - p.0), i64::from(c.1 - p.1));
            dx * dx + dy * dy
        })
        .unwrap_or_else(|| base.clamp(p))
}

fn contains(r: Rect, (x, y): (i32, i32)) -> bool {
    x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h
}

/// Leží celé okno postavičky na pracovních plochách, i když zrovna přechází z monitoru na monitor? Velikost okna
/// podle monitoru pod jeho středem (tam ji Windows při změně DPI přepočítá); rohy a středy horní a dolní hrany
/// musí ležet na některé ploše (žádná mezera mezi monitory ani roh, který chybí).
pub fn covered(p: (i32, i32), base: &Geometry, monitors: &[Monitor]) -> bool {
    let centre = (p.0 + base.size.0 / 2, p.1 + base.size.1 / 2);
    let Some(m) = monitors.iter().find(|m| contains(m.area, centre)) else {
        return false;
    };
    let (w, h) = geometry_on(m, base).size;
    let (r, b) = (p.0 + w - 1, p.1 + h - 1);
    let mid = p.0 + w / 2;
    [(p.0, p.1), (r, p.1), (p.0, b), (r, b), (mid, p.1), (mid, b)]
        .into_iter()
        .all(|q| monitors.iter().any(|m| contains(m.area, q)))
}

/// Na kterou stranu od `cur` monitor `m` navazuje: -1 vlevo, 1 vpravo, 0 nad / pod; `None` = nesousedí.
pub fn side(cur: &Monitor, m: &Monitor) -> Option<i8> {
    let (a, b) = (cur.area, m.area);
    let v_overlap = a.y.max(b.y) < (a.y + a.h).min(b.y + b.h);
    let h_overlap = a.x.max(b.x) < (a.x + a.w).min(b.x + b.w);
    if v_overlap && (b.x - (a.x + a.w)).abs() <= ADJACENT {
        Some(1)
    } else if v_overlap && ((b.x + b.w) - a.x).abs() <= ADJACENT {
        Some(-1)
    } else if h_overlap
        && ((b.y - (a.y + a.h)).abs() <= ADJACENT || ((b.y + b.h) - a.y).abs() <= ADJACENT)
    {
        Some(0)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(x: i32, y: i32, w: i32, h: i32, scale: f64) -> Monitor {
        Monitor {
            area: Rect { x, y, w, h },
            scale,
        }
    }

    fn base() -> Geometry {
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

    #[test]
    fn window_size_follows_monitor_dpi() {
        let g = geometry_on(&mon(-2560, 0, 2560, 1392, 1.5), &base());
        assert_eq!(g.size, (255, 375));
        assert_eq!(g.scale, 1.5);
        // a zpátky z 150 % na 100 %
        let back = geometry_on(&mon(0, 0, 1920, 1032, 1.0), &g);
        assert_eq!(back.size, (170, 250));
    }

    #[test]
    fn position_belongs_to_monitor_even_with_negative_coordinates() {
        let ms = [
            mon(0, 0, 1920, 1032, 1.0),
            mon(-1920, -300, 1920, 1040, 1.25),
        ];
        let b = base();
        // pravý dolní roh levého monitoru (okno 213×313 při 125 %)
        let p = (-213 - 10, -300 + 1040 - 313);
        assert_eq!(monitor_of(p, &b, &ms), Some(ms[1]));
        assert!(on_desk(p, &b, &ms));
        // napůl mimo oba monitory
        assert!(!on_desk((-100, 900), &b, &ms));
        // bez seznamu monitorů se nic netvrdí
        assert!(on_desk((-100, 900), &b, &[]));
    }

    #[test]
    fn safe_home_moves_perch_from_disconnected_monitor_to_nearest_one() {
        let b = base();
        let ms = [mon(0, 0, 1920, 1032, 1.0)];
        // bidýlko bylo na monitoru vpravo, který je pryč
        assert_eq!(safe_home(Some((2500, 782)), &b, &ms), (1920 - 170, 782));
        // bidýlko na připojeném monitoru zůstává
        assert_eq!(safe_home(Some((400, 782)), &b, &ms), (400, 782));
        assert_eq!(safe_home(None, &b, &ms), b.default_perch());
        // monitor vlevo (záporné x) je blíž než hlavní
        let two = [ms[0], mon(-1920, 0, 1920, 1032, 1.0)];
        assert_eq!(safe_home(Some((-2500, 500)), &b, &two), (-1920, 500));
    }

    #[test]
    fn window_crossing_between_monitors_must_be_fully_on_screens() {
        let b = base();
        // dva monitory vedle sebe, pravý je nižší a níž posunutý
        let ms = [mon(0, 0, 1920, 1032, 1.0), mon(1920, 200, 1280, 800, 1.0)];
        // přes hranici ve výšce, kde jsou oba → v pořádku
        assert!(covered((1850, 400), &b, &ms));
        // přes hranici nad horním okrajem pravého monitoru → roh by visel do prázdna
        assert!(!covered((1850, 100), &b, &ms));
        // celé okno na jednom monitoru
        assert!(covered((100, 100), &b, &ms));
        // úplně mimo
        assert!(!covered((5000, 100), &b, &ms));
    }

    #[test]
    fn fullscreen_hides_dragon_only_on_its_monitor() {
        let right = Rect {
            x: 1920,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let on_main = Rect {
            x: 1700,
            y: 780,
            w: 170,
            h: 250,
        };
        let on_right = Rect { x: 2500, ..on_main };
        // video přes celou obrazovku na pravém monitoru
        let fs = Fullscreen::On(right);
        assert!(!fs.hides(on_main));
        assert!(fs.hides(on_right));
        assert_eq!(fs.avoid(), Some(right));
        // prezentace platí všude, nic = nikde
        assert!(Fullscreen::Everywhere.hides(on_main));
        assert_eq!(Fullscreen::Everywhere.avoid(), None);
        assert!(!Fullscreen::None.hides(on_right));
    }

    #[test]
    fn neighbours_left_right_and_above() {
        let main = mon(0, 0, 1920, 1032, 1.0);
        assert_eq!(side(&main, &mon(1920, 0, 1920, 1032, 1.0)), Some(1));
        assert_eq!(side(&main, &mon(-2560, -200, 2560, 1392, 1.5)), Some(-1));
        // nad hlavním (Windows: pracovní plocha horního končí tam, kde začíná dolní monitor)
        assert_eq!(side(&main, &mon(0, -1080, 1920, 1080, 1.0)), Some(0));
        // mezera mezi monitory / jen rohem
        assert_eq!(side(&main, &mon(2000, 0, 1920, 1032, 1.0)), None);
        assert_eq!(side(&main, &mon(1920, 1032, 1920, 1032, 1.0)), None);
    }
}

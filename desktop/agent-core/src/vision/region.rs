//! MRK-211 (Vision 5): výřez obrazovky. Průhledné okno přes jeden monitor, tažením obdélník, Esc = zrušit.
//! Výřez = snímek monitoru oříznutý na obdélník (fyzické pixely podle DPI monitoru). Projde stejnou místní
//! ochranou jako snímek okna: **každé okno, které výřez protíná**, se zkontroluje proti zakázaným oknům, okno
//! Jarvise (kromě draka) výřez zablokuje a okno, o kterém nejde nic zjistit, taky (fail closed). Pak OCR a náhled.

use super::guard::{blocked, protect, OcrLine, Protection, WindowInfo};
use super::Frame;

/// Nejmenší výřez (fyzické px) – menší je nejspíš omylem kliknutí.
pub const MIN_SIDE: i32 = 16;

/// Obdélník ve fyzických pixelech obrazovky (virtuální plocha, může mít záporné souřadnice).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Area {
    pub fn intersects(&self, o: &Area) -> bool {
        self.x < o.x + o.w && o.x < self.x + self.w && self.y < o.y + o.h && o.y < self.y + self.h
    }
}

/// Tažení v okně výběru (CSS px od levého horního rohu okna) → výřez ve fyzických pixelech obrazovky.
/// `scale` = DPI měřítko monitoru (okno výběru leží celé na něm), `monitor` = jeho plocha ve fyzických px.
/// Oříznuto na monitor; moc malé nebo nesmyslné → None.
pub fn from_drag(a: (f64, f64), b: (f64, f64), scale: f64, monitor: Area) -> Option<Area> {
    if ![a.0, a.1, b.0, b.1, scale].iter().all(|v| v.is_finite()) || scale <= 0.0 {
        return None;
    }
    let px = |v: f64, origin: i32, size: i32, up: bool| {
        let p = if up {
            (v * scale).ceil()
        } else {
            (v * scale).floor()
        };
        (p.clamp(0.0, f64::from(size)) as i32) + origin
    };
    let x0 = px(a.0.min(b.0), monitor.x, monitor.w, false);
    let x1 = px(a.0.max(b.0), monitor.x, monitor.w, true);
    let y0 = px(a.1.min(b.1), monitor.y, monitor.h, false);
    let y1 = px(a.1.max(b.1), monitor.y, monitor.h, true);
    let area = Area {
        x: x0,
        y: y0,
        w: x1 - x0,
        h: y1 - y0,
    };
    (area.w >= MIN_SIDE && area.h >= MIN_SIDE).then_some(area)
}

/// Ořízne snímek monitoru (`monitor` = jeho plocha) na výřez. Chyba, když výřez na monitoru neleží.
pub fn crop(frame: &Frame, monitor: Area, area: Area) -> Result<Frame, String> {
    let (ox, oy) = (area.x - monitor.x, area.y - monitor.y);
    if ox < 0
        || oy < 0
        || area.w <= 0
        || area.h <= 0
        || (ox + area.w) as u32 > frame.width
        || (oy + area.h) as u32 > frame.height
    {
        return Err("Výřez není celý na jednom monitoru – vyber ho znovu.".into());
    }
    let (fw, w) = (frame.width as usize, area.w as usize);
    let mut rgba = Vec::with_capacity(w * area.h as usize * 4);
    for y in oy as usize..(oy + area.h) as usize {
        let start = (y * fw + ox as usize) * 4;
        rgba.extend_from_slice(&frame.rgba[start..start + w * 4]);
    }
    Frame::new(area.w as u32, area.h as u32, rgba)
}

/// Okno, které výřez protíná (z výčtu oken v okamžiku snímku).
#[derive(Debug, Clone, PartialEq)]
pub struct RegionWindow {
    pub area: Area,
    /// None = nejde zjistit (proces nejde otevřít…) → výřez se neudělá
    pub info: Option<WindowInfo>,
    /// okno Jarvise (chat, nastavení, náhled…); drak sám se do výčtu nedává
    pub own: bool,
}

/// Zablokuje výřez některé z oken, které protíná? Vrací důvod pro uživatele.
pub fn blocked_region(area: Area, windows: &[RegionWindow], user: &[String]) -> Option<String> {
    for w in windows.iter().filter(|w| w.area.intersects(&area)) {
        if w.own {
            return Some(
                "Ve výřezu je okno Jarvise (chat, nastavení…) – Jarvis sám sebe nefotí. Odsuň ho a zkus to znovu."
                    .into(),
            );
        }
        if let Some(why) = blocked(w.info.as_ref(), user) {
            return Some(why.replace("Tohle okno", "Okno ve výřezu"));
        }
    }
    None
}

/// Odmítnutí, když výčet oken ve výřezu není úplný (chyba Windows API) – vynechané okno může být zakázané.
pub const INCOMPLETE_WINDOWS: &str =
    "Nepodařilo se zjistit všechna okna ve výřezu – kvůli ochraně se nic nevyfotí. Zkus to znovu.";

/// Výřez s ochranou: když výčet oken selhal nebo výřez protíná zakázané / neznámé okno či okno Jarvise, monitor
/// se **nevyfotí** (capture se nezavolá). Jinak ořez, OCR a automatické zakrytí – stejně jako u snímku okna.
pub fn guarded_region_shot(
    area: Area,
    monitor: Area,
    windows: Result<Vec<RegionWindow>, String>,
    user: &[String],
    capture_monitor: impl FnOnce() -> Result<Frame, String>,
    ocr: impl FnOnce(&Frame) -> Result<Vec<OcrLine>, String>,
) -> Result<(Frame, Protection), String> {
    let windows = windows.map_err(|_| INCOMPLETE_WINDOWS.to_string())?;
    if let Some(why) = blocked_region(area, &windows, user) {
        return Err(why);
    }
    let full = capture_monitor()?;
    let mut frame = crop(&full, monitor, area)?;
    drop(full); // zbytek monitoru se hned zahodí
    let lines = ocr(&frame);
    let protection = protect(&mut frame, lines);
    Ok((frame, protection))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const MON: Area = Area {
        x: -1920,
        y: 0,
        w: 1920,
        h: 1080,
    };

    fn info(process: &str, title: &str) -> Option<WindowInfo> {
        Some(WindowInfo {
            process: process.into(),
            class: String::new(),
            title: title.into(),
        })
    }

    fn window(x: i32, y: i32, w: i32, h: i32, info: Option<WindowInfo>) -> RegionWindow {
        RegionWindow {
            area: Area { x, y, w, h },
            info,
            own: false,
        }
    }

    fn gradient(w: u32, h: u32) -> Frame {
        let mut rgba = Vec::new();
        for y in 0..h {
            for x in 0..w {
                rgba.extend_from_slice(&[x as u8, y as u8, 0, 255]);
            }
        }
        Frame::new(w, h, rgba).unwrap()
    }

    #[test]
    fn drag_becomes_physical_pixels_on_the_monitor() {
        // monitor vlevo od hlavního (záporné x), DPI 150 %: 100 CSS px = 150 fyzických
        let a = from_drag((100.0, 50.0), (10.0, 10.0), 1.5, MON).unwrap();
        assert_eq!(
            a,
            Area {
                x: -1920 + 15,
                y: 15,
                w: 135,
                h: 60
            }
        );
        // přetažení za okraj se ořízne na monitor
        let b = from_drag((-50.0, -50.0), (5000.0, 5000.0), 1.0, MON).unwrap();
        assert_eq!(b, MON);
        // klik / malý tah / nesmysl → nic
        assert!(from_drag((10.0, 10.0), (12.0, 40.0), 1.0, MON).is_none());
        assert!(from_drag((f64::NAN, 0.0), (100.0, 100.0), 1.0, MON).is_none());
        assert!(from_drag((0.0, 0.0), (100.0, 100.0), 0.0, MON).is_none());
    }

    #[test]
    fn crop_takes_exactly_the_area() {
        let mon = Area {
            x: 100,
            y: 200,
            w: 64,
            h: 48,
        };
        let f = crop(
            &gradient(64, 48),
            mon,
            Area {
                x: 110,
                y: 205,
                w: 20,
                h: 30,
            },
        )
        .unwrap();
        assert_eq!((f.width, f.height), (20, 30));
        assert_eq!(&f.rgba[..4], &[10, 5, 0, 255]);
        let last = f.rgba.len() - 4;
        assert_eq!(&f.rgba[last..], &[29, 34, 0, 255]);
        // mimo monitor → chyba
        let out = Area {
            x: 150,
            y: 205,
            w: 20,
            h: 10,
        };
        assert!(crop(&gradient(64, 48), mon, out).is_err());
    }

    #[test]
    fn every_intersected_window_is_checked() {
        let area = Area {
            x: 100,
            y: 100,
            w: 300,
            h: 200,
        };
        let ok = window(0, 0, 800, 600, info("Code.exe", "main.rs"));
        let bank = window(
            350,
            250,
            400,
            300,
            info("msedge.exe", "Internetové bankovnictví"),
        );
        let far = window(1000, 1000, 100, 100, info("KeePass.exe", ""));
        // bankovnictví jen okrajem zasahuje do výřezu → blokuje
        assert!(blocked_region(area, &[ok.clone(), bank.clone()], &[]).is_some());
        // zakázané okno mimo výřez nevadí
        assert!(blocked_region(area, &[ok.clone(), far], &[]).is_none());
        // neznámé okno ve výřezu = fail closed
        assert!(blocked_region(area, &[ok.clone(), window(120, 120, 10, 10, None)], &[]).is_some());
        // okno Jarvise ve výřezu
        let own = RegionWindow {
            own: true,
            ..window(90, 90, 50, 50, info("jarvis-agent.exe", ""))
        };
        let why = blocked_region(area, &[ok.clone(), own], &[]).unwrap();
        assert!(why.contains("Jarvise"));
        // vlastní seznam
        let user = vec!["Signal".to_string()];
        let signal = window(200, 200, 50, 50, info("Signal.exe", ""));
        assert!(blocked_region(area, &[ok, signal], &user).is_some());
    }

    #[test]
    fn blocked_region_is_never_captured() {
        let captured = Cell::new(0);
        let area = Area {
            x: -1800,
            y: 100,
            w: 200,
            h: 100,
        };
        let finance = window(
            -1900,
            0,
            900,
            700,
            info("chrome.exe", "Finance · Standa Hub"),
        );
        let r = guarded_region_shot(
            area,
            MON,
            Ok(vec![finance]),
            &[],
            || {
                captured.set(captured.get() + 1);
                Ok(gradient(1920, 1080))
            },
            |_| Ok(vec![]),
        );
        assert!(r.is_err());
        assert_eq!(captured.get(), 0);
        // povolený výřez: ořez + OCR jen nad výřezem
        let ocr_size = Cell::new((0, 0));
        let (frame, p) = guarded_region_shot(
            area,
            MON,
            Ok(vec![window(-1900, 0, 900, 700, info("Code.exe", "x"))]),
            &[],
            || Ok(gradient(1920, 1080)),
            |f| {
                ocr_size.set((f.width, f.height));
                Ok(vec![])
            },
        )
        .unwrap();
        assert_eq!((frame.width, frame.height), (200, 100));
        assert_eq!(ocr_size.get(), (200, 100));
        assert!(p.blocked.is_none());
        // OCR selže → výřez se ukáže, ale odeslat nepůjde
        let (_, p) = guarded_region_shot(
            area,
            MON,
            Ok(vec![]),
            &[],
            || Ok(gradient(1920, 1080)),
            |_| Err("chybí jazyk.".into()),
        )
        .unwrap();
        assert!(p.blocked.is_some());
    }
    #[test]
    fn incomplete_window_list_never_captures() {
        // Codex review #320: selhání výčtu oken (EnumWindows / hranice okna) = nic se nevyfotí
        let captured = Cell::new(0);
        let ocred = Cell::new(0);
        let area = Area {
            x: -1800,
            y: 100,
            w: 200,
            h: 100,
        };
        let r = guarded_region_shot(
            area,
            MON,
            Err("hranice 1 oken".into()),
            &[],
            || {
                captured.set(captured.get() + 1);
                Ok(gradient(1920, 1080))
            },
            |_| {
                ocred.set(ocred.get() + 1);
                Ok(vec![])
            },
        );
        assert_eq!(r.unwrap_err(), INCOMPLETE_WINDOWS);
        assert_eq!((captured.get(), ocred.get()), (0, 0));
    }
}

//! MRK-198: průchozí kliknutí přes průhledné části okna postavičky. Postavička (mascot-hit.js) pošle hrubou masku
//! „kde je drak a bublina“ v CSS px; aplikace podle polohy kurzoru přepíná, jestli okno zachytává myš. Nad drakem
//! jde kliknout, pohladit i přetáhnout, všude jinde jdou kliky do okna pod ním. Čistá logika (testy na Linuxu).

use serde::Deserialize;

/// Největší maska, kterou aplikace přijme (okno 170 × 250 při buňce 6 px má ~1200 buněk).
const MAX_CELLS: usize = 20_000;

/// Maska z postavičky: `bits` = „0“/„1“ po řádcích shora, buňka `cell` CSS px.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct HitMaskIn {
    pub cols: u32,
    pub rows: u32,
    pub cell: f64,
    pub bits: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HitMask {
    cols: usize,
    rows: usize,
    cell: f64,
    bits: Vec<bool>,
}

impl HitMask {
    /// Ověří rozměry a obsah; nesmyslná maska = chyba (aplikace pak nechá okno celé klikatelné).
    pub fn parse(m: &HitMaskIn) -> Result<Self, String> {
        let (cols, rows) = (m.cols as usize, m.rows as usize);
        let cells = cols.saturating_mul(rows);
        if cols == 0 || rows == 0 || cells > MAX_CELLS {
            return Err("neplatný rozměr masky".into());
        }
        if !(m.cell.is_finite() && (1.0..=64.0).contains(&m.cell)) {
            return Err("neplatná velikost buňky".into());
        }
        if m.bits.len() != cells {
            return Err("délka masky nesedí".into());
        }
        let bits = m
            .bits
            .bytes()
            .map(|b| match b {
                b'1' => Ok(true),
                b'0' => Ok(false),
                _ => Err("maska obsahuje neplatný znak".to_string()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            cols,
            rows,
            cell: m.cell,
            bits,
        })
    }

    /// Je na bodu (CSS px od levého horního rohu okna) drak nebo bublina? Mimo masku = ne.
    pub fn hit(&self, x: f64, y: f64) -> bool {
        if !(x.is_finite() && y.is_finite()) || x < 0.0 || y < 0.0 {
            return false;
        }
        let (c, r) = ((x / self.cell) as usize, (y / self.cell) as usize);
        c < self.cols && r < self.rows && self.bits[r * self.cols + c]
    }
}

/// Má okno zachytávat myš? Kurzor v obrazovkových (fyzických) px, okno na `win_pos`, měřítko DPI `scale`.
/// Bez masky (postavička ji ještě neposlala) je okno klikatelné celé – jako dřív.
pub fn captures(
    mask: Option<&HitMask>,
    cursor: (f64, f64),
    win_pos: (i32, i32),
    scale: f64,
) -> bool {
    let Some(mask) = mask else {
        return true;
    };
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let x = (cursor.0 - f64::from(win_pos.0)) / scale;
    let y = (cursor.1 - f64::from(win_pos.1)) / scale;
    mask.hit(x, y)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mask(cols: u32, rows: u32, bits: &str) -> HitMask {
        HitMask::parse(&HitMaskIn {
            cols,
            rows,
            cell: 10.0,
            bits: bits.into(),
        })
        .unwrap()
    }

    #[test]
    fn parse_rejects_bad_masks() {
        let ok = HitMaskIn {
            cols: 2,
            rows: 2,
            cell: 6.0,
            bits: "0110".into(),
        };
        assert!(HitMask::parse(&ok).is_ok());
        for bad in [
            HitMaskIn {
                bits: "011".into(),
                ..ok.clone()
            },
            HitMaskIn {
                bits: "01x0".into(),
                ..ok.clone()
            },
            HitMaskIn {
                cols: 0,
                bits: String::new(),
                ..ok.clone()
            },
            HitMaskIn {
                cell: f64::NAN,
                ..ok.clone()
            },
            HitMaskIn {
                cell: 0.0,
                ..ok.clone()
            },
            HitMaskIn {
                cols: 1000,
                rows: 1000,
                bits: "0".repeat(1_000_000),
                ..ok.clone()
            },
        ] {
            assert!(HitMask::parse(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn hit_follows_cells_and_ignores_outside() {
        // 3 × 2: drak jen uprostřed horního řádku
        let m = mask(3, 2, "010000");
        assert!(m.hit(15.0, 5.0));
        assert!(!m.hit(5.0, 5.0));
        assert!(!m.hit(15.0, 15.0));
        assert!(!m.hit(-1.0, 5.0));
        assert!(!m.hit(35.0, 5.0), "za pravým okrajem");
        assert!(!m.hit(f64::NAN, 5.0));
    }

    #[test]
    fn captures_maps_screen_to_window_with_dpi() {
        let m = mask(3, 2, "010000");
        // okno na (100, 200), měřítko 1,5: CSS (15, 5) = obrazovka (122.5, 207.5)
        assert!(captures(Some(&m), (122.5, 207.5), (100, 200), 1.5));
        assert!(!captures(Some(&m), (105.0, 207.5), (100, 200), 1.5));
        assert!(
            !captures(Some(&m), (50.0, 50.0), (100, 200), 1.5),
            "mimo okno"
        );
        // bez masky celé okno jako dřív
        assert!(captures(None, (105.0, 207.5), (100, 200), 1.5));
        // nesmyslné měřítko = 1
        assert!(captures(Some(&m), (115.0, 205.0), (100, 200), 0.0));
    }
}

//! MRK-209: obrazová část „Ukázat Jarvisovi“ – snímek v paměti, zmenšení, vypálení zakrytí a JPEG pro Hub.

use base64::Engine;
use serde::{Deserialize, Serialize};

use super::{MAX_IMAGE_B64, MAX_SIDE};

/// Kvality JPEG, které se zkusí postupně, než se obrázek vejde do limitu.
const QUALITIES: [u8; 3] = [80, 65, 50];

/// Snímek v paměti: RGBA, 8 bitů na kanál, řádky bez výplně.
#[derive(Clone, PartialEq)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl std::fmt::Debug for Frame {
    // obsah snímku se nikdy nevypisuje (ani v logu testů)
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Frame({}×{})", self.width, self.height)
    }
}

impl Frame {
    pub fn new(width: u32, height: u32, rgba: Vec<u8>) -> Result<Frame, String> {
        if width == 0 || height == 0 {
            return Err("Okno nemá žádnou plochu.".into());
        }
        if rgba.len() != width as usize * height as usize * 4 {
            return Err("Snímek má neplatnou velikost.".into());
        }
        Ok(Frame {
            width,
            height,
            rgba,
        })
    }

    /// Z mapované textury Windows (BGRA, řádky po `stride` bajtech). Alfa se zahodí (okno je neprůhledné).
    pub fn from_bgra(width: u32, height: u32, stride: usize, bgra: &[u8]) -> Result<Frame, String> {
        let row = width as usize * 4;
        if width == 0 || height == 0 {
            return Err("Okno nemá žádnou plochu.".into());
        }
        if stride < row || bgra.len() < stride * (height as usize - 1) + row {
            return Err("Snímek má neplatnou velikost.".into());
        }
        let mut rgba = Vec::with_capacity(row * height as usize);
        for y in 0..height as usize {
            for px in bgra[y * stride..y * stride + row].as_chunks::<4>().0 {
                rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
        }
        Frame::new(width, height, rgba)
    }
}

/// Zmenší snímek tak, aby delší strana byla nejvýš `max_side` (průměr plochy – text zůstane čitelný).
pub fn downscale(frame: Frame, max_side: u32) -> Frame {
    let longer = frame.width.max(frame.height);
    if longer <= max_side || max_side == 0 {
        return frame;
    }
    let scale = f64::from(max_side) / f64::from(longer);
    let nw = ((f64::from(frame.width) * scale).round() as u32).clamp(1, max_side);
    let nh = ((f64::from(frame.height) * scale).round() as u32).clamp(1, max_side);
    let (w, h) = (frame.width as usize, frame.height as usize);
    let mut out = Vec::with_capacity(nw as usize * nh as usize * 4);
    for ny in 0..nh as usize {
        let y0 = ny * h / nh as usize;
        let y1 = ((ny + 1) * h / nh as usize).max(y0 + 1);
        for nx in 0..nw as usize {
            let x0 = nx * w / nw as usize;
            let x1 = ((nx + 1) * w / nw as usize).max(x0 + 1);
            let mut sum = [0u32; 3];
            for y in y0..y1 {
                let start = (y * w + x0) * 4;
                for px in frame.rgba[start..start + (x1 - x0) * 4].as_chunks::<4>().0 {
                    sum[0] += u32::from(px[0]);
                    sum[1] += u32::from(px[1]);
                    sum[2] += u32::from(px[2]);
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u32;
            out.extend_from_slice(&[
                (sum[0] / n) as u8,
                (sum[1] / n) as u8,
                (sum[2] / n) as u8,
                255,
            ]);
        }
    }
    Frame {
        width: nw,
        height: nh,
        rgba: out,
    }
}

/// Zakrytí z okna náhledu: obdélník jako podíl šířky a výšky snímku (0–1), nezávisle na zmenšení náhledu.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
pub struct Cover {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Cover {
    /// Pixely snímku, které zakrytí pokrývá – zaokrouhleno **ven** (nic na hraně neprosvitne), oříznuto na snímek.
    /// None = prázdné, mimo snímek nebo nesmyslné čísla.
    fn pixels(&self, width: u32, height: u32) -> Option<(usize, usize, usize, usize)> {
        if ![self.x, self.y, self.w, self.h]
            .iter()
            .all(|v| v.is_finite())
            || self.w <= 0.0
            || self.h <= 0.0
        {
            return None;
        }
        let (fw, fh) = (f64::from(width), f64::from(height));
        let x0 = (self.x * fw).floor().clamp(0.0, fw) as usize;
        let y0 = (self.y * fh).floor().clamp(0.0, fh) as usize;
        let x1 = ((self.x + self.w) * fw).ceil().clamp(0.0, fw) as usize;
        let y1 = ((self.y + self.h) * fh).ceil().clamp(0.0, fh) as usize;
        (x1 > x0 && y1 > y0).then_some((x0, y0, x1, y1))
    }
}

/// Vypálí zakrytí do pixelů (černá). Vrací počet zakrytí, která opravdu něco zakryla.
pub fn burn(frame: &mut Frame, covers: &[Cover]) -> usize {
    let mut done = 0;
    let w = frame.width as usize;
    for c in covers {
        let Some((x0, y0, x1, y1)) = c.pixels(frame.width, frame.height) else {
            continue;
        };
        for y in y0..y1 {
            for px in frame.rgba[(y * w + x0) * 4..(y * w + x1) * 4]
                .as_chunks_mut::<4>()
                .0
            {
                *px = [0, 0, 0, 255];
            }
        }
        done += 1;
    }
    done
}

/// JPEG (bez metadat). Chyba jen při neplatných rozměrech.
pub fn encode_jpeg(frame: &Frame, quality: u8) -> Result<Vec<u8>, String> {
    let (w, h) = (
        u16::try_from(frame.width).map_err(|_| "Snímek je moc velký.".to_string())?,
        u16::try_from(frame.height).map_err(|_| "Snímek je moc velký.".to_string())?,
    );
    let mut out = Vec::new();
    jpeg_encoder::Encoder::new(&mut out, quality)
        .encode(&frame.rgba, w, h, jpeg_encoder::ColorType::Rgba)
        .map_err(|_| "Snímek nejde převést na obrázek.".to_string())?;
    Ok(out)
}

/// Obrázek pro Hub: base64 JPEG do limitu. Když se nevejde ani v nejnižší kvalitě, zmenší se.
pub fn encode_for_hub(frame: Frame) -> Result<String, String> {
    let mut frame = downscale(frame, MAX_SIDE);
    loop {
        for q in QUALITIES {
            let b64 = base64::engine::general_purpose::STANDARD.encode(encode_jpeg(&frame, q)?);
            if b64.len() <= MAX_IMAGE_B64 {
                return Ok(b64);
            }
        }
        let longer = frame.width.max(frame.height);
        if longer <= 256 {
            return Err("Snímek je moc velký ani po zmenšení.".into());
        }
        frame = downscale(frame, longer * 3 / 4);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn white(w: u32, h: u32) -> Frame {
        Frame::new(w, h, vec![255; (w * h * 4) as usize]).unwrap()
    }

    fn pixel(f: &Frame, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * f.width + x) * 4) as usize;
        f.rgba[i..i + 4].try_into().unwrap()
    }

    #[test]
    fn covers_are_burned_into_pixels_rounded_outward() {
        let mut f = white(10, 10);
        let n = burn(
            &mut f,
            &[
                Cover {
                    x: 0.15,
                    y: 0.15,
                    w: 0.2,
                    h: 0.2,
                },
                // mimo snímek, nulové a nesmyslné → nic
                Cover {
                    x: 2.0,
                    y: 2.0,
                    w: 0.5,
                    h: 0.5,
                },
                Cover {
                    x: 0.5,
                    y: 0.5,
                    w: 0.0,
                    h: 0.3,
                },
                Cover {
                    x: f64::NAN,
                    y: 0.0,
                    w: 1.0,
                    h: 1.0,
                },
            ],
        );
        assert_eq!(n, 1);
        // 0,15–0,35 z 10 px → pixely 1..4 (ven zaokrouhleno), včetně krajů
        for (x, y) in [(1, 1), (3, 3), (1, 3), (3, 1)] {
            assert_eq!(pixel(&f, x, y), [0, 0, 0, 255], "({x},{y})");
        }
        for (x, y) in [(0, 0), (4, 4), (0, 2), (2, 4)] {
            assert_eq!(pixel(&f, x, y), [255, 255, 255, 255], "({x},{y})");
        }
        // přesah přes okraj se ořízne
        let mut g = white(4, 4);
        assert_eq!(
            burn(
                &mut g,
                &[Cover {
                    x: -0.5,
                    y: 0.5,
                    w: 2.0,
                    h: 2.0
                }]
            ),
            1
        );
        assert_eq!(pixel(&g, 0, 3), [0, 0, 0, 255]);
        assert_eq!(pixel(&g, 3, 1), [255, 255, 255, 255]);
    }

    #[test]
    fn bgra_rows_with_padding_become_rgba() {
        // 2×2, stride 12 (4 bajty výplně na řádek)
        let bgra = [
            1, 2, 3, 0, 4, 5, 6, 0, 9, 9, 9, 9, //
            7, 8, 9, 0, 10, 11, 12, 0, 9, 9, 9, 9,
        ];
        let f = Frame::from_bgra(2, 2, 12, &bgra).unwrap();
        assert_eq!(pixel(&f, 0, 0), [3, 2, 1, 255]);
        assert_eq!(pixel(&f, 1, 1), [12, 11, 10, 255]);
        assert!(Frame::from_bgra(2, 2, 4, &bgra).is_err(), "stride < řádek");
        assert!(Frame::from_bgra(0, 2, 12, &bgra).is_err());
        assert!(Frame::from_bgra(2, 3, 12, &bgra).is_err(), "málo dat");
    }
}

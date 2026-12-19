// MRK-198: maska „kde je drak“ pro průchozí kliknutí. Okno postavičky je průhledné; agent podle masky přepíná,
// jestli okno zachytává myš (nad drakem a bublinou) nebo ji pouští do okna pod ním (všude jinde).
// Čisté funkce bez DOM – testy v scripts/dragon/dragon.test.mjs.

/** Velikost buňky masky v CSS px. */
export const CELL = 6;
/** Pixel modelu se počítá jako „drak“ od téhle průhlednosti (0–255). */
export const ALPHA_MIN = 40;

export function emptyMask(width, height, cell = CELL) {
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  return { cols, rows, cell, bits: new Uint8Array(cols * rows) };
}

/** Označí obdélník v CSS px (bublina, SVG postavička bez WebGL). */
export function markRect(mask, x, y, w, h) {
  if (!(w > 0 && h > 0)) return mask;
  const c0 = Math.max(0, Math.floor(x / mask.cell));
  const c1 = Math.min(mask.cols - 1, Math.ceil((x + w) / mask.cell) - 1);
  const r0 = Math.max(0, Math.floor(y / mask.cell));
  const r1 = Math.min(mask.rows - 1, Math.ceil((y + h) / mask.cell) - 1);
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) mask.bits[r * mask.cols + c] = 1;
  return mask;
}

/**
 * Označí buňky, kde je vidět model. `pixels` = RGBA z gl.readPixels (řádky odspodu), `bw × bh` = rozměr bufferu,
 * plátno leží v okně na (`ox`, `oy`) s CSS rozměrem `cssW × cssH`. Každá buňka se ověří v mřížce 3 × 3 bodů.
 */
export function markAlpha(mask, pixels, bw, bh, ox, oy, cssW, cssH, alphaMin = ALPHA_MIN) {
  if (!(bw > 0 && bh > 0 && cssW > 0 && cssH > 0) || pixels.length < bw * bh * 4) return mask;
  const sx = bw / cssW;
  const sy = bh / cssH;
  for (let r = 0; r < mask.rows; r++) {
    for (let c = 0; c < mask.cols; c++) {
      const i = r * mask.cols + c;
      if (mask.bits[i]) continue;
      hit: for (let j = 0; j < 3; j++) {
        for (let k = 0; k < 3; k++) {
          const x = (c + (k + 0.5) / 3) * mask.cell - ox;
          const y = (r + (j + 0.5) / 3) * mask.cell - oy;
          if (x < 0 || y < 0 || x >= cssW || y >= cssH) continue;
          const px = Math.min(bw - 1, Math.floor(x * sx));
          const py = bh - 1 - Math.min(bh - 1, Math.floor(y * sy)); // readPixels: řádky odspodu
          if (pixels[(py * bw + px) * 4 + 3] >= alphaMin) {
            mask.bits[i] = 1;
            break hit;
          }
        }
      }
    }
  }
  return mask;
}

/** Rozšíří masku o jednu buňku – okraj draka (antialiasing, pohyb mezi snímky) jde chytit pohodlně. */
export function dilate(mask) {
  const { cols, rows, bits } = mask;
  const out = new Uint8Array(bits.length);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!bits[r * cols + c]) continue;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr >= 0 && rr < rows && cc >= 0 && cc < cols) out[rr * cols + cc] = 1;
        }
      }
    }
  }
  return { ...mask, bits: out };
}

/** Zápis pro agenta: řetězec „0/1“ po řádcích (shora). */
export function encode(mask) {
  return { cols: mask.cols, rows: mask.rows, cell: mask.cell, bits: Array.from(mask.bits, (b) => (b ? "1" : "0")).join("") };
}

import { SIXEL_COLOR_REGISTERS } from './constants';

/**
 * Standard VT340 16-color default palette (RGB 0..255).
 * Registers 0..15 match xterm/DEC VT340 defaults.
 */
const VT340_16: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0],       // 0: black
  [51, 51, 204],   // 1: blue
  [204, 33, 33],   // 2: red
  [51, 204, 51],   // 3: green
  [204, 51, 204],  // 4: magenta
  [51, 204, 204],  // 5: cyan
  [204, 204, 51],  // 6: yellow
  [135, 135, 135], // 7: dark gray
  [66, 66, 66],    // 8: darker gray
  [84, 84, 153],   // 9: soft blue
  [153, 66, 66],   // 10: soft red
  [84, 153, 84],   // 11: soft green
  [153, 84, 153],  // 12: soft magenta
  [84, 153, 153],  // 13: soft cyan
  [153, 153, 84],  // 14: soft yellow
  [204, 204, 204], // 15: light gray
];

/**
 * Allocate and initialize a Sixel color register table (`SIXEL_COLOR_REGISTERS * 3` RGB bytes).
 * - 0..15: VT340 defaults
 * - 16..231: xterm 6x6x6 color cube
 * - 232..255: xterm grayscale ramp
 * - 256..1023: black (0, 0, 0)
 */
export function createDefaultSixelPalette(): Uint8Array {
  const pal = new Uint8Array(SIXEL_COLOR_REGISTERS * 3);

  for (let i = 0; i < VT340_16.length; i++) {
    const [r, g, b] = VT340_16[i];
    pal[i * 3] = r;
    pal[i * 3 + 1] = g;
    pal[i * 3 + 2] = b;
  }

  // xterm 6x6x6 color cube (16..231)
  const levels = [0, 95, 135, 175, 215, 255];
  let idx = 16;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        pal[idx * 3] = levels[r];
        pal[idx * 3 + 1] = levels[g];
        pal[idx * 3 + 2] = levels[b];
        idx++;
      }
    }
  }

  // xterm grayscale ramp (232..255)
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    const reg = 232 + i;
    pal[reg * 3] = v;
    pal[reg * 3 + 1] = v;
    pal[reg * 3 + 2] = v;
  }

  return pal;
}

/** Convert Sixel RGB percentage values (0..100) to 8-bit RGB (0..255). */
export function pctRgbToRgb(r: number, g: number, b: number): [number, number, number] {
  const rc = Math.max(0, Math.min(100, r));
  const gc = Math.max(0, Math.min(100, g));
  const bc = Math.max(0, Math.min(100, b));
  return [
    Math.round((rc * 255) / 100),
    Math.round((gc * 255) / 100),
    Math.round((bc * 255) / 100),
  ];
}

/**
 * Convert VT340 HLS values to 8-bit RGB (0..255).
 * Note: VT340 hue is rotated relative to standard CSS HSL:
 *   0° = Blue, 120° = Red, 240° = Green.
 * Inputs: `h` in degrees (wrapped 0..360), `l` in 0..100, `s` in 0..100.
 */
export function hlsToRgb(h: number, l: number, s: number): [number, number, number] {
  const ln = Math.max(0, Math.min(100, l)) / 100;
  const sn = Math.max(0, Math.min(100, s)) / 100;

  if (sn === 0) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }

  // Rotate VT340 hue (0=blue, 120=red, 240=green) into standard HSL (0=red, 120=green, 240=blue).
  const hue = (((h - 120) % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = ln - c / 2;

  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hue < 60) {
    rp = c; gp = x; bp = 0;
  } else if (hue < 120) {
    rp = x; gp = c; bp = 0;
  } else if (hue < 180) {
    rp = 0; gp = c; bp = x;
  } else if (hue < 240) {
    rp = 0; gp = x; bp = c;
  } else if (hue < 300) {
    rp = x; gp = 0; bp = c;
  } else {
    rp = c; gp = 0; bp = x;
  }

  return [
    Math.round(Math.max(0, Math.min(1, rp + m)) * 255),
    Math.round(Math.max(0, Math.min(1, gp + m)) * 255),
    Math.round(Math.max(0, Math.min(1, bp + m)) * 255),
  ];
}

import { KITTY_MAX_RAW_APC_BYTES } from './constants';

/**
 * Parsed Kitty graphics control keys (`k=v,...` before `;` in `ESC _ G <control> ; <payload> ESC \`).
 * Only keys in v1 scope (plus deferred-feature detection keys) are normalized.
 */
export interface KittyControlParams {
  /** Action: 't' transmit, 'T' transmit+display, 'p' put, 'd' delete, 'q' query, or deferred ('a','f','c'). */
  a?: string;
  /** Transmission medium: 'd' direct (inline base64), or deferred ('f','t','s'). */
  t?: string;
  /** Compression: deferred ('z'). */
  o?: string;
  /** Format: 32 RGBA (default), 24 RGB, 100 PNG. */
  f?: number;
  /** Source width in pixels (required for RGB/RGBA; ignored for PNG). */
  s?: number;
  /** Source height in pixels (required for RGB/RGBA; ignored for PNG). */
  v?: number;
  /** Chunk continuation flag: 1 = more chunks follow, 0 = final/only chunk. */
  m?: number;
  /** Image ID (unsigned 32-bit). */
  i?: number;
  /** Image number (unsigned 32-bit; mutually exclusive with i > 0). */
  I?: number;
  /** Placement ID (unsigned 32-bit; 0/omitted = anonymous distinct placement). */
  p?: number;
  /** Source crop x (pixels) or delete column x (1-based). */
  x?: number;
  /** Source crop y (pixels) or delete row y (1-based). */
  y?: number;
  /** Source crop width (pixels). */
  w?: number;
  /** Source crop height (pixels). */
  h?: number;
  /** Sub-cell horizontal offset (pixels). */
  X?: number;
  /** Sub-cell vertical offset (pixels). */
  Y?: number;
  /** Display width in cells. */
  c?: number;
  /** Display height in cells. */
  r?: number;
  /** Placement z-index (signed 32-bit). */
  z?: number;
  /** Quiet level: 0 reply always, 1 suppress OK, 2 suppress OK and errors. */
  q?: number;
  /** Delete selector (single char, case-sensitive; defaults to 'a'). */
  d?: string;
  /** Cursor movement policy: 0 advance (default), 1 do not move cursor. */
  C?: number;
  /** Unicode placeholder flag (deferred in v1). */
  U?: number;
  /** Set when raw control+payload bytes exceeded KITTY_MAX_RAW_APC_BYTES. */
  overflowed?: boolean;
  /** Set when the sequence was malformed (e.g., invalid key syntax). */
  malformed?: boolean;
}

export type KittyStreamSegment =
  | { type: 'text'; data: string }
  | { type: 'apc'; control: KittyControlParams; payload: string }
  | { type: 'apc-abort' };

const SIGNED_INT_KEYS = new Set(['z']);
const UINT_KEYS = new Set([
  'f', 's', 'v', 'm', 'i', 'I', 'p', 'x', 'y', 'w', 'h', 'X', 'Y', 'c', 'r', 'q', 'C', 'U',
]);
const STR_KEYS = new Set(['a', 't', 'o', 'd']);

const UINT32_MAX = 0xffffffff;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

const ESC = 0x1b;
const UNDERSCORE = 0x5f; // '_'
const BACKSLASH = 0x5c; // '\'
const CAN = 0x18;
const SUB = 0x1a;
const C1_ST = 0x9c; // UTF-8 decoded U+009C
const CHAR_G = 0x47; // 'G'
const CHAR_SEMICOLON = 0x3b; // ';'

export function parseKittyControl(raw: string): KittyControlParams {
  const out: KittyControlParams = {};
  if (!raw) return out;
  const parts = raw.split(',');
  for (const part of parts) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      out.malformed = true;
      continue;
    }
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (STR_KEYS.has(key)) {
      (out as Record<string, unknown>)[key] = val;
    } else if (SIGNED_INT_KEYS.has(key)) {
      if (!/^-?\d+$/.test(val)) {
        out.malformed = true;
        continue;
      }
      const n = Number(val);
      if (!Number.isSafeInteger(n) || n < INT32_MIN || n > INT32_MAX) {
        out.malformed = true;
        continue;
      }
      (out as Record<string, unknown>)[key] = n;
    } else if (UINT_KEYS.has(key)) {
      // Plan 073 (F9): all non-z integer keys are unsigned 32-bit in the Kitty spec.
      if (!/^\d+$/.test(val)) {
        out.malformed = true;
        continue;
      }
      const n = Number(val);
      if (!Number.isSafeInteger(n) || n < 0 || n > UINT32_MAX) {
        out.malformed = true;
        continue;
      }
      (out as Record<string, unknown>)[key] = n;
    }
    // Unknown keys are ignored per forward-compat spec practice.
  }
  return out;
}

const enum ScanState {
  NORMAL = 0,
  ESC_SEEN = 1,
  APC_START = 2,
  APC_CONTROL = 3,
  APC_PAYLOAD = 4,
  APC_ESC = 5,
  NON_KITTY_APC = 6,
  NON_KITTY_ESC = 7,
}

/**
 * Stateful incremental APC stream scanner.
 * Splits arbitrary PTY string chunks into ordered plain-text and Kitty APC segments.
 * Fast-path avoids scanning/copying when idle and the chunk contains no `\x1b_` or trailing `\x1b`.
 */
export class KittyApcFilter {
  private state: ScanState = ScanState.NORMAL;
  private controlBuf = '';
  private payloadBuf = '';
  private overflowed = false;
  private totalBytes = 0;

  constructor(private readonly maxRawBytes: number = KITTY_MAX_RAW_APC_BYTES) {}

  /** Reset parser state (e.g., on terminal reset/re-target/dispose). */
  reset(): void {
    this.state = ScanState.NORMAL;
    this.controlBuf = '';
    this.payloadBuf = '';
    this.overflowed = false;
    this.totalBytes = 0;
  }

  /** True when holding partial state (pending ESC or inside an APC sequence). */
  get isMidSequence(): boolean {
    return this.state !== ScanState.NORMAL;
  }

  process(chunk: string): KittyStreamSegment[] {
    if (!chunk) return [];

    // Fast-path: zero-overhead pass-through when idle and chunk cannot start/split an APC.
    if (
      this.state === ScanState.NORMAL &&
      !chunk.includes('\x1b_') &&
      !chunk.endsWith('\x1b')
    ) {
      return [{ type: 'text', data: chunk }];
    }

    const segments: KittyStreamSegment[] = [];
    let textStart = this.state === ScanState.NORMAL ? 0 : -1;

    const flushText = (endIdx: number) => {
      if (textStart >= 0 && endIdx > textStart) {
        segments.push({ type: 'text', data: chunk.slice(textStart, endIdx) });
      }
      textStart = -1;
    };

    const appendTextChar = (ch: string) => {
      const last = segments[segments.length - 1];
      if (last && last.type === 'text') {
        last.data += ch;
      } else {
        segments.push({ type: 'text', data: ch });
      }
    };

    const emitKitty = () => {
      const control = parseKittyControl(this.controlBuf);
      if (this.overflowed) control.overflowed = true;
      segments.push({
        type: 'apc',
        control,
        payload: this.overflowed ? '' : this.payloadBuf,
      });
      this.controlBuf = '';
      this.payloadBuf = '';
      this.overflowed = false;
      this.totalBytes = 0;
    };

    const resetApcBuffers = () => {
      this.controlBuf = '';
      this.payloadBuf = '';
      this.overflowed = false;
      this.totalBytes = 0;
    };

    const appendToApc = (slice: string, isControl: boolean) => {
      if (this.overflowed || !slice) return;
      this.totalBytes += slice.length;
      if (this.totalBytes > this.maxRawBytes) {
        this.overflowed = true;
        this.payloadBuf = '';
        return;
      }
      if (isControl) this.controlBuf += slice;
      else this.payloadBuf += slice;
    };

    const len = chunk.length;
    let i = 0;
    while (i < len) {
      const code = chunk.charCodeAt(i);

      switch (this.state) {
        case ScanState.NORMAL: {
          const escIdx = chunk.indexOf('\x1b', i);
          if (escIdx === -1) {
            if (textStart === -1) textStart = i;
            flushText(len);
            return segments;
          }
          if (textStart === -1) textStart = i;
          flushText(escIdx);
          this.state = ScanState.ESC_SEEN;
          i = escIdx + 1;
          break;
        }

        case ScanState.ESC_SEEN: {
          if (code === UNDERSCORE) {
            resetApcBuffers();
            this.state = ScanState.APC_START;
            i++;
          } else {
            // Not an APC — emit the held ESC and resume normal text scanning from this char.
            appendTextChar('\x1b');
            this.state = ScanState.NORMAL;
            textStart = i;
          }
          break;
        }

        case ScanState.APC_START: {
          if (code === CHAR_G) {
            this.state = ScanState.APC_CONTROL;
            i++;
          } else if (code === CAN || code === SUB) {
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (code === C1_ST) {
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (code === ESC) {
            this.state = ScanState.NON_KITTY_ESC;
            i++;
          } else {
            this.state = ScanState.NON_KITTY_APC;
            i++;
          }
          break;
        }

        case ScanState.APC_CONTROL: {
          const start = i;
          while (i < len) {
            const c = chunk.charCodeAt(i);
            if (
              c === CHAR_SEMICOLON ||
              c === ESC ||
              c === CAN ||
              c === SUB ||
              c === C1_ST
            ) {
              break;
            }
            i++;
          }
          if (i > start) appendToApc(chunk.slice(start, i), true);
          if (i >= len) break;
          const stop = chunk.charCodeAt(i);
          if (stop === CHAR_SEMICOLON) {
            this.state = ScanState.APC_PAYLOAD;
            i++;
          } else if (stop === C1_ST) {
            emitKitty();
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (stop === CAN || stop === SUB) {
            // Abort truncated APC and notify store so any open m=1 transfer clears (F18).
            resetApcBuffers();
            segments.push({ type: 'apc-abort' });
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (stop === ESC) {
            this.state = ScanState.APC_ESC;
            i++;
          }
          break;
        }

        case ScanState.APC_PAYLOAD: {
          const start = i;
          while (i < len) {
            const c = chunk.charCodeAt(i);
            if (c === ESC || c === CAN || c === SUB || c === C1_ST) break;
            i++;
          }
          if (i > start) appendToApc(chunk.slice(start, i), false);
          if (i >= len) break;
          const stop = chunk.charCodeAt(i);
          if (stop === C1_ST) {
            emitKitty();
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (stop === CAN || stop === SUB) {
            // Abort truncated APC and notify store so any open m=1 transfer clears (F18).
            resetApcBuffers();
            segments.push({ type: 'apc-abort' });
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (stop === ESC) {
            this.state = ScanState.APC_ESC;
            i++;
          }
          break;
        }

        case ScanState.APC_ESC: {
          if (code === BACKSLASH) {
            emitKitty();
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else {
            // Interrupted APC (e.g. ESC [ or new ESC _): abort malformed APC, notify store, and re-dispatch (F18).
            resetApcBuffers();
            segments.push({ type: 'apc-abort' });
            if (code === UNDERSCORE) {
              this.state = ScanState.APC_START;
              i++;
            } else {
              appendTextChar('\x1b');
              this.state = ScanState.NORMAL;
              textStart = i;
            }
          }
          break;
        }

        case ScanState.NON_KITTY_APC: {
          while (i < len) {
            const c = chunk.charCodeAt(i);
            if (c === ESC || c === CAN || c === SUB || c === C1_ST) break;
            i++;
          }
          if (i >= len) break;
          const stop = chunk.charCodeAt(i);
          if (stop === C1_ST || stop === CAN || stop === SUB) {
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (stop === ESC) {
            this.state = ScanState.NON_KITTY_ESC;
            i++;
          }
          break;
        }

        case ScanState.NON_KITTY_ESC: {
          if (code === BACKSLASH) {
            this.state = ScanState.NORMAL;
            i++;
            textStart = i;
          } else if (code === UNDERSCORE) {
            resetApcBuffers();
            this.state = ScanState.APC_START;
            i++;
          } else {
            appendTextChar('\x1b');
            this.state = ScanState.NORMAL;
            textStart = i;
          }
          break;
        }
      }
    }

    flushText(len);
    return segments;
  }
}

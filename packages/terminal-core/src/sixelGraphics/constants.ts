/**
 * Resource bounds and protocol defaults for Sixel Graphics support.
 * See plan 074 (docs/plan/074-sixel-graphics-support.md).
 */

/** Maximum raw DCS payload bytes accepted (matches xterm v6 internal PAYLOAD_LIMIT = 1e7). */
export const SIXEL_MAX_RAW_DCS_BYTES = 10_000_000;

/** Maximum decoded RGBA byte budget for a single image (`width * height * 4`). */
export const SIXEL_MAX_DECODED_IMAGE_BYTES = 32 * 1024 * 1024; // 32 MiB

/** Maximum total decoded RGBA byte budget across all stored images in one terminal. */
export const SIXEL_MAX_TOTAL_IMAGE_BYTES = 128 * 1024 * 1024; // 128 MiB

/** Maximum number of stored images retained per terminal (LRU evicted). */
export const SIXEL_MAX_IMAGES_PER_TERMINAL = 128;

/** Maximum number of active placements retained per terminal (oldest evicted). */
export const SIXEL_MAX_PLACEMENTS_PER_TERMINAL = 256;

/** Maximum allowed image width or height in pixels. */
export const SIXEL_MAX_DIMENSION_PX = 8192;

/** Number of Sixel color registers (VT340 0..15, xterm-256 16..255, 256..1023 black). */
export const SIXEL_COLOR_REGISTERS = 1024;

/** Hard per-decode pixel-write CPU budget to block `!8192~$` DoS payloads. */
export const SIXEL_MAX_PIXEL_WRITES = 32_000_000;

/** Primary DA1 reply advertising VT220 (62) + Sixel (4) + ANSI color (22). */
export const SIXEL_DA1_REPLY = '\x1b[?62;4;22c';

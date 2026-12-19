/**
 * Resource bounds and protocol defaults for Kitty Graphics Protocol v1.
 * See plan 073 (docs/plan/073-kitty-graphics-support.md).
 */

/** Maximum raw base64/control bytes accepted for a single APC sequence or chunked transfer buffer. */
export const KITTY_MAX_RAW_APC_BYTES = 16 * 1024 * 1024; // 16 MiB

/** Maximum decoded RGBA byte budget for a single image (`width * height * 4`). */
export const KITTY_MAX_DECODED_IMAGE_BYTES = 32 * 1024 * 1024; // 32 MiB

/** Maximum total decoded RGBA byte budget across all stored images in one terminal. */
export const KITTY_MAX_TOTAL_IMAGE_BYTES = 128 * 1024 * 1024; // 128 MiB

/** Maximum number of stored images retained per terminal (LRU evicted). */
export const KITTY_MAX_IMAGES_PER_TERMINAL = 128;

/** Maximum number of active placements retained per terminal (oldest evicted). */
export const KITTY_MAX_PLACEMENTS_PER_TERMINAL = 256;

/** Maximum allowed image width or height in pixels. */
export const KITTY_MAX_DIMENSION_PX = 8192;

/** Idle timeout for incomplete multi-chunk (`m=1`) transfers before aborting and clearing state. */
export const KITTY_CHUNK_TIMEOUT_MS = 10_000;

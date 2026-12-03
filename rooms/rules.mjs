// The room rules, shared by worker.mjs and its tests. (A Worker's main module may export only
// handlers, so they live here.)

export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE = new RegExp(`^[${CODE_ALPHABET}]{6}$`);
export const NAME = /^[A-Za-z0-9_-]{1,12}$/;
export const MAX_PLAYERS = 4;
export const MAX_MESSAGE = 16 * 1024;
export const MESSAGES_PER_MINUTE = 300;
export const RESUME_MS = 60 * 1000; // a dropped player keeps their slot this long
export const EMPTY_MS = 10 * 60 * 1000; // an empty room ends after this
export const ROOM_MS = 6 * 60 * 60 * 1000; // and any room after this
// The page's close code when the player leaves on purpose: their slot is freed at once
// instead of being kept for RESUME_MS.
export const LEAVE = 4000;

// Unbiased: 248 = 8 × 31, so bytes 248–255 are thrown away.
export function newCode() {
  let code = "";
  while (code.length < 6) {
    for (const b of crypto.getRandomValues(new Uint8Array(8))) {
      if (b < 248 && code.length < 6) code += CODE_ALPHABET[b % 31];
    }
  }
  return code;
}

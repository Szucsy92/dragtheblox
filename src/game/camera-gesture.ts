// Double-tap-and-drag camera orbit: pure gesture maths, no React, no three.js.
import { CAMERA_MAX_POLAR, CAMERA_MIN_POLAR } from "./shapes";

/** The second tap must start within this many ms after the first one ended. */
export const DOUBLE_TAP_MS = 320;
/** ...and within this many px of it (a small finger wobble is fine). */
export const DOUBLE_TAP_SLOP = 48;
/** A touch counts as a tap only if it is this short... */
export const TAP_MAX_MS = 280;
/** ...and moves less than this many px. */
export const TAP_MOVE = 14;
/** Orbit speed: same feel as the two-finger rotate (OrbitControls `rotateSpeed`). */
export const ORBIT_SPEED = 0.75;

export interface Tap {
  t: number;
  x: number;
  y: number;
}

/** Does a touch starting at `now` make a double tap with the tap that ended at `prev`? */
export function isDoubleTap(prev: Tap | null, now: Tap): boolean {
  if (!prev) return false;
  const dt = now.t - prev.t;
  return dt >= 0 && dt <= DOUBLE_TAP_MS && Math.hypot(now.x - prev.x, now.y - prev.y) <= DOUBLE_TAP_SLOP;
}

/**
 * New camera angles after the held finger moved by (dx, dy) px on a view `viewH` px tall.
 * `theta` is the azimuth around the look-at point, `phi` the polar angle from straight above (three.js Spherical).
 * Dragging sideways turns around the castle, dragging down looks more from above; the elevation stays within the
 * same limits as the two-finger rotate, so the finger ray never becomes useless for aiming.
 */
export function orbitStep(theta: number, phi: number, dx: number, dy: number, viewH: number, speed = ORBIT_SPEED) {
  const k = (2 * Math.PI * speed) / Math.max(1, viewH);
  const t = theta - dx * k;
  const p = Math.min(CAMERA_MAX_POLAR, Math.max(CAMERA_MIN_POLAR, phi - dy * k));
  return { theta: Number.isFinite(t) ? t : theta, phi: Number.isFinite(p) ? p : phi };
}

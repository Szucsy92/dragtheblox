// The ball as a cannonball: hold it, flick towards a tower, it flies there and knocks it apart.
// Pure maths, no React, no three.js.
import {
  BALL_AIM_CONE, BALL_AIM_HEIGHT, BALL_SHOT_GAIN, BALL_SHOT_MIN, BALL_SPEED_MAX, BALL_SPEED_MIN,
  BLOCK_SCALE, GRAVITY, PLAY_AREA, RUG_H,
} from "./shapes";
import { worldHalf, type Other } from "./placement";
import type { Velocity } from "./manipulation";

export interface Shot {
  /** Launch velocity (world u/s). */
  v: Velocity;
  /** The block the aim help picked, or null for a free shot along the flick. */
  targetId: number | null;
}

/** Shot speed for a normalised finger speed: the harder the flick, the faster (and harder-hitting) the ball. */
export function shotSpeed(fingerSpeed: number): number {
  return Math.min(BALL_SPEED_MAX, Math.max(BALL_SPEED_MIN, fingerSpeed * BALL_SHOT_GAIN));
}

/**
 * Launch of a released ball, or null when the finger was too slow (then the ball is simply put down).
 * `flick` is the finger velocity normalised to the default camera distance (like THROW_MIN / FLICK_SPEED),
 * `from` the ball centre, `radius` its radius. The aim help picks the block most in line with the flick (within
 * BALL_AIM_CONE, or within the block's own width as seen from the ball) and sends the ball straight at its tower,
 * on an arc that reaches BALL_AIM_HEIGHT of the tower's height: a fast flick flies nearly flat, a slow one lobs.
 */
export function ballShot(
  from: { x: number; y: number; z: number },
  flick: { x: number; z: number },
  others: Other[],
  radius: number,
): Shot | null {
  const fs = Math.hypot(flick.x, flick.z);
  if (!(fs >= BALL_SHOT_MIN)) return null; // also rejects NaN
  const speed = shotSpeed(fs);
  const dx = flick.x / fs, dz = flick.z / fs;

  let best: Other | null = null;
  let bestScore = Infinity;
  for (const o of others) {
    const ox = o.x - from.x, oz = o.z - from.z;
    const d = Math.hypot(ox, oz);
    if (d < 1e-3 || d > 2.2 * PLAY_AREA) continue;
    const cos = (ox * dx + oz * dz) / d;
    if (cos <= 0) continue;
    const ang = Math.acos(Math.min(1, cos));
    const [hx, , hz] = worldHalf(o.kind, o.q);
    const tol = Math.max(BALL_AIM_CONE, Math.atan2(Math.max(hx, hz) + radius, d));
    if (ang > tol) continue;
    const score = ang + d * 0.01; // the most in-line block; on a tie the nearer one
    if (score < bestScore) { bestScore = score; best = o; }
  }

  if (!best) {
    // Free shot: along the flick, with a small arc (like a block throw).
    return { v: { x: dx * speed, y: Math.min(2.5, speed * 0.06), z: dz * speed }, targetId: null };
  }

  // The tower the target belongs to: everything standing in (roughly) the same column.
  const col = BLOCK_SCALE * 0.75;
  let bottom = Infinity, top = -Infinity;
  for (const o of others) {
    if (Math.hypot(o.x - best.x, o.z - best.z) > col) continue;
    const hy = worldHalf(o.kind, o.q)[1];
    bottom = Math.min(bottom, o.y - hy);
    top = Math.max(top, o.y + hy);
  }
  if (!Number.isFinite(bottom + top)) { bottom = best.y; top = best.y; }
  const aimY = Math.max(RUG_H + radius, bottom + (top - bottom) * BALL_AIM_HEIGHT);

  const ox = best.x - from.x, oz = best.z - from.z;
  const dist = Math.hypot(ox, oz);
  const ux = ox / dist, uz = oz / dist;
  const [bhx, , bhz] = worldHalf(best.kind, best.q);
  // Horizontal distance to where the ball meets the tower's near face.
  const D = Math.max(0.5, dist - (Math.max(bhx, bhz) + radius) * 0.8);
  const T = D / speed;
  const vy = Math.max(-speed, Math.min(speed, (aimY - from.y) / T + 0.5 * GRAVITY * T));
  return { v: { x: ux * speed, y: vy, z: uz * speed }, targetId: best.id };
}

import { describe, expect, it } from 'vitest';
import { ballShot, shotSpeed } from '@/game/projectile';
import { BALL_SHOT_MIN, BALL_SPEED_MAX, BALL_SPEED_MIN, BLOCK_SCALE, GRAVITY, RUG_H } from '@/game/shapes';
import type { Other } from '@/game/placement';

const R = BLOCK_SCALE / 2;
const Q = { x: 0, y: 0, z: 0, w: 1 };
const cube = (id: number, x: number, level: number, z = 0): Other => ({ id, kind: 'cube', x, y: RUG_H + BLOCK_SCALE * (level + 0.5), z, q: Q });
const tower = (x: number, n: number, z = 0) => Array.from({ length: n }, (_, i) => cube(i + 1, x, i, z));
const from = { x: 0, y: RUG_H + R + 0.3, z: 0 };

/** Where the ball is (height) when it has flown `D` horizontally. */
const heightAfter = (v: { x: number; y: number; z: number }, D: number) => {
  const t = D / Math.hypot(v.x, v.z);
  return from.y + v.y * t - 0.5 * GRAVITY * t * t;
};

describe('ball shot', () => {
  it('a slow drag only puts the ball down', () => {
    expect(ballShot(from, { x: BALL_SHOT_MIN * 0.8, z: 0 }, tower(10, 3), R)).toBeNull();
    expect(ballShot(from, { x: NaN, z: 0 }, tower(10, 3), R)).toBeNull();
  });

  it('flick harder, fly faster (within the limits)', () => {
    expect(shotSpeed(1)).toBe(BALL_SPEED_MIN);
    expect(shotSpeed(1000)).toBe(BALL_SPEED_MAX);
    const slow = ballShot(from, { x: 12, z: 0 }, [], R)!;
    const fast = ballShot(from, { x: 30, z: 0 }, [], R)!;
    expect(Math.hypot(fast.v.x, fast.v.z)).toBeGreaterThan(Math.hypot(slow.v.x, slow.v.z));
  });

  it('a free shot flies along the flick', () => {
    const s = ballShot(from, { x: 0, z: -25 }, [], R)!;
    expect(s.targetId).toBeNull();
    expect(Math.abs(s.v.x)).toBeLessThan(1e-9);
    expect(s.v.z).toBeLessThan(0);
  });

  it('a roughly aimed flick is turned straight at the tower', () => {
    const t = tower(10, 4, 3); // 20° off the flick direction
    const s = ballShot(from, { x: 25, z: 0 }, t, R)!;
    expect(s.targetId).not.toBeNull();
    expect(Math.atan2(s.v.z, s.v.x)).toBeCloseTo(Math.atan2(3, 10), 6);
  });

  it('a flick away from the tower does not hit it', () => {
    const s = ballShot(from, { x: -25, z: 0 }, tower(10, 4), R)!;
    expect(s.targetId).toBeNull();
    expect(s.v.x).toBeLessThan(0);
  });

  it('the arc reaches the tower at a good height, for slow and fast flicks', () => {
    const t = tower(10, 5);
    const towerTop = RUG_H + 5 * BLOCK_SCALE;
    for (const f of [8, 20, 40]) {
      const s = ballShot(from, { x: f, z: 0 }, t, R)!;
      const D = 10 - (R + R) * 0.8;
      const y = heightAfter(s.v, D);
      expect(y).toBeGreaterThan(RUG_H + R * 0.9);
      expect(y).toBeLessThan(towerTop);
    }
  });

  it('picks the most in-line of several towers', () => {
    const a = tower(10, 3, 0).map((o) => ({ ...o, id: o.id + 10 }));
    const b = tower(10, 3, 5).map((o) => ({ ...o, id: o.id + 20 }));
    const s = ballShot(from, { x: 25, z: 0.5 }, [...a, ...b], R)!;
    expect(s.targetId! > 10 && s.targetId! < 20).toBe(true);
  });
});

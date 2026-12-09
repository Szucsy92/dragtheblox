import { describe, it, expect } from 'vitest';
import { supportedAbove, gestureVelocity, throwVelocity, carryVelocity, leanFor, limitAccel, loadAccel } from '@/game/manipulation';
import { BLOCK_SCALE, GRAVITY, PLAY_AREA, GROUP_BLOCK, GROUP_HELD, GROUP_PASSENGER, GROUP_GROUND, CARRY_MAX, CARRY_MAX_Y, CAMERA_FOV, FLICK_SPEED, GESTURE_REF_DIST, THROW_MIN, TILT_MAX } from '@/game/shapes';
import type { Other } from '@/game/placement';

// Rapier's rule: two colliders touch when each one's membership meets the other's filter.
const touches = (a: number, b: number) => ((a >>> 16) & (b & 0xffff)) !== 0 && ((b >>> 16) & (a & 0xffff)) !== 0;
const cube = (id: number, y: number, x = 0): Other => ({ id, kind: 'cube', x, y, z: 0, q: { x: 0, y: 0, z: 0, w: 1 } });
describe('physical manipulation', () => {
  it('the arena grows with the blocks (6.2 at the old 1.18 cubes)', () => expect(PLAY_AREA).toBeCloseTo(6.2 * 2 * (BLOCK_SCALE / 2.125), 0));
  it('the held block touches only the ground, the walls and its passengers: it can never shove the castle', () => {
    expect(touches(GROUP_HELD, GROUP_BLOCK)).toBe(false);
    expect(touches(GROUP_HELD, GROUP_PASSENGER)).toBe(true);
    expect(touches(GROUP_HELD, GROUP_GROUND)).toBe(true);
  });
  it('passengers keep colliding with everything else, including each other', () => {
    expect(touches(GROUP_PASSENGER, GROUP_BLOCK)).toBe(true);
    expect(touches(GROUP_PASSENGER, GROUP_PASSENGER)).toBe(true);
    expect(touches(GROUP_PASSENGER, GROUP_GROUND)).toBe(true);
    expect(touches(GROUP_BLOCK, GROUP_BLOCK)).toBe(true);
  });
  it('finds the whole contact-connected tower above its base, excluding neighbours', () => {
    expect(supportedAbove(cube(1, BLOCK_SCALE / 2), [cube(2, BLOCK_SCALE * 1.5), cube(3, BLOCK_SCALE * 2.5), cube(4, BLOCK_SCALE / 2, 4)])).toEqual([2, 3]);
  });
  it('the carried block follows the finger promptly, and its speed is capped', () => {
    expect(carryVelocity({ x: 0.1, y: 0, z: 0 }).x).toBeCloseTo(1.4);
    const far = carryVelocity({ x: 5, y: 0, z: 5 });
    expect(Math.hypot(far.x, far.z)).toBeCloseTo(CARRY_MAX);
  });

  it('climbs fast: the vertical speed has its own, higher cap', () => {
    const up = carryVelocity({ x: 0, y: 12, z: 0 });
    expect(up.y).toBeCloseTo(CARRY_MAX_Y);
    expect(CARRY_MAX_Y).toBeGreaterThan(CARRY_MAX);
    expect(carryVelocity({ x: 5, y: 0, z: 0 }).y).toBe(0);
  });
  it('a carried block leans into the motion, capped, and barely at all right above a support', () => {
    const l = leanFor({ x: 4, y: 0, z: 0 });
    expect(l.z).toBeCloseTo(-1); // rotating about -z takes the top towards +x
    expect(l.angle).toBeGreaterThan(0);
    expect(leanFor({ x: 50, y: 0, z: 0 }).angle).toBeCloseTo(TILT_MAX);
    expect(leanFor({ x: 50, y: 0, z: 0 }, 0.07).angle).toBeCloseTo(0.07);
    expect(leanFor({ x: 0.1, y: 0, z: 0 }).angle).toBe(0);
  });
  it('over a tower only a hard flick throws', () => {
    const mid = (THROW_MIN + FLICK_SPEED) / 2; // between the two thresholds
    const v = { x: mid, y: 0, z: 0 };
    expect(throwVelocity(v)).not.toBeNull();
    expect(throwVelocity(v, FLICK_SPEED)).toBeNull();
  });
  it('launches toward the target from a recent flick even if the body stalled', () => {
    const v = gestureVelocity([{ time: 0, x: 0, z: 0 }, { time: 100, x: 1.5, z: 0 }], 100);
    const launch = throwVelocity(v);
    expect(launch?.x).toBe(15);
    expect(launch?.y).toBe(1.5);
  });
  it('does not throw after a paused gesture or a gentle placement', () => {
    expect(throwVelocity(gestureVelocity([{ time: 0, x: 0, z: 0 }, { time: 100, x: 1.5, z: 0 }], 250))).toBeNull();
    expect(throwVelocity({ x: 0.5, y: 0, z: 0 })).toBeNull();
  });
});

describe('careful tower carrying', () => {
  it('the taller the tower on the carried block, the gentler it must be moved', () => {
    expect(loadAccel(1)).toBeGreaterThan(loadAccel(2));
    expect(loadAccel(2)).toBeGreaterThan(loadAccel(4));
    expect(loadAccel(1)).toBeLessThan(GRAVITY); // always below what friction could hold
  });

  it('limits how fast the commanded velocity can change, so the stack is not jerked', () => {
    const dt = 1 / 60;
    const a = loadAccel(3);
    const v = limitAccel({ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, a, dt);
    expect(v.x).toBeCloseTo(a * dt, 9);
    // and it arrives eventually
    let cmd = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < 600; i++) cmd = limitAccel(cmd, { x: 2, y: 0, z: 0 }, a, dt);
    expect(cmd.x).toBeCloseTo(2, 9);
  });

  it('passes a small change straight through', () => {
    const v = limitAccel({ x: 1, y: 0, z: 0 }, { x: 1.001, y: 0, z: 0 }, 5, 1 / 60);
    expect(v.x).toBeCloseTo(1.001, 9);
  });
});

describe('gesture thresholds match real finger speeds', () => {
  // Normalised speed (world u/s at the reference camera distance) of a finger moving `hs` screen heights per second:
  // independent of the camera distance, because the speed is scaled by REF / distance.
  const pitch = 0.7;
  const tanV = Math.tan((CAMERA_FOV * Math.PI) / 360);
  const normalised = (hs: number) => (hs * 2 * tanV * GESTURE_REF_DIST) / Math.sin(pitch);

  it('a normal or leisurely drag is neither a flick nor a throw (so the lift assistant stays on and nothing is thrown)', () => {
    for (const hs of [0.05, 0.1, 0.17, 0.2]) {
      expect(normalised(hs)).toBeLessThan(THROW_MIN);
      expect(throwVelocity({ x: normalised(hs), y: 0, z: 0 })).toBeNull();
    }
  });

  it('a quick, deliberate drag releases as a throw on the floor, and only a real flick throws over a tower', () => {
    expect(normalised(0.35)).toBeGreaterThan(THROW_MIN);
    expect(normalised(0.35)).toBeLessThan(FLICK_SPEED);
    expect(normalised(0.8)).toBeGreaterThan(FLICK_SPEED);
  });
});


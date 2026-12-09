import { describe, expect, it } from 'vitest';
import { DOUBLE_TAP_MS, DOUBLE_TAP_SLOP, isDoubleTap, orbitStep } from '@/game/camera-gesture';
import { CAMERA_MAX_POLAR, CAMERA_MIN_POLAR } from '@/game/shapes';

describe('double tap', () => {
  const first = { t: 1000, x: 200, y: 300 };

  it('a quick second touch near the first tap is a double tap', () => {
    expect(isDoubleTap(first, { t: 1000 + DOUBLE_TAP_MS - 10, x: 210, y: 295 })).toBe(true);
  });

  it('too late, too far, or no first tap: not a double tap', () => {
    expect(isDoubleTap(first, { t: 1000 + DOUBLE_TAP_MS + 50, x: 200, y: 300 })).toBe(false);
    expect(isDoubleTap(first, { t: 1100, x: 200 + DOUBLE_TAP_SLOP + 20, y: 300 })).toBe(false);
    expect(isDoubleTap(null, { t: 1100, x: 200, y: 300 })).toBe(false);
  });
});

describe('orbit step', () => {
  it('a sideways drag turns around the castle, a vertical one changes the elevation', () => {
    const side = orbitStep(0, 0.8, 100, 0, 800);
    expect(side.theta).toBeLessThan(0);
    expect(side.phi).toBeCloseTo(0.8, 9);
    const down = orbitStep(0, 0.8, 0, 50, 800);
    expect(down.theta).toBeCloseTo(0, 9);
    expect(down.phi).toBeLessThan(0.8);
  });

  it('never leaves the allowed elevation range', () => {
    expect(orbitStep(0, 0.8, 0, 5000, 800).phi).toBe(CAMERA_MIN_POLAR);
    expect(orbitStep(0, 0.8, 0, -5000, 800).phi).toBe(CAMERA_MAX_POLAR);
  });

  it('ignores a broken input instead of poisoning the camera', () => {
    const r = orbitStep(1, 0.8, NaN, NaN, 800);
    expect(r).toEqual({ theta: 1, phi: 0.8 });
  });
});

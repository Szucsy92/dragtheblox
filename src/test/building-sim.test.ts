import { describe, expect, it } from 'vitest';
import { carryVelocity } from '@/game/manipulation';
import { computeCarry, pickBlock, sweepMove, type Other } from '@/game/placement';
import { BLOCK_SCALE as S, CAMERA_FOV, CAMERA_HOME, CAMERA_TARGET, DRAG_LIFT, FLICK_SPEED, GESTURE_REF_DIST, HOVER_GAP, RUG_H } from '@/game/shapes';

// The whole drag, end to end, the way Playroom runs it every frame: finger -> view ray -> aim (floor point or the
// block pointed at) -> carry target -> path clipped against the blocks -> velocity -> position. The scene is the one
// from the video: a cube is dragged from in front of another one up onto its top, on a portrait phone.
const id = { x: 0, y: 0, z: 0, w: 1 };
const HALF = S / 2;
const tanV = Math.tan((CAMERA_FOV * Math.PI) / 360);
const ASPECT = 0.46;
const tanH = tanV * ASPECT;

// camera: the home direction, from a typical distance
const dirLen = Math.hypot(CAMERA_HOME[0] - CAMERA_TARGET[0], CAMERA_HOME[1] - CAMERA_TARGET[1], CAMERA_HOME[2] - CAMERA_TARGET[2]);
const DIST = 31;
const cam = {
  x: CAMERA_TARGET[0] + ((CAMERA_HOME[0] - CAMERA_TARGET[0]) / dirLen) * DIST,
  y: CAMERA_TARGET[1] + ((CAMERA_HOME[1] - CAMERA_TARGET[1]) / dirLen) * DIST,
  z: CAMERA_TARGET[2] + ((CAMERA_HOME[2] - CAMERA_TARGET[2]) / dirLen) * DIST,
};
const fw = (() => { const v = [CAMERA_TARGET[0] - cam.x, CAMERA_TARGET[1] - cam.y, CAMERA_TARGET[2] - cam.z]; const l = Math.hypot(v[0]!, v[1]!, v[2]!); return [v[0]! / l, v[1]! / l, v[2]! / l] as const; })();
const right = (() => { const r = [fw[2], 0, -fw[0]]; const l = Math.hypot(r[0]!, r[2]!); return [r[0]! / l, 0, r[2]! / l] as const; })();
const up = [right[1] * fw[2] - right[2] * fw[1], right[2] * fw[0] - right[0] * fw[2], right[0] * fw[1] - right[1] * fw[0]] as const;

const toNdc = (p: readonly [number, number, number]) => {
  const v = [p[0] - cam.x, p[1] - cam.y, p[2] - cam.z] as const;
  const z = v[0] * fw[0] + v[1] * fw[1] + v[2] * fw[2];
  return { x: (v[0] * right[0] + v[1] * right[1] + v[2] * right[2]) / (z * tanH), y: (v[0] * up[0] + v[1] * up[1] + v[2] * up[2]) / (z * tanV) };
};
const rayOf = (n: { x: number; y: number }) => {
  const d = [fw[0] + n.x * tanH * right[0] + n.y * tanV * up[0], fw[1] + n.x * tanH * right[1] + n.y * tanV * up[1], fw[2] + n.x * tanH * right[2] + n.y * tanV * up[2]];
  const l = Math.hypot(d[0]!, d[1]!, d[2]!);
  return [d[0]! / l, d[1]! / l, d[2]! / l] as const;
};
const onPlane = (d: readonly [number, number, number], y: number) => {
  const t = (y - cam.y) / d[1];
  return { x: cam.x + d[0] * t, z: cam.z + d[2] * t, t };
};

function drag(others: Other[], from: readonly [number, number, number], fingerEnd: readonly [number, number, number], seconds: number) {
  const hy = HALF;
  const carryLevel = RUG_H + hy + DRAG_LIFT;
  const a = toNdc([from[0], from[1], from[2]]), b = toNdc([fingerEnd[0], fingerEnd[1], fingerEnd[2]]);
  let pos = { x: from[0], y: RUG_H + hy + DRAG_LIFT, z: from[2] };
  let sticky: number | null = null;
  let lastY = carryLevel;
  let prevSample: { x: number; z: number } | null = null;
  let prevPlane = lastY;
  let flickFrames = 0, frames = 0, maxSpeed = 0;
  let res = computeCarry({ kind: 'cube', x: pos.x, z: pos.z, yaw: 0, heldY: pos.y, stickyId: null, others });
  const dt = 1 / 60, total = Math.round(seconds * 60) + 90; // the finger moves, then rests
  for (let f = 0; f < total; f++) {
    const k = Math.min(1, f / Math.round(seconds * 60));
    const ndc = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    const d = rayOf(ndc);
    const floor = onPlane(d, carryLevel);
    // finger speed, judged on the plane of the block's own height and at the reference camera distance (as Playroom)
    const sp = onPlane(d, lastY);
    if (Math.abs(lastY - prevPlane) > 0.05) { prevSample = null; prevPlane = lastY; } // samples on different planes are never compared
    if (prevSample) {
      const speed = (Math.hypot(sp.x - prevSample.x, sp.z - prevSample.z) / dt) * (GESTURE_REF_DIST / Math.hypot(sp.x - cam.x, lastY - cam.y, sp.z - cam.z));
      maxSpeed = Math.max(maxSpeed, speed);
      if (speed >= FLICK_SPEED) flickFrames++;
    }
    prevSample = { x: sp.x, z: sp.z };
    frames++;
    const pick = pickBlock(cam.x, cam.y, cam.z, d[0], d[1], d[2], others, pos.y, floor.t, S * 0.3);
    const aim = pick ? { x: pick.x, z: pick.z } : { x: floor.x, z: floor.z };
    res = computeCarry({ kind: 'cube', x: aim.x, z: aim.z, yaw: 0, heldY: pos.y, stickyId: pick ? pick.id : sticky, others });
    sticky = res.supportId;
    lastY = res.y;
    const reach = sweepMove(pos, { x: res.x, y: res.y, z: res.z }, [HALF, HALF, HALF], others, pos.y);
    const v = carryVelocity({ x: reach.x - pos.x, y: reach.y - pos.y, z: reach.z - pos.z });
    pos = { x: pos.x + v.x * dt, y: pos.y + v.y * dt, z: pos.z + v.z * dt };
  }
  return { pos, res, flickFrames, frames, maxSpeed };
}

describe('building from the video: a cube dragged up onto another one', () => {
  const purple: Other = { id: 2, kind: 'cube', x: 0, y: RUG_H + HALF, z: 0, q: id };
  const topY = RUG_H + S;
  // the cube starts on the floor in front of the purple one (towards the camera), touching it
  const start: readonly [number, number, number] = [cam.x * 0.1, RUG_H + HALF, S + 0.004];
  const startFront: readonly [number, number, number] = [start[0] * 0, start[1], S + 0.004];

  it('at a normal finger speed it climbs onto the top and sits there, and the lift assistant never switches off', () => {
    // the finger goes from the cube's own image up over the purple cube's top face, in about a second
    const r = drag([purple], startFront, [0, topY, 0], 1.0);
    expect(r.flickFrames).toBe(0); // a normal drag is not a flick
    expect(r.res.supportId).toBe(2);
    expect(r.pos.y).toBeCloseTo(topY + HALF + HOVER_GAP, 1);
    expect(Math.abs(r.pos.x)).toBeLessThan(0.6 * S);
    expect(Math.abs(r.pos.z)).toBeLessThan(0.6 * S);
  });

  it('a long, normal drag across the screen (about a second) is not a flick: the cube still climbs onto the top', () => {
    // from far away on the floor (front left) up to the top of the other cube
    for (const from of [[-3 * S, RUG_H + HALF, 2.5 * S], [-5 * S, RUG_H + HALF, 0]] as const) {
      for (const seconds of [0.6, 1, 2]) {
        const r = drag([purple], from, [0, topY, 0], seconds);
        expect(r.flickFrames).toBe(0);
        expect(r.res.supportId).toBe(2);
        expect(r.pos.y).toBeCloseTo(topY + HALF + HOVER_GAP, 1);
      }
    }
  });

  it('also when the finger is faster or slower (0.35 s ... 2 s)', () => {
    for (const seconds of [0.35, 0.6, 1.5, 2]) { // 0.35 s is a brisk, perfectly normal drag (about 0.2 screen heights per second)
      const r = drag([purple], startFront, [0, topY, 0], seconds);
      expect(r.res.supportId).toBe(2);
      expect(r.pos.y).toBeGreaterThan(topY + HALF - 0.05);
    }
  });

  it('works the same after the framing changes the view distance', () => {
    const r = drag([purple], startFront, [0.05, topY, 0.05], 1.0);
    expect(r.res.supportId).toBe(2);
  });
});

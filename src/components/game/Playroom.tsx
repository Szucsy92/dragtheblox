import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { Environment, Lightformer, OrbitControls, ContactShadows } from "@react-three/drei";
import { Physics, useRapier } from "@react-three/rapier";
import { Trash2, RotateCw } from "lucide-react";
import {
  BLOCK_SCALE, SELECTABLE_SHAPES, TOY_COLORS, shapeDef, halfExtents, type BlockData, type ShapeKind,
  GRAVITY, ROT_GAIN, ROT_MAX, THROW_MIN, FLICK_SPEED, GESTURE_REF_DIST,
  RUG_H, DRAG_LIFT, PLAY_AREA, RELEASE_KEEP, REST_GAP,
  CAMERA_HOME, CAMERA_TARGET, CAMERA_FOV, CAMERA_MAX_POLAR, CAMERA_MIN_POLAR, FRAME_DIST_MAX,
  BALL_SPEED_MAX, BALL_SPEED_MIN,
} from "@/game/shapes";
import { frameFor, type FrameBox } from "@/game/framing";
import { clampArena, computeCarry, overlapsOther, pickBlock, pickSpawn, sweepMove, worldHalf, HALF_PI, type SpawnOptions } from "@/game/placement";
import { carryVelocity, gestureVelocity, leanFor, limitAccel, loadAccel, supportedAbove, throwVelocity, type MotionSample } from "@/game/manipulation";
import { bodies, kinds, poseOf, snapshot, setCarried, setPassenger } from "@/game/registry";
import { sfx, unlockAudio } from "@/game/audio";
import { isDoubleTap, orbitStep, TAP_MAX_MS, TAP_MOVE, type Tap } from "@/game/camera-gesture";
import { ballShot } from "@/game/projectile";
import { Block } from "./Block";
import { Room } from "./Room";
import { ShapeIcon } from "./ShapeIcon";
import { Button } from "@/components/ui/button";

interface DragState {
  id: number;
  pointerId: number;
  x: number;
  y: number;
  /** Finger-to-block offset on the ground plane, measured on the first frame so the block never jumps. */
  offX: number;
  offZ: number;
  started: boolean;
  x0: number;
  y0: number;
  /** Last computed target pose (used to place the block cleanly on release). */
  last: { x: number; y: number; z: number; yaw: number; top: number; snapped: boolean; rest: { x: number; z: number } | null } | null;
  /** Commanded carry velocity (rate-limited while a stack rides on the block). */
  cmd: { x: number; y: number; z: number };
  /** Converts the finger speed to what it would be at the default camera distance (zoomed out, a finger is not faster). */
  gscale: number;
  /** Smoothed carry velocity (for the lean) and the previous magnet state (for the haptic tick). */
  vx: number;
  vz: number;
  wasSnapped: boolean;
  /** Support under the carried block on the previous frame (hysteresis). */
  sticky: number | null;
  /** Preferred yaw; the player turns it with the rotate button. */
  yaw: number;
  /** Blocks resting on the carried one when it was grabbed: they ride along by friction. */
  load: number[];
  /** Recent finger positions on the carry plane (for the throw). */
  samples: MotionSample[];
  /** Height of the plane the samples were taken on: samples from different planes must never be compared. */
  samplesY: number;
}

/** Let go of the held block and its passengers: gravity on, back to normal blocks. */
function endCarry(d: DragState) {
  const body = bodies.get(d.id);
  if (body) setCarried(body, false);
  for (const id of d.load) {
    const p = bodies.get(id);
    if (p) setPassenger(p, false);
  }
}

const tmpV = new THREE.Vector3();
const ndc = new THREE.Vector2();
const ray = new THREE.Raycaster();
const UP = new THREE.Vector3(0, 1, 0);
const curQ = new THREE.Quaternion();
const tgtQ = new THREE.Quaternion();
const errQ = new THREE.Quaternion();
const eul = new THREE.Euler();
const orbitSph = new THREE.Spherical();
const orbitOff = new THREE.Vector3();
const leanQ = new THREE.Quaternion();
const leanAxis = new THREE.Vector3();

/** Short tick on phones that support it (a no-op elsewhere). */
const buzz = (ms: number) => {
  try { navigator.vibrate?.(ms); } catch { /* not supported */ }
};

const MARK_FREE = new THREE.Color("#ffffff");
const MARK_SNAP = new THREE.Color("#7dffb0");

/**
 * Carries the held block. The block stays a normal dynamic body (gravity off) and is steered with
 * velocities, so it can never sink into the rug or other blocks and nothing "pops" when it is let go.
 * Also draws the landing marker: a flat footprint on whatever surface the block would land on.
 */
function DragController({ drag, onAbort }: { drag: React.MutableRefObject<DragState | null>; onAbort: () => void }) {
  const { camera, gl } = useThree();
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), []);
  const planeS = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), []);
  const tmpS = useMemo(() => new THREE.Vector3(), []);
  const rectRef = useRef<THREE.Mesh>(null);
  const roundRef = useRef<THREE.Mesh>(null);
  const markMat = useMemo(
    () => new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.45, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, toneMapped: false }),
    [],
  );

  const frame = (dt: number) => {
    const rect = rectRef.current, round = roundRef.current;
    const hide = () => { if (rect) rect.visible = false; if (round) round.visible = false; };
    const d = drag.current;
    const body = d ? bodies.get(d.id) : null;
    const kind = d ? kinds.get(d.id) : null;
    if (!d || !body || !kind) return hide();

    const t = body.translation();
    const bb = gl.domElement.getBoundingClientRect();
    ndc.set(((d.x - bb.left) / bb.width) * 2 - 1, -((d.y - bb.top) / bb.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    // Floor aim: the finger ray meets a FIXED plane (carry height above the rug), so lifting the block can never
    // feed back into where it is aiming.
    const [, hyHeld] = halfExtents(kind);
    const carryLevel = RUG_H + hyHeld + DRAG_LIFT;
    plane.constant = -carryLevel;
    const hit = ray.ray.intersectPlane(plane, tmpV);
    // Passengers ride on the carried block: they are neither supports nor obstacles for it.
    const others = snapshot(d.id).filter((x) => !d.load.includes(x.id));
    // Intent: if the finger points AT another block (a tower image on screen), aim at its top, so the carried
    // block rises early, while the finger is still over the tower, and goes up there.
    const o = ray.ray.origin, dir = ray.ray.direction;
    // Not on the first touch (a block behind the one just grabbed must not steal it), and only what is in
    // front of the floor point.
    const moved = Math.hypot(d.x - d.x0, d.y - d.y0) > 14;
    const now = performance.now();
    // The finger's speed is judged where the block actually is (its own height) and at the default camera distance.
    // On the floor plane a finger at the top of a tall tower looks several times faster than it is, which used to
    // switch the lift assistant off (a "flick") exactly when a high block was being placed.
    const sampleY = d.last ? d.last.y : carryLevel;
    planeS.constant = -sampleY;
    const sp = ray.ray.intersectPlane(planeS, tmpS);
    // When the block climbs or drops, the plane jumps: points on different planes must not be compared (that would
    // look like a huge speed for a moment: a false flick, or a throw if the finger lifts just then). Start afresh.
    if (Math.abs(sampleY - d.samplesY) > 0.05) { d.samples = []; d.samplesY = sampleY; }
    if (sp) {
      d.samples.push({ time: now, x: sp.x, z: sp.z });
      d.samples = d.samples.filter((m) => now - m.time <= 160);
      d.gscale = GESTURE_REF_DIST / Math.max(1, o.distanceTo(sp));
    }
    const gesture = gestureVelocity(d.samples, now);
    // A flick means a throw is coming: the assistant steps aside so the block can be thrown AT a tower.
    // The ball is a cannonball, not a building block: it is carried low and never lifted onto a tower.
    const ball = kind === "sphere";
    const flick = ball || Math.hypot(gesture.x, gesture.z) * d.gscale >= FLICK_SPEED;
    const pick = moved && !flick
      ? pickBlock(o.x, o.y, o.z, dir.x, dir.y, dir.z, others, t.y, hit ? hit.distanceTo(o) : Infinity, BLOCK_SCALE * 0.3)
      : null;
    if (!hit && !pick) return hide();

    if (!d.started && hit) {
      d.started = true;
      const [hx, , hz] = halfExtents(kind);
      let ox = t.x - hit.x, oz = t.z - hit.z;
      const m = Math.hypot(ox, oz), max = Math.max(hx, hz);
      if (m > max) { ox *= max / m; oz *= max / m; }
      d.offX = ox;
      d.offZ = oz;
      const r0 = body.rotation();
      eul.setFromQuaternion(curQ.set(r0.x, r0.y, r0.z, r0.w), "YXZ");
      // Straighten to the 90° grid, except under a stack: turning the base would twist the tower.
      d.yaw = d.load.length ? eul.y : Math.round(eul.y / HALF_PI) * HALF_PI;
    }

    if (!d.started) return hide();
    const aimX = pick ? pick.x : (hit?.x ?? t.x) + d.offX;
    const aimZ = pick ? pick.z : (hit?.z ?? t.z) + d.offZ;
    const res = flick
      ? clampArena({ x: aimX, z: aimZ, y: carryLevel, yaw: d.yaw, top: RUG_H, supportId: null, snapped: false }, kind)
      : computeCarry({
          kind, x: aimX, z: aimZ, yaw: d.yaw, heldY: t.y, stickyId: pick ? pick.id : d.sticky, others,
          // a block with a stack on it floats hardly at all: the lift-off would be a jerk for the tower
          ...(d.load.length ? { lift: 0.05 } : {}),
        });
    // Under a stack the base keeps its own yaw (aligning it to the grid would turn the whole tower).
    const yawNow = d.load.length ? d.yaw : res.yaw;
    d.last = { x: res.x, y: res.y, z: res.z, yaw: yawNow, top: res.top, snapped: res.snapped, rest: res.rest ?? null };
    if (res.snapped && !d.wasSnapped) buzz(8); // a tiny tick when the block clicks into place
    d.wasSnapped = res.snapped;
    d.sticky = res.supportId;

    // The carried block does not collide with the castle (it must never shove it), so the path itself is kept clear:
    // it stops at the face of another block, slides along it, and rises along a tower until it clears the top.
    const [hxk, , hzk] = halfExtents(kind);
    const cy = Math.abs(Math.cos(yawNow)), sy = Math.abs(Math.sin(yawNow));
    const reach = sweepMove(
      { x: t.x, y: t.y, z: t.z },
      { x: res.x, y: res.y, z: res.z },
      [cy * hxk + sy * hzk, hyHeld, sy * hxk + cy * hzk],
      others,
      t.y,
    );

    // Position: steer by velocity (capped), never teleport. With a stack on the block the velocity may only change
    // as fast as the stack can take (friction carries it; a jerk, or a tall stack pushed hard, tips it over).
    const want = carryVelocity({ x: reach.x - t.x, y: reach.y - t.y, z: reach.z - t.z });
    const cv = d.load.length ? limitAccel(d.cmd, want, loadAccel(d.load.length), dt) : want;
    d.cmd = cv;
    body.setLinvel(cv, true);
    d.vx += (cv.x - d.vx) * 0.2;
    d.vz += (cv.z - d.vz) * 0.2;
    for (const id of d.load) bodies.get(id)?.wakeUp();

    // Orientation: turn upright and to the target yaw by angular velocity along the shortest path.
    const r = body.rotation();
    curQ.set(r.x, r.y, r.z, r.w);
    tgtQ.setFromAxisAngle(UP, yawNow);
    // Dynamics: the carried block leans into the motion (not with a passenger stack on it, not while the
    // magnet holds it level, and only slightly right above a support).
    if (d.load.length === 0 && !res.snapped) {
      const lean = leanFor({ x: d.vx, y: 0, z: d.vz }, res.supportId !== null ? 0.07 : undefined);
      if (lean.angle > 0) tgtQ.premultiply(leanQ.setFromAxisAngle(leanAxis.set(lean.x, 0, lean.z), lean.angle));
    }
    errQ.copy(tgtQ).multiply(curQ.invert());
    if (errQ.w < 0) { errQ.x = -errQ.x; errQ.y = -errQ.y; errQ.z = -errQ.z; errQ.w = -errQ.w; }
    const sinHalf = Math.hypot(errQ.x, errQ.y, errQ.z);
    if (sinHalf < 1e-4) {
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    } else {
      const angle = 2 * Math.atan2(sinHalf, errQ.w);
      const w = Math.min(ROT_MAX, angle * ROT_GAIN) / sinHalf;
      body.setAngvel({ x: errQ.x * w, y: errQ.y * w, z: errQ.z * w }, true);
    }

    // Landing marker.
    const def = shapeDef(kind);
    const [hx, , hz] = halfExtents(kind);
    const m = def.round ? round : rect;
    if (rect) rect.visible = !def.round;
    if (round) round.visible = def.round;
    if (m) {
      m.position.set(res.rest?.x ?? res.x, res.top + 0.012, res.rest?.z ?? res.z); // where it will be put down
      m.rotation.set(-Math.PI / 2, yawNow, 0, "YXZ");
      m.scale.set(hx * 2, hz * 2, 1);
    }
    markMat.color.copy(res.snapped ? MARK_SNAP : MARK_FREE);
    markMat.opacity = res.snapped ? 0.65 : 0.4;
  };

  // An exception inside the frame loop would freeze the whole game: drop the drag instead.
  useFrame((_, delta) => {
    try {
      frame(Math.min(delta, 0.05));
    } catch (err) {
      console.error("Drag aborted:", err);
      onAbort();
    }
  });

  return (
    <>
      <mesh ref={rectRef} visible={false} renderOrder={2} material={markMat}>
        <planeGeometry args={[1, 1]} />
      </mesh>
      <mesh ref={roundRef} visible={false} renderOrder={2} material={markMat}>
        <circleGeometry args={[0.5, 48]} />
      </mesh>
    </>
  );
}

/**
 * Safety net: anything that ends up outside the rug or under the floor is put back inside.
 */
function Keeper() {
  useFrame(() => {
    for (const id of Array.from(bodies.keys())) {
      const b = bodies.get(id);
      const p = poseOf(id);
      if (!b || !p) continue;
      const { t, q } = p;
      try {
        if (!Number.isFinite(t.x + t.y + t.z)) {
          // A broken (NaN) body would poison the camera framing and the placement maths: put it back.
          b.setTranslation({ x: 0, y: 3, z: 0 }, true);
          b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
          b.setLinvel({ x: 0, y: 0, z: 0 }, true);
          b.setAngvel({ x: 0, y: 0, z: 0 }, true);
          continue;
        }
        if (!Number.isFinite(q.x + q.y + q.z + q.w)) b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
        const r = Math.hypot(t.x, t.z);
        if (r > PLAY_AREA + 0.3 || t.y < -1) {
          const k = r > 1e-6 ? Math.min(1, (PLAY_AREA * 0.6) / r) : 1;
          b.setTranslation({ x: t.x * k, y: Math.max(t.y, 0) + 2.5, z: t.z * k }, true);
          b.setLinvel({ x: 0, y: 0, z: 0 }, true);
          b.setAngvel({ x: 0, y: 0, z: 0 }, true);
        }
      } catch {
        bodies.delete(id);
        kinds.delete(id);
      }
    }
  });
  return null;
}

/**
 * Smart camera: frames the whole castle (with room above it for the next block). It looks at the middle of the blocks and
 * picks the distance from their size and spread (`frameFor`): it zooms IN while there are only a few blocks (more
 * so on a wide screen), and OUT as the tower gets tall or the blocks spread out. It never fights the player: it
 * stands still while they orbit or zoom, and a manual zoom is kept as a ratio to what the framing would choose.
 */
function AutoFrame({ controls, drag, orbiting }: {
  controls: React.MutableRefObject<any>;
  drag: React.MutableRefObject<DragState | null>;
  orbiting: React.MutableRefObject<boolean>;
}) {
  const { camera, size } = useThree();
  const userScale = useRef(1);
  const lastFit = useRef(0);
  const wasOrbiting = useRef(false);
  const started = useRef(false);

  useFrame((_, delta) => {
    const ctl = controls.current;
    if (!ctl) return;
    const tgt = ctl.target as THREE.Vector3;
    if (!Number.isFinite(camera.position.x + camera.position.y + camera.position.z + tgt.x + tgt.y + tgt.z)) {
      // Recover from a poisoned camera (a black, frozen screen): back to the start view.
      camera.position.set(...CAMERA_HOME);
      tgt.set(...CAMERA_TARGET);
      userScale.current = 1;
      started.current = false;
      return;
    }

    const boxes: FrameBox[] = [];
    for (const id of Array.from(bodies.keys())) {
      const k = kinds.get(id);
      const p = k ? poseOf(id) : null;
      if (!k || !p) continue;
      const h = worldHalf(k, p.q);
      if (Number.isFinite(p.t.x + p.t.y + p.t.z + h[0] + h[1] + h[2])) boxes.push({ x: p.t.x, y: p.t.y, z: p.t.z, hx: h[0], hy: h[1], hz: h[2] });
    }
    const dist = camera.position.distanceTo(tgt);
    // The camera's own elevation: the framing fits the castle's height as seen from there.
    const pitch = Math.asin(Math.min(1, Math.max(0.2, (camera.position.y - tgt.y) / Math.max(1e-6, dist))));
    const fr = frameFor(boxes, size.width / Math.max(1, size.height), (camera as THREE.PerspectiveCamera).fov, pitch);

    if (orbiting.current) { wasOrbiting.current = true; return; }
    if (wasOrbiting.current) {
      // The player just moved the camera: a changed zoom is kept as a ratio to the framing's own choice.
      wasOrbiting.current = false;
      if (lastFit.current > 0) userScale.current = Math.min(2.5, Math.max(0.4, dist / lastFit.current));
      return;
    }
    lastFit.current = fr.distance;
    // Never move the view while a block is being carried: the scene would slide under the finger (the framing
    // already leaves room above the tower for the next block). It settles once the block is put down.
    if (drag.current) return;
    const wantDist = Math.min(ctl.maxDistance ?? FRAME_DIST_MAX, Math.max(ctl.minDistance ?? 5, fr.distance * userScale.current));

    // First frame: start framed, no glide. Afterwards ease: quicker when zooming out (something grows), slower in.
    const first = !started.current;
    const k = first ? 1 : 1 - Math.exp(-(wantDist > dist ? 2.2 : 1.1) * Math.min(delta, 0.1));
    started.current = true;
    const dx = (fr.cx - tgt.x) * k, dy = (fr.cy - tgt.y) * k, dz = (fr.cz - tgt.z) * k;
    tgt.x += dx; tgt.y += dy; tgt.z += dz;
    camera.position.x += dx; camera.position.y += dy; camera.position.z += dz;
    if (first || Math.abs(wantDist - dist) > 0.04 * dist) {
      camera.position.sub(tgt).setLength(dist + (wantDist - dist) * k).add(tgt);
    }
  });
  return null;
}

/** Stiffer contact solving: a tall stack needs more solver iterations than the engine's default. */
function SolverTuning() {
  const { world } = useRapier();
  useEffect(() => {
    try {
      const ip = (world as unknown as { integrationParameters?: { numSolverIterations?: number } }).integrationParameters;
      if (ip) ip.numSolverIterations = 8;
    } catch {
      /* an engine without this setting keeps its default */
    }
  }, [world]);
  return null;
}

/** Hands the camera and the canvas to the dev-only handle below (never used for gameplay). */
function CamProbe({ probe }: { probe: React.MutableRefObject<{ camera: THREE.Camera; gl: THREE.WebGLRenderer } | null> }) {
  const { camera, gl } = useThree();
  useEffect(() => {
    probe.current = { camera, gl };
  }, [camera, gl, probe]);
  return null;
}

export default function Playroom() {
  const [blocks, setBlocks] = useState<BlockData[]>([]);
  const [colorIdx, setColorIdx] = useState(0);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [trashHot, setTrashHot] = useState(false);
  const [ready, setReady] = useState(false);
  const drag = useRef<DragState | null>(null);
  const controls = useRef<any>(null);
  const orbiting = useRef(false);
  const trashEl = useRef<HTMLButtonElement>(null);
  const nextId = useRef(1);
  const probe = useRef<{ camera: THREE.Camera; gl: THREE.WebGLRenderer } | null>(null);
  /** Double-tap-and-hold camera orbit: the finger that turns the view, the touch that may become the first tap, and that tap. */
  const camOrbit = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const bgTouch = useRef<{ pointerId: number; t: number; x: number; y: number; moved: boolean } | null>(null);
  const lastTap = useRef<Tap | null>(null);

  const clearAll = useCallback(() => {
    drag.current = null;
    setActiveId(null);
    setTrashHot(false);
    bodies.clear();
    kinds.clear();
    setBlocks([]);
  }, []);

  const overTrash = useCallback((x: number, y: number) => {
    const r = trashEl.current?.getBoundingClientRect();
    if (!r) return false;
    const pad = 28;
    return x > r.left - pad && x < r.right + pad && y > r.top - pad && y < r.bottom + pad;
  }, []);

  /** Where new blocks should appear: around the middle of what the camera shows, and only where it is comfortably on screen. */
  const spawnView = (): SpawnOptions => {
    const cam = probe.current?.camera;
    if (!cam) return {};
    cam.updateMatrixWorld();
    const v = new THREE.Vector3();
    const accept = (x: number, z: number) => {
      v.set(x, RUG_H + 1, z).project(cam);
      return v.z > -1 && v.z < 1 && Math.abs(v.x) < 0.6 && v.y > -0.3 && v.y < 0.72; // clear of the screen edge and the tray
    };
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2(0, 0.1), cam);
    const hit = rc.ray.intersectPlane(new THREE.Plane(UP, -RUG_H), new THREE.Vector3());
    return hit ? { anchor: { x: hit.x, z: hit.z }, accept } : { accept };
  };

  const spawn = (kind: ShapeKind) => {
    unlockAudio();
    const color = TOY_COLORS[colorIdx % TOY_COLORS.length]!;
    setColorIdx((i) => i + 1);
    const id = nextId.current++;
    const pos = pickSpawn(kind, snapshot(), Math.random, spawnView());
    setBlocks((b) => [...b, { id, kind, color, spawn: pos }]);
    sfx.spawn();
  };

  const release = useCallback((x: number, y: number) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setActiveId(null);
    setTrashHot(false);
    const body = bodies.get(d.id);
    if (overTrash(x, y)) {
      // The block is about to be deleted. Only its passengers go back to normal (they simply fall); the carried
      // block never gets its collisions back: it overlaps the castle and would blast it apart for a frame.
      for (const id of d.load) {
        const p = bodies.get(id);
        if (p) setPassenger(p, false);
      }
      bodies.delete(d.id);
      kinds.delete(d.id);
      setBlocks((b) => b.filter((bl) => bl.id !== d.id));
      sfx.trash();
      return;
    }
    if (body) {
      endCarry(d);
      const gv = gestureVelocity(d.samples, performance.now());
      // The ball: a flick towards a tower shoots it there; the faster the flick, the faster it flies.
      if (kinds.get(d.id) === "sphere") {
        const t0 = body.translation();
        const shot = ballShot(
          { x: t0.x, y: t0.y, z: t0.z },
          { x: gv.x * d.gscale, z: gv.z * d.gscale },
          snapshot(d.id).filter((o) => !d.load.includes(o.id)),
          halfExtents("sphere")[1],
        );
        if (shot) {
          body.setLinvel(shot.v, true);
          const r = halfExtents("sphere")[1];
          body.setAngvel({ x: shot.v.z / r, y: 0, z: -shot.v.x / r }, true); // rolling spin
          const sp = Math.hypot(shot.v.x, shot.v.z);
          sfx.shoot((sp - BALL_SPEED_MIN) / (BALL_SPEED_MAX - BALL_SPEED_MIN));
          buzz(12);
          // the blocks may be asleep: make sure the whole castle reacts at once
          for (const b of Array.from(bodies.values())) { try { b.wakeUp(); } catch { /* freed */ } }
          return;
        }
      }
      // Over a tower only a hard flick throws; on the floor a smaller gesture does.
      const v = throwVelocity(gv, (d.sticky !== null ? FLICK_SPEED : THROW_MIN) / Math.max(0.2, d.gscale));
      if (v) {
        body.setLinvel(v, true);
        body.setAngvel({ x: v.z * 0.3, y: 0, z: -v.x * 0.3 }, true);
      } else {
        // Gentle place: the block is put down exactly (on a tower: at the spot where its centre of mass is over the
        // support, upright, just touching it). It is not dropped, so there is no impact that could shake the tower.
        const k = kinds.get(d.id);
        const t0 = body.translation();
        const others = snapshot(d.id).filter((o) => !d.load.includes(o.id));
        const onSupport = !!d.last && d.last.top > RUG_H + 0.01;
        if (k && d.last) {
          const [, hyK] = halfExtents(k);
          const px = d.last.rest?.x ?? d.last.x, pz = d.last.rest?.z ?? d.last.z;
          const py = d.last.top + hyK + REST_GAP;
          const near = Math.hypot(px - t0.x, py - t0.y, pz - t0.z) < BLOCK_SCALE * 0.75;
          let target: { x: number; y: number; z: number } | null = null;
          let level = false;
          if (near && !overlapsOther(k, px, py, pz, d.last.yaw, others)) {
            target = { x: px, y: py, z: pz };
            level = d.load.length === 0;
          } else if (overlapsOther(k, t0.x, t0.y, t0.z, d.last.yaw, others)) {
            // still on its way and overlapping something: its computed spot, so nothing pops out
            target = { x: d.last.x, y: d.last.y, z: d.last.z };
          }
          if (target) {
            const dx = target.x - t0.x, dy = target.y - t0.y, dz = target.z - t0.z;
            body.setTranslation(target, true);
            if (level) body.setRotation({ x: 0, y: Math.sin(d.last.yaw / 2), z: 0, w: Math.cos(d.last.yaw / 2) }, true);
            for (const id of d.load) {
              const pb = bodies.get(id);
              if (!pb) continue;
              const pt = pb.translation();
              pb.setTranslation({ x: pt.x + dx, y: pt.y + dy, z: pt.z + dz }, true);
            }
          }
        }
        // On a tower or magnet-locked: no leftover motion. On the floor otherwise: a natural little slide (the
        // passengers move with it, so the stack does not topple), then it settles under friction.
        const keep = d.last?.snapped || onSupport ? 0 : RELEASE_KEEP;
        for (const id of [d.id, ...d.load]) {
          const b = bodies.get(id);
          if (!b) continue;
          const lv = b.linvel();
          b.setLinvel({ x: lv.x * keep, y: 0, z: lv.z * keep }, true);
          b.setAngvel({ x: 0, y: 0, z: 0 }, true);
        }
        buzz(10);
      }
    }
    sfx.drop();
  }, [overTrash]);

  const turnHeld = useCallback(() => {
    const d = drag.current;
    if (!d || d.load.length) return; // turning the base would twist the tower on it
    d.yaw += HALF_PI;
    sfx.click();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "e" || e.key === "E" || e.key === " ") turnHeld();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [turnHeld]);

  /** Drop the current drag without placing anything special (second finger, lost pointer, tab hidden, error). */
  const cancelDrag = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setActiveId(null);
    setTrashHot(false);
    try {
      endCarry(d);
      const body = bodies.get(d.id);
      body?.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body?.setAngvel({ x: 0, y: 0, z: 0 }, true);
    } catch {
      /* the body is already gone */
    }
  }, []);

  const onGrab = useCallback((id: number, e: ThreeEvent<PointerEvent>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.pointerType === "touch" && !e.isPrimary) return; // a second finger never grabs
    e.stopPropagation();
    if (drag.current) {
      // A new primary pointer means the old one is gone (a lost "up"): recover instead of staying stuck.
      if (e.isPrimary && e.pointerId !== drag.current.pointerId) cancelDrag();
      else return;
    }
    const body = bodies.get(id);
    if (!body) return;
    unlockAudio();
    const all = snapshot();
    const base = all.find(o => o.id === id);
    const load = base ? supportedAbove(base, all) : [];
    setCarried(body, true); // carried: dynamic, floats, touches only the ground and its own passengers
    for (const pid of load) {
      const p = bodies.get(pid);
      if (p) setPassenger(p, true);
    }
    drag.current = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, offX: 0, offZ: 0, started: false, x0: e.clientX, y0: e.clientY, last: null, cmd: { x: 0, y: 0, z: 0 }, gscale: 1, vx: 0, vz: 0, wasSnapped: false, sticky: null, yaw: 0, load, samples: [], samplesY: 0 };
    setActiveId(id);
    sfx.pick();
  }, [cancelDrag]);

  /** Stop turning the view with one finger (finger lifted, second finger, lost pointer, tab hidden). */
  const endOrbit = useCallback(() => {
    if (!camOrbit.current) return;
    camOrbit.current = null;
    orbiting.current = false; // AutoFrame keeps the new angle and any zoom ratio, as after a two-finger turn
  }, []);

  /** Turn the camera around the look-at point by a finger movement (same limits as the two-finger rotate). */
  const orbitBy = useCallback((dx: number, dy: number) => {
    const cam = probe.current?.camera, ctl = controls.current;
    if (!cam || !ctl) return;
    const tgt = ctl.target as THREE.Vector3;
    orbitOff.copy(cam.position).sub(tgt);
    orbitSph.setFromVector3(orbitOff);
    const h = probe.current!.gl.domElement.getBoundingClientRect().height;
    const r = orbitStep(orbitSph.theta, orbitSph.phi, dx, dy, h);
    orbitSph.theta = r.theta;
    orbitSph.phi = r.phi;
    orbitSph.makeSafe();
    cam.position.copy(tgt).add(orbitOff.setFromSpherical(orbitSph));
    cam.lookAt(tgt);
    ctl.update?.();
  }, []);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      // The rotate button is meant to be pressed with a second finger while carrying.
      if ((e.target as Element | null)?.closest?.("[data-keep-drag]")) return;
      // A second finger (never the primary pointer) hands the view back to the camera. No pointer bookkeeping
      // that could go stale: if an "up" is ever lost, nothing stays stuck.
      if (e.pointerType === "touch" && !e.isPrimary) {
        cancelDrag();
        endOrbit();
        bgTouch.current = null;
        lastTap.current = null;
        return;
      }
      // A new primary pointer while still orbiting means the old "up" was lost.
      if (camOrbit.current && camOrbit.current.pointerId !== e.pointerId) endOrbit();
      // Only touches on the empty scene count for the double tap (not the tray, not a grabbed block).
      if (!(e.target instanceof HTMLCanvasElement)) { lastTap.current = null; return; }
      if (drag.current && drag.current.pointerId === e.pointerId) { lastTap.current = null; return; }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const now = performance.now();
      if (isDoubleTap(lastTap.current, { t: now, x: e.clientX, y: e.clientY })) {
        // Second tap held down: this finger now turns the camera until it is lifted.
        lastTap.current = null;
        bgTouch.current = null;
        camOrbit.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
        orbiting.current = true; // the auto framing stands still meanwhile
        buzz(6);
        return;
      }
      bgTouch.current = { pointerId: e.pointerId, t: now, x: e.clientX, y: e.clientY, moved: false };
    };
    const move = (e: PointerEvent) => {
      const o = camOrbit.current;
      if (o && e.pointerId === o.pointerId) {
        if (e.pointerType === "mouse" && e.buttons === 0) { endOrbit(); return; }
        const dx = e.clientX - o.x, dy = e.clientY - o.y;
        o.x = e.clientX;
        o.y = e.clientY;
        orbitBy(dx, dy);
        return;
      }
      const b = bgTouch.current;
      if (b && e.pointerId === b.pointerId && Math.hypot(e.clientX - b.x, e.clientY - b.y) > TAP_MOVE) b.moved = true;
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      // A mouse button released outside the window sends no "up" here: do not stay stuck to the cursor.
      if (e.pointerType === "mouse" && e.buttons === 0) {
        release(e.clientX, e.clientY);
        return;
      }
      d.x = e.clientX;
      d.y = e.clientY;
      const hot = overTrash(e.clientX, e.clientY);
      setTrashHot((h) => (h === hot ? h : hot));
    };
    const up = (e: PointerEvent) => {
      if (camOrbit.current && e.pointerId === camOrbit.current.pointerId) { endOrbit(); return; }
      const b = bgTouch.current;
      if (b && e.pointerId === b.pointerId) {
        bgTouch.current = null;
        const now = performance.now();
        // A short, still touch on the empty scene: the first half of a double tap.
        lastTap.current = !b.moved && now - b.t <= TAP_MAX_MS ? { t: now, x: e.clientX, y: e.clientY } : null;
      }
      const d = drag.current;
      if (d && e.pointerId === d.pointerId) release(e.clientX, e.clientY);
    };
    const cancel = (e: PointerEvent) => {
      if (camOrbit.current && e.pointerId === camOrbit.current.pointerId) endOrbit();
      if (bgTouch.current?.pointerId === e.pointerId) bgTouch.current = null;
      lastTap.current = null;
      const d = drag.current;
      if (d && e.pointerId === d.pointerId) release(e.clientX, e.clientY);
    };
    const away = () => { cancelDrag(); endOrbit(); };
    const hidden = () => {
      if (document.hidden) { cancelDrag(); endOrbit(); }
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", away);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", away);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [release, overTrash, cancelDrag, endOrbit, orbitBy]);

  // Dev-only handle (dropped from the built app): lets a scripted check read the room, drive it and
  // aim the pointer exactly, so the carry/stack flow can be verified instead of assumed.
  const devApi = useMemo(() => ({}) as Record<string, any>, []);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const project = (x: number, y: number, z: number) => {
      const p = probe.current;
      if (!p) return null;
      const v = new THREE.Vector3(x, y, z).project(p.camera);
      const r = p.gl.domElement.getBoundingClientRect();
      return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (-v.y * 0.5 + 0.5) * r.height };
    };
    const pose = (id: number) => {
      const b = bodies.get(id), k = kinds.get(id);
      if (!b || !k) return null;
      const t = b.translation(), q = b.rotation();
      return { t, q, k };
    };
    Object.assign(devApi, {
      blocks: () => snapshot(),
      spawn,
      clear: clearAll,
      turn: turnHeld,
      dragState: () => drag.current,
      velocity: (id: number) => bodies.get(id)?.linvel(),
      setPose: (id: number, x: number, y: number, z: number) => {
        const b = bodies.get(id);
        if (!b) return;
        b.setTranslation({ x, y, z }, true);
        b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
        b.setLinvel({ x: 0, y: 0, z: 0 }, true);
        b.setAngvel({ x: 0, y: 0, z: 0 }, true);
      },
      project,
      towerHeight: () => {
        let H = 0;
        bodies.forEach((b, id) => {
          const k = kinds.get(id);
          if (!k) return;
          const t = b.translation(), q = b.rotation();
          H = Math.max(H, t.y + worldHalf(k, q)[1]);
        });
        return H;
      },
      cameraInfo: () => {
        const p = probe.current, ctl = controls.current;
        if (!p || !ctl) return null;
        return { dist: p.camera.position.distanceTo(ctl.target), targetY: ctl.target.y };
      },
      screenPos: (id: number) => {
        const p = pose(id);
        return p ? project(p.t.x, p.t.y, p.t.z) : null;
      },
      screenTop: (id: number) => {
        const p = pose(id);
        return p ? project(p.t.x, p.t.y + worldHalf(p.k, p.q)[1], p.t.z) : null;
      },
    });
    (window as any).__game = devApi;
  });

  const nextColor = TOY_COLORS[colorIdx % TOY_COLORS.length]!;

  return (
    <div className="fixed inset-0 select-none overflow-hidden bg-[#2c3666] touch-none" data-scene-ready={ready ? "" : undefined}>
      <Canvas
        shadows
        dpr={[1, 2]}
        camera={{ position: CAMERA_HOME, fov: CAMERA_FOV }}
        onCreated={() => setTimeout(() => setReady(true), 300)}
        style={{ position: "absolute", inset: 0 }}
      >
        {/* A brighter, twilight-blue playroom (it used to be near-black navy). */}
        <color attach="background" args={["#2c3666"]} />
        <fog attach="fog" args={["#2c3666", 70, 140]} />
        <hemisphereLight args={["#e6ebff", "#5b4f72", 1.05]} />
        <ambientLight intensity={0.18} color="#fff4e6" />
        <directionalLight
          position={[6, 12, 5]}
          intensity={2.1}
          castShadow
          shadow-mapSize={[2048, 2048]}
          shadow-camera-left={-(PLAY_AREA + 1)}
          shadow-camera-right={PLAY_AREA + 1}
          shadow-camera-top={PLAY_AREA + 1}
          shadow-camera-bottom={-(PLAY_AREA + 1)}
          shadow-bias={-0.0004}
        />
        <Environment resolution={128}>
          <Lightformer intensity={2.4} position={[0, 6, 0]} scale={[10, 10, 1]} rotation-x={Math.PI / 2} />
          <Lightformer intensity={1.4} color="#ffd9a0" position={[-6, 2, -2]} rotation-y={Math.PI / 2} scale={[20, 2, 1]} />
          <Lightformer intensity={1.2} color="#a8d8ff" position={[6, 2, 2]} rotation-y={-Math.PI / 2} scale={[20, 2, 1]} />
        </Environment>
        <Suspense fallback={null}>
          <Physics gravity={[0, -GRAVITY, 0]} timeStep={1 / 120}>
            <SolverTuning />
            <Room />
            {blocks.map((b) => (
              <Block key={b.id} data={b} onGrab={onGrab} active={activeId === b.id} />
            ))}
          </Physics>
        </Suspense>
        <ContactShadows position={[0, RUG_H + 0.004, 0]} opacity={0.5} scale={(PLAY_AREA + 1) * 2} blur={2.5} far={4} />
        <DragController drag={drag} onAbort={cancelDrag} />
        <CamProbe probe={probe} />
        <Keeper />
        <AutoFrame controls={controls} drag={drag} orbiting={orbiting} />
        <OrbitControls
          ref={controls}
          onStart={() => { orbiting.current = true; }}
          onEnd={() => { orbiting.current = false; }}
          target={CAMERA_TARGET}
          enablePan={false}
          enableRotate
          enableZoom
          rotateSpeed={0.75}
          zoomSpeed={0.8}
          minDistance={6}
          maxDistance={FRAME_DIST_MAX}
          minPolarAngle={CAMERA_MIN_POLAR}
          maxPolarAngle={CAMERA_MAX_POLAR}
          mouseButtons={{ LEFT: undefined as any, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }}
          touches={{ ONE: undefined as any, TWO: THREE.TOUCH.DOLLY_ROTATE }}
        />
      </Canvas>

      {/* Carry actions: only visible while a block is being dragged, small and quiet */}
      <div
        className="pointer-events-none absolute inset-x-0 flex items-end justify-between px-4"
        style={{ bottom: "calc(env(safe-area-inset-bottom) + 100px)" }}
      >
        <button
          data-keep-drag
          tabIndex={-1}
          aria-hidden={activeId === null}
          onPointerDown={(e) => { e.stopPropagation(); turnHeld(); }}
          aria-label="Elem forgatása"
          className={`flex h-14 w-14 items-center justify-center rounded-full border border-white/15 bg-white/10 text-white/80 backdrop-blur transition-all duration-150 active:scale-90 ${
            activeId !== null ? "pointer-events-auto scale-100 opacity-100" : "scale-75 opacity-0"
          }`}
        >
          <RotateCw className="h-6 w-6" />
        </button>
        <button
          ref={trashEl}
          tabIndex={-1}
          aria-hidden={activeId === null}
          aria-label="Kuka: ide húzd a törlendő elemet"
          className={`flex h-14 w-14 items-center justify-center rounded-full border backdrop-blur transition-all duration-150 ${
            activeId === null
              ? "scale-75 border-white/15 bg-white/10 text-white/70 opacity-0"
              : trashHot
                ? "scale-125 border-destructive bg-destructive text-white opacity-100"
                : "scale-100 border-white/15 bg-white/10 text-white/70 opacity-100"
          }`}
        >
          <Trash2 className="h-6 w-6" />
        </button>
      </div>

      {blocks.length === 0 && (
        <div className="pointer-events-none absolute inset-x-0 top-1/3 text-center font-display text-xl font-bold text-white/80 drop-shadow">
          Koppints egy elemre lent!
        </div>
      )}

      {/* One slim, scrollable row (kept low and see-through so the playroom has room on screen). */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-3" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 6px)" }}>
        <div role="group" aria-label="Építőelemek" className="pointer-events-auto mx-auto flex w-fit max-w-full touch-pan-x gap-0.5 overflow-x-auto overscroll-x-contain rounded-2xl bg-card/55 px-1 py-0.5 shadow-toy backdrop-blur-md">
          {SELECTABLE_SHAPES.map((s) => (
            <Button
              key={s.kind}
              variant="ghost"
              onClick={() => spawn(s.kind)}
              aria-label={s.label}
              title={s.label}
              className="h-[76px] w-[76px] shrink-0 rounded-none p-0 transition-transform hover:bg-transparent active:scale-90 [&_svg]:size-[76px]"
            >
              <ShapeIcon kind={s.kind} color={nextColor} className="h-full w-full" />
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

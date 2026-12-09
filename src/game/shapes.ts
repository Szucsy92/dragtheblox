// Pure data about the toy blocks: no React, no three.js.
export type ShapeKind =
  | "cube"
  | "brick"
  | "cylinder"
  | "arch"
  | "roof"
  | "cone"
  | "sphere"
  | "half";

export interface ShapeDef {
  kind: ShapeKind;
  label: string;
  /** Half extents in block units (before BLOCK_SCALE): x = width, y = height, z = depth. */
  half: [number, number, number];
  /** Has a flat, level top that other blocks can sit on (magnet / snap target). */
  flatTop: boolean;
  /** Round footprint (the landing marker is drawn as a circle). */
  round: boolean;
}

/** Edge length of the basic cube in world units. The old toys were 1.18. */
export const BLOCK_SCALE = 2.4;
/** How much bigger than the old toys: gravity and speeds scale with it so the motion feels the same. */
const SIZE_RATIO = BLOCK_SCALE / 1.18;

export const SHAPES: ShapeDef[] = [
  { kind: "cube", label: "Kocka", half: [0.5, 0.5, 0.5], flatTop: true, round: false },
  { kind: "brick", label: "Téglatest", half: [1, 0.5, 0.5], flatTop: true, round: false },
  { kind: "cylinder", label: "Henger", half: [0.5, 0.5, 0.5], flatTop: true, round: true },
  { kind: "arch", label: "Boltív", half: [1, 0.6, 0.5], flatTop: true, round: false },
  { kind: "roof", label: "Tető", half: [1, 0.4, 0.5], flatTop: false, round: false },
  { kind: "cone", label: "Kúp", half: [0.5, 0.5, 0.5], flatTop: false, round: true },
  { kind: "sphere", label: "Golyó", half: [0.5, 0.5, 0.5], flatTop: false, round: true },
  { kind: "half", label: "Félgömb", half: [0.6, 0.3, 0.6], flatTop: false, round: true },
];

/** Tray choices; retain full definitions for geometry and existing physics helpers. */
export const SELECTABLE_SHAPES = SHAPES.filter((shape) => shape.kind !== "half" && shape.kind !== "cone");

export const shapeDef = (k: ShapeKind) => SHAPES.find((s) => s.kind === k)!;

/** Half extents in world units. Visual and collider are both built from this, so they always agree. */
export function halfExtents(k: ShapeKind): [number, number, number] {
  const [x, y, z] = shapeDef(k).half;
  return [x * BLOCK_SCALE, y * BLOCK_SCALE, z * BLOCK_SCALE];
}

/** Bright playroom toy colours */
export const TOY_COLORS = [
  "#e63946", // red
  "#f4a020", // orange
  "#ffd60a", // yellow
  "#2a9d4b", // green
  "#1d7fd8", // blue
  "#8e44ad", // purple
  "#ff6fa8", // pink
  "#17bebb", // teal
];

export interface BlockData {
  id: number;
  kind: ShapeKind;
  color: string;
  spawn: [number, number, number];
}

// ---- Collision groups: (membership << 16) | filter ----
export const GROUP_BLOCK = 0x00010005; // blocks: collide with blocks + ground
// The carried block touches only the ground, the walls and its own passengers (the blocks resting on it), so
// it can never shove or plough through the rest of the castle, while the stack on top is carried by real friction.
export const GROUP_HELD = 0x0002000c;
export const GROUP_PASSENGER = 0x00090007; // blocks riding on the carried block: collide with everything else too
export const GROUP_GROUND = 0x0004ffff; // rug and walls: collide with everything

// ---- World ----
export const PLAY_AREA = 14; // grew with the blocks (12.4 at BLOCK_SCALE 2.125)
/** The rug has real thickness: this is the height of the walkable ground, visuals and physics agree. */
export const RUG_H = 0.05;
/** Carried blocks are kept at least this far inside the rim (the wall colliders' inner face is exactly PLAY_AREA). */
export const ARENA_MARGIN = 0.15;
export const GRAVITY = 9.81 * SIZE_RATIO;

// ---- Feel constants ----
export const SPAWN_HEIGHT = 2.4; // centre height of a new block above the rug (a soft landing: it must not shake the castle)
/** New blocks appear around the middle of what the camera shows, within this fraction of the arena radius. */
export const SPAWN_RADIUS = 0.4;
export const DRAG_LIFT = 0.3; // carried blocks float this far above the rug
export const HOVER_GAP = 0.06; // carried blocks float this far above a tower top (tiny, soft drop)
export const CARRY_GAIN = 14; // 1/s: how eagerly a carried block follows the finger
export const CARRY_MAX = 14; // u/s: horizontal cap
/** Vertical cap: much higher, so a block climbs a tall tower without lagging far behind the finger. */
export const CARRY_MAX_Y = 28;
export const ROT_GAIN = 14; // 1/s: how fast a carried block turns to its target yaw
export const ROT_MAX = 14; // rad/s
// Gesture speeds are normalised to the default camera distance (see GESTURE_REF_DIST), so they mean the same on screen:
// 10 u/s is about a quarter of the screen height per second, 20 u/s about half. A leisurely drag (0.1-0.2 screen
// heights per second) is neither a throw nor a flick; the old values (3 and 6) counted every normal drag as one.
export const THROW_MIN = 10; // gesture speed (u/s) at release on the floor: slower = gentle place, faster = throw
/** Gesture speed above which a throw is coming: the lift assistant steps aside (and releasing over a tower throws). */
export const FLICK_SPEED = 20;
export const THROW_MAX = 24;

// ---- Stable building ----
/** A carried block's centre of mass is kept at least this far (in block units) inside the edge of the top it lands on. */
export const SAFE_EDGE = 0.12;
/** A released block is put down this far above its support: no drop, so no impact that could shake a tall stack. */
export const REST_GAP = 0.004;
/** Largest acceleration (as a fraction of gravity) for carrying a block that has a stack on it, divided by the stack height. */
export const LOAD_ACCEL = 0.6;

// ---- Camera ----
export const CAMERA_HOME: [number, number, number] = [12, 23, 20.5]; // ~40° above the rug: aiming stays accurate
export const CAMERA_TARGET: [number, number, number] = [0, 1.5, 0];
export const CAMERA_FOV = 45;
export const CAMERA_MAX_POLAR = 1.25; // rad from straight down: never a near-horizontal view (the finger ray gets useless)
export const CAMERA_MIN_POLAR = 0.15;
/** Framing: the view always covers at least this wide a stretch of rug (a few blocks are seen big), plus the padding. */
export const FRAME_MIN_SPAN = 8.4;
export const FRAME_PAD = 1.8;
/** A cube is never framed smaller than this fraction of the screen width: scattered blocks may run off screen rather than shrink the building. */
export const FRAME_MIN_BLOCK_FRACTION = 0.16;
/** The view always leaves this much room above the tower, in blocks: the next block goes there. */
export const FRAME_HEADROOM = 1.3;
/** Finger speed is judged at this camera distance (the default view): zoomed out, the same finger speed is not a "flick". */
export const GESTURE_REF_DIST = 28;
export const FRAME_DIST_MIN = 10;
export const FRAME_DIST_MAX = 64;

// ---- Smart building ----
/** Fraction of the carried block's footprint that must be over another block to count as "on top of it". */
export const SUPPORT_OVERLAP = 0.22;
/** Once on a support it is kept until the block has left the top completely (any overlap at all): it is then carried clear of the tower, never dropped beside it with a hop. */
export const SUPPORT_KEEP = 0.001;
/** Support up-vector must be at least this vertical (cos ≈ 16°) to count as a level surface. */
export const TILT_OK = 0.96;
/** Magnet grid on a flat top, in block units (0.5 = half a cube). */
export const SNAP_STEP = 0.5;
/** Magnet pull range around each grid point, in block units. */
export const SNAP_RANGE = 0.25;
/** On a tower (from the third level up) the magnet reaches this far: high up the finger cannot place precisely. */
export const SNAP_RANGE_TOWER = 0.45;
/** Inside this fraction of the range the magnet is exact; outside it eases off smoothly to nothing (no jumps). */
export const SNAP_HARD = 0.6;
/** Edge alignment (flush edges, centres) wins over the plain grid when it is nearly as close. */
export const SNAP_EDGE_BIAS = 0.7;
/** Gap left when two blocks are pulled together on the same level (touching, not overlapping). */
export const CONTACT_EPS = 0.004;

// ---- Carry dynamics ----
/** A carried block leans into the direction it is moved, like a weight on the finger. */
export const TILT_PER_SPEED = 0.025; // rad per u/s
export const TILT_MAX = 0.22; // rad (about 12°)
/** Fraction of the carry velocity a released (not magnet-locked) block keeps: a natural little slide. */
export const RELEASE_KEEP = 0.35;

// ---- Ball (cannonball) ----
/** The ball is heavier than a block of its size: it knocks a tower apart instead of bouncing off it. */
export const BALL_DENSITY = 3;
export const BALL_RESTITUTION = 0.15;
/** Normalised finger speed (see THROW_MIN) above which a released ball is SHOT; slower, it is just put down. */
export const BALL_SHOT_MIN = 6;
/** Shot speed = finger speed x BALL_SHOT_GAIN, kept within [BALL_SPEED_MIN, BALL_SPEED_MAX] (world u/s): flick harder, hit harder. */
export const BALL_SHOT_GAIN = 1.5;
export const BALL_SPEED_MIN = 12;
export const BALL_SPEED_MAX = 50;
/** Aim help: a block within this angle (rad) of the flick direction is the target; the ball flies straight at it. */
export const BALL_AIM_CONE = 0.38;
/** The ball is aimed at this fraction of the target tower's height (low enough to knock the base, high enough to topple it). */
export const BALL_AIM_HEIGHT = 0.4;

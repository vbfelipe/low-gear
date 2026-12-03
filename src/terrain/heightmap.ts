/**
 * Rolling Hills 768m x 768m off-road terrain, organic spline trails, watershed shallow creeks,
 * natural marshy mud bottomlands & RGBA splatmap generator.
 */

export const WORLD_SIZE = 768;
export const DEFAULT_WATER_LEVEL = -1.25;
/** Strict maximum water depth in meters (~below the 0.365m middle of the Trailfox 4x4 tires) */
export const MAX_PUDDLE_DEPTH = 0.26;
/** Margin in meters from mesh edge where invisible Rapier boundary walls enclose the valley */
export const MAP_BOUNDARY_MARGIN = 16;

export interface SurfaceWeights {
  /** R channel: wet/soft mud in marshy bottomlands, mud parks & riverbanks (0..1) */
  mud: number;
  /** G channel: lush medium grass on open rolling hills & meadows (0..1) */
  grass: number;
  /** B channel: worn dirt/grassGround on winding natural backcountry trails (0..1) */
  trail: number;
  /** A channel: rocky faces on steep slopes & high mountain ridges (0..1) */
  rock: number;
}

export interface ShallowStream {
  name: string;
  /** Ordered [x, z] waypoints along the meandering creek centerline */
  points: ReadonlyArray<readonly [number, number]>;
  /** Average half-width of the shallow water channel in meters */
  waterHalfWidth: number;
  /** Outer half-width of the surrounding wet muddy riverbank in meters */
  bankHalfWidth: number;
  /** Target shallow depth in meters (strictly capped <= MAX_PUDDLE_DEPTH = 0.26m) */
  depth: number;
}

export interface MudZone {
  name: string;
  /** Smooth curved centerline points for an organic mud bottomland/bog */
  points: ReadonlyArray<readonly [number, number]>;
  coreRadius: number;
  outerRadius: number;
  floorOffset: number;
}

/**
 * Evaluates a smooth Centripetal Catmull-Rom spline through 2D control points,
 * returning a dense list of organic curve vertices (zero sharp polygon corners!).
 */
function sampleCatmullRom2D(
  ctrl: ReadonlyArray<readonly [number, number]>,
  samplesPerSeg = 10,
  closed = false
): Array<readonly [number, number]> {
  const n = ctrl.length;
  if (n < 2) return [...ctrl];
  const out: Array<readonly [number, number]> = [];
  const segCount = closed ? n : n - 1;

  const getPt = (idx: number): readonly [number, number] => {
    if (closed) return ctrl[((idx % n) + n) % n];
    return ctrl[Math.max(0, Math.min(n - 1, idx))];
  };

  for (let i = 0; i < segCount; i++) {
    const p0 = getPt(i - 1);
    const p1 = getPt(i);
    const p2 = getPt(i + 1);
    const p3 = getPt(i + 2);

    const steps = i === segCount - 1 && !closed ? samplesPerSeg : samplesPerSeg;
    for (let s = 0; s < steps; s++) {
      const t = s / samplesPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  if (!closed) {
    out.push(ctrl[n - 1]);
  } else {
    out.push(out[0]);
  }
  return out;
}

/**
 * Natural watershed creek systems (main winding East River + West Bog Creek + South Clay Branch
 * that curve organically across the valley like real countryside waterways, strictly <= 26cm deep!).
 */
const RAW_STREAMS: ReadonlyArray<{
  name: string;
  ctrl: ReadonlyArray<readonly [number, number]>;
  waterHalfWidth: number;
  bankHalfWidth: number;
  depth: number;
}> = [
  // 1. East Valley River: winds gracefully from the NE foothills down through the East Floodplain to the SE marsh
  {
    name: 'East Mud Creek',
    ctrl: [
      [235, 285],
      [182, 222],
      [144, 152],
      [178, 86],
      [204, 18],
      [166, -48],
      [148, -118],
      [194, -184],
      [252, -242],
    ],
    waterHalfWidth: 7.4,
    bankHalfWidth: 23.0,
    depth: 0.24,
  },

  // 2. Central Feeder Brook: branches naturally off East Mud Creek toward the central meadow
  {
    name: 'East Mud Creek',
    ctrl: [
      [164, -46],
      [112, -52],
      [68, -42],
      [38, -28],
    ],
    waterHalfWidth: 4.8,
    bankHalfWidth: 15.0,
    depth: 0.19,
  },

  // 3. West Bog Creek: snakes from the NW highlands right through the giant West Mud Bog Park
  {
    name: 'West Bog Creek',
    ctrl: [
      [-268, 212],
      [-204, 166],
      [-146, 128],
      [-104, 82],
      [-62, 52],
      [-36, 32],
    ],
    waterHalfWidth: 6.6,
    bankHalfWidth: 21.0,
    depth: 0.24,
  },

  // 4. South Clay Creek: meanders from the South-Central valley across the South Clay Bowl to the SW marsh
  {
    name: 'South Clay Creek',
    ctrl: [
      [42, -104],
      [-16, -138],
      [-74, -168],
      [-136, -158],
      [-196, -124],
      [-248, -74],
      [-276, -18],
    ],
    waterHalfWidth: 6.4,
    bankHalfWidth: 20.5,
    depth: 0.23,
  },

  // 5. North Highland Brook: shallow mountain creek crossing the North Trail
  {
    name: 'North Creek Ford',
    ctrl: [
      [-92, 188],
      [-36, 178],
      [16, 198],
      [74, 214],
      [144, 154], // flows cleanly into East Mud Creek like a real watershed!
    ],
    waterHalfWidth: 5.0,
    bankHalfWidth: 16.5,
    depth: 0.20,
  },
];

export const ROLLING_HILLS_STREAMS: readonly ShallowStream[] = RAW_STREAMS.map((s) => ({
  name: s.name,
  points: sampleCatmullRom2D(s.ctrl, 8, false),
  waterHalfWidth: s.waterHalfWidth,
  bankHalfWidth: s.bankHalfWidth,
  depth: s.depth,
}));

/**
 * Wide, organic marshy mud parks & river floodplains (curved along natural splines so there
 * are zero stamped oval/MS-Paint blobs!).
 */
const RAW_MUD_ZONES: ReadonlyArray<{
  name: string;
  ctrl: ReadonlyArray<readonly [number, number]>;
  coreRadius: number;
  outerRadius: number;
  floorOffset: number;
}> = [
  // 1. Sprawling NW Mud Bog Park (~145m x 95m organic mud bottomland!)
  {
    name: 'West Mud Bog Park',
    ctrl: [
      [-78, 66],
      [-118, 96],
      [-158, 134],
      [-192, 118],
      [-154, 78],
    ],
    coreRadius: 30,
    outerRadius: 56,
    floorOffset: 0.15,
  },

  // 2. East Mud Creek Floodplain (wide muddy marsh valley flanking the river bends)
  {
    name: 'East Mud Creek',
    ctrl: [
      [154, 146],
      [188, 72],
      [196, 8],
      [162, -62],
      [158, -124],
    ],
    coreRadius: 22,
    outerRadius: 42,
    floorOffset: 0.16,
  },

  // 3. South Clay Mud Bowl (open meandering clay & mud play valley)
  {
    name: 'South Clay Mud Bowl',
    ctrl: [
      [6, -124],
      [-48, -158],
      [-108, -168],
      [-168, -142],
    ],
    coreRadius: 28,
    outerRadius: 50,
    floorOffset: 0.16,
  },

  // 4. Southwest & Southeast Outer Mud Flats
  {
    name: 'Southwest Marsh',
    ctrl: [
      [-212, -118],
      [-248, -78],
      [-264, -36],
    ],
    coreRadius: 20,
    outerRadius: 38,
    floorOffset: 0.16,
  },
  {
    name: 'Southeast Mud Basin',
    ctrl: [
      [176, -164],
      [212, -198],
      [246, -218],
    ],
    coreRadius: 22,
    outerRadius: 40,
    floorOffset: 0.16,
  },
];

export const ROLLING_HILLS_MUD_ZONES: readonly MudZone[] = RAW_MUD_ZONES.map((m) => ({
  name: m.name,
  points: sampleCatmullRom2D(m.ctrl, 7, false),
  coreRadius: m.coreRadius,
  outerRadius: m.outerRadius,
  floorOffset: m.floorOffset,
}));

export interface HeightmapData {
  width: number;
  depth: number;
  worldWidth: number;
  worldDepth: number;
  heights: Float32Array;
  /** Row-major RGBA splat weights (width * depth * 4): [R=mud, G=grassMedium, B=grassGround, A=rocky] */
  splatRgba: Uint8Array;
  minHeight: number;
  maxHeight: number;
  sourceLabel: string;
}

function hash2(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Polynomial smooth-maximum so valleys curve naturally without flat pancake floors! */
function smoothMax(a: number, b: number, k = 2.2): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
}

function valueNoise2D(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);

  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);

  const k0 = a + (b - a) * ux;
  const k1 = c + (d - c) * ux;
  return (k0 + (k1 - k0) * uz) * 2 - 1;
}

function fbm(x: number, z: number, seed: number, octaves = 4, lacunarity = 2.03, gain = 0.48): number {
  let sum = 0;
  let amp = 1;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(x * freq, z * freq, seed + i * 97);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm;
}

function ridgedFbm(x: number, z: number, seed: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let prev = 1.0;
  for (let i = 0; i < octaves; i++) {
    let n = 1 - Math.abs(valueNoise2D(x * freq, z * freq, seed + i * 131));
    n = n * n;
    sum += n * amp * prev;
    prev = Math.max(0.25, Math.min(1.0, n * 1.6));
    freq *= 2.1;
    amp *= 0.5;
  }
  return sum;
}

function distToSegment2D(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax;
  const vz = bz - az;
  const wx = px - ax;
  const wz = pz - az;
  const lenSq = vx * vx + vz * vz;
  const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, (wx * vx + wz * vz) / lenSq)) : 0;
  return Math.hypot(px - (ax + t * vx), pz - (az + t * vz));
}

function distToPolyline2D(px: number, pz: number, pts: ReadonlyArray<readonly [number, number]>): number {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distToSegment2D(px, pz, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Nature-made, smoothly curved backcountry trails (Catmull-Rom splines with organic S-bends,
 * hillside sweepers, river fords, and scenic mountain loops — ZERO straight lines or octagons!).
 */
const TRAIL_POLYLINES: ReadonlyArray<{
  pts: ReadonlyArray<readonly [number, number]>;
  halfWidth: number;
}> = [
  // 1. Main Valley Spine Road (sweeps gently from South-West -> Spawn Clearing -> North-East Ridge!)
  {
    pts: sampleCatmullRom2D(
      [
        [-214, -192],
        [-152, -196],
        [-84, -148],
        [-28, -82],
        [0, 0],
        [18, 66],
        [-14, 134],
        [12, 206],
        [86, 268],
        [184, 248],
      ],
      9,
      false
    ),
    halfWidth: 4.4,
  },

  // 2. West Overland Trail (branches smoothly near Spawn through West Mud Bog Park,
  //    then curves organically around the Southwest foothills onto the Main Valley Spine!)
  {
    pts: sampleCatmullRom2D(
      [
        [0, 0],
        [-38, 22],
        [-94, 74],
        [-158, 128],
        [-228, 142],
        [-284, 88],
        [-292, -6],
        [-258, -108],
        [-232, -166],
        [-198, -198],
        [-152, -196],
      ],
      9,
      false
    ),
    halfWidth: 4.0,
  },

  // 3. East River & Highland Trail (curves East from Spawn, fords East Mud Creek, climbs NE ridge!)
  {
    pts: sampleCatmullRom2D(
      [
        [8, -14],
        [58, -44],
        [136, -68],
        [192, -22],
        [248, 36],
        [278, 122],
        [236, 208],
        [184, 248],
      ],
      9,
      false
    ),
    halfWidth: 4.0,
  },

  // 4. Southern Foothills Loop (connects South Clay Bowl across Southeast hills to East River!)
  {
    pts: sampleCatmullRom2D(
      [
        [-84, -148],
        [-18, -226],
        [78, -264],
        [178, -238],
        [258, -162],
        [274, -64],
        [248, 36],
      ],
      9,
      false
    ),
    halfWidth: 3.7,
  },

  // 5. Northern Scenic Cutback (narrower high-country ridge trail linking NW hills to North Creek!)
  {
    pts: sampleCatmullRom2D(
      [
        [-228, 142],
        [-196, 228],
        [-114, 272],
        [-18, 258],
        [86, 268],
      ],
      8,
      false
    ),
    halfWidth: 3.4,
  },
];

export function evaluateRollingHillsTrailMask(x: number, z: number, seed = 42): number {
  // Subtle organic track meander & worn dirt edges
  const jx = fbm(x * 0.042, z * 0.042, seed + 515, 3) * 3.4;
  const jz = fbm(x * 0.042 + 13.7, z * 0.042 - 7.3, seed + 521, 3) * 3.4;

  // Natural irregular dirt turnout at Spawn (blended organically instead of a rigid circle!)
  const spawnNoise = fbm(x * 0.08, z * 0.08, seed + 547, 2) * 3.2;
  const spawnPad = 1 - smoothstep(10.5, 19.5, Math.hypot(x, z) + spawnNoise);

  let bestRoad = 0;
  const wx = x + jx;
  const wz = z + jz;
  for (let i = 0; i < TRAIL_POLYLINES.length; i++) {
    const tr = TRAIL_POLYLINES[i];
    const d = distToPolyline2D(wx, wz, tr.pts);
    const road = 1 - smoothstep(tr.halfWidth * 0.72, tr.halfWidth * 1.65, d);
    if (road > bestRoad) bestRoad = road;
  }

  const wornPatch = smoothstep(0.42, 0.76, fbm(x * 0.032, z * 0.032, seed + 313, 2)) * 0.24;
  return Math.max(spawnPad, bestRoad, wornPatch);
}

/**
 * Evaluates natural marshy mud weight [0..1] across mud parks and winding creek floodplains,
 * heavily domain-warped with organic shoreline noise so edges look completely nature-made!
 */
export function evaluateMudPatchMask(x: number, z: number, seed = 42): number {
  const warpX =
    fbm(x * 0.028, z * 0.028, seed + 811, 3) * 14.0 +
    fbm(x * 0.095, z * 0.095, seed + 853, 2) * 4.2;
  const warpZ =
    fbm(x * 0.028 + 17.3, z * 0.028 - 9.1, seed + 823, 3) * 14.0 +
    fbm(x * 0.095 - 11.4, z * 0.095 + 6.7, seed + 867, 2) * 4.2;
  const wx = x + warpX;
  const wz = z + warpZ;
  const mottle = fbm(x * 0.065, z * 0.065, seed + 887, 3) * 0.22;

  let best = 0;

  for (let i = 0; i < ROLLING_HILLS_MUD_ZONES.length; i++) {
    const m = ROLLING_HILLS_MUD_ZONES[i];
    const d = distToPolyline2D(wx, wz, m.points);
    if (d < m.outerRadius + 10) {
      const w = 1 - smoothstep(m.coreRadius * 0.7, m.outerRadius, d + mottle * 16);
      if (w > best) best = w;
    }
  }

  for (let i = 0; i < ROLLING_HILLS_STREAMS.length; i++) {
    const st = ROLLING_HILLS_STREAMS[i];
    const d = distToPolyline2D(wx, wz, st.points);
    if (d < st.bankHalfWidth + 6) {
      const w = 1 - smoothstep(st.waterHalfWidth * 0.95, st.bankHalfWidth, d + mottle * 9);
      if (w > best) best = w;
    }
  }

  return best;
}

/**
 * Evaluates Rolling Hills elevation at world `(x, z)` in meters across the 768m x 768m map.
 */
export function sampleRollingHillsHeight(
  x: number,
  z: number,
  seed = 42,
  worldHalf = WORLD_SIZE * 0.5
): number {
  const distCenter = Math.hypot(x, z);
  const spawnMask = smoothstep(14, 38, distCenter);

  // Sweeping large-scale hills + secondary rolling ridges + medium undulations
  const macroHills = fbm(x * 0.0068, z * 0.0068, seed + 5, 5) * 14.8 + 4.5;
  const ridges = ridgedFbm(x * 0.0098, z * 0.0098, seed + 40, 4) * 9.8;
  const bumps = fbm(x * 0.065, z * 0.065, seed + 88, 3) * 0.42;

  const rawHills = smoothMax(-0.35, macroHills + ridges * 0.56 + bumps - 1.1, 3.2);
  let h = rawHills * spawnMask;

  // Multi-scale domain warp for natural winding creek channels & irregular marsh floodplains
  const warpX =
    fbm(x * 0.028, z * 0.028, seed + 811, 3) * 13.5 +
    fbm(x * 0.095, z * 0.095, seed + 853, 2) * 3.8;
  const warpZ =
    fbm(x * 0.028 + 17.3, z * 0.028 - 9.1, seed + 823, 3) * 13.5 +
    fbm(x * 0.095 - 11.4, z * 0.095 + 6.7, seed + 867, 2) * 3.8;
  const wx = x + warpX;
  const wz = z + warpZ;
  const rutNoise = fbm(x * 0.14, z * 0.14, seed + 937, 3) * 0.22;

  // 1. Carve wide, organic Mud Bog Parks & Floodplains
  for (let i = 0; i < ROLLING_HILLS_MUD_ZONES.length; i++) {
    const m = ROLLING_HILLS_MUD_ZONES[i];
    const d = distToPolyline2D(wx, wz, m.points);
    if (d < m.outerRadius * 1.18) {
      const blend = 1 - smoothstep(m.coreRadius * 0.65, m.outerRadius * 1.18, d);
      const mudFloorY = DEFAULT_WATER_LEVEL + m.floorOffset + rutNoise;
      h = h * (1 - blend) + mudFloorY * blend;
    }
  }

  // 2. Carve winding SHALLOW creeks & tributary streams (strictly <= 26cm deep!)
  const widthMod = 0.70 + 0.60 * (fbm(x * 0.045 + 31.1, z * 0.045 - 19.7, seed + 701, 2) * 0.5 + 0.5);
  const bedBarNoise = fbm(x * 0.085, z * 0.085, seed + 733, 2);

  for (let i = 0; i < ROLLING_HILLS_STREAMS.length; i++) {
    const st = ROLLING_HILLS_STREAMS[i];
    const d = distToPolyline2D(wx, wz, st.points);
    const localWaterW = st.waterHalfWidth * widthMod;
    const localBankW = st.bankHalfWidth * (0.85 + 0.28 * widthMod);

    if (d < localBankW * 1.15) {
      const bankBlend = 1 - smoothstep(localWaterW * 0.85, localBankW * 1.15, d);
      const channelProfile = 1 - smoothstep(0, localWaterW, d);
      const localDepth = Math.min(
        MAX_PUDDLE_DEPTH,
        Math.max(0.06, st.depth * (0.82 + 0.28 * bedBarNoise))
      );
      const bedY =
        DEFAULT_WATER_LEVEL -
        localDepth * channelProfile +
        (1 - channelProfile) * (0.18 + rutNoise * 0.45);
      h = h * (1 - bankBlend) + bedY * bankBlend;
    }
  }

  // 3. Natural organic perimeter mountain range surrounding the valley edges
  const rimWarp = fbm(x * 0.015, z * 0.015, seed + 601, 3) * 0.045;
  const edge = Math.max(Math.abs(x) / worldHalf, Math.abs(z) / worldHalf) + rimWarp;
  if (edge > 0.82) {
    const rimT = smoothstep(0.82, 1.0, edge);
    h += rimT * rimT * 28.0;
  }

  // Hard cap: no creek or bog ever exceeds MAX_PUDDLE_DEPTH (26cm — safely below mid-tire)
  if (h < DEFAULT_WATER_LEVEL) {
    const rawDepth = DEFAULT_WATER_LEVEL - h;
    h = DEFAULT_WATER_LEVEL - MAX_PUDDLE_DEPTH * Math.tanh(rawDepth / MAX_PUDDLE_DEPTH);
  }

  return h;
}

/**
 * Generates an RGBA splatmap (`Uint8Array` of length `width * depth * 4`):
 *   R = mud, G = grassMedium, B = grassGround/trail, A = rocky
 */
export function generateSplatmapFromHeights(options: {
  heights: Float32Array;
  width: number;
  depth: number;
  worldWidth: number;
  worldDepth: number;
  waterLevel?: number;
  seed?: number;
}): Uint8Array {
  const {
    heights,
    width,
    depth,
    worldWidth,
    worldDepth,
    waterLevel = DEFAULT_WATER_LEVEL,
    seed = 42,
  } = options;

  const splat = new Uint8Array(width * depth * 4);
  const dx = worldWidth / Math.max(1, width - 1);
  const dz = worldDepth / Math.max(1, depth - 1);
  const halfW = worldWidth * 0.5;
  const halfD = worldDepth * 0.5;

  for (let iz = 0; iz < depth; iz++) {
    const z = iz * dz - halfD;
    const zm = Math.max(0, iz - 1);
    const zp = Math.min(depth - 1, iz + 1);
    const spanZ = (zp - zm) * dz;

    for (let ix = 0; ix < width; ix++) {
      const x = ix * dx - halfW;
      const xm = Math.max(0, ix - 1);
      const xp = Math.min(width - 1, ix + 1);
      const spanX = (xp - xm) * dx;

      const idx = iz * width + ix;
      const h = heights[idx];

      const dhdx = (heights[iz * width + xp] - heights[iz * width + xm]) / spanX;
      const dhdz = (heights[zp * width + ix] - heights[zm * width + ix]) / spanZ;
      const ny = 1 / Math.sqrt(dhdx * dhdx + dhdz * dhdz + 1);
      const slope = 1 - ny;

      const detailNoise = fbm(x * 0.045, z * 0.045, seed + 222, 3);

      // A: ROCKY (steep slopes & high mountain ridges)
      const slopeRock = smoothstep(0.065 + detailNoise * 0.018, 0.195 + detailNoise * 0.025, slope);
      const highRidgeRock = smoothstep(13.5, 22.5, h + detailNoise * 2.0) * 0.65;
      const wRock = Math.min(1, Math.max(slopeRock, highRidgeRock));

      // R: MUD — rich organic mud across all marsh bottomlands, creek beds & muddy banks
      const shorelineMud = 1 - smoothstep(waterLevel + 0.02, waterLevel + 0.45, h);
      const pitMud = evaluateMudPatchMask(x, z, seed);
      let wMud = Math.min(1, Math.pow(Math.max(shorelineMud, pitMud), 0.72));
      wMud *= 1 - slopeRock * 0.88;

      // B: TRAIL / GRASS_GROUND (natural curved backcountry dirt trails)
      let wTrail = evaluateRollingHillsTrailMask(x, z, seed);
      wTrail *= (1 - wMud * 0.88) * (1 - wRock * 0.78);

      // G: GRASS_MEDIUM (lush rolling hills & meadows)
      const occupied = Math.min(1, wRock + wMud * (1 - wRock) + wTrail * (1 - wRock) * (1 - wMud));
      const wGrass = Math.max(0, 1 - occupied);

      const sum = wMud + wGrass + wTrail + wRock + 1e-6;
      const rByte = Math.round((wMud / sum) * 255);
      const bByte = Math.round((wTrail / sum) * 255);
      const aByte = Math.round((wRock / sum) * 255);
      const gByte = Math.max(0, Math.min(255, 255 - rByte - bByte - aByte));

      const p = idx * 4;
      splat[p] = rByte;
      splat[p + 1] = gByte;
      splat[p + 2] = bByte;
      splat[p + 3] = aByte;
    }
  }

  return splat;
}

export function generateRollingHillsHeightmap(options?: {
  width?: number;
  depth?: number;
  worldWidth?: number;
  worldDepth?: number;
  seed?: number;
  heightScale?: number;
  waterLevel?: number;
}): HeightmapData {
  const width = options?.width ?? 385;
  const depth = options?.depth ?? 385;
  const worldWidth = options?.worldWidth ?? WORLD_SIZE;
  const worldDepth = options?.worldDepth ?? WORLD_SIZE;
  const seed = options?.seed ?? 42;
  const heightScale = options?.heightScale ?? 1.0;
  const waterLevel = options?.waterLevel ?? DEFAULT_WATER_LEVEL;

  const heights = new Float32Array(width * depth);
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  const halfW = worldWidth * 0.5;
  const halfD = worldDepth * 0.5;

  for (let iz = 0; iz < depth; iz++) {
    const z = (iz / (depth - 1)) * worldDepth - halfD;
    for (let ix = 0; ix < width; ix++) {
      const x = (ix / (width - 1)) * worldWidth - halfW;
      let y = sampleRollingHillsHeight(x, z, seed, Math.min(halfW, halfD)) * heightScale;
      if (y < waterLevel) {
        const d = waterLevel - y;
        y = waterLevel - MAX_PUDDLE_DEPTH * Math.tanh(d / MAX_PUDDLE_DEPTH);
      }
      heights[iz * width + ix] = y;
      if (y < minHeight) minHeight = y;
      if (y > maxHeight) maxHeight = y;
    }
  }

  const splatRgba = generateSplatmapFromHeights({
    heights,
    width,
    depth,
    worldWidth,
    worldDepth,
    waterLevel,
    seed,
  });

  return {
    width,
    depth,
    worldWidth,
    worldDepth,
    heights,
    splatRgba,
    minHeight,
    maxHeight,
    sourceLabel: `Rolling Hills ${worldWidth}m (seed ${seed})`,
  };
}

export function describeRollingHillsZone(x: number, z: number, heightY: number): string {
  if (Math.hypot(x, z) < 20) return 'Spawn Clearing';

  for (let i = 0; i < ROLLING_HILLS_STREAMS.length; i++) {
    const st = ROLLING_HILLS_STREAMS[i];
    if (distToPolyline2D(x, z, st.points) < st.bankHalfWidth * 0.9) {
      return st.name;
    }
  }

  for (let i = 0; i < ROLLING_HILLS_MUD_ZONES.length; i++) {
    const m = ROLLING_HILLS_MUD_ZONES[i];
    if (distToPolyline2D(x, z, m.points) < m.outerRadius * 0.88) {
      return m.name;
    }
  }

  if (Math.abs(x) > 335 || Math.abs(z) > 335) return 'Valley Rim';
  if (heightY < DEFAULT_WATER_LEVEL + 0.05) return 'Shallow Creek';
  if (evaluateMudPatchMask(x, z) > 0.45) return 'Mud Bog';
  if (heightY > 15.5) return 'High Ridge';
  if (evaluateRollingHillsTrailMask(x, z) > 0.55) return 'Backcountry Trail';
  return 'Rolling Hills';
}

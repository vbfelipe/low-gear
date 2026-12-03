/**
 * Rolling Hills terrain & RGBA splatmap generator (single unified map).
 */

export const DEFAULT_WATER_LEVEL = -1.25;
/** Strict maximum puddle depth in meters (~below the 0.365m middle of the Trailfox 4x4 tires) */
export const MAX_PUDDLE_DEPTH = 0.26;

export interface SurfaceWeights {
  /** R channel: wet/soft mud in puddle hollows & mud pits (0..1) */
  mud: number;
  /** G channel: lush medium grass on open rolling hills & meadows (0..1) */
  grass: number;
  /** B channel: worn dirt/grassGround on Spawn Pad & winding hill trails (0..1) */
  trail: number;
  /** A channel: rocky faces on steep slopes & high mountain ridges (0..1) */
  rock: number;
}

export interface PuddleSite {
  x: number;
  z: number;
  /** Radius of the water pool in meters */
  poolRadius: number;
  /** Outer radius of the surrounding wet mud patch in meters */
  mudRadius: number;
  /** Max water depth at pool center in meters (<= MAX_PUDDLE_DEPTH) */
  depth: number;
}

/**
 * Discrete mud pits with shallow rain puddles ("here and there", max 26cm deep).
 * Exported so WaterPlane renders localized puddle meshes ONLY at these sites!
 */
export const ROLLING_HILLS_PUDDLES: readonly PuddleSite[] = [
  { x: -34, z: 32, poolRadius: 7.5, mudRadius: 15.0, depth: 0.23 },
  { x: -50, z: 45, poolRadius: 8.5, mudRadius: 16.5, depth: 0.25 },
  { x: 38, z: -32, poolRadius: 8.0, mudRadius: 15.5, depth: 0.24 },
  { x: -62, z: -26, poolRadius: 8.0, mudRadius: 15.0, depth: 0.22 },
  { x: 28, z: 58, poolRadius: 7.0, mudRadius: 13.5, depth: 0.20 },
  { x: -22, z: -48, poolRadius: 6.5, mudRadius: 13.0, depth: 0.19 },
  { x: 64, z: 28, poolRadius: 7.5, mudRadius: 14.5, depth: 0.22 },
  { x: 54, z: -64, poolRadius: 8.0, mudRadius: 15.0, depth: 0.21 },
];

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

const TRAIL_SEGMENTS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 6, 38],
  [6, 38, -12, 78],
  [-12, 78, 10, 126],
  [3, 18, -28, 28],
  [-28, 28, -64, 56],
  [0, 0, 32, -26],
  [32, -26, 76, -42],
  [0, 0, -28, -38],
  [-28, -38, -72, -68],
  [12, -8, 58, 8],
  [58, 8, 112, 22],
];

export function evaluateRollingHillsTrailMask(x: number, z: number, seed = 42): number {
  const jitter = fbm(x * 0.075, z * 0.075, seed + 515, 2) * 2.2;

  const spawnPad = 1 - smoothstep(12.5, 19.5, Math.hypot(x, z) + jitter * 0.4);
  if (spawnPad >= 0.99) return 1;

  let bestRoad = 0;
  const wx = x + jitter;
  const wz = z - jitter * 0.8;
  for (let i = 0; i < TRAIL_SEGMENTS.length; i++) {
    const [ax, az, bx, bz] = TRAIL_SEGMENTS[i];
    const d = distToSegment2D(wx, wz, ax, az, bx, bz);
    const road = 1 - smoothstep(3.2, 6.6, d);
    if (road > bestRoad) bestRoad = road;
  }

  const wornPatch = smoothstep(0.35, 0.72, fbm(x * 0.045, z * 0.045, seed + 313, 2)) * 0.3;
  return Math.max(spawnPad, bestRoad, wornPatch);
}

/**
 * Evaluates strong mud-pit weight [0..1] around each mud/puddle site so the splatmap
 * paints 100% unmistakable dark mud (`mud_color.jpg`) across the entire mud patch & shoreline!
 */
export function evaluateMudPatchMask(x: number, z: number, seed = 42): number {
  const warp = fbm(x * 0.14, z * 0.14, seed + 811, 2) * 2.1;
  let best = 0;
  for (let i = 0; i < ROLLING_HILLS_PUDDLES.length; i++) {
    const s = ROLLING_HILLS_PUDDLES[i];
    const d = Math.hypot(x - s.x + warp, z - s.z - warp * 0.75);
    // Solid 1.0 mud across the whole pool & wet bank, feathering cleanly at mudRadius
    const w = 1 - smoothstep(s.poolRadius * 1.15, s.mudRadius, d);
    if (w > best) best = w;
  }
  return best;
}

/**
 * Evaluates Rolling Hills elevation at world `(x, z)` in meters.
 * Normal dry valleys curve smoothly >= -0.35m (0.90m safely ABOVE waterLevel = -1.25m,
 * eliminating flat clamped plains and false Wet Mud readings!), while only discrete
 * mud-pit hollows dip down into shallow puddles (<= 26cm).
 */
export function sampleRollingHillsHeight(
  x: number,
  z: number,
  seed = 42,
  worldHalf = 192
): number {
  const distCenter = Math.hypot(x, z);
  const spawnMask = smoothstep(15, 34, distCenter);

  // Classic Rolling Hills & Ridges — curved smoothly above -0.35m (no pancake valley clamp!)
  const hills = fbm(x * 0.012, z * 0.012, seed + 5, 5) * 9.8 + 3.4;
  const ridges = ridgedFbm(x * 0.016, z * 0.016, seed + 40, 4) * 6.2;
  const bumps = fbm(x * 0.1, z * 0.1, seed + 88, 3) * 0.28;

  const rawHills = smoothMax(-0.35, hills + ridges * 0.52 + bumps - 0.8, 2.8);
  let h = rawHills * spawnMask;

  // Carve discrete muddy depressions + shallow rain puddles "here and there"
  const puddleWarp = fbm(x * 0.14, z * 0.14, seed + 811, 2) * 1.65;
  for (let i = 0; i < ROLLING_HILLS_PUDDLES.length; i++) {
    const s = ROLLING_HILLS_PUDDLES[i];
    const d = Math.hypot(x - s.x + puddleWarp, z - s.z - puddleWarp * 0.75);
    if (d < s.mudRadius * 1.15) {
      // Smoothly dish the terrain down into the mud hollow and shallow central pool
      const outerBlend = 1 - smoothstep(s.poolRadius * 0.85, s.mudRadius * 1.15, d);
      const poolShape = 1 - smoothstep(0, s.poolRadius, d);
      const mudRimY = DEFAULT_WATER_LEVEL + 0.18;
      const poolY =
        DEFAULT_WATER_LEVEL -
        Math.min(MAX_PUDDLE_DEPTH, s.depth) * poolShape +
        (1 - poolShape) * 0.18;
      const targetY = mudRimY + (poolY - mudRimY) * smoothstep(0, 1, 1 - d / s.mudRadius);
      h = h * (1 - outerBlend) + targetY * outerBlend;
    }
  }

  // Smooth boundary rim near map edges
  const edge = Math.max(Math.abs(x) / worldHalf, Math.abs(z) / worldHalf);
  if (edge > 0.8) {
    const rimT = smoothstep(0.8, 1.0, edge);
    h += rimT * rimT * 16.0;
  }

  // Hard cap: no puddle ever exceeds MAX_PUDDLE_DEPTH (26cm)
  if (h < DEFAULT_WATER_LEVEL) {
    const rawDepth = DEFAULT_WATER_LEVEL - h;
    h = DEFAULT_WATER_LEVEL - MAX_PUDDLE_DEPTH * Math.tanh(rawDepth / MAX_PUDDLE_DEPTH);
  }

  return h;
}

/**
 * Generates an RGBA splatmap (`Uint8Array` of length `width * depth * 4`):
 *   R = mud (100% pure dark mud in mud pits & puddle shorelines)
 *   G = grassMedium (lush open rolling hills & meadows)
 *   B = grassGround (Spawn Pad & winding dirt trails)
 *   A = rocky (steep slopes & high rocky ridges)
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

      const detailNoise = fbm(x * 0.065, z * 0.065, seed + 222, 3);

      // A: ROCKY (steep slopes & high mountain ridges)
      const slopeRock = smoothstep(0.068 + detailNoise * 0.018, 0.20 + detailNoise * 0.025, slope);
      const highRidgeRock = smoothstep(10.5, 18.5, h + detailNoise * 1.8) * 0.58;
      const wRock = Math.min(1, Math.max(slopeRock, highRidgeRock));

      // R: MUD — strong, pure R=1.0 weight on actual mud pits & water shorelines ONLY!
      const shorelineMud = 1 - smoothstep(waterLevel + 0.02, waterLevel + 0.42, h);
      const pitMud = evaluateMudPatchMask(x, z, seed);
      // Sharpen mud weight so mud pits render 100% pure mud_color.jpg instead of muddy grass!
      let wMud = Math.min(1, Math.pow(Math.max(shorelineMud, pitMud), 0.65));
      wMud *= 1 - slopeRock * 0.9;

      // B: TRAIL / GRASS_GROUND (Spawn Pad & winding dirt trails)
      let wTrail = evaluateRollingHillsTrailMask(x, z, seed);
      wTrail *= (1 - wMud) * (1 - wRock * 0.82);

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
  const worldWidth = options?.worldWidth ?? 384;
  const worldDepth = options?.worldDepth ?? 384;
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
    sourceLabel: `Rolling Hills (seed ${seed})`,
  };
}

export function describeRollingHillsZone(x: number, z: number, heightY: number): string {
  if (Math.hypot(x, z) < 20) return 'Spawn Clearing';
  if (Math.abs(x) > 158 || Math.abs(z) > 158) return 'Valley Rim';
  if (heightY < DEFAULT_WATER_LEVEL + 0.05) return 'Mud Puddle';
  if (evaluateMudPatchMask(x, z) > 0.45) return 'Mud Hollow';
  if (heightY > 11.5) return 'High Ridge';
  if (evaluateRollingHillsTrailMask(x, z) > 0.55) return 'Hillside Trail';
  return 'Rolling Hills';
}

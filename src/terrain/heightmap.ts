/**
 * Shared deterministic off-road heightfield synthesis + PNG heightmap loader.
 * Used both at runtime (presets / regeneration) and by scripts/generate-heightmap.mjs
 * to bake /public/heightmaps/offroad_graybox.png.
 */

export interface HeightmapData {
  /** Number of vertices along X (columns) */
  width: number;
  /** Number of vertices along Z (rows) */
  depth: number;
  /** World size in meters along X */
  worldWidth: number;
  /** World size in meters along Z */
  worldDepth: number;
  /** Row-major elevation values in meters: heights[iz * width + ix] */
  heights: Float32Array;
  minHeight: number;
  maxHeight: number;
  sourceLabel: string;
}

export type TerrainPreset = 'playground' | 'dunes' | 'moguls' | 'hills';

// Fast deterministic 2D value/gradient noise (Mulberry32 + quintic Hermite)
function hash2(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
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
  return (k0 + (k1 - k0) * uz) * 2 - 1; // [-1, 1]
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

function gaussian2D(x: number, z: number, cx: number, cz: number, rx: number, rz: number): number {
  const dx = (x - cx) / rx;
  const dz = (z - cz) / rz;
  return Math.exp(-0.5 * (dx * dx + dz * dz));
}

function tabletopRamp(x: number, z: number, cx: number, cz: number, halfW: number, halfL: number, rampL: number, height: number): number {
  const lat = 1 - smoothstep(halfW * 0.65, halfW, Math.abs(x - cx));
  if (lat <= 0) return 0;
  const dz = Math.abs(z - cz);
  const long = 1 - smoothstep(halfL, halfL + rampL, dz);
  return height * lat * long;
}

/**
 * Evaluates procedural off-road playground elevation at world (x, z) in meters.
 */
export function sampleProceduralHeight(
  x: number,
  z: number,
  preset: TerrainPreset = 'playground',
  seed = 42,
  worldHalf = 192
): number {
  const distCenter = Math.hypot(x, z);
  // Keep a smooth compacted spawn pad near (0, 0) for clean vehicle drop
  const spawnMask = smoothstep(9, 24, distCenter);

  let h = 0;

  if (preset === 'playground') {
    // 1. Base rolling terrain across the whole map
    const macro = fbm(x * 0.011, z * 0.011, seed, 4) * 5.2;
    const medium = fbm(x * 0.035, z * 0.035, seed + 300, 3) * 1.15;
    const micro = fbm(x * 0.14, z * 0.14, seed + 700, 2) * 0.11;
    h = (macro + medium + micro) * spawnMask;

    // Flatten a clean test corridor heading North (+Z) seamlessly from the Spawn Pad
    const northLaneMask =
      smoothstep(4, 14, z) *
      (1 - smoothstep(148, 168, z)) *
      (1 - smoothstep(15, 28, Math.abs(x)));
    h *= 1 - 0.94 * northLaneMask;

    // 2. North (+Z): Rhythm Washboard / Whoops strip (z = 24..68, x = -14..14)
    const washEnvZ = smoothstep(22, 30, z) * (1 - smoothstep(60, 70, z));
    const washEnvX = 1 - smoothstep(10, 17, Math.abs(x));
    if (washEnvZ > 0 && washEnvX > 0) {
      // Rhythmic 5.4m whoops (~24cm peak-to-trough) with subtle left/right phase offset
      const wave = Math.sin(z * ((2 * Math.PI) / 5.4) + Math.sin(x * 0.3) * 0.22);
      h += wave * 0.12 * washEnvZ * washEnvX;
    }

    // 3. North (+Z): Two wide progressive Tabletop Jumps (z = 90 and z = 132)
    h += tabletopRamp(x, z, 0, 90, 17, 5.5, 14.0, 2.25);
    h += tabletopRamp(x, z, 0, 132, 18, 7.0, 16.5, 3.45);

    // 4. East (+X): Diagonal Articulation Mogul Field (x = 26..86, z = -45..55)
    const mogulEnv =
      smoothstep(22, 34, x) *
      (1 - smoothstep(76, 90, x)) *
      smoothstep(-50, -35, z) *
      (1 - smoothstep(42, 58, z));
    if (mogulEnv > 0) {
      // Staggered moguls offset between left & right tracks
      const m1 = Math.sin(x * 0.68) * Math.cos(z * 0.68);
      const m2 = Math.sin((x + 2.3) * 1.15) * Math.sin((z - 1.4) * 1.05) * 0.35;
      h = h * (1 - 0.55 * mogulEnv) + (Math.max(-0.35, m1 + m2) * 0.68 + 0.22) * mogulEnv;
    }

    // 5. Far East (+X > 92): High Ridge Overlook for Low-Gear (4L) climbing
    const eastRidge = smoothstep(82, 148, x) * (1 - smoothstep(155, 180, Math.abs(z)));
    if (eastRidge > 0) {
      const ridgeDetail = ridgedFbm(x * 0.022, z * 0.022, seed + 900, 3) * 5.5;
      h += (eastRidge * 12.5 + ridgeDetail * eastRidge);
    }

    // 6. South-West (-X, -Z): Banked Crater / Drift Bowl around (-42, -88)
    const bowlDist = Math.hypot(x + 42, z + 88);
    if (bowlDist < 58) {
      const rim = Math.exp(-Math.pow((bowlDist - 36) / 11, 2)) * 4.6;
      const pit = (1 - smoothstep(0, 34, bowlDist)) * -2.8;
      h += (rim + pit) * spawnMask;
    }

    // 7. South-East (+X, -Z): Sweeping Asymmetric Dunes
    const duneEnv = smoothstep(-25, -55, z) * smoothstep(-10, 25, x);
    if (duneEnv > 0) {
      const phase = x * 0.075 + z * 0.055 + fbm(x * 0.02, z * 0.02, seed + 55, 2) * 1.8;
      const s = Math.sin(phase);
      // Asymmetric windward/leeward profile
      const dune = Math.pow(0.5 + 0.5 * s, 1.65) * 5.8 - 1.5;
      h += dune * duneEnv * 0.75;
    }

    // 8. West (-X): Off-camber rolling bumps & gullies
    const westEnv = smoothstep(-22, -45, x) * (1 - smoothstep(25, 75, Math.abs(z + 10)));
    if (westEnv > 0) {
      h += Math.sin(z * 0.16 + x * 0.08) * 1.45 * westEnv;
      h += gaussian2D(x, z, -75, 25, 22, 26) * 6.5;
    }
  } else if (preset === 'dunes') {
    const warp = fbm(x * 0.014, z * 0.014, seed + 11, 3) * 2.4;
    const d1 = Math.pow(0.5 + 0.5 * Math.sin(x * 0.055 + z * 0.035 + warp), 1.7) * 9.5;
    const d2 = fbm(x * 0.03, z * 0.03, seed + 77, 4) * 3.8;
    const ripples = Math.sin(x * 0.8 + z * 0.5) * 0.06;
    h = (d1 + d2 + ripples - 3.2) * spawnMask;
  } else if (preset === 'moguls') {
    const base = fbm(x * 0.018, z * 0.018, seed + 21, 3) * 3.4;
    const moguls = Math.sin(x * 0.62) * Math.cos(z * 0.62) * 0.78;
    const chatter = fbm(x * 0.22, z * 0.22, seed + 99, 2) * 0.22;
    h = (base + moguls + chatter) * spawnMask;
  } else {
    // Classic rolling hills & ridges
    const hills = fbm(x * 0.012, z * 0.012, seed + 5, 5) * 11.0;
    const ridges = ridgedFbm(x * 0.016, z * 0.016, seed + 40, 4) * 6.5;
    const bumps = fbm(x * 0.1, z * 0.1, seed + 88, 3) * 0.35;
    h = (hills + ridges * 0.55 + bumps - 2.0) * spawnMask;
  }

  // Smooth natural boundary rim near map edges so the car stays inside the basin
  const edgeX = Math.abs(x) / worldHalf;
  const edgeZ = Math.abs(z) / worldHalf;
  const edge = Math.max(edgeX, edgeZ);
  if (edge > 0.8) {
    const rimT = smoothstep(0.8, 1.0, edge);
    h += rimT * rimT * 16.0;
  }

  return h;
}

export function generateProceduralHeightmap(options?: {
  width?: number;
  depth?: number;
  worldWidth?: number;
  worldDepth?: number;
  preset?: TerrainPreset;
  seed?: number;
  heightScale?: number;
}): HeightmapData {
  const width = options?.width ?? 385;
  const depth = options?.depth ?? 385;
  const worldWidth = options?.worldWidth ?? 384;
  const worldDepth = options?.worldDepth ?? 384;
  const preset = options?.preset ?? 'playground';
  const seed = options?.seed ?? 42;
  const heightScale = options?.heightScale ?? 1.0;

  const heights = new Float32Array(width * depth);
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  const halfW = worldWidth * 0.5;
  const halfD = worldDepth * 0.5;

  for (let iz = 0; iz < depth; iz++) {
    const z = (iz / (depth - 1)) * worldDepth - halfD;
    for (let ix = 0; ix < width; ix++) {
      const x = (ix / (width - 1)) * worldWidth - halfW;
      const y = sampleProceduralHeight(x, z, preset, seed, Math.min(halfW, halfD)) * heightScale;
      heights[iz * width + ix] = y;
      if (y < minHeight) minHeight = y;
      if (y > maxHeight) maxHeight = y;
    }
  }

  return {
    width,
    depth,
    worldWidth,
    worldDepth,
    heights,
    minHeight,
    maxHeight,
    sourceLabel: `Procedural (${preset}, seed ${seed})`,
  };
}

/**
 * Separable Gaussian-like smoothing pass on a Float32Array height grid to eliminate
 * 8-bit PNG quantization stair-stepping while keeping terrain forms smooth & drivable.
 */
export function smoothHeightGrid(
  heights: Float32Array,
  width: number,
  depth: number,
  passes = 2
): Float32Array {
  if (passes <= 0) return heights;
  let src = new Float32Array(heights);
  let dst = new Float32Array(heights.length);

  // 5-tap binomial weights [1, 4, 6, 4, 1] / 16
  const w0 = 6 / 16;
  const w1 = 4 / 16;
  const w2 = 1 / 16;

  for (let p = 0; p < passes; p++) {
    // Horizontal pass
    for (let z = 0; z < depth; z++) {
      const row = z * width;
      for (let x = 0; x < width; x++) {
        const xm2 = Math.max(0, x - 2);
        const xm1 = Math.max(0, x - 1);
        const xp1 = Math.min(width - 1, x + 1);
        const xp2 = Math.min(width - 1, x + 2);
        dst[row + x] =
          src[row + x] * w0 +
          (src[row + xm1] + src[row + xp1]) * w1 +
          (src[row + xm2] + src[row + xp2]) * w2;
      }
    }
    // Vertical pass
    for (let z = 0; z < depth; z++) {
      const zm2 = Math.max(0, z - 2) * width;
      const zm1 = Math.max(0, z - 1) * width;
      const z0 = z * width;
      const zp1 = Math.min(depth - 1, z + 1) * width;
      const zp2 = Math.min(depth - 1, z + 2) * width;
      for (let x = 0; x < width; x++) {
        src[z0 + x] =
          dst[z0 + x] * w0 +
          (dst[zm1 + x] + dst[zp1 + x]) * w1 +
          (dst[zm2 + x] + dst[zp2 + x]) * w2;
      }
    }
  }

  return src;
}

/**
 * Attempts lossless 16-bit grayscale PNG decoding (industry-standard heightmap format)
 * via native DecompressionStream('deflate'). Returns null if image is 8-bit, RGB, JPG, etc.
 */
async function tryDecode16BitGrayscalePng(
  url: string
): Promise<{ width: number; depth: number; normalized: Float32Array; minAttr?: number; maxAttr?: number } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
      return null;
    }

    let offset = 8;
    let width = 0;
    let depth = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let minAttr: number | undefined;
    let maxAttr: number | undefined;
    const idatParts: Uint8Array[] = [];

    while (offset + 8 <= bytes.length) {
      const len = view.getUint32(offset);
      const type = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7]
      );
      const dataStart = offset + 8;
      if (dataStart + len > bytes.length) break;

      if (type === 'IHDR') {
        width = view.getUint32(dataStart);
        depth = view.getUint32(dataStart + 4);
        bitDepth = bytes[dataStart + 8];
        colorType = bytes[dataStart + 9];
        interlace = bytes[dataStart + 12];
        if (bitDepth !== 16 || colorType !== 0 || interlace !== 0) {
          return null;
        }
      } else if (type === 'tEXt') {
        const txt = new TextDecoder().decode(bytes.subarray(dataStart, dataStart + len));
        const nul = txt.indexOf('\0');
        if (nul > 0) {
          const key = txt.slice(0, nul);
          const val = parseFloat(txt.slice(nul + 1));
          if (key === 'lowgear:minHeight' && Number.isFinite(val)) minAttr = val;
          if (key === 'lowgear:maxHeight' && Number.isFinite(val)) maxAttr = val;
        }
      } else if (type === 'IDAT') {
        idatParts.push(bytes.subarray(dataStart, dataStart + len));
      } else if (type === 'IEND') {
        break;
      }
      offset = dataStart + len + 4; // +4 CRC
    }

    if (!width || !depth || idatParts.length === 0 || typeof DecompressionStream === 'undefined') {
      return null;
    }

    const totalIdat = idatParts.reduce((acc, p) => acc + p.length, 0);
    const zlibData = new Uint8Array(totalIdat);
    let pos = 0;
    for (const part of idatParts) {
      zlibData.set(part, pos);
      pos += part.length;
    }

    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(zlibData);
    writer.close();
    const raw = new Uint8Array(await new Response(ds.readable).arrayBuffer());

    const bpp = 2; // 16-bit grayscale = 2 bytes per pixel
    const stride = width * bpp;
    if (raw.length < depth * (1 + stride)) return null;

    const recon = new Uint8Array(depth * stride);
    const paeth = (a: number, b: number, c: number) => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      return pb <= pc ? b : c;
    };

    for (let y = 0; y < depth; y++) {
      const filter = raw[y * (1 + stride)];
      const srcRow = y * (1 + stride) + 1;
      const dstRow = y * stride;
      const prevRow = (y - 1) * stride;

      for (let i = 0; i < stride; i++) {
        const xByte = raw[srcRow + i];
        const a = i >= bpp ? recon[dstRow + i - bpp] : 0;
        const b = y > 0 ? recon[prevRow + i] : 0;
        const c = y > 0 && i >= bpp ? recon[prevRow + i - bpp] : 0;

        let val = xByte;
        if (filter === 1) val = (xByte + a) & 0xff;
        else if (filter === 2) val = (xByte + b) & 0xff;
        else if (filter === 3) val = (xByte + ((a + b) >>> 1)) & 0xff;
        else if (filter === 4) val = (xByte + paeth(a, b, c)) & 0xff;
        recon[dstRow + i] = val;
      }
    }

    const normalized = new Float32Array(width * depth);
    for (let i = 0; i < width * depth; i++) {
      const u16 = (recon[i * 2] << 8) | recon[i * 2 + 1];
      normalized[i] = u16 / 65535;
    }

    return { width, depth, normalized, minAttr, maxAttr };
  } catch {
    return null;
  }
}

/**
 * Loads a heightmap from any browser-supported image URL (16-bit PNG, 8-bit PNG, JPG, WebP)
 * and converts pixel values into a Float32Array elevation grid.
 */
export async function loadHeightmapFromImageUrl(
  url: string,
  options?: {
    worldWidth?: number;
    worldDepth?: number;
    minElevation?: number;
    maxElevation?: number;
    maxGridResolution?: number;
    smoothPasses?: number;
    label?: string;
  }
): Promise<HeightmapData> {
  const worldWidth = options?.worldWidth ?? 384;
  const worldDepth = options?.worldDepth ?? 384;
  const maxRes = options?.maxGridResolution ?? 513;

  // Fast-path: true 16-bit grayscale PNG (zero stair-stepping, embedded elevation metadata)
  const png16 = await tryDecode16BitGrayscalePng(url);
  if (png16 && png16.width <= maxRes && png16.depth <= maxRes) {
    const minEl = options?.minElevation ?? png16.minAttr ?? -4.5;
    const maxEl = options?.maxElevation ?? png16.maxAttr ?? 22.0;
    const span = maxEl - minEl;
    let heights: Float32Array = new Float32Array(png16.normalized.length);
    for (let i = 0; i < heights.length; i++) {
      heights[i] = minEl + png16.normalized[i] * span;
    }
    if (options?.smoothPasses && options.smoothPasses > 0) {
      heights = smoothHeightGrid(heights, png16.width, png16.depth, options.smoothPasses);
    }
    let minHeight = Infinity;
    let maxHeight = -Infinity;
    for (let i = 0; i < heights.length; i++) {
      if (heights[i] < minHeight) minHeight = heights[i];
      if (heights[i] > maxHeight) maxHeight = heights[i];
    }
    return {
      width: png16.width,
      depth: png16.depth,
      worldWidth,
      worldDepth,
      heights,
      minHeight,
      maxHeight,
      sourceLabel: options?.label ?? url.split('/').pop() ?? '16-bit Heightmap PNG',
    };
  }

  const minElevation = options?.minElevation ?? -4.5;
  const maxElevation = options?.maxElevation ?? 22.0;

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Failed to load heightmap image: ${url}`));
    el.src = url;
  });

  const aspect = img.width / Math.max(1, img.height);
  const width = Math.min(maxRes, Math.max(33, img.width));
  const depth =
    img.width === img.height
      ? width
      : Math.min(maxRes, Math.max(33, Math.round(width / aspect)));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = depth;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Could not acquire 2D canvas context for heightmap decoding');
  }
  ctx.drawImage(img, 0, 0, width, depth);
  const rgba = ctx.getImageData(0, 0, width, depth).data;

  let rawHeights: Float32Array = new Float32Array(width * depth);
  const span = maxElevation - minElevation;

  for (let i = 0; i < width * depth; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const norm = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    rawHeights[i] = minElevation + norm * span;
  }

  // Smooth 8-bit grayscale images so driving never chatters on quantized steps
  const smoothPasses = options?.smoothPasses ?? 3;
  if (smoothPasses > 0) {
    rawHeights = smoothHeightGrid(rawHeights, width, depth, smoothPasses);
  }

  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (let i = 0; i < rawHeights.length; i++) {
    if (rawHeights[i] < minHeight) minHeight = rawHeights[i];
    if (rawHeights[i] > maxHeight) maxHeight = rawHeights[i];
  }

  return {
    width,
    depth,
    worldWidth,
    worldDepth,
    heights: rawHeights,
    minHeight,
    maxHeight,
    sourceLabel: options?.label ?? url.split('/').pop() ?? 'Heightmap Image',
  };
}

/**
 * Encodes a HeightmapData into a clean grayscale PNG Data URL for export.
 */
export function encodeHeightmapToPngDataUrl(data: HeightmapData): string {
  const canvas = document.createElement('canvas');
  canvas.width = data.width;
  canvas.height = data.depth;
  const ctx = canvas.getContext('2d')!;
  const imgData = ctx.createImageData(data.width, data.depth);
  const min = data.minHeight;
  const span = Math.max(1e-4, data.maxHeight - min);

  for (let i = 0; i < data.heights.length; i++) {
    const norm = Math.max(0, Math.min(1, (data.heights[i] - min) / span));
    const v = Math.round(norm * 255);
    imgData.data[i * 4] = v;
    imgData.data[i * 4 + 1] = v;
    imgData.data[i * 4 + 2] = v;
    imgData.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Returns a human-readable zone name for the HUD based on (x, z) coordinates
 * in the default off-road playground layout.
 */
export function describePlaygroundZone(x: number, z: number): string {
  const r = Math.hypot(x, z);
  if (r < 20) return 'Spawn Pad';
  if (Math.abs(x) > 158 || Math.abs(z) > 158) return 'Basin Rim';
  if (Math.abs(x) < 18 && z >= 22 && z <= 70) return 'Washboard Strip';
  if (Math.abs(x) < 18 && z > 70 && z <= 150) return 'Tabletop Jumps';
  if (x >= 24 && x <= 90 && z >= -48 && z <= 56) return 'Mogul Field';
  if (x > 90 && Math.abs(z) < 155) return 'East Climb Ridge';
  if (Math.hypot(x + 42, z + 88) < 52) return 'Crater Drift Bowl';
  if (z < -30 && x >= -5) return 'Rolling Dunes';
  if (x < -25) return 'West Foothills';
  return 'Off-Road Basin';
}

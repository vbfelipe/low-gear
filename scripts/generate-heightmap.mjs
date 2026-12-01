import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// CRC32 lookup table for PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function makeTextChunk(key, value) {
  const str = `${key}\0${value}`;
  return makeChunk('tEXt', Buffer.from(str, 'latin1'));
}

// Same deterministic procedural terrain math as src/terrain/heightmap.ts
function hash2(ix, iz, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function valueNoise2D(x, z, seed) {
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

function fbm(x, z, seed, octaves = 4, lacunarity = 2.03, gain = 0.48) {
  let sum = 0, amp = 1, freq = 1, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(x * freq, z * freq, seed + i * 97);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm;
}

function ridgedFbm(x, z, seed, octaves = 4) {
  let sum = 0, amp = 0.5, freq = 1, prev = 1.0;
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

function gaussian2D(x, z, cx, cz, rx, rz) {
  const dx = (x - cx) / rx;
  const dz = (z - cz) / rz;
  return Math.exp(-0.5 * (dx * dx + dz * dz));
}

function tabletopRamp(x, z, cx, cz, halfW, halfL, rampL, height) {
  const lat = 1 - smoothstep(halfW * 0.65, halfW, Math.abs(x - cx));
  if (lat <= 0) return 0;
  const dz = Math.abs(z - cz);
  const long = 1 - smoothstep(halfL, halfL + rampL, dz);
  return height * lat * long;
}

function samplePlayground(x, z, seed = 42, worldHalf = 192) {
  const distCenter = Math.hypot(x, z);
  const spawnMask = smoothstep(9, 24, distCenter);

  const macro = fbm(x * 0.011, z * 0.011, seed, 4) * 5.2;
  const medium = fbm(x * 0.035, z * 0.035, seed + 300, 3) * 1.15;
  const micro = fbm(x * 0.14, z * 0.14, seed + 700, 2) * 0.11;
  let h = (macro + medium + micro) * spawnMask;

  const northLaneMask =
    smoothstep(4, 14, z) *
    (1 - smoothstep(148, 168, z)) *
    (1 - smoothstep(15, 28, Math.abs(x)));
  h *= 1 - 0.94 * northLaneMask;

  const washEnvZ = smoothstep(22, 30, z) * (1 - smoothstep(60, 70, z));
  const washEnvX = 1 - smoothstep(10, 17, Math.abs(x));
  if (washEnvZ > 0 && washEnvX > 0) {
    const wave = Math.sin(z * ((2 * Math.PI) / 5.4) + Math.sin(x * 0.3) * 0.22);
    h += wave * 0.12 * washEnvZ * washEnvX;
  }

  h += tabletopRamp(x, z, 0, 90, 17, 5.5, 14.0, 2.25);
  h += tabletopRamp(x, z, 0, 132, 18, 7.0, 16.5, 3.45);

  const mogulEnv =
    smoothstep(22, 34, x) *
    (1 - smoothstep(76, 90, x)) *
    smoothstep(-50, -35, z) *
    (1 - smoothstep(42, 58, z));
  if (mogulEnv > 0) {
    const m1 = Math.sin(x * 0.68) * Math.cos(z * 0.68);
    const m2 = Math.sin((x + 2.3) * 1.15) * Math.sin((z - 1.4) * 1.05) * 0.35;
    h = h * (1 - 0.55 * mogulEnv) + (Math.max(-0.35, m1 + m2) * 0.68 + 0.22) * mogulEnv;
  }

  const eastRidge = smoothstep(82, 148, x) * (1 - smoothstep(155, 180, Math.abs(z)));
  if (eastRidge > 0) {
    const ridgeDetail = ridgedFbm(x * 0.022, z * 0.022, seed + 900, 3) * 5.5;
    h += eastRidge * 12.5 + ridgeDetail * eastRidge;
  }

  const bowlDist = Math.hypot(x + 42, z + 88);
  if (bowlDist < 58) {
    const rim = Math.exp(-Math.pow((bowlDist - 36) / 11, 2)) * 4.6;
    const pit = (1 - smoothstep(0, 34, bowlDist)) * -2.8;
    h += (rim + pit) * spawnMask;
  }

  const duneEnv = smoothstep(-25, -55, z) * smoothstep(-10, 25, x);
  if (duneEnv > 0) {
    const phase = x * 0.075 + z * 0.055 + fbm(x * 0.02, z * 0.02, seed + 55, 2) * 1.8;
    const s = Math.sin(phase);
    const dune = Math.pow(0.5 + 0.5 * s, 1.65) * 5.8 - 1.5;
    h += dune * duneEnv * 0.75;
  }

  const westEnv = smoothstep(-22, -45, x) * (1 - smoothstep(25, 75, Math.abs(z + 10)));
  if (westEnv > 0) {
    h += Math.sin(z * 0.16 + x * 0.08) * 1.45 * westEnv;
    h += gaussian2D(x, z, -75, 25, 22, 26) * 6.5;
  }

  const edge = Math.max(Math.abs(x) / worldHalf, Math.abs(z) / worldHalf);
  if (edge > 0.8) {
    const rimT = smoothstep(0.8, 1.0, edge);
    h += rimT * rimT * 16.0;
  }

  return h;
}

const WIDTH = 385;
const DEPTH = 385;
const WORLD_W = 384;
const WORLD_D = 384;

const heights = new Float32Array(WIDTH * DEPTH);
let minH = Infinity;
let maxH = -Infinity;

for (let iz = 0; iz < DEPTH; iz++) {
  const z = (iz / (DEPTH - 1)) * WORLD_D - WORLD_D * 0.5;
  for (let ix = 0; ix < WIDTH; ix++) {
    const x = (ix / (WIDTH - 1)) * WORLD_W - WORLD_W * 0.5;
    const y = samplePlayground(x, z, 42, 192);
    heights[iz * WIDTH + ix] = y;
    if (y < minH) minH = y;
    if (y > maxH) maxH = y;
  }
}

const stride = WIDTH * 2; // 16-bit grayscale = 2 bytes/pixel
const rawScanlines = Buffer.alloc(DEPTH * (1 + stride));
const span = maxH - minH;

for (let iz = 0; iz < DEPTH; iz++) {
  const rowStart = iz * (1 + stride);
  rawScanlines[rowStart] = 0; // Filter 0 (None) -> crisp, fast, deterministic
  for (let ix = 0; ix < WIDTH; ix++) {
    const norm = Math.max(0, Math.min(1, (heights[iz * WIDTH + ix] - minH) / span));
    const u16 = Math.round(norm * 65535);
    rawScanlines.writeUInt16BE(u16, rowStart + 1 + ix * 2);
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(WIDTH, 0);
ihdr.writeUInt32BE(DEPTH, 4);
ihdr[8] = 16; // bitDepth = 16
ihdr[9] = 0; // colorType = 0 (Grayscale)
ihdr[10] = 0; // compression
ihdr[11] = 0; // filter
ihdr[12] = 0; // interlace = 0

const compressed = zlib.deflateSync(rawScanlines, { level: 9 });
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const pngBuf = Buffer.concat([
  pngSignature,
  makeChunk('IHDR', ihdr),
  makeTextChunk('lowgear:minHeight', minH.toFixed(5)),
  makeTextChunk('lowgear:maxHeight', maxH.toFixed(5)),
  makeChunk('IDAT', compressed),
  makeChunk('IEND', Buffer.alloc(0)),
]);

const outDir = path.resolve(process.cwd(), 'public', 'heightmaps');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'offroad_graybox.png');
fs.writeFileSync(outFile, pngBuf);

console.log(
  `Generated 16-bit heightmap: ${outFile} (${WIDTH}x${DEPTH}, ${(pngBuf.length / 1024).toFixed(1)} KB, elevation [${minH.toFixed(2)}m .. ${maxH.toFixed(2)}m])`
);

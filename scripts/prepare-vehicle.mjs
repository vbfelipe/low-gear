import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { dedup, prune } from '@gltf-transform/functions';
import { PNG } from 'pngjs';

const rootDir = process.cwd();
const srcPath = path.join(rootDir, 'models', 'offroad_4x4_source.glb');
const outDir = path.join(rootDir, 'public', 'assets', 'models');
const outPath = path.join(outDir, 'offroad_4x4.glb');

fs.mkdirSync(outDir, { recursive: true });

if (!fs.existsSync(srcPath)) {
  throw new Error(`Missing source vehicle GLB at ${srcPath}`);
}

function downscalePngIfNeeded(pngBytes, maxDim) {
  const src = PNG.sync.read(Buffer.from(pngBytes));
  if (src.width <= maxDim && src.height <= maxDim) {
    return pngBytes;
  }
  let cur = src;
  while (cur.width > maxDim || cur.height > maxDim) {
    const nw = Math.max(1, cur.width >> 1);
    const nh = Math.max(1, cur.height >> 1);
    const dst = new PNG({ width: nw, height: nh });
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const sx = x * 2;
        const sy = y * 2;
        const i00 = (sy * cur.width + sx) * 4;
        const i10 = (sy * cur.width + Math.min(cur.width - 1, sx + 1)) * 4;
        const i01 = (Math.min(cur.height - 1, sy + 1) * cur.width + sx) * 4;
        const i11 =
          (Math.min(cur.height - 1, sy + 1) * cur.width + Math.min(cur.width - 1, sx + 1)) * 4;
        const di = (y * nw + x) * 4;
        for (let c = 0; c < 4; c++) {
          dst.data[di + c] =
            (cur.data[i00 + c] + cur.data[i10 + c] + cur.data[i01 + c] + cur.data[i11 + c] + 2) >>
            2;
        }
      }
    }
    cur = dst;
  }
  return new Uint8Array(PNG.sync.write(cur));
}

const io = new NodeIO();
const doc = await io.read(srcPath);
const root = doc.getRoot();

const SCALE = 2.05;
const TX = 0.0105;
const TY = 0.42;

function transformPt(m, p) {
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
  return [x * SCALE + TX, y * SCALE + TY, z * SCALE];
}

let removedEmblemTris = 0;
let removedPlateTris = 0;

for (const node of root.listNodes()) {
  const mesh = node.getMesh();
  if (!mesh) continue;
  const wm = node.getWorldMatrix();

  for (const prim of mesh.listPrimitives()) {
    const matName = prim.getMaterial()?.getName() ?? '';
    if (matName !== 'Wheels') continue;

    const pos = prim.getAttribute('POSITION');
    const idx = prim.getIndices();
    if (!pos || !idx) continue;

    const nV = pos.getCount();
    const verts = new Float32Array(nV * 3);
    const weldMap = new Map();
    const parent = new Int32Array(nV);

    const keys = new Array(nV);
    for (let i = 0; i < nV; i++) {
      const p = transformPt(wm, pos.getElement(i, [0, 0, 0]));
      verts[i * 3] = p[0];
      verts[i * 3 + 1] = p[1];
      verts[i * 3 + 2] = p[2];
      parent[i] = i;
      const key = `${Math.round(verts[i * 3] * 1000)},${Math.round(verts[i * 3 + 1] * 1000)},${Math.round(verts[i * 3 + 2] * 1000)}`;
      keys[i] = key;
      if (!weldMap.has(key)) weldMap.set(key, i);
    }

    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const unite = (a, b) => {
      a = find(a);
      b = find(b);
      if (a !== b) parent[a] = b;
    };

    for (let i = 0; i < nV; i++) {
      unite(i, weldMap.get(keys[i]));
    }

    const nT = Math.floor(idx.getCount() / 3);
    for (let t = 0; t < nT; t++) {
      const i0 = idx.getScalar(t * 3);
      const i1 = idx.getScalar(t * 3 + 1);
      const i2 = idx.getScalar(t * 3 + 2);
      unite(i0, i1);
      unite(i1, i2);
    }

    // Build bounding boxes per connected island
    const compStats = new Map();
    for (let t = 0; t < nT; t++) {
      const i0 = idx.getScalar(t * 3);
      const i1 = idx.getScalar(t * 3 + 1);
      const i2 = idx.getScalar(t * 3 + 2);
      const r = find(i0);
      let c = compStats.get(r);
      if (!c) {
        c = { tris: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        compStats.set(r, c);
      }
      c.tris++;
      for (const vi of [i0, i1, i2]) {
        for (let k = 0; k < 3; k++) {
          const val = verts[vi * 3 + k];
          if (val < c.min[k]) c.min[k] = val;
          if (val > c.max[k]) c.max[k] = val;
        }
      }
    }

    const strippedRoots = new Set();
    for (const [r, c] of compStats.entries()) {
      const sx = c.max[0] - c.min[0];
      const sy = c.max[1] - c.min[1];
      const sz = c.max[2] - c.min[2];
      const cx = (c.min[0] + c.max[0]) * 0.5;
      const cy = (c.min[1] + c.max[1]) * 0.5;
      const cz = (c.min[2] + c.max[2]) * 0.5;

      // 1. Front 3-diamond grille emblem components (z ~ 1.91..1.93, y ~ 0.39..0.45, centered in X)
      const isFrontEmblem =
        cz > 1.84 && cz < 1.98 && cy > 0.34 && cy < 0.52 && Math.abs(cx) < 0.14 && sx < 0.22 && sy < 0.14;

      // 2. Front license plate (flat thin panel at front bumper z ~ 2.03)
      const isFrontPlate =
        cz > 1.98 && sz < 0.03 && sx > 0.24 && sx < 0.44 && sy > 0.10 && sy < 0.22;

      // 3. Rear license plate (flat thin panel on rear tailgate z ~ -1.84)
      const isRearPlate =
        cz < -1.80 && sz < 0.03 && sx > 0.24 && sx < 0.44 && sy > 0.10 && sy < 0.22;

      if (isFrontEmblem) {
        strippedRoots.add(r);
        removedEmblemTris += c.tris;
        console.log(`Stripped front emblem island: ${c.tris} tris @ [${cx.toFixed(3)}, ${cy.toFixed(3)}, ${cz.toFixed(3)}]`);
      } else if (isFrontPlate || isRearPlate) {
        strippedRoots.add(r);
        removedPlateTris += c.tris;
        console.log(
          `Stripped ${isFrontPlate ? 'front' : 'rear'} license plate island: ${c.tris} tris @ [${cx.toFixed(3)}, ${cy.toFixed(3)}, ${cz.toFixed(3)}]`
        );
      }
    }

    const keptIndices = [];
    for (let t = 0; t < nT; t++) {
      const i0 = idx.getScalar(t * 3);
      if (strippedRoots.has(find(i0))) continue;
      keptIndices.push(i0, idx.getScalar(t * 3 + 1), idx.getScalar(t * 3 + 2));
    }

    const arr = nV > 65535 ? new Uint32Array(keptIndices) : new Uint16Array(keptIndices);
    idx.setArray(arr);
  }
}

// Optimize oversized 2048px PNG ORM/normal maps to 1024px for mobile WebGL memory & fast APK/LAN load
for (const tex of root.listTextures()) {
  if (tex.getMimeType() === 'image/png' && tex.getImage()) {
    const before = tex.getImage().byteLength;
    const resized = downscalePngIfNeeded(tex.getImage(), 1024);
    tex.setImage(resized);
    console.log(`Optimized PNG texture: ${(before / 1024 / 1024).toFixed(2)}MB -> ${(resized.byteLength / 1024 / 1024).toFixed(2)}MB`);
  }
}

// Sanitize all node/mesh/scene names in GLB metadata to generic Trailfox4x4 identifiers
for (const scene of root.listScenes()) scene.setName('Trailfox4x4Scene');
let nodeIdx = 0;
for (const node of root.listNodes()) {
  const n = node.getName();
  if (n && !/wheel|body|chassis/i.test(n)) {
    node.setName(`TrailfoxNode_${nodeIdx++}`);
  }
}
let meshIdx = 0;
for (const mesh of root.listMeshes()) {
  mesh.setName(`TrailfoxMesh_${meshIdx++}`);
}

await doc.transform(dedup(), prune());
await io.write(outPath, doc);

const outBytes = fs.statSync(outPath).size;
console.log(
  `Exported clean vehicle GLB: ${outPath} (${(outBytes / 1024 / 1024).toFixed(2)} MB) | Removed emblem tris: ${removedEmblemTris}, plate tris: ${removedPlateTris}`
);

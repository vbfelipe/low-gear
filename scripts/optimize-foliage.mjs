import fs from 'node:fs';
import path from 'node:path';
import { NodeIO, Document } from '@gltf-transform/core';
import { dedup, prune, weld } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import { PNG } from 'pngjs';

await MeshoptSimplifier.ready;

const root = process.cwd();
const outDir = path.join(root, 'public', 'assets', 'models');
fs.mkdirSync(outDir, { recursive: true });

const io = new NodeIO();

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

function mul4(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  return out;
}

function getWorldMatrix(node) {
  const parents = [];
  let cur = node;
  while (cur) {
    parents.unshift(cur);
    cur = cur.getParentNode();
  }
  let m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const p of parents) {
    m = mul4(m, p.getMatrix());
  }
  return m;
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function transformNormal(m, n) {
  const nx = m[0] * n[0] + m[4] * n[1] + m[8] * n[2];
  const ny = m[1] * n[0] + m[5] * n[1] + m[9] * n[2];
  const nz = m[2] * n[0] + m[6] * n[1] + m[10] * n[2];
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function simplifyPrimitive(doc, prim, targetRatio, maxError = 0.05) {
  const idxAcc = prim.getIndices();
  const posAcc = prim.getAttribute('POSITION');
  if (!idxAcc || !posAcc) return;

  const srcIndices = new Uint32Array(idxAcc.getArray());
  const posArray = new Float32Array(posAcc.getArray());
  if (srcIndices.length < 48) return;

  const targetCount = Math.max(30, Math.floor((srcIndices.length * targetRatio) / 3) * 3);
  const [simplified] = MeshoptSimplifier.simplify(
    srcIndices,
    posArray,
    3,
    targetCount,
    maxError,
    []
  );

  if (simplified.length > 0 && simplified.length < srcIndices.length) {
    const newIdx = doc
      .createAccessor()
      .setType('SCALAR')
      .setArray(simplified.length < 65535 ? new Uint16Array(simplified) : new Uint32Array(simplified));
    prim.setIndices(newIdx);
  }
}

/**
 * Subsamples connected 3D leaf-card islands deterministically and scales each surviving
 * leaf card slightly around its own 3D centroid so canopy volume & silhouette stay full
 * while cutting alpha-test overdraw dramatically (for both fast LOD0 and crisp 3D LOD1!).
 */
function decimateLeafCards(pos, norm, uv, indices, keepRatio, cardScaleBoost) {
  if (keepRatio >= 0.99) {
    return { pos, norm, uv, indices };
  }

  const vertCount = pos.length / 3;
  const triCount = indices.length / 3;

  // Group triangles into connected leaf cards (welding coincident vertices within 2mm)
  const weldMap = new Map();
  const parent = new Int32Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;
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

  for (let i = 0; i < vertCount; i++) {
    const key = `${Math.round(pos[i * 3] * 500)},${Math.round(pos[i * 3 + 1] * 500)},${Math.round(pos[i * 3 + 2] * 500)}`;
    if (!weldMap.has(key)) weldMap.set(key, i);
    else unite(i, weldMap.get(key));
  }

  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3];
    const b = indices[t * 3 + 1];
    const c = indices[t * 3 + 2];
    unite(a, b);
    unite(b, c);
  }

  const cards = new Map();
  for (let t = 0; t < triCount; t++) {
    const r = find(indices[t * 3]);
    if (!cards.has(r)) cards.set(r, []);
    cards.get(r).push(t);
  }

  const cardList = [...cards.values()];
  // Deterministic golden-ratio stride selection across cards so thinning is spatially uniform!
  const outPos = [];
  const outNorm = [];
  const outUv = [];
  const outIdx = [];

  let acc = 0.5;
  for (let ci = 0; ci < cardList.length; ci++) {
    acc += keepRatio;
    if (acc < 1.0) continue;
    acc -= 1.0;

    const tris = cardList[ci];
    const vertRemap = new Map();
    const localVerts = [];

    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const oldVi = indices[t * 3 + k];
        if (!vertRemap.has(oldVi)) {
          vertRemap.set(oldVi, localVerts.length);
          localVerts.push(oldVi);
        }
      }
    }

    // Compute 3D centroid of this leaf card
    let cx = 0,
      cy = 0,
      cz = 0;
    for (const vi of localVerts) {
      cx += pos[vi * 3];
      cy += pos[vi * 3 + 1];
      cz += pos[vi * 3 + 2];
    }
    cx /= localVerts.length;
    cy /= localVerts.length;
    cz /= localVerts.length;

    const baseOutV = outPos.length / 3;
    for (const vi of localVerts) {
      outPos.push(
        cx + (pos[vi * 3] - cx) * cardScaleBoost,
        cy + (pos[vi * 3 + 1] - cy) * cardScaleBoost,
        cz + (pos[vi * 3 + 2] - cz) * cardScaleBoost
      );
      outNorm.push(norm[vi * 3], norm[vi * 3 + 1], norm[vi * 3 + 2]);
      outUv.push(uv[vi * 2], uv[vi * 2 + 1]);
    }

    for (const t of tris) {
      outIdx.push(
        baseOutV + vertRemap.get(indices[t * 3]),
        baseOutV + vertRemap.get(indices[t * 3 + 1]),
        baseOutV + vertRemap.get(indices[t * 3 + 2])
      );
    }
  }

  return { pos: outPos, norm: outNorm, uv: outUv, indices: outIdx };
}

// ============================================================================
// PART 1: Optimize 4 Tree/Bush Variants with Real 3D LOD0 + Real 3D LOD1!
// ============================================================================
console.log('Loading models/realistic_trees_collection.glb...');
const srcTreesDoc = await io.read(path.join(root, 'models', 'realistic_trees_collection.glb'));
await srcTreesDoc.transform(dedup(), weld());

const VARIANT_SPECS = [
  {
    srcName: 'Tree EZTree0.Large',
    outName: 'Tree_Tall',
    scale: 0.102, // ~10.5m tall oak
    lod0TrunkRatio: 0.18,
    lod0LeafKeep: 0.72,
    lod0LeafBoost: 1.12,
    lod1TrunkRatio: 0.04,
    lod1LeafKeep: 0.28,
    lod1LeafBoost: 1.52,
    sinkY: 0.1,
  },
  {
    srcName: 'Tree EZTree0.Medium010',
    outName: 'Tree_Medium',
    scale: 0.112, // ~7.4m medium tree (had 10.6k leaf tris -> thin overdraw!)
    lod0TrunkRatio: 0.35,
    lod0LeafKeep: 0.32,
    lod0LeafBoost: 1.32,
    lod1TrunkRatio: 0.08,
    lod1LeafKeep: 0.11,
    lod1LeafBoost: 1.78,
    sinkY: 0.08,
  },
  {
    srcName: 'Tree EZTree0.Medium011',
    outName: 'Tree_Small',
    scale: 0.115, // ~5.3m compact tree
    lod0TrunkRatio: 0.35,
    lod0LeafKeep: 0.65,
    lod0LeafBoost: 1.15,
    lod1TrunkRatio: 0.08,
    lod1LeafKeep: 0.24,
    lod1LeafBoost: 1.58,
    sinkY: 0.07,
  },
  {
    srcName: 'Tree EZTree1.Bush006',
    outName: 'Bush_Low',
    scale: 0.095, // ~1.9m dense shrub
    lod0TrunkRatio: 0.08,
    lod0LeafKeep: 0.65,
    lod0LeafBoost: 1.15,
    lod1TrunkRatio: 0.03,
    lod1LeafKeep: 0.28,
    lod1LeafBoost: 1.5,
    sinkY: 0.08,
  },
];

const outTreesDoc = new Document();
const outTreeBuf = outTreesDoc.createBuffer();
const outTreeScene = outTreesDoc.createScene('TreesScene');

const clonedMatMap = new Map();
const clonedTexMap = new Map();

function cloneTexture(srcTex, maxDim) {
  const img = srcTex.getImage();
  const sig = img
    ? `${img.byteLength}:${img[0]}:${img[img.length >> 1]}:${img[img.length - 1]}:${maxDim}`
    : `${srcTex.getName()}_${maxDim}`;
  if (clonedTexMap.has(sig)) return clonedTexMap.get(sig);

  const resized = img ? downscalePngIfNeeded(img, maxDim) : null;
  const dstTex = outTreesDoc
    .createTexture()
    .setMimeType(srcTex.getMimeType() || 'image/png')
    .setImage(resized);
  clonedTexMap.set(sig, dstTex);
  return dstTex;
}

function cloneTreeMaterial(srcMat) {
  const isLeaf =
    srcMat.getAlphaMode() === 'BLEND' ||
    srcMat.getAlphaMode() === 'MASK' ||
    srcMat.getName().toLowerCase().includes('leav');

  const baseTex = srcMat.getBaseColorTexture();
  const normTex = srcMat.getNormalTexture();

  const maxDim = isLeaf ? 1024 : 512;
  const dstBase = baseTex ? cloneTexture(baseTex, maxDim) : null;
  const dstNorm = !isLeaf && normTex ? cloneTexture(normTex, 512) : null;

  const matSig = `${isLeaf ? 'LEAF' : 'BARK'}_${
    dstBase ? [...clonedTexMap.entries()].find(([, v]) => v === dstBase)?.[0] : ''
  }`;
  if (clonedMatMap.has(matSig)) return clonedMatMap.get(matSig);

  const dstMat = outTreesDoc
    .createMaterial(isLeaf ? `LeafMat_${clonedMatMap.size}` : 'SharedBarkMat')
    .setBaseColorFactor(srcMat.getBaseColorFactor())
    .setRoughnessFactor(isLeaf ? 0.78 : 0.9)
    .setMetallicFactor(0.0)
    .setDoubleSided(isLeaf);

  if (isLeaf) {
    dstMat.setAlphaMode('MASK').setAlphaCutoff(0.45);
  } else {
    dstMat.setAlphaMode('OPAQUE');
  }
  if (dstBase) dstMat.setBaseColorTexture(dstBase);
  if (dstNorm) dstMat.setNormalTexture(dstNorm);

  clonedMatMap.set(matSig, dstMat);
  return dstMat;
}

function collectMeshEntries(rootNode) {
  const entries = [];
  const visit = (n) => {
    const m = n.getMesh();
    if (m) entries.push({ node: n, mesh: m, worldMat: getWorldMatrix(n) });
    for (const c of n.listChildren()) visit(c);
  };
  visit(rootNode);
  return entries;
}

function buildPrimitiveFromArrays(doc, buf, mat, grp) {
  const prim = doc.createPrimitive().setMaterial(mat);
  prim.setAttribute(
    'POSITION',
    doc.createAccessor().setBuffer(buf).setType('VEC3').setArray(new Float32Array(grp.pos))
  );
  prim.setAttribute(
    'NORMAL',
    doc.createAccessor().setBuffer(buf).setType('VEC3').setArray(new Float32Array(grp.norm))
  );
  prim.setAttribute(
    'TEXCOORD_0',
    doc.createAccessor().setBuffer(buf).setType('VEC2').setArray(new Float32Array(grp.uv))
  );
  prim.setIndices(
    doc
      .createAccessor()
      .setBuffer(buf)
      .setType('SCALAR')
      .setArray(
        grp.pos.length / 3 < 65535 ? new Uint16Array(grp.indices) : new Uint32Array(grp.indices)
      )
  );
  return prim;
}

for (const spec of VARIANT_SPECS) {
  const srcRoot = srcTreesDoc
    .getRoot()
    .listNodes()
    .find((n) => n.getName() === spec.srcName);
  if (!srcRoot) throw new Error(`Could not find node "${spec.srcName}"`);

  const entries = collectMeshEntries(srcRoot);

  let overallMinY = Infinity;
  const barkSamples = [];
  const allSamples = [];

  for (const { mesh, worldMat } of entries) {
    for (const prim of mesh.listPrimitives()) {
      const posAcc = prim.getAttribute('POSITION');
      const mat = prim.getMaterial();
      const isLeaf =
        mat?.getAlphaMode() === 'BLEND' || mat?.getName().toLowerCase().includes('leav');
      const v = [0, 0, 0];
      for (let i = 0; i < posAcc.getCount(); i++) {
        posAcc.getElement(i, v);
        const wp = transformPoint(worldMat, v);
        if (wp[1] < overallMinY) overallMinY = wp[1];
        allSamples.push(wp);
        if (!isLeaf) barkSamples.push(wp);
      }
    }
  }

  const lowBark = barkSamples.filter((p) => p[1] <= overallMinY + 9.0);
  const refPts = lowBark.length > 8 ? lowBark : allSamples;
  let sumX = 0,
    sumZ = 0;
  for (const p of refPts) {
    sumX += p[0];
    sumZ += p[2];
  }
  const pivotX = sumX / refPts.length;
  const pivotZ = sumZ / refPts.length;

  let trunkRadSum = 0;
  let trunkCount = 0;
  for (const p of barkSamples) {
    const hMeters = (p[1] - overallMinY) * spec.scale;
    if (hMeters >= 0.2 && hMeters <= 1.5) {
      const r = Math.hypot((p[0] - pivotX) * spec.scale, (p[2] - pivotZ) * spec.scale);
      if (r < 1.2) {
        trunkRadSum += r;
        trunkCount++;
      }
    }
  }
  const estTrunkRadius =
    trunkCount > 0 ? Math.max(0.14, Math.min(0.55, (trunkRadSum / trunkCount) * 1.15)) : 0.22;

  let totalRawTris = 0;
  let maxScaledY = 0;
  const groupsByMat = new Map();

  for (const { mesh, worldMat } of entries) {
    for (const prim of mesh.listPrimitives()) {
      const srcMat = prim.getMaterial();
      const dstMat = cloneTreeMaterial(srcMat);
      const isLeaf = dstMat.getAlphaMode() === 'MASK';

      const posAcc = prim.getAttribute('POSITION');
      const normAcc = prim.getAttribute('NORMAL');
      const uvAcc = prim.getAttribute('TEXCOORD_0');
      const idxAcc = prim.getIndices();

      totalRawTris += idxAcc ? idxAcc.getCount() / 3 : posAcc.getCount() / 3;

      if (!groupsByMat.has(dstMat)) {
        groupsByMat.set(dstMat, { isLeaf, pos: [], norm: [], uv: [], indices: [] });
      }
      const grp = groupsByMat.get(dstMat);
      const baseVertex = grp.pos.length / 3;

      const v = [0, 0, 0],
        n = [0, 1, 0],
        uv = [0, 0];

      for (let i = 0; i < posAcc.getCount(); i++) {
        posAcc.getElement(i, v);
        const wp = transformPoint(worldMat, v);
        const sx = (wp[0] - pivotX) * spec.scale;
        const sy = (wp[1] - overallMinY) * spec.scale - spec.sinkY;
        const sz = (wp[2] - pivotZ) * spec.scale;
        if (sy > maxScaledY) maxScaledY = sy;
        grp.pos.push(sx, sy, sz);

        if (normAcc) {
          normAcc.getElement(i, n);
          const wn = transformNormal(worldMat, n);
          grp.norm.push(wn[0], wn[1], wn[2]);
        } else {
          grp.norm.push(0, 1, 0);
        }

        if (uvAcc) {
          uvAcc.getElement(i, uv);
          grp.uv.push(uv[0], uv[1]);
        } else {
          grp.uv.push(0, 0);
        }
      }

      if (idxAcc) {
        const arr = idxAcc.getArray();
        for (let i = 0; i < arr.length; i++) grp.indices.push(baseVertex + arr[i]);
      } else {
        for (let i = 0; i < posAcc.getCount(); i++) grp.indices.push(baseVertex + i);
      }
    }
  }

  // Build both LOD0 (close 3D) and LOD1 (distant real-3D leaf-card mesh — NO paper billboards!)
  const lod0Mesh = outTreesDoc.createMesh(`${spec.outName}_LOD0`);
  const lod1Mesh = outTreesDoc.createMesh(`${spec.outName}_LOD1`);
  let lod0Tris = 0;
  let lod1Tris = 0;

  for (const [dstMat, grp] of groupsByMat.entries()) {
    if (grp.isLeaf) {
      const l0Data = decimateLeafCards(
        grp.pos,
        grp.norm,
        grp.uv,
        grp.indices,
        spec.lod0LeafKeep,
        spec.lod0LeafBoost
      );
      const p0 = buildPrimitiveFromArrays(outTreesDoc, outTreeBuf, dstMat, l0Data);
      lod0Tris += p0.getIndices().getCount() / 3;
      lod0Mesh.addPrimitive(p0);

      const l1Data = decimateLeafCards(
        grp.pos,
        grp.norm,
        grp.uv,
        grp.indices,
        spec.lod1LeafKeep,
        spec.lod1LeafBoost
      );
      const p1 = buildPrimitiveFromArrays(outTreesDoc, outTreeBuf, dstMat, l1Data);
      lod1Tris += p1.getIndices().getCount() / 3;
      lod1Mesh.addPrimitive(p1);
    } else {
      const isBushTwigs = spec.outName === 'Bush_Low';
      const baseLod0 = isBushTwigs
        ? decimateLeafCards(grp.pos, grp.norm, grp.uv, grp.indices, 0.14, 1.0)
        : grp;
      const p0 = buildPrimitiveFromArrays(outTreesDoc, outTreeBuf, dstMat, baseLod0);
      if (!isBushTwigs) simplifyPrimitive(outTreesDoc, p0, spec.lod0TrunkRatio, 0.06);
      lod0Tris += p0.getIndices().getCount() / 3;
      lod0Mesh.addPrimitive(p0);

      const baseLod1 = isBushTwigs
        ? decimateLeafCards(grp.pos, grp.norm, grp.uv, grp.indices, 0.04, 1.0)
        : grp;
      const p1 = buildPrimitiveFromArrays(outTreesDoc, outTreeBuf, dstMat, baseLod1);
      if (!isBushTwigs) simplifyPrimitive(outTreesDoc, p1, spec.lod1TrunkRatio, 0.14);
      lod1Tris += p1.getIndices().getCount() / 3;
      lod1Mesh.addPrimitive(p1);
    }
  }

  const extras = {
    variantId: spec.outName,
    trunkRadius: +estTrunkRadius.toFixed(3),
    heightMeters: +maxScaledY.toFixed(2),
    isBush: spec.outName === 'Bush_Low',
  };

  outTreeScene.addChild(
    outTreesDoc.createNode(`${spec.outName}_LOD0`).setMesh(lod0Mesh).setExtras({ ...extras, lod: 0 })
  );
  outTreeScene.addChild(
    outTreesDoc.createNode(`${spec.outName}_LOD1`).setMesh(lod1Mesh).setExtras({ ...extras, lod: 1 })
  );

  console.log(
    `  [${spec.outName}] raw=${totalRawTris} tris -> LOD0=${lod0Tris} tris | LOD1=${lod1Tris} tris (3D real leaves!)`
  );
}

await outTreesDoc.transform(prune(), dedup());
const outTreesPath = path.join(outDir, 'trees_optimized.glb');
await io.write(outTreesPath, outTreesDoc);
console.log(
  `Wrote ${outTreesPath} (${(fs.statSync(outTreesPath).size / (1024 * 1024)).toFixed(2)} MB)`
);

// ============================================================================
// PART 2: Optimize & Normalize boulder1.glb + boulder2.glb
// ============================================================================
const BOULDER_SPECS = [
  { file: 'boulder1.glb', outName: 'Boulder_1', targetWidth: 2.35, sinkRatio: 0.14 },
  { file: 'boulder2.glb', outName: 'Boulder_2', targetWidth: 2.95, sinkRatio: 0.14 },
];

const outBouldersDoc = new Document();
const outBoulderBuf = outBouldersDoc.createBuffer();
const outBoulderScene = outBouldersDoc.createScene('BouldersScene');

for (const bSpec of BOULDER_SPECS) {
  const bDoc = await io.read(path.join(root, 'models', bSpec.file));
  await bDoc.transform(weld());

  const entries = [];
  for (const n of bDoc.getRoot().listNodes()) {
    if (n.getMesh()) entries.push({ node: n, mesh: n.getMesh(), worldMat: getWorldMatrix(n) });
  }

  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  const rawPos = [];
  const rawNorm = [];
  const rawUv = [];
  const rawIdx = [];
  let srcMat = null;

  for (const { mesh, worldMat } of entries) {
    for (const prim of mesh.listPrimitives()) {
      srcMat = prim.getMaterial();
      const posAcc = prim.getAttribute('POSITION');
      const normAcc = prim.getAttribute('NORMAL');
      const uvAcc = prim.getAttribute('TEXCOORD_0');
      const idxAcc = prim.getIndices();
      const baseV = rawPos.length / 3;

      const v = [0, 0, 0],
        n = [0, 1, 0],
        uv = [0, 0];
      for (let i = 0; i < posAcc.getCount(); i++) {
        posAcc.getElement(i, v);
        const wp = transformPoint(worldMat, v);
        for (let d = 0; d < 3; d++) {
          if (wp[d] < min[d]) min[d] = wp[d];
          if (wp[d] > max[d]) max[d] = wp[d];
        }
        rawPos.push(wp[0], wp[1], wp[2]);

        if (normAcc) {
          normAcc.getElement(i, n);
          const wn = transformNormal(worldMat, n);
          rawNorm.push(wn[0], wn[1], wn[2]);
        } else {
          rawNorm.push(0, 1, 0);
        }

        if (uvAcc) {
          uvAcc.getElement(i, uv);
          rawUv.push(uv[0], uv[1]);
        } else {
          rawUv.push(0, 0);
        }
      }

      const arr = idxAcc.getArray();
      for (let i = 0; i < arr.length; i++) rawIdx.push(baseV + arr[i]);
    }
  }

  const rawSizeX = max[0] - min[0];
  const rawSizeY = max[1] - min[1];
  const rawSizeZ = max[2] - min[2];
  const maxHoriz = Math.max(rawSizeX, rawSizeZ);
  const scale = bSpec.targetWidth / maxHoriz;
  const cx = (min[0] + max[0]) * 0.5;
  const cz = (min[2] + max[2]) * 0.5;
  const sinkMeters = rawSizeY * scale * bSpec.sinkRatio;

  const scaledPos = new Float32Array(rawPos.length);
  for (let i = 0; i < rawPos.length; i += 3) {
    scaledPos[i] = (rawPos[i] - cx) * scale;
    scaledPos[i + 1] = (rawPos[i + 1] - min[1]) * scale - sinkMeters;
    scaledPos[i + 2] = (rawPos[i + 2] - cz) * scale;
  }

  const dstMat = outBouldersDoc
    .createMaterial(bSpec.outName + '_Mat')
    .setRoughnessFactor(0.86)
    .setMetallicFactor(0.04)
    .setDoubleSided(false);

  if (srcMat?.getBaseColorTexture()) {
    const img = downscalePngIfNeeded(srcMat.getBaseColorTexture().getImage(), 512);
    dstMat.setBaseColorTexture(outBouldersDoc.createTexture().setMimeType('image/png').setImage(img));
  }
  if (srcMat?.getNormalTexture()) {
    const img = downscalePngIfNeeded(srcMat.getNormalTexture().getImage(), 512);
    dstMat.setNormalTexture(outBouldersDoc.createTexture().setMimeType('image/png').setImage(img));
  }
  if (srcMat?.getMetallicRoughnessTexture()) {
    const img = downscalePngIfNeeded(srcMat.getMetallicRoughnessTexture().getImage(), 512);
    dstMat.setMetallicRoughnessTexture(
      outBouldersDoc.createTexture().setMimeType('image/png').setImage(img)
    );
  }

  const prim = outBouldersDoc.createPrimitive().setMaterial(dstMat);
  prim.setAttribute(
    'POSITION',
    outBouldersDoc.createAccessor().setBuffer(outBoulderBuf).setType('VEC3').setArray(scaledPos)
  );
  prim.setAttribute(
    'NORMAL',
    outBouldersDoc
      .createAccessor()
      .setBuffer(outBoulderBuf)
      .setType('VEC3')
      .setArray(new Float32Array(rawNorm))
  );
  prim.setAttribute(
    'TEXCOORD_0',
    outBouldersDoc
      .createAccessor()
      .setBuffer(outBoulderBuf)
      .setType('VEC2')
      .setArray(new Float32Array(rawUv))
  );
  prim.setIndices(
    outBouldersDoc
      .createAccessor()
      .setBuffer(outBoulderBuf)
      .setType('SCALAR')
      .setArray(new Uint16Array(rawIdx))
  );

  simplifyPrimitive(outBouldersDoc, prim, 0.22, 0.035);
  const trisAfter = prim.getIndices().getCount() / 3;

  const outMesh = outBouldersDoc.createMesh(bSpec.outName).addPrimitive(prim);
  outBoulderScene.addChild(outBouldersDoc.createNode(bSpec.outName).setMesh(outMesh));
  console.log(`  [${bSpec.outName}] tris: ${rawIdx.length / 3} -> ${trisAfter}`);
}

await outBouldersDoc.transform(prune(), dedup());
const outBouldersPath = path.join(outDir, 'boulders_optimized.glb');
await io.write(outBouldersPath, outBouldersDoc);
console.log(
  `Wrote ${outBouldersPath} (${(fs.statSync(outBouldersPath).size / (1024 * 1024)).toFixed(2)} MB)`
);

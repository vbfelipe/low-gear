import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { assetUrl } from '../config/QualityManager';

export type WheelId = 'FL' | 'FR' | 'RL' | 'RR';

export interface SplitWheelVisual {
  id: WheelId;
  isFront: boolean;
  isLeft: boolean;
  /** Default hub center in scaled chassis-local coordinates (meters) */
  modeledCenter: THREE.Vector3;
  /** Tire outer radius in meters */
  radius: number;
  /** Tire width in meters */
  width: number;
  /** Moves vertically with suspension & rotates around Y for steering */
  knuckleGroup: THREE.Group;
  /** Child of knuckleGroup; rotates around X for wheel spin */
  spinGroup: THREE.Group;
}

export interface LoadedVehicleModel {
  /** Root group synced to interpolated physics RigidBody pose */
  rootGroup: THREE.Group;
  /** Sprung chassis visual group (body + underbody + rear spare + trim) */
  chassisGroup: THREE.Group;
  /** Ordered [FL, FR, RL, RR] */
  wheels: SplitWheelVisual[];
  /** Chassis body bounding box in scaled chassis-local meters */
  chassisBounds: THREE.Box3;
}

/** Real-world scale factor: raw GLB is 2.0 units long -> 2.05x = 4.10m compact 4x4 SUV */
export const VEHICLE_SCALE = 2.05;

/**
 * Vertical shift applied in chassis-local space so RigidBody origin (0,0,0) sits near
 * the frame rails / natural Center of Mass height.
 */
export const CHASSIS_ORIGIN_Y_SHIFT = 0.42;

interface TriangleComponent {
  triIndices: number[];
  min: THREE.Vector3;
  max: THREE.Vector3;
  center: THREE.Vector3;
  size: THREE.Vector3;
}

/**
 * Extracts a subset of triangles from a source BufferGeometry into a new compact BufferGeometry,
 * optionally shifting vertices by `pivotOffset` so local (0,0,0) sits at a wheel's axle center.
 */
function buildSubGeometry(
  srcGeom: THREE.BufferGeometry,
  triList: number[],
  worldBakeMatrix: THREE.Matrix4,
  pivotOffset?: THREE.Vector3
): THREE.BufferGeometry {
  const srcIndex = srcGeom.getIndex();
  const posAttr = srcGeom.getAttribute('position');
  const normAttr = srcGeom.getAttribute('normal');
  const uvAttr = srcGeom.getAttribute('uv');

  const remap = new Map<number, number>();
  const newIndices: number[] = [];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  const tmpPos = new THREE.Vector3();
  const tmpNorm = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(worldBakeMatrix);

  const getIndexVal = (i: number) => (srcIndex ? srcIndex.getX(i) : i);

  for (let t = 0; t < triList.length; t++) {
    const triBase = triList[t] * 3;
    for (let k = 0; k < 3; k++) {
      const oldVi = getIndexVal(triBase + k);
      let newVi = remap.get(oldVi);
      if (newVi === undefined) {
        newVi = positions.length / 3;
        remap.set(oldVi, newVi);

        tmpPos.fromBufferAttribute(posAttr, oldVi).applyMatrix4(worldBakeMatrix);
        if (pivotOffset) {
          tmpPos.sub(pivotOffset);
        }
        positions.push(tmpPos.x, tmpPos.y, tmpPos.z);

        if (normAttr) {
          tmpNorm.fromBufferAttribute(normAttr, oldVi).applyMatrix3(normalMatrix).normalize();
          normals.push(tmpNorm.x, tmpNorm.y, tmpNorm.z);
        }
        if (uvAttr) {
          uvs.push(uvAttr.getX(oldVi), uvAttr.getY(oldVi));
        }
      }
      newIndices.push(newVi);
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (normals.length > 0) {
    out.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  }
  if (uvs.length > 0) {
    out.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  }
  out.setIndex(newIndices);
  if (normals.length === 0) {
    out.computeVertexNormals();
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/**
 * Finds connected triangle islands (welding coincident UV-seam vertices within ~0.5mm)
 * in the wheels/hardware mesh so road wheels, brake calipers, rear spare, and underbody
 * separate cleanly while ensuring front badge & plates stay stripped.
 */
function extractConnectedComponents(
  geom: THREE.BufferGeometry,
  bakeMatrix: THREE.Matrix4
): TriangleComponent[] {
  const posAttr = geom.getAttribute('position');
  const indexAttr = geom.getIndex();
  const vertCount = posAttr.count;
  const indexCount = indexAttr ? indexAttr.count : vertCount;
  const triCount = Math.floor(indexCount / 3);

  const worldVerts = new Float32Array(vertCount * 3);
  const v = new THREE.Vector3();
  const posWeldMap = new Map<string, number>();
  const canonical = new Int32Array(vertCount);

  for (let i = 0; i < vertCount; i++) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(bakeMatrix);
    worldVerts[i * 3] = v.x;
    worldVerts[i * 3 + 1] = v.y;
    worldVerts[i * 3 + 2] = v.z;

    const key = `${Math.round(worldVerts[i * 3] * 1000)},${Math.round(worldVerts[i * 3 + 1] * 1000)},${Math.round(worldVerts[i * 3 + 2] * 1000)}`;
    let c = posWeldMap.get(key);
    if (c === undefined) {
      c = i;
      posWeldMap.set(key, c);
    }
    canonical[i] = c;
  }

  const parent = new Int32Array(vertCount);
  for (let i = 0; i < vertCount; i++) parent[i] = i;

  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a: number, b: number): void => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[a] = b;
  };

  for (let i = 0; i < vertCount; i++) {
    unite(i, canonical[i]);
  }

  const getIdx = (k: number) => (indexAttr ? indexAttr.getX(k) : k);
  for (let t = 0; t < triCount; t++) {
    const i0 = getIdx(t * 3);
    const i1 = getIdx(t * 3 + 1);
    const i2 = getIdx(t * 3 + 2);
    unite(i0, i1);
    unite(i1, i2);
  }

  const compMap = new Map<number, TriangleComponent>();
  for (let t = 0; t < triCount; t++) {
    const i0 = getIdx(t * 3);
    const i1 = getIdx(t * 3 + 1);
    const i2 = getIdx(t * 3 + 2);
    const root = find(i0);
    let comp = compMap.get(root);
    if (!comp) {
      comp = {
        triIndices: [],
        min: new THREE.Vector3(Infinity, Infinity, Infinity),
        max: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
        center: new THREE.Vector3(),
        size: new THREE.Vector3(),
      };
      compMap.set(root, comp);
    }
    comp.triIndices.push(t);

    for (const vi of [i0, i1, i2]) {
      const vx = worldVerts[vi * 3];
      const vy = worldVerts[vi * 3 + 1];
      const vz = worldVerts[vi * 3 + 2];
      if (vx < comp.min.x) comp.min.x = vx;
      if (vy < comp.min.y) comp.min.y = vy;
      if (vz < comp.min.z) comp.min.z = vz;
      if (vx > comp.max.x) comp.max.x = vx;
      if (vy > comp.max.y) comp.max.y = vy;
      if (vz > comp.max.z) comp.max.z = vz;
    }
  }

  const result: TriangleComponent[] = [];
  for (const comp of compMap.values()) {
    comp.center.addVectors(comp.min, comp.max).multiplyScalar(0.5);
    comp.size.subVectors(comp.max, comp.min);
    result.push(comp);
  }
  return result;
}

/**
 * Loads `assets/models/offroad_4x4.glb` (badge & license plates permanently stripped),
 * scales it to real-world meters (+Z forward, +Y up), separates the 4 road wheels & brake
 * calipers into articulated suspension/steering groups, and keeps the tailgate spare wheel,
 * axles, exhaust, and wipers on the chassis.
 */
export async function loadVehicleModel(
  url = assetUrl('assets/models/offroad_4x4.glb'),
  onProgress?: (ratio: number) => void
): Promise<LoadedVehicleModel> {
  const loader = new GLTFLoader();
  const gltf = await new Promise<Awaited<ReturnType<GLTFLoader['loadAsync']>>>((resolve, reject) => {
    loader.load(
      url,
      (loaded) => resolve(loaded),
      (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(ev.loaded / ev.total);
        }
      },
      (err) => reject(err)
    );
  });

  gltf.scene.updateMatrixWorld(true);

  // +0.0105m X shift centers the raw GLB's slightly asymmetric wheel track (±0.7377m)
  const rootScaleShift = new THREE.Matrix4()
    .makeTranslation(0.0105, CHASSIS_ORIGIN_Y_SHIFT, 0)
    .multiply(new THREE.Matrix4().makeScale(VEHICLE_SCALE, VEHICLE_SCALE, VEHICLE_SCALE));

  const invRootWorld = gltf.scene.matrixWorld.clone().invert();

  const rootGroup = new THREE.Group();
  rootGroup.name = 'TrailfoxRoot';

  const chassisGroup = new THREE.Group();
  chassisGroup.name = 'TrailfoxSprungChassis';
  rootGroup.add(chassisGroup);

  const chassisBounds = new THREE.Box3();
  let wheelsMesh: THREE.Mesh | null = null;
  let wheelsBakeMatrix = new THREE.Matrix4();

  const tuneMaterial = (mat: THREE.Material): THREE.Material => {
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.envMapIntensity = 0.85;
      if (mat.name === 'Body') {
        mat.roughness = Math.min(mat.roughness, 0.58);
      } else {
        mat.roughness = Math.min(mat.roughness, 0.78);
      }
      mat.needsUpdate = true;
    }
    return mat;
  };

  gltf.scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mat = Array.isArray(obj.material)
      ? obj.material.map(tuneMaterial)
      : tuneMaterial(obj.material);

    const meshLocalToRoot = new THREE.Matrix4()
      .multiplyMatrices(invRootWorld, obj.matrixWorld)
      .premultiply(rootScaleShift);

    const matName = Array.isArray(mat) ? mat[0]?.name : mat.name;
    const isWheelsAtlas =
      matName === 'Wheels' ||
      obj.name.toLowerCase().includes('wheel') ||
      obj.parent?.name.toLowerCase().includes('wheel');

    if (isWheelsAtlas && !wheelsMesh) {
      wheelsMesh = obj;
      wheelsBakeMatrix = meshLocalToRoot;
    } else {
      const allTris: number[] = [];
      const idxAttr = obj.geometry.getIndex();
      const count = idxAttr ? idxAttr.count / 3 : obj.geometry.getAttribute('position').count / 3;
      for (let t = 0; t < count; t++) allTris.push(t);

      const bakedBodyGeom = buildSubGeometry(obj.geometry, allTris, meshLocalToRoot);
      const bodyMesh = new THREE.Mesh(bakedBodyGeom, mat);
      bodyMesh.name = 'TrailfoxBodyShell';
      bodyMesh.castShadow = true;
      bodyMesh.receiveShadow = true;
      chassisGroup.add(bodyMesh);
      chassisBounds.union(bakedBodyGeom.boundingBox!);
    }
  });

  if (!wheelsMesh) {
    throw new Error('Could not locate wheels mesh in offroad_4x4.glb');
  }

  const wm = wheelsMesh as THREE.Mesh;
  const wheelMat = Array.isArray(wm.material) ? wm.material[0] : wm.material;
  const comps = extractConnectedComponents(wm.geometry, wheelsBakeMatrix);

  // Identify the 4 road tires: circular in YZ plane (~0.73m diameter) and outboard (|x| > 0.48m)
  const tireComps = comps.filter(
    (c) =>
      c.size.y > 0.55 &&
      c.size.z > 0.55 &&
      c.size.x < 0.35 &&
      Math.abs(c.center.x) > 0.48
  );

  if (tireComps.length !== 4) {
    throw new Error(`Expected 4 road tires in offroad_4x4.glb, found ${tireComps.length}`);
  }

  const classifyWheelId = (c: THREE.Vector3): WheelId => {
    const isFront = c.z > 0;
    const isLeft = c.x > 0;
    if (isFront && isLeft) return 'FL';
    if (isFront && !isLeft) return 'FR';
    if (!isFront && isLeft) return 'RL';
    return 'RR';
  };

  const wheelSlots = new Map<
    WheelId,
    {
      tire: TriangleComponent;
      spinTris: number[];
      caliperTris: number[];
    }
  >();

  for (const tire of tireComps) {
    const id = classifyWheelId(tire.center);
    wheelSlots.set(id, {
      tire,
      spinTris: [],
      caliperTris: [],
    });
  }

  const chassisExtraTris: number[] = [];

  for (const comp of comps) {
    const { center: c, size: s } = comp;

    // Runtime safety guard: keep front badge & both license plates stripped
    const isEmblem =
      c.z > 1.84 && c.z < 1.98 && c.y > 0.34 && c.y < 0.52 && Math.abs(c.x) < 0.14 && s.x < 0.22;
    const isPlate =
      (c.z > 1.98 || c.z < -1.80) && s.z < 0.03 && s.x > 0.24 && s.x < 0.44 && s.y > 0.10;
    if (isEmblem || isPlate) continue;

    let matchedSlot: { tire: TriangleComponent; spinTris: number[]; caliperTris: number[] } | null = null;
    let isCaliper = false;

    if (s.x < 0.36 && s.y < 0.82 && s.z < 0.82) {
      for (const slot of wheelSlots.values()) {
        const dx = Math.abs(c.x - slot.tire.center.x);
        const dy = Math.abs(c.y - slot.tire.center.y);
        const dz = Math.abs(c.z - slot.tire.center.z);
        if (dx < 0.16 && dy < 0.12 && dz < 0.22) {
          matchedSlot = slot;
          if (dz > 0.08 && s.y < 0.28) {
            isCaliper = true;
          }
          break;
        }
      }
    }

    if (matchedSlot) {
      if (isCaliper) {
        matchedSlot.caliperTris.push(...comp.triIndices);
      } else {
        matchedSlot.spinTris.push(...comp.triIndices);
      }
    } else {
      chassisExtraTris.push(...comp.triIndices);
    }
  }

  if (chassisExtraTris.length > 0) {
    const extraGeom = buildSubGeometry(wm.geometry, chassisExtraTris, wheelsBakeMatrix);
    const extraMesh = new THREE.Mesh(extraGeom, wheelMat);
    extraMesh.name = 'TrailfoxChassisTrimAndSpare';
    extraMesh.castShadow = true;
    extraMesh.receiveShadow = true;
    chassisGroup.add(extraMesh);
  }

  const orderedIds: WheelId[] = ['FL', 'FR', 'RL', 'RR'];
  const wheels: SplitWheelVisual[] = [];

  for (const id of orderedIds) {
    const slot = wheelSlots.get(id);
    if (!slot) throw new Error(`Missing wheel slot ${id}`);

    const pivot = slot.tire.center.clone();
    const radius = (slot.tire.size.y + slot.tire.size.z) * 0.25;
    const width = slot.tire.size.x;

    const knuckleGroup = new THREE.Group();
    knuckleGroup.name = `WheelKnuckle_${id}`;
    knuckleGroup.position.copy(pivot);

    const spinGroup = new THREE.Group();
    spinGroup.name = `WheelSpin_${id}`;
    knuckleGroup.add(spinGroup);

    const spinGeom = buildSubGeometry(wm.geometry, slot.spinTris, wheelsBakeMatrix, pivot);
    const spinMesh = new THREE.Mesh(spinGeom, wheelMat);
    spinMesh.castShadow = true;
    spinMesh.receiveShadow = true;
    spinGroup.add(spinMesh);

    if (slot.caliperTris.length > 0) {
      const calGeom = buildSubGeometry(wm.geometry, slot.caliperTris, wheelsBakeMatrix, pivot);
      const calMesh = new THREE.Mesh(calGeom, wheelMat);
      calMesh.castShadow = true;
      calMesh.receiveShadow = true;
      knuckleGroup.add(calMesh);
    }

    rootGroup.add(knuckleGroup);

    wheels.push({
      id,
      isFront: id === 'FL' || id === 'FR',
      isLeft: id === 'FL' || id === 'RL',
      modeledCenter: pivot,
      radius,
      width,
      knuckleGroup,
      spinGroup,
    });
  }

  return {
    rootGroup,
    chassisGroup,
    wheels,
    chassisBounds,
  };
}

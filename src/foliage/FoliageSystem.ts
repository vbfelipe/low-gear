import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { Terrain } from '../terrain/Terrain';
import { assetUrl } from '../config/QualityManager';

export interface FoliageConfig {
  /** 0..1 fraction of generated trees/bushes active */
  treeDensity: number;
  /** Distance in meters where trees switch from detailed 3D LOD0 (w/ shadows) to lightweight 3D LOD1 */
  treeLodDistance: number;
  /** Toggle instanced boulders + their physics colliders */
  bouldersEnabled: boolean;
  /** Wind sway intensity (0..2.5) shared with canopy leaves */
  windStrength: number;
}

interface PlacementTransform {
  pos: THREE.Vector3;
  matrix: THREE.Matrix4;
  boundRadius: number;
  collider?: RAPIER.Collider;
}

interface TreeVariantRuntime {
  name: string;
  isBush: boolean;
  heightMeters: number;
  trunkRadius: number;
  boundRadius: number;
  lod0Bark: THREE.InstancedMesh;
  lod0Leaf: THREE.InstancedMesh;
  lod1Bark: THREE.InstancedMesh;
  lod1Leaf: THREE.InstancedMesh;
  placements: PlacementTransform[];
}

interface BoulderVariantRuntime {
  name: string;
  instanced: THREE.InstancedMesh;
  boundRadius: number;
  placements: PlacementTransform[];
}

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function extractBarkAndLeafMeshes(node: THREE.Object3D): {
  bark: THREE.Mesh | null;
  leaf: THREE.Mesh | null;
} {
  let bark: THREE.Mesh | null = null;
  let leaf: THREE.Mesh | null = null;
  node.traverse((sub) => {
    if (!(sub instanceof THREE.Mesh)) return;
    const m = Array.isArray(sub.material) ? sub.material[0] : sub.material;
    const isLeaf =
      m.name.toLowerCase().includes('leaf') ||
      (m instanceof THREE.MeshStandardMaterial && m.alphaTest > 0) ||
      m.transparent;
    if (isLeaf) leaf = sub;
    else bark = sub;
  });
  return { bark, leaf };
}

/**
 * Renders instanced 3D trees & bushes using true 2-tier 3D Geometry LOD:
 * - Tier 0 (`0 .. treeLodDistance`): Full 3D bark + leaf cards with shadow casting & wind rustle
 * - Tier 1 (`treeLodDistance .. 360m`): Decimated real-3D bark + real-3D 1024px leaf cards (NO flat paper billboards!)
 * Plus frustum-culled instanced boulders and matching static Rapier physics colliders.
 */
export class FoliageSystem {
  public readonly group = new THREE.Group();
  public config: FoliageConfig = {
    treeDensity: 0.72,
    treeLodDistance: 75,
    bouldersEnabled: true,
    windStrength: 1.0,
  };

  public readonly treeVariants: TreeVariantRuntime[] = [];
  public readonly boulderVariants: BoulderVariantRuntime[] = [];

  private maxTreeDist = 350;
  private readonly world: RAPIER.World;
  private readonly staticBody: RAPIER.RigidBody;
  private readonly leafShaderUniforms = {
    uTime: { value: 0 },
    uWindStrength: { value: 1.0 },
  };

  private readonly _projScreenMatrix = new THREE.Matrix4();
  private readonly _frustum = new THREE.Frustum();
  private readonly _sphere = new THREE.Sphere();

  private constructor(world: RAPIER.World) {
    this.world = world;
    this.staticBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.group.name = 'FoliageAndBoulders';
  }

  public static async create(
    renderer: THREE.WebGLRenderer,
    world: RAPIER.World,
    terrain: Terrain,
    onProgress?: (pct: number) => void
  ): Promise<FoliageSystem> {
    const sys = new FoliageSystem(world);
    const loader = new GLTFLoader();

    const [treesGltf, bouldersGltf] = await Promise.all([
      loader.loadAsync(assetUrl('assets/models/trees_optimized.glb')),
      loader.loadAsync(assetUrl('assets/models/boulders_optimized.glb')),
    ]);
    onProgress?.(0.6);

    const maxAniso = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    const variantCapacities: Record<string, number> = {
      Tree_Tall: 185,
      Tree_Medium: 225,
      Tree_Small: 250,
      Bush_Low: 240,
    };

    // Group loaded nodes by variantId -> { lod0, lod1 }
    const nodesByVariant = new Map<
      string,
      { lod0?: THREE.Object3D; lod1?: THREE.Object3D; extras: Record<string, unknown> }
    >();

    for (const child of treesGltf.scene.children) {
      const extras = (child.userData || {}) as Record<string, unknown>;
      const variantId =
        (extras.variantId as string) || child.name.replace(/_LOD[01]$/, '');
      if (!nodesByVariant.has(variantId)) {
        nodesByVariant.set(variantId, { extras });
      }
      const slot = nodesByVariant.get(variantId)!;
      if (child.name.endsWith('_LOD1') || extras.lod === 1) {
        slot.lod1 = child;
      } else {
        slot.lod0 = child;
        slot.extras = extras;
      }
    }

    for (const [variantId, pair] of nodesByVariant.entries()) {
      const lod0Node = pair.lod0;
      const lod1Node = pair.lod1 ?? pair.lod0;
      if (!lod0Node || !lod1Node) continue;

      const l0 = extractBarkAndLeafMeshes(lod0Node);
      const l1 = extractBarkAndLeafMeshes(lod1Node);
      if (!l0.bark || !l0.leaf || !l1.bark || !l1.leaf) continue;

      const maxCap = variantCapacities[variantId] ?? 110;
      const heightMeters = (pair.extras.heightMeters as number) ?? 6.5;
      const trunkRadius = (pair.extras.trunkRadius as number) ?? 0.22;
      const isBush = Boolean(pair.extras.isBush);

      const barkMat = (
        Array.isArray(l0.bark.material) ? l0.bark.material[0] : l0.bark.material
      ).clone();
      if (barkMat instanceof THREE.MeshStandardMaterial) {
        barkMat.roughness = 0.9;
        barkMat.metalness = 0.0;
        if (barkMat.map) barkMat.map.anisotropy = maxAniso;
      }

      // LOD0 Leaf material: crisp alphaTest + MSAA alphaToCoverage + gentle canopy wind sway
      const lod0LeafMat = (
        Array.isArray(l0.leaf.material) ? l0.leaf.material[0] : l0.leaf.material
      ).clone();
      lod0LeafMat.transparent = false;
      lod0LeafMat.alphaTest = 0.44;
      lod0LeafMat.alphaToCoverage = true;
      lod0LeafMat.side = THREE.DoubleSide;
      lod0LeafMat.depthWrite = true;
      if (lod0LeafMat instanceof THREE.MeshStandardMaterial) {
        lod0LeafMat.roughness = 0.78;
        lod0LeafMat.metalness = 0.0;
        lod0LeafMat.envMapIntensity = 0.65;
        if (lod0LeafMat.map) lod0LeafMat.map.anisotropy = maxAniso;
        sys.injectCanopyWindShader(lod0LeafMat, heightMeters);
      }

      // LOD1 Leaf material: shares exact same 1024px leaf texture (slightly lower alphaTest so
      // distant mipmaps stay lush & full, with MSAA alphaToCoverage smoothing leaf silhouettes!)
      const lod1LeafMat = (
        Array.isArray(l1.leaf.material) ? l1.leaf.material[0] : l1.leaf.material
      ).clone();
      lod1LeafMat.transparent = false;
      lod1LeafMat.alphaTest = 0.36;
      lod1LeafMat.alphaToCoverage = true;
      lod1LeafMat.side = THREE.DoubleSide;
      lod1LeafMat.depthWrite = true;
      if (lod1LeafMat instanceof THREE.MeshStandardMaterial) {
        lod1LeafMat.roughness = 0.8;
        lod1LeafMat.metalness = 0.0;
        lod1LeafMat.envMapIntensity = 0.65;
        if (lod1LeafMat.map) lod1LeafMat.map.anisotropy = maxAniso;
      }

      const lod0Bark = new THREE.InstancedMesh(l0.bark.geometry, barkMat, maxCap);
      lod0Bark.castShadow = !isBush;
      lod0Bark.receiveShadow = true;
      lod0Bark.frustumCulled = false;
      lod0Bark.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      lod0Bark.count = 0;

      const lod0Leaf = new THREE.InstancedMesh(l0.leaf.geometry, lod0LeafMat, maxCap);
      lod0Leaf.castShadow = !isBush;
      lod0Leaf.receiveShadow = false;
      lod0Leaf.frustumCulled = false;
      lod0Leaf.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      lod0Leaf.count = 0;

      const lod1Bark = new THREE.InstancedMesh(l1.bark.geometry, barkMat, maxCap);
      lod1Bark.castShadow = false;
      lod1Bark.receiveShadow = false;
      lod1Bark.frustumCulled = false;
      lod1Bark.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      lod1Bark.count = 0;

      const lod1Leaf = new THREE.InstancedMesh(l1.leaf.geometry, lod1LeafMat, maxCap);
      lod1Leaf.castShadow = false;
      lod1Leaf.receiveShadow = false;
      lod1Leaf.frustumCulled = false;
      lod1Leaf.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      lod1Leaf.count = 0;

      sys.group.add(lod0Bark, lod0Leaf, lod1Bark, lod1Leaf);

      l0.leaf.geometry.computeBoundingSphere();
      const boundRadius = Math.max(
        l0.leaf.geometry.boundingSphere?.radius ?? 4.0,
        heightMeters * 0.55
      );

      sys.treeVariants.push({
        name: variantId,
        isBush,
        heightMeters,
        trunkRadius,
        boundRadius,
        lod0Bark,
        lod0Leaf,
        lod1Bark,
        lod1Leaf,
        placements: [],
      });
    }

    // 2. Setup 2 Boulder Variants
    for (const child of bouldersGltf.scene.children) {
      let meshObj: THREE.Mesh | null = null;
      child.traverse((sub) => {
        if (sub instanceof THREE.Mesh) meshObj = sub;
      });
      if (!meshObj) continue;
      const m = meshObj as THREE.Mesh;
      const mat = (Array.isArray(m.material) ? m.material[0] : m.material).clone();
      if (mat instanceof THREE.MeshStandardMaterial) {
        mat.roughness = 0.86;
        mat.metalness = 0.04;
        mat.envMapIntensity = 0.65;
        if (mat.map) mat.map.anisotropy = maxAniso;
      }
      m.geometry.computeBoundingSphere();
      const maxBoulders = 90;
      const instanced = new THREE.InstancedMesh(m.geometry, mat, maxBoulders);
      instanced.castShadow = true;
      instanced.receiveShadow = true;
      instanced.frustumCulled = false;
      instanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      instanced.count = 0;
      sys.group.add(instanced);

      sys.boulderVariants.push({
        name: child.name,
        instanced,
        boundRadius: m.geometry.boundingSphere?.radius ?? 1.6,
        placements: [],
      });
    }

    sys.populateTerrain(terrain);
    onProgress?.(1.0);
    return sys;
  }

  private injectCanopyWindShader(mat: THREE.MeshStandardMaterial, refHeight: number): void {
    mat.customProgramCacheKey = () => `lowgear-tree-leaf-wind-${refHeight.toFixed(1)}`;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.leafShaderUniforms.uTime;
      shader.uniforms.uWindStrength = this.leafShaderUniforms.uWindStrength;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uTime;
          uniform float uWindStrength;`
        )
        .replace(
          '#include <project_vertex>',
          `vec4 mvPosition = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            mvPosition = instanceMatrix * mvPosition;
            vec3 instOrigin = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
            float hFactor = clamp(position.y / ${Math.max(1.5, refHeight).toFixed(2)}, 0.0, 1.0);
            float rustle = sin(uTime * 2.1 + instOrigin.x * 0.25 + mvPosition.x * 0.85)
                         * cos(uTime * 1.6 + instOrigin.z * 0.25 + mvPosition.z * 0.85);
            float mainWave = sin(instOrigin.x * 0.18 + instOrigin.z * 0.13 + uTime * 2.35) * 0.5 + 0.3;
            float sway = (0.04 * rustle + 0.13 * hFactor * hFactor * mainWave) * uWindStrength;
            mvPosition.x += sway;
            mvPosition.z += sway * 0.55;
          #endif
          mvPosition = modelViewMatrix * mvPosition;
          gl_Position = projectionMatrix * mvPosition;`
        );
    };
  }

  public populateTerrain(terrain: Terrain, seed = 1337): void {
    for (const tv of this.treeVariants) {
      for (const p of tv.placements) {
        if (p.collider) this.world.removeCollider(p.collider, false);
      }
      tv.placements = [];
    }
    for (const bv of this.boulderVariants) {
      for (const p of bv.placements) {
        if (p.collider) this.world.removeCollider(p.collider, false);
      }
      bv.placements = [];
    }

    const rng = seededRng(seed);
    const halfW = terrain.data.worldWidth * 0.5 - 20;
    const halfD = terrain.data.worldDepth * 0.5 - 20;
    const occupiedXZ: Array<{ x: number; z: number; minSep: number }> = [];

    const canOccupy = (x: number, z: number, minSep: number): boolean => {
      for (let i = 0; i < occupiedXZ.length; i++) {
        const o = occupiedXZ[i];
        const req = o.minSep + minSep;
        const dx = x - o.x;
        const dz = z - o.z;
        if (dx * dx + dz * dz < req * req) return false;
      }
      return true;
    };

    const dummy = new THREE.Object3D();

    // 1. Boulders: ONLY on flat/gentle low valley ground (strictly OFF hills, slopes & rim!)
    if (this.boulderVariants.length > 0) {
      let attempts = 0;
      const targetTotalBoulders = 64;
      let placedBoulders = 0;

      while (placedBoulders < targetTotalBoulders && attempts < 9000) {
        attempts++;
        const x = (rng() * 2 - 1) * Math.min(halfW, 310);
        const z = (rng() * 2 - 1) * Math.min(halfD, 310);

        // Keep Spawn Clearing wide open
        if (x * x + z * z < 28 * 28) continue;

        const y = terrain.getHeightAt(x, z);
        // Never spawn high up on hills/ridges or underwater
        if (y < terrain.waterLevel + 0.35 || y > 3.2) continue;

        const slopeDeg = terrain.getSlopeDegAt(x, z);
        // Strictly flat / gentle low ground only — no boulders perched on hillsides!
        if (slopeDeg > 9.5) continue;

        const sw = terrain.getSurfaceWeights(x, z);
        if (sw.trail > 0.2 || sw.mud > 0.35 || sw.rock > 0.25) continue;

        const vIdx = rng() < 0.54 ? 0 : Math.min(1, this.boulderVariants.length - 1);
        const bVar = this.boulderVariants[vIdx];
        if (bVar.placements.length >= bVar.instanced.instanceMatrix.count) continue;

        const sXZ = 0.65 + rng() * 0.78;
        const sY = sXZ * (0.72 + rng() * 0.32);
        const sep = 1.6 * sXZ;
        if (!canOccupy(x, z, sep)) continue;

        occupiedXZ.push({ x, z, minSep: sep });

        const yaw = rng() * Math.PI * 2;
        const tiltX = (rng() - 0.5) * 0.14;
        const tiltZ = (rng() - 0.5) * 0.14;
        const groundedY = y - 0.14 * sY;
        dummy.position.set(x, groundedY, z);
        dummy.rotation.set(tiltX, yaw, tiltZ);
        dummy.scale.set(sXZ, sY, sXZ);
        dummy.updateMatrix();

        const posAttr = bVar.instanced.geometry.getAttribute('position');
        const hullPts = new Float32Array(posAttr.count * 3);
        const tmpV = new THREE.Vector3();
        for (let vi = 0; vi < posAttr.count; vi++) {
          tmpV.fromBufferAttribute(posAttr, vi);
          hullPts[vi * 3] = tmpV.x * sXZ;
          hullPts[vi * 3 + 1] = tmpV.y * sY;
          hullPts[vi * 3 + 2] = tmpV.z * sXZ;
        }
        const hullDesc =
          RAPIER.ColliderDesc.convexHull(hullPts) ??
          RAPIER.ColliderDesc.ball(1.05 * sXZ).setTranslation(0, 0.55 * sY, 0);

        hullDesc
          .setTranslation(x, groundedY, z)
          .setRotation({
            x: dummy.quaternion.x,
            y: dummy.quaternion.y,
            z: dummy.quaternion.z,
            w: dummy.quaternion.w,
          })
          .setFriction(0.85)
          .setRestitution(0.05);

        const collider = this.world.createCollider(hullDesc, this.staticBody);

        bVar.placements.push({
          pos: new THREE.Vector3(x, groundedY + 0.6 * sY, z),
          matrix: dummy.matrix.clone(),
          boundRadius: bVar.boundRadius * Math.max(sXZ, sY),
          collider,
        });
        placedBoulders++;
      }
    }

    // 2. Trees & Bushes on grassMedium slopes (< 28° slope, > waterLevel + 0.5m, clear of trails & mud)
    if (this.treeVariants.length > 0) {
      let attempts = 0;
      const maxTotalTrees = this.treeVariants.reduce(
        (acc, v) => acc + v.lod0Bark.instanceMatrix.count,
        0
      );
      let placedTrees = 0;

      while (placedTrees < maxTotalTrees && attempts < 28000) {
        attempts++;
        const x = (rng() * 2 - 1) * halfW;
        const z = (rng() * 2 - 1) * halfD;

        if (x * x + z * z < 23 * 23) continue;

        const y = terrain.getHeightAt(x, z);
        if (y < terrain.waterLevel + 0.5) continue;

        const slopeDeg = terrain.getSlopeDegAt(x, z);
        if (slopeDeg >= 28) continue;

        const sw = terrain.getSurfaceWeights(x, z);
        if (sw.grass < 0.58 || sw.trail > 0.16 || sw.mud > 0.15 || sw.rock > 0.32) continue;

        const groveWave =
          Math.sin(x * 0.038 + 1.2) * Math.cos(z * 0.042 - 0.7) +
          0.5 * Math.sin((x + z) * 0.065);
        if (groveWave < -0.25 && rng() > 0.18) continue;

        const pick = rng();
        let vIdx = 0;
        if (pick < 0.2) vIdx = 0;
        else if (pick < 0.46) vIdx = 1;
        else if (pick < 0.74) vIdx = 2;
        else vIdx = 3;
        vIdx = Math.min(vIdx, this.treeVariants.length - 1);

        const tVar = this.treeVariants[vIdx];
        if (tVar.placements.length >= tVar.lod0Bark.instanceMatrix.count) continue;

        const scale = 0.82 + rng() * 0.42;
        const minSep = tVar.isBush ? 2.2 * scale : 4.5 * scale;
        if (!canOccupy(x, z, minSep)) continue;
        occupiedXZ.push({ x, z, minSep });

        const yaw = rng() * Math.PI * 2;
        const leanX = (rng() - 0.5) * 0.07;
        const leanZ = (rng() - 0.5) * 0.07;

        dummy.position.set(x, y, z);
        dummy.rotation.set(leanX, yaw, leanZ);
        dummy.scale.setScalar(scale);
        dummy.updateMatrix();

        let collider: RAPIER.Collider | undefined;
        if (!tVar.isBush) {
          const halfH = Math.min(2.2, tVar.heightMeters * scale * 0.32);
          const colRadius = Math.max(0.16, tVar.trunkRadius * scale);
          const colDesc = RAPIER.ColliderDesc.cylinder(halfH, colRadius)
            .setTranslation(x, y + halfH, z)
            .setFriction(0.6)
            .setRestitution(0.1);
          collider = this.world.createCollider(colDesc, this.staticBody);
        }

        const midY = y + tVar.heightMeters * scale * 0.5;
        tVar.placements.push({
          pos: new THREE.Vector3(x, midY, z),
          matrix: dummy.matrix.clone(),
          boundRadius: tVar.boundRadius * scale,
          collider,
        });
        placedTrees++;
      }

      for (const tv of this.treeVariants) {
        for (let i = tv.placements.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = tv.placements[i];
          tv.placements[i] = tv.placements[j];
          tv.placements[j] = tmp;
        }
      }
    }

    this.syncColliderStates();
    this.world.updateSceneQueries();
  }

  /**
   * Live quality tier update: adjusts tree density, LOD transition distance, max draw distance,
   * and tree/boulder shadow casting without recreating GPU buffers.
   */
  public applyQuality(opts: {
    treeDensity: number;
    treeLodDistance: number;
    treeMaxDist: number;
    treeCastShadow: boolean;
  }): void {
    this.config.treeDensity = THREE.MathUtils.clamp(opts.treeDensity, 0, 1);
    this.config.treeLodDistance = opts.treeLodDistance;
    this.maxTreeDist = opts.treeMaxDist;

    for (const tv of this.treeVariants) {
      const canCast = !tv.isBush && opts.treeCastShadow;
      tv.lod0Bark.castShadow = canCast;
      tv.lod0Leaf.castShadow = canCast;
    }
    for (const bv of this.boulderVariants) {
      bv.instanced.castShadow = opts.treeCastShadow;
    }
    this.syncColliderStates();
  }

  public syncColliderStates(): void {
    const density = THREE.MathUtils.clamp(this.config.treeDensity, 0, 1);
    for (const tv of this.treeVariants) {
      const activeCount = Math.floor(tv.placements.length * density);
      for (let i = 0; i < tv.placements.length; i++) {
        const col = tv.placements[i].collider;
        if (col) col.setEnabled(i < activeCount);
      }
    }

    const bEnabled = this.config.bouldersEnabled;
    for (const bv of this.boulderVariants) {
      for (let i = 0; i < bv.placements.length; i++) {
        bv.placements[i].collider?.setEnabled(bEnabled);
      }
    }
  }

  public update(dt: number, camera: THREE.Camera): void {
    this.leafShaderUniforms.uTime.value += dt;
    this.leafShaderUniforms.uWindStrength.value = this.config.windStrength;

    this._projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._projScreenMatrix);
    const camPos = camera.position;

    const lodDist = this.config.treeLodDistance;
    const lodDistSq = lodDist * lodDist;
    const maxTreeDistSq = this.maxTreeDist * this.maxTreeDist;
    const maxBushDistSq = Math.min(140, this.maxTreeDist * 0.6) ** 2;
    const density = THREE.MathUtils.clamp(this.config.treeDensity, 0, 1);

    for (let vi = 0; vi < this.treeVariants.length; vi++) {
      const tv = this.treeVariants[vi];
      const activeLimit = Math.floor(tv.placements.length * density);

      const l0BarkArr = tv.lod0Bark.instanceMatrix.array as Float32Array;
      const l0LeafArr = tv.lod0Leaf.instanceMatrix.array as Float32Array;
      const l1BarkArr = tv.lod1Bark.instanceMatrix.array as Float32Array;
      const l1LeafArr = tv.lod1Leaf.instanceMatrix.array as Float32Array;

      let c0 = 0;
      let c1 = 0;

      for (let i = 0; i < activeLimit; i++) {
        const p = tv.placements[i];
        const dx = p.pos.x - camPos.x;
        const dy = p.pos.y - camPos.y;
        const dz = p.pos.z - camPos.z;
        const distSq = dx * dx + dy * dy + dz * dz;

        if (tv.isBush && distSq > maxBushDistSq) continue;
        if (distSq > maxTreeDistSq) continue;

        if (distSq <= lodDistSq) {
          this._sphere.center.copy(p.pos);
          this._sphere.radius = p.boundRadius + (distSq < 1400 ? 7.5 : 1.0);
          if (!this._frustum.intersectsSphere(this._sphere)) continue;

          const te = p.matrix.elements;
          const off = c0 * 16;
          for (let k = 0; k < 16; k++) {
            l0BarkArr[off + k] = te[k];
            l0LeafArr[off + k] = te[k];
          }
          c0++;
        } else {
          this._sphere.center.copy(p.pos);
          this._sphere.radius = p.boundRadius;
          if (!this._frustum.intersectsSphere(this._sphere)) continue;

          const te = p.matrix.elements;
          const off = c1 * 16;
          for (let k = 0; k < 16; k++) {
            l1BarkArr[off + k] = te[k];
            l1LeafArr[off + k] = te[k];
          }
          c1++;
        }
      }

      tv.lod0Bark.count = c0;
      tv.lod0Leaf.count = c0;
      tv.lod1Bark.count = c1;
      tv.lod1Leaf.count = c1;

      if (c0 > 0) {
        tv.lod0Bark.instanceMatrix.clearUpdateRanges();
        tv.lod0Bark.instanceMatrix.addUpdateRange(0, c0 * 16);
        tv.lod0Bark.instanceMatrix.needsUpdate = true;

        tv.lod0Leaf.instanceMatrix.clearUpdateRanges();
        tv.lod0Leaf.instanceMatrix.addUpdateRange(0, c0 * 16);
        tv.lod0Leaf.instanceMatrix.needsUpdate = true;
      }

      if (c1 > 0) {
        tv.lod1Bark.instanceMatrix.clearUpdateRanges();
        tv.lod1Bark.instanceMatrix.addUpdateRange(0, c1 * 16);
        tv.lod1Bark.instanceMatrix.needsUpdate = true;

        tv.lod1Leaf.instanceMatrix.clearUpdateRanges();
        tv.lod1Leaf.instanceMatrix.addUpdateRange(0, c1 * 16);
        tv.lod1Leaf.instanceMatrix.needsUpdate = true;
      }
    }

    const maxBoulderDistSq = 240 * 240;
    for (let bi = 0; bi < this.boulderVariants.length; bi++) {
      const bv = this.boulderVariants[bi];
      if (!this.config.bouldersEnabled) {
        bv.instanced.count = 0;
        continue;
      }

      const arr = bv.instanced.instanceMatrix.array as Float32Array;
      let c = 0;
      for (let i = 0; i < bv.placements.length; i++) {
        const p = bv.placements[i];
        const dx = p.pos.x - camPos.x;
        const dy = p.pos.y - camPos.y;
        const dz = p.pos.z - camPos.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxBoulderDistSq) continue;

        this._sphere.center.copy(p.pos);
        this._sphere.radius = p.boundRadius + (distSq < 900 ? 3.5 : 0.5);
        if (!this._frustum.intersectsSphere(this._sphere)) continue;

        const te = p.matrix.elements;
        const off = c * 16;
        for (let k = 0; k < 16; k++) arr[off + k] = te[k];
        c++;
      }

      bv.instanced.count = c;
      if (c > 0) {
        bv.instanced.instanceMatrix.clearUpdateRanges();
        bv.instanced.instanceMatrix.addUpdateRange(0, c * 16);
        bv.instanced.instanceMatrix.needsUpdate = true;
      }
    }
  }
}

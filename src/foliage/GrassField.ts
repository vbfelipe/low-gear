import * as THREE from 'three';
import { Terrain } from '../terrain/Terrain';

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds a natural multi-blade grass patch geometry (14 slender, gracefully tapered blades
 * of varied heights, outward lean angles, slight arc curvature, and per-blade color variation,
 * with denser core tufts + stray outer shoots matching realistic meadow grass).
 */
function createRealisticGrassPatchGeometry(): THREE.BufferGeometry {
  const rng = seededRand(90210);
  const bladeCount = 14;

  const positions: number[] = [];
  const normals: number[] = [];
  const bladeHeights: number[] = []; // 0 at soil root .. 1 at pointed tip
  const bladePhases: number[] = []; // subtle per-blade wind phase offset
  const bladeColors: number[] = []; // subtle per-blade hue/value variation
  const indices: number[] = [];

  for (let b = 0; b < bladeCount; b++) {
    // Mix of tight central shoots (60%) and natural stray outer blades (40%) so clusters weave seamlessly
    const isOuterShoot = b >= 8;
    const radialAngle = (b / bladeCount) * Math.PI * 2 + (rng() - 0.5) * 0.55;
    const radialDist = isOuterShoot
      ? 0.28 + rng() * 0.36
      : 0.03 + Math.pow(rng(), 0.7) * 0.26;

    const rootX = Math.cos(radialAngle) * radialDist;
    const rootZ = Math.sin(radialAngle) * radialDist;

    // Slender realistic grass blade proportions: ~2.0–3.2 cm wide at base, 20–50 cm tall
    const baseHalfW = 0.010 + rng() * 0.006;
    const midHalfW = baseHalfW * (0.72 + rng() * 0.14);
    const bladeH = isOuterShoot
      ? 0.18 + rng() * 0.24
      : 0.24 + rng() * 0.28;

    // Natural outward lean + gentle droop arc toward the tip
    const yaw = radialAngle + (rng() - 0.5) * 1.1;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    // Outward lean direction perpendicular to blade flat width
    const leanDirX = -sinY;
    const leanDirZ = cosY;

    const leanAmt = (isOuterShoot ? 0.10 : 0.05) + rng() * 0.13;
    const midLean = leanAmt * 0.38;
    const tipLean = leanAmt;
    const phase = rng() * Math.PI * 2;

    // Subtle organic variation per blade: lush meadow green, fresh spring tip, occasional olive shoot
    const hueMix = rng();
    let br: number, bg: number, bb: number;
    if (hueMix < 0.22) {
      // Deeper emerald/shaded blade
      br = 0.68;
      bg = 0.84;
      bb = 0.62;
    } else if (hueMix < 0.78) {
      // Natural mid-meadow green
      br = 0.86 + rng() * 0.12;
      bg = 0.98 + rng() * 0.10;
      bb = 0.74 + rng() * 0.10;
    } else {
      // Slightly sun-warmed yellow-green shoot
      br = 1.02 + rng() * 0.08;
      bg = 1.04 + rng() * 0.08;
      bb = 0.72 + rng() * 0.08;
    }

    const baseV = positions.length / 3;

    // 5 vertices per slender 2-segment tapered blade (3 triangles):
    // 0: base-left, 1: base-right, 2: mid-left, 3: mid-right, 4: fine pointed tip
    const pts: Array<[number, number, number, number]> = [
      [-baseHalfW, 0.0, 0.0, 0.0],
      [baseHalfW, 0.0, 0.0, 0.0],
      [-midHalfW, bladeH * 0.54, midLean, 0.54],
      [midHalfW, bladeH * 0.54, midLean, 0.54],
      [0.0, bladeH, tipLean, 1.0],
    ];

    const nVec = new THREE.Vector3(leanDirX * 0.28, 0.94, leanDirZ * 0.28).normalize();

    for (const [lx, ly, lz, hFrac] of pts) {
      const wx = rootX + lx * cosY + lz * leanDirX;
      const wz = rootZ + lx * sinY + lz * leanDirZ;
      positions.push(wx, ly, wz);
      normals.push(nVec.x, nVec.y, nVec.z);
      bladeHeights.push(hFrac);
      bladePhases.push(phase);
      bladeColors.push(br, bg, bb);
    }

    indices.push(
      baseV + 0, baseV + 1, baseV + 2,
      baseV + 1, baseV + 3, baseV + 2,
      baseV + 2, baseV + 3, baseV + 4
    );
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('aBladeHeight', new THREE.Float32BufferAttribute(bladeHeights, 1));
  geom.setAttribute('aBladePhase', new THREE.Float32BufferAttribute(bladePhases, 1));
  geom.setAttribute('aBladeColor', new THREE.Float32BufferAttribute(bladeColors, 3));
  geom.setIndex(indices);
  geom.computeBoundingSphere();
  return geom;
}

function hashGrid2(ix: number, iz: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ 0x5bd1e995;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Car-following 3D wind-swaying grass field.
 * Uses a world-snapped toroidal grid of multi-blade slender grass patches (60x60 = 3,600 patches
 * = 50,400 individual slender tapered grass blades in a single InstancedMesh draw call!)
 * with per-blade world-space wind ripples, per-blade radial flattening under the Trailfox 4x4,
 * and smooth outer distance fade.
 */
export class GrassField {
  public readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  public density = 0.85;
  public windStrength = 1.0;

  // 60x60 = 3,600 14-blade patches = 50,400 slender individual blades covering up to ~35.4m radius
  private readonly gridN = 60;
  private readonly cellStep = 1.18;
  private readonly maxRadius: number;
  public activeRadius: number;

  private centerIx = Number.NaN;
  private centerIz = Number.NaN;

  private readonly uniforms = {
    uTime: { value: 0 },
    uWindStrength: { value: 1.0 },
    uGrassDensity: { value: 0.85 },
    uFocusPos: { value: new THREE.Vector3() },
    uRadius: { value: 35.4 },
  };

  private readonly _dummy = new THREE.Object3D();
  private readonly _zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly _color = new THREE.Color();
  private readonly _upVec = new THREE.Vector3(0, 1, 0);
  private readonly _slopeNormal = new THREE.Vector3();
  private readonly _qSlope = new THREE.Quaternion();
  private readonly _qYaw = new THREE.Quaternion();

  constructor() {
    this.maxRadius = this.gridN * this.cellStep * 0.5;
    this.activeRadius = this.maxRadius;
    this.uniforms.uRadius.value = this.activeRadius;

    const count = this.gridN * this.gridN;
    const geom = createRealisticGrassPatchGeometry();

    const densityHashes = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      densityHashes[i] = ((i * 2654435761) >>> 0) / 4294967296;
    }
    geom.setAttribute('aInstanceHash', new THREE.InstancedBufferAttribute(densityHashes, 1));

    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.78,
      metalness: 0.0,
      envMapIntensity: 0.55,
      side: THREE.DoubleSide,
    });

    mat.customProgramCacheKey = () => 'lowgear-3d-grass-field-v2';

    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute float aBladeHeight;
          attribute float aBladePhase;
          attribute vec3 aBladeColor;
          attribute float aInstanceHash;
          uniform float uTime;
          uniform float uWindStrength;
          uniform float uGrassDensity;
          uniform vec3 uFocusPos;
          uniform float uRadius;
          varying float vBladeHeight;
          varying vec3 vBladeColor;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vBladeHeight = aBladeHeight;
          vBladeColor = aBladeColor;

          #ifdef USE_INSTANCING
            vec3 instPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
          #else
            vec3 instPos = vec3(0.0);
          #endif
          float patchDistToCar = length(instPos.xz - uFocusPos.xz);

          // Smooth outer distance fade + zero-cost GPU density cull
          float edgeFade = 1.0 - smoothstep(uRadius * 0.68, uRadius * 0.98, patchDistToCar);
          float densityKeep = step(aInstanceHash, uGrassDensity);
          float keepMask = edgeFade * densityKeep;
          // Fade blade height cleanly down into the soil at the outer boundary
          transformed.y *= keepMask;
          transformed.xz *= mix(0.0, 1.0, step(0.001, keepMask));`
        )
        .replace(
          '#include <project_vertex>',
          `vec4 mvPosition = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            mvPosition = instanceMatrix * mvPosition;
          #endif

          if (keepMask > 0.001) {
            // Per-blade distance to the Trailfox 4x4 so individual shoots bend right under the tires!
            vec2 toBlade = mvPosition.xz - uFocusPos.xz;
            float bladeDist = length(toBlade);
            float crush = 1.0 - smoothstep(0.95, 2.25, bladeDist);
            if (crush > 0.001) {
              vec2 pushDir = normalize(toBlade + vec2(1e-4));
              mvPosition.y = mix(mvPosition.y, instPos.y + 0.05, crush * aBladeHeight);
              mvPosition.xz += pushDir * (crush * aBladeHeight * 0.36 * keepMask);
            }

            // Cohesive world-space traveling wind waves + subtle individual blade flutter
            float bendMask = aBladeHeight * aBladeHeight * keepMask;
            float wave1 = sin(mvPosition.x * 0.22 + mvPosition.z * 0.16 + uTime * 2.35);
            float wave2 = cos(mvPosition.x * 0.48 - mvPosition.z * 0.38 + uTime * 3.55 + aBladePhase * 0.35) * 0.38;
            float gust = (0.28 + wave1 + wave2) * 0.14 * uWindStrength * bendMask;

            mvPosition.x += gust;
            mvPosition.z += gust * 0.55;
            mvPosition.y -= abs(gust) * 0.22;
          }

          mvPosition = modelViewMatrix * mvPosition;
          gl_Position = projectionMatrix * mvPosition;`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying float vBladeHeight;
          varying vec3 vBladeColor;`
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          // Natural root ambient occlusion transitioning to fresh sunlit green blade tips
          vec3 rootTint = vec3(0.46, 0.54, 0.34);
          vec3 tipTint = vec3(1.14, 1.24, 0.78);
          diffuseColor.rgb *= vBladeColor * mix(rootTint, tipTint, smoothstep(0.0, 0.92, vBladeHeight));`
        );
    };

    this.mesh = new THREE.InstancedMesh(geom, mat, count);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'CarFollowingGrassField';

    for (let i = 0; i < count; i++) {
      this.mesh.setMatrixAt(i, this._zeroMat);
      this.mesh.setColorAt(i, new THREE.Color(0x4b742a));
    }
  }

  private writeCell(ix: number, iz: number, terrain: Terrain): number {
    const n = this.gridN;
    const sx = ((ix % n) + n) % n;
    const sz = ((iz % n) + n) % n;
    const slot = sz * n + sx;

    const h1 = hashGrid2(ix, iz);
    const h2 = hashGrid2(ix + 1013, iz - 719);
    const h3 = hashGrid2(ix - 337, iz + 1999);

    const wx = (ix + (h1 - 0.5) * 0.9) * this.cellStep;
    const wz = (iz + (h2 - 0.5) * 0.9) * this.cellStep;

    const halfW = terrain.data.worldWidth * 0.5 - 1;
    const halfD = terrain.data.worldDepth * 0.5 - 1;
    if (Math.abs(wx) > halfW || Math.abs(wz) > halfD) {
      this.mesh.setMatrixAt(slot, this._zeroMat);
      return slot;
    }

    const wy = terrain.getHeightAt(wx, wz);
    if (wy < terrain.waterLevel + 0.2) {
      this.mesh.setMatrixAt(slot, this._zeroMat);
      return slot;
    }

    const sw = terrain.getSurfaceWeights(wx, wz);
    if (sw.grass < 0.44 || sw.trail > 0.32 || sw.mud > 0.25) {
      this.mesh.setMatrixAt(slot, this._zeroMat);
      return slot;
    }

    const grassStrength = THREE.MathUtils.smoothstep(sw.grass, 0.44, 0.82);
    const scaleXZ = (0.85 + h3 * 0.45) * (0.72 + 0.28 * grassStrength);
    const scaleY = (0.72 + h1 * 0.62) * grassStrength;

    // Align multi-blade patch smoothly to terrain slope (65% slope-hug, 35% upright growth)
    const eps = 0.55;
    const dhdx = (terrain.getHeightAt(wx + eps, wz) - terrain.getHeightAt(wx - eps, wz)) / (2 * eps);
    const dhdz = (terrain.getHeightAt(wx, wz + eps) - terrain.getHeightAt(wx, wz - eps)) / (2 * eps);
    this._slopeNormal.set(-dhdx * 0.65, 1, -dhdz * 0.65).normalize();
    this._qSlope.setFromUnitVectors(this._upVec, this._slopeNormal);
    this._qYaw.setFromAxisAngle(this._upVec, h3 * Math.PI * 2);

    this._dummy.position.set(wx, wy - 0.04, wz);
    this._dummy.quaternion.copy(this._qSlope).multiply(this._qYaw);
    this._dummy.scale.set(scaleXZ, scaleY, scaleXZ);
    this._dummy.updateMatrix();
    this.mesh.setMatrixAt(slot, this._dummy.matrix);

    // Rich natural meadow green matching leafy_grass + reference vibrant blades
    const shade = 0.84 + h2 * 0.30;
    this._color.setRGB(0.24 * shade, 0.42 * shade, 0.14 * shade);
    this.mesh.setColorAt(slot, this._color);
    return slot;
  }

  /**
   * Scales active grass fade radius and density for mobile/desktop quality presets.
   */
  public applyQuality(density: number, radiusMeters: number): void {
    this.density = THREE.MathUtils.clamp(density, 0, 1);
    this.activeRadius = THREE.MathUtils.clamp(radiusMeters, 10, this.maxRadius);
    this.uniforms.uGrassDensity.value = this.density;
    this.uniforms.uRadius.value = this.activeRadius;
    this.mesh.visible = this.density > 0.01;
  }

  public forceRefresh(focusPos: THREE.Vector3, terrain: Terrain): void {
    this.centerIx = Math.round(focusPos.x / this.cellStep);
    this.centerIz = Math.round(focusPos.z / this.cellStep);
    const half = this.gridN >> 1;

    for (let dz = -half; dz < half; dz++) {
      for (let dx = -half; dx < half; dx++) {
        this.writeCell(this.centerIx + dx, this.centerIz + dz, terrain);
      }
    }
    this.mesh.instanceMatrix.clearUpdateRanges();
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) {
      this.mesh.instanceColor.clearUpdateRanges();
      this.mesh.instanceColor.needsUpdate = true;
    }
  }

  public update(dt: number, focusPos: THREE.Vector3, terrain: Terrain): void {
    this.uniforms.uTime.value += dt;
    this.uniforms.uWindStrength.value = this.windStrength;
    this.uniforms.uGrassDensity.value = this.density;
    this.uniforms.uFocusPos.value.copy(focusPos);

    if (this.density <= 0.01) {
      this.mesh.visible = false;
      return;
    }
    this.mesh.visible = true;

    const newIx = Math.round(focusPos.x / this.cellStep);
    const newIz = Math.round(focusPos.z / this.cellStep);

    if (Number.isNaN(this.centerIx)) {
      this.forceRefresh(focusPos, terrain);
      return;
    }

    const shiftX = newIx - this.centerIx;
    const shiftZ = newIz - this.centerIz;
    if (shiftX === 0 && shiftZ === 0) {
      return;
    }

    if (Math.abs(shiftX) > 12 || Math.abs(shiftZ) > 12) {
      this.forceRefresh(focusPos, terrain);
      return;
    }

    const half = this.gridN >> 1;
    let minSlot = Infinity;
    let maxSlot = -1;

    const dirX = Math.sign(shiftX);
    while (this.centerIx !== newIx) {
      this.centerIx += dirX;
      const edgeIx = dirX > 0 ? this.centerIx + half - 1 : this.centerIx - half;
      for (let dz = -half; dz < half; dz++) {
        const s = this.writeCell(edgeIx, this.centerIz + dz, terrain);
        if (s < minSlot) minSlot = s;
        if (s > maxSlot) maxSlot = s;
      }
    }

    const dirZ = Math.sign(shiftZ);
    while (this.centerIz !== newIz) {
      this.centerIz += dirZ;
      const edgeIz = dirZ > 0 ? this.centerIz + half - 1 : this.centerIz - half;
      for (let dx = -half; dx < half; dx++) {
        const s = this.writeCell(this.centerIx + dx, edgeIz, terrain);
        if (s < minSlot) minSlot = s;
        if (s > maxSlot) maxSlot = s;
      }
    }

    if (maxSlot >= minSlot) {
      const span = maxSlot - minSlot + 1;
      this.mesh.instanceMatrix.clearUpdateRanges();
      this.mesh.instanceMatrix.addUpdateRange(minSlot * 16, span * 16);
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) {
        this.mesh.instanceColor.clearUpdateRanges();
        this.mesh.instanceColor.addUpdateRange(minSlot * 3, span * 3);
        this.mesh.instanceColor.needsUpdate = true;
      }
    }
  }
}

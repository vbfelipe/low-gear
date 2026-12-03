import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import {
  DEFAULT_WATER_LEVEL,
  generateSplatmapFromHeights,
  HeightmapData,
  MAP_BOUNDARY_MARGIN,
  SurfaceWeights,
} from './heightmap';
import { assetUrl } from '../config/QualityManager';

export type TerrainRenderMode = 'textured' | 'graybox';

export interface TerrainVisualConfig {
  renderMode: TerrainRenderMode;
  showGrid: boolean;
  showContours: boolean;
  wireframe: boolean;
  waterLevel: number;
}

export interface TerrainTextures {
  mudColor: THREE.Texture;
  mudNormal: THREE.Texture;
  grassMedColor: THREE.Texture;
  grassMedNormal: THREE.Texture;
  grassGroundColor: THREE.Texture;
  grassGroundNormal: THREE.Texture;
  rockyColor: THREE.Texture;
  rockyNormal: THREE.Texture;
}

/**
 * Loads all 8 PBR terrain textures (4 sRGB color maps + 4 linear OpenGL normal maps)
 * with anisotropic filtering and RepeatWrapping.
 */
export async function loadTerrainTextures(maxAnisotropy = 8): Promise<TerrainTextures> {
  const loader = new THREE.TextureLoader();

  const loadTex = (url: string, isColor: boolean): Promise<THREE.Texture> =>
    new Promise((resolve, reject) => {
      loader.load(
        url,
        (tex) => {
          tex.wrapS = THREE.RepeatWrapping;
          tex.wrapT = THREE.RepeatWrapping;
          tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.anisotropy = maxAnisotropy;
          resolve(tex);
        },
        undefined,
        (err) => reject(err)
      );
    });

  const [
    mudColor,
    mudNormal,
    grassMedColor,
    grassMedNormal,
    grassGroundColor,
    grassGroundNormal,
    rockyColor,
    rockyNormal,
  ] = await Promise.all([
    loadTex(assetUrl('assets/textures/mud_color.jpg'), true),
    loadTex(assetUrl('assets/textures/mud_normal.jpg'), false),
    loadTex(assetUrl('assets/textures/grassMedium_color.jpg'), true),
    loadTex(assetUrl('assets/textures/grassMedium_normal.jpg'), false),
    loadTex(assetUrl('assets/textures/grassGround_color.jpg'), true),
    loadTex(assetUrl('assets/textures/grassGround_normal.jpg'), false),
    loadTex(assetUrl('assets/textures/rocky_color.jpg'), true),
    loadTex(assetUrl('assets/textures/rocky_normal.jpg'), false),
  ]);

  return {
    mudColor,
    mudNormal,
    grassMedColor,
    grassMedNormal,
    grassGroundColor,
    grassGroundNormal,
    rockyColor,
    rockyNormal,
  };
}

function makeFallbackPixelTexture(r: number, g: number, b: number, isColor: boolean): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds and manages the 3D ground mesh (4-layer PBR splatmap shader + Graybox inspector mode),
 * fast CPU surface-weight queries, and its exact 1:1 Rapier physics collider.
 */
export class Terrain {
  public readonly group = new THREE.Group();
  public mesh!: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  public collider!: RAPIER.Collider;
  public data!: HeightmapData;
  public waterLevel = DEFAULT_WATER_LEVEL;

  private readonly world: RAPIER.World;
  private readonly groundBody: RAPIER.RigidBody;
  private boundaryColliders: RAPIER.Collider[] = [];
  private readonly material: THREE.MeshStandardMaterial;
  private splatTexture!: THREE.DataTexture;

  private readonly shaderUniforms: {
    uRenderMode: { value: number };
    uShowGrid: { value: number };
    uShowContours: { value: number };
    uWaterLevel: { value: number };
    uSimpleMode: { value: number };
    uWorldSize: { value: THREE.Vector2 };
    uSplatMap: { value: THREE.Texture };
    uMudColor: { value: THREE.Texture };
    uMudNormal: { value: THREE.Texture };
    uGrassMedColor: { value: THREE.Texture };
    uGrassMedNormal: { value: THREE.Texture };
    uGrassGroundColor: { value: THREE.Texture };
    uGrassGroundNormal: { value: THREE.Texture };
    uRockyColor: { value: THREE.Texture };
    uRockyNormal: { value: THREE.Texture };
  };

  constructor(world: RAPIER.World, initialData: HeightmapData, textures?: TerrainTextures) {
    this.world = world;
    this.groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());

    const fbColor = makeFallbackPixelTexture(128, 128, 120, true);
    const fbNorm = makeFallbackPixelTexture(128, 128, 255, false);

    this.splatTexture = this.buildSplatDataTexture(initialData);

    this.shaderUniforms = {
      uRenderMode: { value: textures ? 1.0 : 0.0 },
      uShowGrid: { value: 1.0 },
      uShowContours: { value: 1.0 },
      uWaterLevel: { value: this.waterLevel },
      uSimpleMode: { value: 0.0 },
      uWorldSize: { value: new THREE.Vector2(initialData.worldWidth, initialData.worldDepth) },
      uSplatMap: { value: this.splatTexture },
      uMudColor: { value: textures?.mudColor ?? fbColor },
      uMudNormal: { value: textures?.mudNormal ?? fbNorm },
      uGrassMedColor: { value: textures?.grassMedColor ?? fbColor },
      uGrassMedNormal: { value: textures?.grassMedNormal ?? fbNorm },
      uGrassGroundColor: { value: textures?.grassGroundColor ?? fbColor },
      uGrassGroundNormal: { value: textures?.grassGroundNormal ?? fbNorm },
      uRockyColor: { value: textures?.rockyColor ?? fbColor },
      uRockyNormal: { value: textures?.rockyNormal ?? fbNorm },
    };

    this.material = this.createTerrainMaterial();
    this.rebuild(initialData);
  }

  private buildSplatDataTexture(data: HeightmapData): THREE.DataTexture {
    const tex = new THREE.DataTexture(
      data.splatRgba,
      data.width,
      data.depth,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    );
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  }

  private createTerrainMaterial(): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1.0,
      metalness: 0.02,
      envMapIntensity: 0.72,
      dithering: true,
    });

    mat.customProgramCacheKey = () => 'lowgear-terrain-pbr-v3-mobile';

    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.shaderUniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNormal;
          varying vec3 vTerrainViewT;
          varying vec3 vTerrainViewB;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vTerrainWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          vec3 worldN = normalize(mat3(modelMatrix) * objectNormal);
          vTerrainWorldNormal = worldN;
          // Right-handed tangent basis matching uv = (worldX, -worldZ): T = +X, B = -Z, T x B = +Y
          vec3 refZ = abs(worldN.z) > 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
          vec3 worldT = normalize(cross(worldN, refZ));
          vec3 worldB = cross(worldN, worldT);
          vTerrainViewT = normalize(mat3(viewMatrix) * worldT);
          vTerrainViewB = normalize(mat3(viewMatrix) * worldB);`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uRenderMode;
          uniform float uShowGrid;
          uniform float uShowContours;
          uniform float uWaterLevel;
          uniform float uSimpleMode;
          uniform vec2 uWorldSize;

          uniform sampler2D uSplatMap;
          uniform sampler2D uMudColor;
          uniform sampler2D uMudNormal;
          uniform sampler2D uGrassMedColor;
          uniform sampler2D uGrassMedNormal;
          uniform sampler2D uGrassGroundColor;
          uniform sampler2D uGrassGroundNormal;
          uniform sampler2D uRockyColor;
          uniform sampler2D uRockyNormal;

          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNormal;
          varying vec3 vTerrainViewT;
          varying vec3 vTerrainViewB;

          // Mobile mediump-safe hash (avoids sin()*43758.5453 half-float overflow on Adreno/Mali GPUs)
          float terrainHash(vec2 p) {
            vec3 p3 = fract(vec3(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return fract((p3.x + p3.y) * p3.z);
          }

          float terrainNoise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
              mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x),
              u.y
            );
          }

          float gridLine(vec2 coord, float spacing, float thickness) {
            vec2 scaled = coord / spacing;
            vec2 grid = abs(fract(scaled - 0.5) - 0.5) / max(fwidth(scaled), vec2(1e-4));
            float line = min(grid.x, grid.y);
            return 1.0 - min(line / thickness, 1.0);
          }

          float contourLine(float h, float spacing, float thickness) {
            float scaled = h / spacing;
            float dist = abs(fract(scaled - 0.5) - 0.5) / max(fwidth(scaled), 1e-4);
            return 1.0 - min(dist / thickness, 1.0);
          }`
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          vec3 nrm = normalize(vTerrainWorldNormal);
          float slope = clamp(1.0 - nrm.y, 0.0, 1.0);
          float camDist = length(vTerrainWorldPos - cameraPosition);
          float aboveWater = vTerrainWorldPos.y - uWaterLevel;
          float shorelineWetness = 1.0 - smoothstep(-0.04, 0.36, aboveWater);

          float computedRoughness = 0.88;
          vec3 blendedNormalTS = vec3(0.0, 0.0, 1.0);

          if (uRenderMode > 0.5) {
            // --- 4-Layer Splatmap PBR Mode ---
            vec2 splatUv = clamp((vTerrainWorldPos.xz + uWorldSize * 0.5) / uWorldSize, 0.0, 1.0);
            vec4 splat = texture2D(uSplatMap, splatUv);

            // Height/contrast-sharpened splat weights so pebbles & grass tufts transition crisply
            float macroN = terrainNoise(vTerrainWorldPos.xz * 0.045);
            float detailN = terrainNoise(vTerrainWorldPos.xz * 0.22);
            vec4 w = pow(max(splat, vec4(1e-4)), vec4(1.35));
            w /= (w.r + w.g + w.b + w.a);

            // Dual-scale rotated UVs (u = +X, v = -Z for right-handed OpenGL normal maps)
            vec2 basePlaneUv = vec2(vTerrainWorldPos.x, -vTerrainWorldPos.z);
            vec2 uvNear = basePlaneUv * 0.30;
            vec2 uvRockNear = basePlaneUv * 0.20;
            mat2 rotMat = mat2(0.80, -0.60, 0.60, 0.80);
            vec2 uvFar = rotMat * (basePlaneUv * 0.068) + vec2(3.7, 7.1);

            // Precompute screen-space UV derivatives unconditionally so we can skip zero-weight
            // biome textures via textureGrad (~70% fewer 2K texture reads per pixel -> huge FPS boost!)
            vec2 dxNear = dFdx(uvNear), dyNear = dFdy(uvNear);
            vec2 dxRock = dFdx(uvRockNear), dyRock = dFdy(uvRockNear);
            vec2 dxFar = dFdx(uvFar), dyFar = dFdy(uvFar);

            float farMix = uSimpleMode > 0.5 ? 0.0 : clamp(smoothstep(12.0, 62.0, camDist) * 0.54 + macroN * 0.26, 0.0, 0.70);
            float macroTint = mix(0.85, 1.14, macroN);

            vec3 pbrAlbedo = vec3(0.0);
            vec3 accumNormalTS = vec3(0.0);

            if (w.r > 0.003) {
              vec3 cMud = textureGrad(uMudColor, uvNear * 1.15, dxNear * 1.15, dyNear * 1.15).rgb;
              if (farMix > 0.01) {
                cMud = mix(cMud, textureGrad(uMudColor, uvFar, dxFar, dyFar).rgb, farMix * 0.65);
              }
              // Rich dark chocolate-earth mud tint so mud pits stand out unmistakably from grass/dirt
              cMud *= vec3(0.76, 0.70, 0.64) * mix(0.90, 1.08, detailN);
              pbrAlbedo += cMud * w.r;

              vec3 nMud = textureGrad(uMudNormal, uvNear * 1.15, dxNear * 1.15, dyNear * 1.15).xyz * 2.0 - 1.0;
              nMud.xy *= 1.45;
              accumNormalTS += nMud * w.r;
            }

            if (w.g > 0.003) {
              vec3 cGrassMed = textureGrad(uGrassMedColor, uvNear, dxNear, dyNear).rgb;
              if (farMix > 0.01) {
                cGrassMed = mix(cGrassMed, textureGrad(uGrassMedColor, uvFar, dxFar, dyFar).rgb, farMix);
              }
              cGrassMed *= vec3(0.74, 0.98, 0.64) * macroTint;
              pbrAlbedo += cGrassMed * w.g;

              vec3 nGrassMed = textureGrad(uGrassMedNormal, uvNear, dxNear, dyNear).xyz * 2.0 - 1.0;
              accumNormalTS += nGrassMed * w.g;
            }

            if (w.b > 0.003) {
              vec3 cTrail = textureGrad(uGrassGroundColor, uvNear * 1.05, dxNear * 1.05, dyNear * 1.05).rgb;
              if (farMix > 0.01) {
                cTrail = mix(cTrail, textureGrad(uGrassGroundColor, uvFar, dxFar, dyFar).rgb, farMix);
              }
              cTrail *= vec3(1.06, 0.97, 0.88) * mix(0.92, 1.08, detailN);
              pbrAlbedo += cTrail * w.b;

              vec3 nTrail = textureGrad(uGrassGroundNormal, uvNear * 1.05, dxNear * 1.05, dyNear * 1.05).xyz * 2.0 - 1.0;
              accumNormalTS += nTrail * w.b;
            }

            if (w.a > 0.003) {
              vec3 cRock = textureGrad(uRockyColor, uvRockNear, dxRock, dyRock).rgb;
              if (farMix > 0.01) {
                cRock = mix(cRock, textureGrad(uRockyColor, uvFar * 0.85, dxFar * 0.85, dyFar * 0.85).rgb, farMix);
              }
              cRock *= mix(0.90, 1.10, macroN);
              pbrAlbedo += cRock * w.a;

              vec3 nRock = textureGrad(uRockyNormal, uvRockNear, dxRock, dyRock).xyz * 2.0 - 1.0;
              nRock.xy *= 1.35;
              accumNormalTS += nRock * w.a;
            }

            blendedNormalTS = normalize(length(accumNormalTS) > 1e-4 ? accumNormalTS : vec3(0.0, 0.0, 1.0));
            float normStrength = mix(1.05, 0.45, smoothstep(35.0, 140.0, camDist));
            normStrength *= mix(1.0, 0.65, shorelineWetness);
            blendedNormalTS.xy *= normStrength;
            blendedNormalTS = normalize(blendedNormalTS);

            // Per-layer procedural roughness (wet mud ~0.26, rocky ~0.78, trail ~0.86, grassMedium ~0.92)
            float mudRough = mix(0.38, 0.24, smoothstep(0.35, 0.85, w.r));
            computedRoughness =
              w.r * mudRough +
              w.g * 0.92 +
              w.b * 0.86 +
              w.a * 0.78;

            // Wet mud shoreline (~0.28m above waterLevel) darkens soil without creating a white mirror halo
            float wetRim = 1.0 - smoothstep(-0.02, 0.28, aboveWater);
            pbrAlbedo *= mix(1.0, 0.46, wetRim);
            computedRoughness = mix(computedRoughness, 0.30, wetRim * 0.75);

            if (aboveWater < 0.0) {
              float subDepth = clamp(-aboveWater / 0.30, 0.0, 1.0);
              pbrAlbedo = mix(pbrAlbedo, vec3(0.055, 0.048, 0.038), subDepth * 0.60);
            }

            diffuseColor.rgb *= pbrAlbedo;
          } else {
            // --- Classic Graybox Grid & Topographic Mode ---
            vec3 flatCol = vec3(0.46, 0.45, 0.43);
            vec3 midSlopeCol = vec3(0.37, 0.36, 0.35);
            vec3 steepCol = vec3(0.24, 0.25, 0.28);

            float elevTint = smoothstep(-2.0, 14.0, vTerrainWorldPos.y);
            flatCol = mix(flatCol, vec3(0.53, 0.50, 0.46), elevTint * 0.45);

            float spawnDist = length(vTerrainWorldPos.xz);
            float spawnRing = (1.0 - smoothstep(13.6, 14.2, spawnDist)) * smoothstep(13.0, 13.6, spawnDist);

            vec3 baseCol = mix(flatCol, midSlopeCol, smoothstep(0.03, 0.22, slope));
            baseCol = mix(baseCol, steepCol, smoothstep(0.22, 0.52, slope));

            if (uShowGrid > 0.5) {
              float g1 = gridLine(vTerrainWorldPos.xz, 1.0, 1.05);
              float g10 = gridLine(vTerrainWorldPos.xz, 10.0, 1.55);
              float g50 = gridLine(vTerrainWorldPos.xz, 50.0, 2.0);
              float fade1m = 1.0 - smoothstep(35.0, 110.0, camDist);
              float fade10m = 1.0 - smoothstep(140.0, 300.0, camDist);

              baseCol = mix(baseCol, baseCol * 0.84, g1 * 0.45 * fade1m);
              baseCol = mix(baseCol, vec3(0.22, 0.23, 0.25), g10 * 0.55 * fade10m);
              baseCol = mix(baseCol, vec3(0.82, 0.46, 0.26), g50 * 0.42 * fade10m);
            }

            if (uShowContours > 0.5) {
              float c1 = contourLine(vTerrainWorldPos.y, 1.0, 1.15);
              float c5 = contourLine(vTerrainWorldPos.y, 5.0, 1.65);
              float contourMask = smoothstep(0.015, 0.08, slope);
              baseCol = mix(baseCol, baseCol * 1.16, c1 * 0.28 * contourMask);
              baseCol = mix(baseCol, vec3(0.86, 0.78, 0.65), c5 * 0.35 * contourMask);
            }

            baseCol = mix(baseCol, vec3(0.88, 0.44, 0.22), spawnRing * 0.55);
            baseCol *= mix(1.0, 0.62, shorelineWetness);
            computedRoughness = mix(0.90, 0.20, shorelineWetness);
            diffuseColor.rgb *= baseCol;
          }`
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
          roughnessFactor = computedRoughness;`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
          if (uRenderMode > 0.5) {
            vec3 T = normalize(vTerrainViewT - normal * dot(vTerrainViewT, normal));
            vec3 B = normalize(vTerrainViewB - normal * dot(vTerrainViewB, normal));
            normal = normalize(T * blendedNormalTS.x + B * blendedNormalTS.y + normal * blendedNormalTS.z);
          }`
        );
    };

    return mat;
  }

  /**
   * Rebuilds both the Three.js terrain BufferGeometry, its RGBA splat texture,
   * and the Rapier static trimesh collider from the exact same vertex & triangle arrays.
   */
  public rebuild(data: HeightmapData): void {
    this.data = data;
    const { width, depth, worldWidth, worldDepth, heights } = data;

    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    if (this.collider) {
      this.world.removeCollider(this.collider, true);
    }
    for (const wall of this.boundaryColliders) {
      this.world.removeCollider(wall, false);
    }
    this.boundaryColliders = [];
    if (this.splatTexture) {
      this.splatTexture.dispose();
    }

    this.splatTexture = this.buildSplatDataTexture(data);
    this.shaderUniforms.uSplatMap.value = this.splatTexture;
    this.shaderUniforms.uWorldSize.value.set(worldWidth, worldDepth);

    const vertCount = width * depth;
    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);

    const halfW = worldWidth * 0.5;
    const halfD = worldDepth * 0.5;

    for (let iz = 0; iz < depth; iz++) {
      const v = iz / (depth - 1);
      const z = v * worldDepth - halfD;
      for (let ix = 0; ix < width; ix++) {
        const u = ix / (width - 1);
        const x = u * worldWidth - halfW;
        const idx = iz * width + ix;
        const y = heights[idx];

        positions[idx * 3] = x;
        positions[idx * 3 + 1] = y;
        positions[idx * 3 + 2] = z;

        uvs[idx * 2] = u;
        uvs[idx * 2 + 1] = v;
      }
    }

    const quadCount = (width - 1) * (depth - 1);
    const indices = new Uint32Array(quadCount * 6);
    let ptr = 0;

    for (let iz = 0; iz < depth - 1; iz++) {
      for (let ix = 0; ix < width - 1; ix++) {
        const a = iz * width + ix;
        const b = (iz + 1) * width + ix;
        const c = iz * width + (ix + 1);
        const d = (iz + 1) * width + (ix + 1);

        if ((ix + iz) & 1) {
          indices[ptr++] = a;
          indices[ptr++] = b;
          indices[ptr++] = d;

          indices[ptr++] = a;
          indices[ptr++] = d;
          indices[ptr++] = c;
        } else {
          indices[ptr++] = a;
          indices[ptr++] = b;
          indices[ptr++] = c;

          indices[ptr++] = c;
          indices[ptr++] = b;
          indices[ptr++] = d;
        }
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.receiveShadow = true;
    // Skip casting 295k terrain triangles into the shadow map every frame (major GPU speedup!)
    this.mesh.castShadow = false;
    this.mesh.name = 'OffroadTerrain';
    this.group.add(this.mesh);

    const colliderDesc = RAPIER.ColliderDesc.trimesh(
      positions,
      indices,
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES
    )
      .setFriction(0.9)
      .setRestitution(0.05);

    this.collider = this.world.createCollider(colliderDesc, this.groundBody);

    // 4 tall invisible perimeter boundary walls snugly inside all 4 map edges
    // so the vehicle can NEVER drive off the terrain into the abyss!
    const wallInset = Math.min(MAP_BOUNDARY_MARGIN, halfW * 0.15, halfD * 0.15);
    const limitX = Math.max(20, halfW - wallInset);
    const limitZ = Math.max(20, halfD - wallInset);
    const wallHalfThick = 10;
    const wallHalfHeight = 65;
    const wallCenterY = 25;

    const wallSpecs: Array<[number, number, number, number]> = [
      // [hx, hz, cx, cz]
      [wallHalfThick, limitZ + wallHalfThick * 2, limitX + wallHalfThick, 0], // +X West edge
      [wallHalfThick, limitZ + wallHalfThick * 2, -(limitX + wallHalfThick), 0], // -X East edge
      [limitX + wallHalfThick * 2, wallHalfThick, 0, limitZ + wallHalfThick], // +Z North edge
      [limitX + wallHalfThick * 2, wallHalfThick, 0, -(limitZ + wallHalfThick)], // -Z South edge
    ];

    for (const [hx, hz, cx, cz] of wallSpecs) {
      const desc = RAPIER.ColliderDesc.cuboid(hx, wallHalfHeight, hz)
        .setTranslation(cx, wallCenterY, cz)
        .setFriction(0.06)
        .setRestitution(0.14);
      this.boundaryColliders.push(this.world.createCollider(desc, this.groundBody));
    }

    this.world.updateSceneQueries();
  }

  /**
   * Re-generates the splatmap shoreline mud band if the user moves `waterLevel` substantially,
   * and updates the live shader shoreline uniform immediately.
   */
  public setWaterLevel(level: number, regenerateSplat = false): void {
    this.waterLevel = level;
    this.shaderUniforms.uWaterLevel.value = level;

    if (regenerateSplat && this.data) {
      this.data.splatRgba = generateSplatmapFromHeights({
        heights: this.data.heights,
        width: this.data.width,
        depth: this.data.depth,
        worldWidth: this.data.worldWidth,
        worldDepth: this.data.worldDepth,
        waterLevel: level,
      });
      this.splatTexture.dispose();
      this.splatTexture = this.buildSplatDataTexture(this.data);
      this.shaderUniforms.uSplatMap.value = this.splatTexture;
    }
  }

  /**
   * Mobile Low-tier optimization: skips secondary far-scale texture reads per fragment (~40% fewer texture fetches).
   */
  public setSimpleMode(simple: boolean): void {
    this.shaderUniforms.uSimpleMode.value = simple ? 1.0 : 0.0;
  }

  public setVisualConfig(cfg: Partial<TerrainVisualConfig>): void {
    if (cfg.renderMode !== undefined) {
      this.shaderUniforms.uRenderMode.value = cfg.renderMode === 'textured' ? 1.0 : 0.0;
    }
    if (cfg.showGrid !== undefined) {
      this.shaderUniforms.uShowGrid.value = cfg.showGrid ? 1.0 : 0.0;
    }
    if (cfg.showContours !== undefined) {
      this.shaderUniforms.uShowContours.value = cfg.showContours ? 1.0 : 0.0;
    }
    if (cfg.wireframe !== undefined) {
      this.material.wireframe = cfg.wireframe;
    }
    if (cfg.waterLevel !== undefined) {
      this.setWaterLevel(cfg.waterLevel);
    }
  }

  /**
   * Fast bilinear lookup of `{ mud, grass, trail, rock }` weights in [0..1] at world `(x, z)`.
   * Suitable for 120 Hz wheel physics, particle emitters, and future foliage scatter!
   */
  public getSurfaceWeights(x: number, z: number): SurfaceWeights {
    const { width, depth, worldWidth, worldDepth, splatRgba } = this.data;
    const fx = ((x + worldWidth * 0.5) / worldWidth) * (width - 1);
    const fz = ((z + worldDepth * 0.5) / worldDepth) * (depth - 1);

    const ix = Math.max(0, Math.min(width - 2, Math.floor(fx)));
    const iz = Math.max(0, Math.min(depth - 2, Math.floor(fz)));
    const u = Math.max(0, Math.min(1, fx - ix));
    const v = Math.max(0, Math.min(1, fz - iz));

    const i00 = (iz * width + ix) * 4;
    const i10 = (iz * width + (ix + 1)) * 4;
    const i01 = ((iz + 1) * width + ix) * 4;
    const i11 = ((iz + 1) * width + (ix + 1)) * 4;

    const w00 = (1 - u) * (1 - v);
    const w10 = u * (1 - v);
    const w01 = (1 - u) * v;
    const w11 = u * v;

    const inv255 = 1 / 255;
    const mud =
      (splatRgba[i00] * w00 +
        splatRgba[i10] * w10 +
        splatRgba[i01] * w01 +
        splatRgba[i11] * w11) *
      inv255;
    const grass =
      (splatRgba[i00 + 1] * w00 +
        splatRgba[i10 + 1] * w10 +
        splatRgba[i01 + 1] * w01 +
        splatRgba[i11 + 1] * w11) *
      inv255;
    const trail =
      (splatRgba[i00 + 2] * w00 +
        splatRgba[i10 + 2] * w10 +
        splatRgba[i01 + 2] * w01 +
        splatRgba[i11 + 2] * w11) *
      inv255;
    const rock =
      (splatRgba[i00 + 3] * w00 +
        splatRgba[i10 + 3] * w10 +
        splatRgba[i01 + 3] * w01 +
        splatRgba[i11 + 3] * w11) *
      inv255;

    return { mud, grass, trail, rock };
  }

  /**
   * Computes local terrain slope angle in degrees (0° = flat, 90° = vertical) at world `(x, z)`.
   */
  public getSlopeDegAt(x: number, z: number): number {
    const eps = 0.75;
    const dhdx = (this.getHeightAt(x + eps, z) - this.getHeightAt(x - eps, z)) / (2 * eps);
    const dhdz = (this.getHeightAt(x, z + eps) - this.getHeightAt(x, z - eps)) / (2 * eps);
    const ny = 1 / Math.sqrt(dhdx * dhdx + dhdz * dhdz + 1);
    return THREE.MathUtils.radToDeg(Math.acos(Math.min(1, Math.max(0, ny))));
  }

  /**
   * Exact barycentric height lookup matching the mesh triangles at world `(x, z)`.
   */
  public getHeightAt(x: number, z: number): number {
    const { width, depth, worldWidth, worldDepth, heights } = this.data;
    const fx = ((x + worldWidth * 0.5) / worldWidth) * (width - 1);
    const fz = ((z + worldDepth * 0.5) / worldDepth) * (depth - 1);

    const ix = Math.max(0, Math.min(width - 2, Math.floor(fx)));
    const iz = Math.max(0, Math.min(depth - 2, Math.floor(fz)));
    const u = Math.max(0, Math.min(1, fx - ix));
    const v = Math.max(0, Math.min(1, fz - iz));

    const ha = heights[iz * width + ix];
    const hb = heights[(iz + 1) * width + ix];
    const hc = heights[iz * width + (ix + 1)];
    const hd = heights[(iz + 1) * width + (ix + 1)];

    if ((ix + iz) & 1) {
      if (v >= u) {
        return ha + v * (hb - ha) + u * (hd - hb);
      }
      return ha + u * (hc - ha) + v * (hd - hc);
    } else {
      if (u + v <= 1) {
        return ha + u * (hc - ha) + v * (hb - ha);
      }
      return hd + (1 - u) * (hb - hd) + (1 - v) * (hc - hd);
    }
  }
}

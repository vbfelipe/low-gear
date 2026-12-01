import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { HeightmapData } from './heightmap';

export interface TerrainVisualConfig {
  showGrid: boolean;
  showContours: boolean;
  wireframe: boolean;
}

/**
 * Builds and manages the 3D graybox ground mesh AND its exact 1:1 Rapier physics collider.
 */
export class Terrain {
  public readonly group = new THREE.Group();
  public mesh!: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  public collider!: RAPIER.Collider;
  public data!: HeightmapData;

  private readonly world: RAPIER.World;
  private readonly groundBody: RAPIER.RigidBody;
  private material: THREE.MeshStandardMaterial;
  private shaderUniforms = {
    uShowGrid: { value: 1.0 },
    uShowContours: { value: 1.0 },
  };

  constructor(world: RAPIER.World, initialData: HeightmapData) {
    this.world = world;
    this.groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.material = this.createGrayboxMaterial();
    this.rebuild(initialData);
  }

  private createGrayboxMaterial(): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0.04,
      dithering: true,
    });

    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uShowGrid = this.shaderUniforms.uShowGrid;
      shader.uniforms.uShowContours = this.shaderUniforms.uShowContours;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNormal;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vTerrainWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uShowGrid;
          uniform float uShowContours;
          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNormal;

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

          // Architectural off-road graybox palette: warm concrete/sand flat, cool slate steep faces
          vec3 flatCol = vec3(0.46, 0.45, 0.43);
          vec3 midSlopeCol = vec3(0.37, 0.36, 0.35);
          vec3 steepCol = vec3(0.24, 0.25, 0.28);

          // Subtle elevation warmth on high dunes/ridges
          float elevTint = smoothstep(-2.0, 14.0, vTerrainWorldPos.y);
          flatCol = mix(flatCol, vec3(0.53, 0.50, 0.46), elevTint * 0.45);

          // Subtle compacted pad marker around spawn (r < 14m)
          float spawnDist = length(vTerrainWorldPos.xz);
          float spawnRing = (1.0 - smoothstep(13.6, 14.2, spawnDist)) * smoothstep(13.0, 13.6, spawnDist);

          vec3 baseCol = mix(flatCol, midSlopeCol, smoothstep(0.03, 0.22, slope));
          baseCol = mix(baseCol, steepCol, smoothstep(0.22, 0.52, slope));

          if (uShowGrid > 0.5) {
            float g1 = gridLine(vTerrainWorldPos.xz, 1.0, 1.05);
            float g10 = gridLine(vTerrainWorldPos.xz, 10.0, 1.55);
            float g50 = gridLine(vTerrainWorldPos.xz, 50.0, 2.0);
            // Fade fine 1m grid gracefully with distance to prevent shimmer
            float camDist = length(vTerrainWorldPos - cameraPosition);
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

          // Subtle orange accent ring around the spawn pad
          baseCol = mix(baseCol, vec3(0.88, 0.44, 0.22), spawnRing * 0.55);

          diffuseColor.rgb *= baseCol;`
        );
    };

    return mat;
  }

  /**
   * Rebuilds both the Three.js terrain BufferGeometry and the Rapier static trimesh collider
   * from the exact same vertex & triangle arrays so physics and visuals match 1:1.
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

        // Alternate quad diagonal to avoid directional bias on diagonal slopes;
        // both windings produce outward +Y surface normals.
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
    this.mesh.castShadow = true;
    this.mesh.name = 'GrayboxTerrain';
    this.group.add(this.mesh);

    // Build matching Rapier trimesh collider with internal-edge smoothing
    const colliderDesc = RAPIER.ColliderDesc.trimesh(
      positions,
      indices,
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES
    )
      .setFriction(0.9)
      .setRestitution(0.05);

    this.collider = this.world.createCollider(colliderDesc, this.groundBody);
    this.world.updateSceneQueries();
  }

  public setVisualConfig(cfg: Partial<TerrainVisualConfig>): void {
    if (cfg.showGrid !== undefined) {
      this.shaderUniforms.uShowGrid.value = cfg.showGrid ? 1.0 : 0.0;
    }
    if (cfg.showContours !== undefined) {
      this.shaderUniforms.uShowContours.value = cfg.showContours ? 1.0 : 0.0;
    }
    if (cfg.wireframe !== undefined) {
      this.material.wireframe = cfg.wireframe;
    }
  }

  /**
   * Exact bilinear/barycentric height lookup matching the mesh grid at world (x, z).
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
      // Split along a -> d (u === v)
      if (v >= u) {
        return ha + v * (hb - ha) + u * (hd - hb);
      }
      return ha + u * (hc - ha) + v * (hd - hc);
    } else {
      // Split along b -> c (u + v === 1)
      if (u + v <= 1) {
        return ha + u * (hc - ha) + v * (hb - ha);
      }
      return hd + (1 - u) * (hb - hd) + (1 - v) * (hc - hd);
    }
  }
}

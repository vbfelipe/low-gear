import * as THREE from 'three';
import { ROLLING_HILLS_PUDDLES } from './heightmap';

/**
 * Builds a single merged BufferGeometry of compact circular discs placed ONLY over
 * the actual puddle hollows (cutting water rasterization area by >98.5% vs a full-map quad!).
 */
function createLocalizedPuddlesGeometry(): THREE.BufferGeometry {
  const segments = 24;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const site of ROLLING_HILLS_PUDDLES) {
    const r = site.poolRadius * 1.45;
    const centerIndex = positions.length / 3;
    positions.push(site.x, 0, site.z);
    normals.push(0, 1, 0);
    uvs.push(0.5, 0.5);

    for (let i = 0; i <= segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      positions.push(site.x + cosT * r, 0, site.z + sinT * r);
      normals.push(0, 1, 0);
      uvs.push(0.5 + cosT * 0.5, 0.5 + sinT * 0.5);
    }

    for (let i = 0; i < segments; i++) {
      // +Y upward winding in right-handed space: center -> next(z+) -> curr
      indices.push(centerIndex, centerIndex + 1 + i + 1, centerIndex + 1 + i);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Localized shallow rain/mud puddle water meshes with animated capillary ripples & sky reflection.
 */
export class WaterPlane {
  public readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly uniforms = {
    uTime: { value: 0 },
  };

  constructor(_worldWidth: number, _worldDepth: number, initialLevel: number) {
    const geometry = createLocalizedPuddlesGeometry();

    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x28221a),
      roughness: 0.1,
      metalness: 0.06,
      envMapIntensity: 1.15,
      transparent: true,
      opacity: 0.76,
      depthWrite: false,
    });

    material.customProgramCacheKey = () => 'lowgear-localized-puddles-v4-mobile';

    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.uniforms.uTime;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWaterWorldPos;
          varying vec3 vWaterViewX;
          varying vec3 vWaterViewZ;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vWaterWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          vWaterViewX = normalize(mat3(viewMatrix) * vec3(1.0, 0.0, 0.0));
          vWaterViewZ = normalize(mat3(viewMatrix) * vec3(0.0, 0.0, 1.0));`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uTime;
          varying vec3 vWaterWorldPos;
          varying vec3 vWaterViewX;
          varying vec3 vWaterViewZ;

          // Mobile mediump-safe hash (avoids sin()*43758.5453 half-float overflow on Adreno/Mali GPUs)
          float puddleHash(vec2 p) {
            vec3 p3 = fract(vec3(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return fract((p3.x + p3.y) * p3.z);
          }

          float puddleNoise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(puddleHash(i), puddleHash(i + vec2(1.0, 0.0)), u.x),
              mix(puddleHash(i + vec2(0.0, 1.0)), puddleHash(i + vec2(1.0, 1.0)), u.x),
              u.y
            );
          }

          float rippleWave(vec2 p, float t) {
            vec2 q = p * 1.45 + vec2(t * 0.28, -t * 0.21);
            float n1 = puddleNoise(q);
            vec2 r = mat2(0.8, -0.6, 0.6, 0.8) * (p * 2.8) + vec2(-t * 0.36, t * 0.31) + n1 * 1.4;
            float n2 = puddleNoise(r);
            return n1 * 0.6 + n2 * 0.4;
          }`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
          float eps = 0.09;
          vec2 wp = vWaterWorldPos.xz;
          float hC = rippleWave(wp, uTime);
          float hX = rippleWave(wp + vec2(eps, 0.0), uTime);
          float hZ = rippleWave(wp + vec2(0.0, eps), uTime);

          float distFade = 1.0 - smoothstep(18.0, 85.0, length(vWaterWorldPos - cameraPosition));
          float strength = 0.012 * distFade;
          float dHx = (hX - hC) / eps * strength;
          float dHz = (hZ - hC) / eps * strength;

          normal = normalize(normal - vWaterViewX * dHx - vWaterViewZ * dHz);`
        )
        .replace(
          '#include <opaque_fragment>',
          `#include <opaque_fragment>
          vec3 viewDir = normalize(vViewPosition);
          float fresnel = pow(1.0 - clamp(dot(normal, viewDir), 0.0, 1.0), 3.4);
          gl_FragColor.a = mix(0.58, 0.88, fresnel);`
        );
    };

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.position.y = initialLevel;
    this.mesh.receiveShadow = true;
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    this.mesh.renderOrder = 1;
    this.mesh.name = 'LocalizedWaterPuddles';
  }

  public setLevel(y: number): void {
    this.mesh.position.y = y;
  }

  public update(dt: number): void {
    this.uniforms.uTime.value += dt;
  }
}

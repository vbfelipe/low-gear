import * as THREE from 'three';
import { ROLLING_HILLS_STREAMS } from './heightmap';

/**
 * Builds a single merged BufferGeometry of lightweight water ribbons following every
 * winding shallow creek & braided mud stream in Rolling Hills.
 * Each ribbon extends cleanly past the warped terrain banks so the organically sculpted
 * mud terrain naturally defines meandering shorelines, narrows, and sandbars (zero circles!)
 * while keeping water rasterization tiny and mobile-friendly (1 draw call!).
 */
function createShallowStreamsGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const stream of ROLLING_HILLS_STREAMS) {
    const pts = stream.points;
    if (pts.length < 2) continue;

    // Ribbon extends generously beyond domain-warped creek bends; terrain clips it naturally at waterLevel!
    const ribbonHalfW = stream.waterHalfWidth * 1.85 + 17.5;

    // Sample smooth Catmull-Rom curve along creek waypoints so ribbons never kink at bends
    const curvePts = pts.map(([x, z]) => new THREE.Vector3(x, 0, z));
    const curve = new THREE.CatmullRomCurve3(curvePts, false, 'centripetal');
    const totalLen = curve.getLength();
    const steps = Math.max(10, Math.ceil(totalLen / 9));

    const startVertex = positions.length / 3;
    let distAcc = 0;
    let prevPt: THREE.Vector3 | null = null;

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const p = curve.getPoint(t);
      const tan = curve.getTangent(t).normalize();

      if (prevPt) {
        distAcc += p.distanceTo(prevPt);
      }
      prevPt = p;

      // Perpendicular vector in XZ plane (+Y up -> right = (-tan.z, 0, tan.x))
      const perpX = -tan.z;
      const perpZ = tan.x;

      // Extend slightly past the head & tail endpoints so end pools never clip flat
      const endExt = i === 0 ? -ribbonHalfW * 0.65 : i === steps ? ribbonHalfW * 0.65 : 0;
      const cx = p.x + tan.x * endExt;
      const cz = p.z + tan.z * endExt;

      positions.push(
        cx - perpX * ribbonHalfW,
        0,
        cz - perpZ * ribbonHalfW,
        cx + perpX * ribbonHalfW,
        0,
        cz + perpZ * ribbonHalfW
      );
      normals.push(0, 1, 0, 0, 1, 0);
      uvs.push(0, distAcc * 0.1, 1, distAcc * 0.1);
    }

    for (let i = 0; i < steps; i++) {
      const a = startVertex + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      // +Y upward winding in right-handed space: (b-a) x (c-a) = +Y
      indices.push(a, b, c, b, d, c);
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
 * Shallow countryside creeks & braided mud streams with animated flowing ripples & sky reflection.
 */
export class WaterPlane {
  public readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly uniforms = {
    uTime: { value: 0 },
  };

  constructor(_worldWidth: number, _worldDepth: number, initialLevel: number) {
    const geometry = createShallowStreamsGeometry();

    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x26231b),
      roughness: 0.11,
      metalness: 0.06,
      envMapIntensity: 1.15,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });

    material.customProgramCacheKey = () => 'lowgear-shallow-creeks-v5-mobile';

    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.uniforms.uTime;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWaterWorldPos;
          varying vec3 vWaterViewX;
          varying vec3 vWaterViewZ;
          varying vec2 vStreamUv;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vWaterWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          vWaterViewX = normalize(mat3(viewMatrix) * vec3(1.0, 0.0, 0.0));
          vWaterViewZ = normalize(mat3(viewMatrix) * vec3(0.0, 0.0, 1.0));
          vStreamUv = uv;`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uTime;
          varying vec3 vWaterWorldPos;
          varying vec3 vWaterViewX;
          varying vec3 vWaterViewZ;
          varying vec2 vStreamUv;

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
            // Subtle downstream creek drift + cross-current capillary shimmer
            vec2 q = p * 1.25 + vec2(t * 0.34, -t * 0.42);
            float n1 = puddleNoise(q);
            vec2 r = mat2(0.8, -0.6, 0.6, 0.8) * (p * 2.4) + vec2(-t * 0.48, t * 0.36) + n1 * 1.3;
            float n2 = puddleNoise(r);
            return n1 * 0.58 + n2 * 0.42;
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

          float distFade = 1.0 - smoothstep(22.0, 110.0, length(vWaterWorldPos - cameraPosition));
          float strength = 0.013 * distFade;
          float dHx = (hX - hC) / eps * strength;
          float dHz = (hZ - hC) / eps * strength;

          normal = normalize(normal - vWaterViewX * dHx - vWaterViewZ * dHz);`
        )
        .replace(
          '#include <opaque_fragment>',
          `#include <opaque_fragment>
          vec3 viewDir = normalize(vViewPosition);
          float fresnel = pow(1.0 - clamp(dot(normal, viewDir), 0.0, 1.0), 3.2);
          gl_FragColor.a = mix(0.56, 0.88, fresnel);`
        );
    };

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.position.y = initialLevel;
    this.mesh.receiveShadow = true;
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    this.mesh.renderOrder = 1;
    this.mesh.name = 'ShallowCountrysideStreams';
  }

  public setLevel(y: number): void {
    this.mesh.position.y = y;
  }

  public update(dt: number): void {
    this.uniforms.uTime.value += dt;
  }
}

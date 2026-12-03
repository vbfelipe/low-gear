import * as THREE from 'three';
import { WheelTelemetry } from '../vehicle/OffroadVehicle';

type ParticleKind = 'dust' | 'mud' | 'water';

interface SurfaceParticle {
  active: boolean;
  kind: ParticleKind;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  gravity: number;
  drag: number;
  startScale: number;
  endScale: number;
}

const COLOR_DUST = new THREE.Color(0xc7b497);
const COLOR_MUD = new THREE.Color(0x3a281c);
const COLOR_WATER = new THREE.Color(0xdbeff8);
const COLOR_TMP = new THREE.Color();

/**
 * Compact, surface-aware per-wheel particle emitter:
 * - Dry trail / rock: subtle low-lying tan dust wisps on fast runs & drifts
 * - Wet mud: tight dark mud clods flung off spinning tire treads on ballistic arcs
 * - Water puddles: crisp pale water spray fans kicked out laterally & rearward
 */
export class TireDustSystem {
  public readonly mesh: THREE.InstancedMesh;
  public enabled = true;

  private readonly particles: SurfaceParticle[] = [];
  private readonly maxCount = 220;
  private activeBudget = 220;
  private cursor = 0;
  private emitAcc = [0, 0, 0, 0];
  private prevGrounded = [true, true, true, true];

  private readonly _dummy = new THREE.Object3D();
  private readonly _zeroScale = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly _carForward = new THREE.Vector3();
  private readonly _carLeft = new THREE.Vector3();

  constructor() {
    const geom = new THREE.DodecahedronGeometry(1.0, 0);
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.85,
      metalness: 0.0,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
    });

    this.mesh = new THREE.InstancedMesh(geom, mat, this.maxCount);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'SurfaceTireParticles';

    for (let i = 0; i < this.maxCount; i++) {
      this.particles.push({
        active: false,
        kind: 'dust',
        age: 0,
        life: 0.5,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        gravity: -9.8,
        drag: 2.0,
        startScale: 0.06,
        endScale: 0.18,
      });
      this.mesh.setMatrixAt(i, this._zeroScale);
      this.mesh.setColorAt(i, COLOR_DUST);
    }
    if (this.mesh.instanceColor) {
      this.mesh.instanceColor.needsUpdate = true;
    }
  }

  /**
   * Caps active particle count for mobile Low/Medium presets without recreating GPU buffers.
   */
  public setMaxActiveParticles(count: number): void {
    const clamped = THREE.MathUtils.clamp(Math.floor(count), 16, this.maxCount);
    if (clamped < this.activeBudget) {
      for (let i = clamped; i < this.maxCount; i++) {
        this.particles[i].active = false;
        this.mesh.setMatrixAt(i, this._zeroScale);
      }
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    this.activeBudget = clamped;
    this.cursor = this.cursor % this.activeBudget;
    this.mesh.count = this.activeBudget;
  }

  private spawn(
    kind: ParticleKind,
    origin: THREE.Vector3,
    vel: THREE.Vector3,
    startScale: number,
    endScale: number,
    life: number,
    gravity: number,
    drag: number
  ): void {
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) % this.activeBudget;
    const p = this.particles[idx];

    p.active = true;
    p.kind = kind;
    p.age = 0;
    p.life = life;
    p.pos.copy(origin);
    p.vel.copy(vel);
    p.gravity = gravity;
    p.drag = drag;
    p.startScale = startScale;
    p.endScale = endScale;

    const jitter = 0.9 + Math.random() * 0.2;
    if (kind === 'water') {
      COLOR_TMP.copy(COLOR_WATER).multiplyScalar(jitter);
    } else if (kind === 'mud') {
      COLOR_TMP.copy(COLOR_MUD).multiplyScalar(jitter);
    } else {
      COLOR_TMP.copy(COLOR_DUST).multiplyScalar(jitter);
    }
    this.mesh.setColorAt(idx, COLOR_TMP);
  }

  public update(
    dt: number,
    wheels: WheelTelemetry[],
    chassisQuat: THREE.Quaternion,
    chassisVel: THREE.Vector3,
    waterLevel: number
  ): void {
    if (!this.enabled) {
      for (let i = 0; i < this.maxCount; i++) {
        if (this.particles[i].active) {
          this.particles[i].active = false;
          this.mesh.setMatrixAt(i, this._zeroScale);
        }
      }
      this.mesh.instanceMatrix.needsUpdate = true;
      return;
    }

    this._carForward.set(0, 0, 1).applyQuaternion(chassisQuat);
    this._carLeft.set(1, 0, 0).applyQuaternion(chassisQuat);

    const speed = Math.hypot(chassisVel.x, chassisVel.z);
    let spawnedAny = false;

    for (let i = 0; i < wheels.length; i++) {
      const w = wheels[i];
      const treadSpeed = Math.abs(w.angularVel) * 0.365;
      const sideSign = w.isLeft ? 1 : -1; // +1 pushes outward on left wheels, -1 outward on right

      // Splash or dust puff on firm jump landing
      if (w.grounded && !this.prevGrounded[i] && w.compressionRatio > 0.52) {
        const isWetLanding = w.waterDepth > 0.02;
        const isMudLanding = w.surfaceWeights.mud > 0.35;
        const count = isWetLanding ? 6 : 3;
        for (let k = 0; k < count; k++) {
          const outDir = this._carLeft
            .clone()
            .multiplyScalar(sideSign * (1.2 + Math.random() * 2.2))
            .add(new THREE.Vector3((Math.random() - 0.5) * 1.4, 1.4 + Math.random() * 1.8, (Math.random() - 0.5) * 1.4));
          if (isWetLanding) {
            const splashPos = w.contactPoint.clone();
            splashPos.y = waterLevel + 0.04;
            this.spawn('water', splashPos, outDir, 0.07, 0.24, 0.42, -9.5, 2.2);
          } else if (isMudLanding) {
            this.spawn('mud', w.contactPoint, outDir, 0.05, 0.12, 0.45, -12.0, 1.4);
          } else {
            this.spawn('dust', w.contactPoint, outDir.multiplyScalar(0.5), 0.1, 0.34, 0.5, 0.3, 3.2);
          }
          spawnedAny = true;
        }
      }
      this.prevGrounded[i] = w.grounded;

      if (!w.grounded) continue;

      // 1. Water Puddle Spray (highest priority when rolling through water!)
      if (w.waterDepth > 0.015 && (speed > 1.8 || treadSpeed > 2.5)) {
        const intensity = THREE.MathUtils.clamp(
          (Math.max(speed, treadSpeed) - 1.5) / 14,
          0.12,
          1.25
        );
        const depthFactor = THREE.MathUtils.clamp(w.waterDepth / 0.22, 0.35, 1.2);
        this.emitAcc[i] += intensity * depthFactor * 42 * dt;

        while (this.emitAcc[i] >= 1) {
          this.emitAcc[i] -= 1;
          const origin = w.contactPoint.clone();
          origin.y = waterLevel + 0.03;
          origin.addScaledVector(this._carLeft, sideSign * (0.08 + Math.random() * 0.12));

          const vel = new THREE.Vector3()
            .addScaledVector(this._carForward, -Math.min(5.0, speed * 0.32) + (Math.random() - 0.5) * 1.2)
            .addScaledVector(this._carLeft, sideSign * (1.4 + intensity * 2.8 + Math.random() * 1.2))
            .add(new THREE.Vector3(0, 1.5 + intensity * 2.4 + Math.random() * 1.1, 0));

          this.spawn(
            'water',
            origin,
            vel,
            0.05 + intensity * 0.04,
            0.16 + intensity * 0.12,
            0.34 + Math.random() * 0.2,
            -9.8,
            2.4
          );
          spawnedAny = true;
        }
        continue;
      }

      // 2. Wet Mud Clod Splatter (flung off spinning tires on mud)
      if (w.surfaceWeights.mud > 0.32 && (treadSpeed > 3.0 || w.lateralSlip > 0.15)) {
        const churn = THREE.MathUtils.clamp((treadSpeed - 2.5) / 14 + w.lateralSlip, 0.1, 1.2);
        this.emitAcc[i] += churn * w.surfaceWeights.mud * 30 * dt;

        while (this.emitAcc[i] >= 1) {
          this.emitAcc[i] -= 1;
          const spinSign = Math.sign(w.angularVel || 1);
          const origin = w.contactPoint
            .clone()
            .addScaledVector(this._carForward, -0.18 * spinSign)
            .add(new THREE.Vector3((Math.random() - 0.5) * 0.14, 0.08, (Math.random() - 0.5) * 0.14));

          const vel = new THREE.Vector3()
            .addScaledVector(this._carForward, -spinSign * (2.2 + churn * 3.4) + chassisVel.x * 0.15)
            .addScaledVector(this._carLeft, (Math.random() - 0.5) * 1.3)
            .add(new THREE.Vector3(0, 1.6 + churn * 2.1 + Math.random() * 0.9, 0));

          this.spawn(
            'mud',
            origin,
            vel,
            0.038 + Math.random() * 0.025,
            0.075 + Math.random() * 0.04,
            0.38 + Math.random() * 0.22,
            -12.8,
            1.1
          );
          spawnedAny = true;
        }
        continue;
      }

      // 3. Dry Trail / Rock Dust (light, compact wisps only when sliding or moving fast on dry dirt)
      const dryWeight = w.surfaceWeights.trail + w.surfaceWeights.rock * 0.65;
      if (dryWeight > 0.38 && (speed > 7.5 || w.lateralSlip > 0.2)) {
        const slipBoost = Math.min(1, w.lateralSlip * 1.7 + Math.max(0, w.slipRatio - 0.75) * 1.4);
        const speedBoost = THREE.MathUtils.clamp((speed - 7.5) / 22, 0, 0.48);
        const rate = (slipBoost * 18 + speedBoost * 9) * dryWeight;
        this.emitAcc[i] += rate * dt;

        while (this.emitAcc[i] >= 1) {
          this.emitAcc[i] -= 1;
          const origin = w.contactPoint
            .clone()
            .addScaledVector(this._carForward, -0.22)
            .add(new THREE.Vector3((Math.random() - 0.5) * 0.18, 0.07, (Math.random() - 0.5) * 0.18));

          const vel = new THREE.Vector3(
            chassisVel.x * 0.15 + (Math.random() - 0.5) * 0.9,
            0.35 + Math.random() * 0.55,
            chassisVel.z * 0.15 + (Math.random() - 0.5) * 0.9
          );

          this.spawn(
            'dust',
            origin,
            vel,
            0.07 + slipBoost * 0.04,
            0.26 + slipBoost * 0.14,
            0.42 + Math.random() * 0.22,
            0.35,
            3.4
          );
          spawnedAny = true;
        }
      }
    }

    // Advance active particles
    for (let i = 0; i < this.activeBudget; i++) {
      const p = this.particles[i];
      if (!p.active) continue;

      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        this.mesh.setMatrixAt(i, this._zeroScale);
        continue;
      }

      const t = p.age / p.life;
      p.vel.y += p.gravity * dt;
      p.vel.multiplyScalar(Math.max(0, 1 - p.drag * dt));
      p.pos.addScaledVector(p.vel, dt);

      const grow = THREE.MathUtils.lerp(p.startScale, p.endScale, Math.sqrt(t));
      const fade = 1 - Math.pow(t, 2.0);
      const scale = Math.max(0.001, grow * fade);

      this._dummy.position.copy(p.pos);
      this._dummy.rotation.set(t * 2.1, i * 0.7 + t * 1.5, 0);
      this._dummy.scale.setScalar(scale);
      this._dummy.updateMatrix();
      this.mesh.setMatrixAt(i, this._dummy.matrix);
    }

    this.mesh.instanceMatrix.needsUpdate = true;
    if (spawnedAny && this.mesh.instanceColor) {
      this.mesh.instanceColor.needsUpdate = true;
    }
  }
}

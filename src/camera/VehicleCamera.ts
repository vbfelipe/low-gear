import * as THREE from 'three';
import { OffroadVehicle } from '../vehicle/OffroadVehicle';
import { Terrain } from '../terrain/Terrain';

export type CameraMode = 'chase' | 'suspension' | 'orbit';

export class VehicleCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public mode: CameraMode = 'chase';

  private orbitYaw = 0; // manual offset yaw around car
  private orbitPitch = 0.24; // radians above horizon
  private distance = 6.8;
  private isPointerDown = false;
  private activePointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private manualOverrideTimer = 0;

  private currentHeadingYaw = 0;
  private readonly smoothedPos = new THREE.Vector3(0, 4, -8);
  private readonly smoothedLookAt = new THREE.Vector3(0, 1, 0);

  private readonly _carPos = new THREE.Vector3();
  private readonly _carQuat = new THREE.Quaternion();
  private readonly _carForward = new THREE.Vector3();
  private readonly _desiredPos = new THREE.Vector3();
  private readonly _desiredLook = new THREE.Vector3();

  constructor(aspect: number, domElement: HTMLElement) {
    this.camera = new THREE.PerspectiveCamera(56, aspect, 0.15, 1300);
    this.setAspect(aspect);

    domElement.addEventListener('pointerdown', (e) => {
      // Allow single-finger touch orbit on open canvas or left/right mouse drag
      if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;
      if (this.activePointerId !== null) return;
      this.isPointerDown = true;
      this.activePointerId = e.pointerId;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.manualOverrideTimer = 2.6;
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.isPointerDown || e.pointerId !== this.activePointerId) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;

      const sens = e.pointerType === 'touch' ? 0.0068 : 0.0055;
      this.orbitYaw -= dx * sens;
      this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + dy * (sens * 0.82), -0.05, 1.15);
      this.manualOverrideTimer = 2.6;
    });

    const releasePointer = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      this.isPointerDown = false;
      this.activePointerId = null;
    };

    window.addEventListener('pointerup', releasePointer);
    window.addEventListener('pointercancel', releasePointer);
    window.addEventListener('blur', () => {
      this.isPointerDown = false;
      this.activePointerId = null;
    });

    domElement.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.distance = THREE.MathUtils.clamp(this.distance + e.deltaY * 0.0045, 3.8, 16.5);
      },
      { passive: false }
    );
  }

  /**
   * Updates aspect ratio and gently widens vertical FOV on narrow/square windows
   * so the Trailfox 4x4 stays well-framed instead of cropping tightly at the sides.
   */
  public setAspect(aspect: number): void {
    const safeAspect = Math.max(0.45, aspect);
    this.camera.aspect = safeAspect;
    const baseFov = 56;
    if (safeAspect < 1.35) {
      const baseHalfRad = THREE.MathUtils.degToRad(baseFov * 0.5);
      const targetTanH = Math.tan(baseHalfRad) * 1.35;
      const vFov = THREE.MathUtils.radToDeg(2 * Math.atan(targetTanH / Math.max(0.75, safeAspect)));
      this.camera.fov = THREE.MathUtils.clamp(vFov, baseFov, 72);
    } else {
      this.camera.fov = baseFov;
    }
    this.camera.updateProjectionMatrix();
  }

  public cycleMode(): CameraMode {
    if (this.mode === 'chase') {
      this.mode = 'suspension';
    } else if (this.mode === 'suspension') {
      this.mode = 'orbit';
      this.orbitYaw = 0.65;
      this.orbitPitch = 0.28;
    } else {
      this.mode = 'chase';
      this.orbitYaw = 0;
      this.orbitPitch = 0.24;
    }
    return this.mode;
  }

  public getModeLabel(): string {
    if (this.mode === 'chase') return 'Chase';
    if (this.mode === 'suspension') return 'Suspension';
    return 'Free Orbit';
  }

  public snapBehind(vehicle: OffroadVehicle): void {
    this._carPos.copy(vehicle.model.rootGroup.position);
    this._carQuat.copy(vehicle.model.rootGroup.quaternion);
    this._carForward.set(0, 0, 1).applyQuaternion(this._carQuat);
    this.currentHeadingYaw = Math.atan2(this._carForward.x, this._carForward.z);
    this.orbitYaw = 0;
    this.orbitPitch = 0.24;

    const totalYaw = this.currentHeadingYaw + Math.PI;
    this.smoothedPos.set(
      this._carPos.x + Math.sin(totalYaw) * this.distance,
      this._carPos.y + 2.4,
      this._carPos.z + Math.cos(totalYaw) * this.distance
    );
    this.smoothedLookAt.copy(this._carPos).add(new THREE.Vector3(0, 0.85, 0));
    this.camera.position.copy(this.smoothedPos);
    this.camera.lookAt(this.smoothedLookAt);
  }

  public update(dt: number, vehicle: OffroadVehicle, terrain: Terrain): void {
    this._carPos.copy(vehicle.model.rootGroup.position);
    this._carQuat.copy(vehicle.model.rootGroup.quaternion);
    this._carForward.set(0, 0, 1).applyQuaternion(this._carQuat);

    if (this.mode === 'suspension') {
      // Close-up fender/wheel-well rig watching the front-left wheel smash through bumps!
      const localCam = new THREE.Vector3(1.42, 0.22, -0.58);
      const localLook = new THREE.Vector3(0.68, -0.16, 1.45);
      this._desiredPos.copy(localCam).applyQuaternion(this._carQuat).add(this._carPos);
      this._desiredLook.copy(localLook).applyQuaternion(this._carQuat).add(this._carPos);

      const minGround = terrain.getHeightAt(this._desiredPos.x, this._desiredPos.z) + 0.25;
      if (this._desiredPos.y < minGround) this._desiredPos.y = minGround;

      const t = 1 - Math.exp(-22 * dt);
      this.smoothedPos.lerp(this._desiredPos, t);
      this.smoothedLookAt.lerp(this._desiredLook, t);
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, 64, 8 * dt);
      this.camera.updateProjectionMatrix();
      this.camera.position.copy(this.smoothedPos);
      this.camera.lookAt(this.smoothedLookAt);
      return;
    }

    if (Math.abs(this.camera.fov - 56) > 0.1) {
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, 56, 8 * dt);
      this.camera.updateProjectionMatrix();
    }

    const lv = vehicle.chassisBody.linvel();
    const horizSpeed = Math.hypot(lv.x, lv.z);

    // Blend car nose heading with velocity vector when moving forward cleanly
    const noseYaw = Math.atan2(this._carForward.x, this._carForward.z);
    let targetYaw = noseYaw;
    if (horizSpeed > 2.2) {
      const velDotNose = (lv.x * this._carForward.x + lv.z * this._carForward.z) / horizSpeed;
      if (velDotNose > -0.25) {
        const velYaw = Math.atan2(lv.x, lv.z);
        // Shortest-angle blend
        let diff = velYaw - noseYaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        targetYaw = noseYaw + diff * 0.45;
      }
    }

    if (this.mode === 'chase') {
      // Smoothly wrap shortest angle for heading follow
      let yawDelta = targetYaw - this.currentHeadingYaw;
      while (yawDelta > Math.PI) yawDelta -= Math.PI * 2;
      while (yawDelta < -Math.PI) yawDelta += Math.PI * 2;
      this.currentHeadingYaw += yawDelta * (1 - Math.exp(-5.5 * dt));

      if (!this.isPointerDown) {
        if (this.manualOverrideTimer > 0) {
          this.manualOverrideTimer -= dt;
        } else if (horizSpeed > 1.0) {
          // Gently return manual look offset behind the car once driving
          let orbDiff = -this.orbitYaw;
          while (orbDiff > Math.PI) orbDiff -= Math.PI * 2;
          while (orbDiff < -Math.PI) orbDiff += Math.PI * 2;
          this.orbitYaw += orbDiff * (1 - Math.exp(-3.0 * dt));
          this.orbitPitch = THREE.MathUtils.lerp(this.orbitPitch, 0.24, 1 - Math.exp(-2.5 * dt));
        }
      }
    }

    const baseYaw = this.mode === 'chase' ? this.currentHeadingYaw : 0;
    const camAzimuth = baseYaw + Math.PI + this.orbitYaw;
    const dynDist = this.distance + THREE.MathUtils.clamp(horizSpeed * 0.045, 0, 1.3);
    const horizRadius = Math.cos(this.orbitPitch) * dynDist;
    const vertOffset = Math.sin(this.orbitPitch) * dynDist + 0.95;

    this._desiredPos.set(
      this._carPos.x + Math.sin(camAzimuth) * horizRadius,
      this._carPos.y + vertOffset,
      this._carPos.z + Math.cos(camAzimuth) * horizRadius
    );

    // Keep camera above terrain surface so bowls & hills never occlude the car
    const terrainY = terrain.getHeightAt(this._desiredPos.x, this._desiredPos.z);
    if (this._desiredPos.y < terrainY + 0.65) {
      this._desiredPos.y = terrainY + 0.65;
    }

    this._desiredLook
      .copy(this._carPos)
      .addScaledVector(this._carForward, 1.15)
      .add(new THREE.Vector3(0, 0.72, 0));

    const posAlpha = 1 - Math.exp(-11.5 * dt);
    const lookAlpha = 1 - Math.exp(-16.0 * dt);
    this.smoothedPos.lerp(this._desiredPos, posAlpha);
    this.smoothedLookAt.lerp(this._desiredLook, lookAlpha);

    this.camera.position.copy(this.smoothedPos);
    this.camera.lookAt(this.smoothedLookAt);
  }
}

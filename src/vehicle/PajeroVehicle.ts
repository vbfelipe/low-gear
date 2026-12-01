import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { LoadedPajeroModel, SplitWheelVisual } from './pajeroModel';

export interface VehicleTuningParams {
  // Mass & Balance
  mass: number;
  comOffsetY: number;
  comOffsetZ: number;
  tireForceArmY: number;

  // Suspension
  restLength: number;
  rideHeightOffset: number;
  springStiffness: number;
  bumpStopStiffness: number;
  dampingCompression: number;
  dampingRelaxation: number;
  antiRollFront: number;
  antiRollRear: number;

  // Steering
  maxSteerDeg: number;
  highSpeedSteerDeg: number;
  steerSpeed: number;
  steerReturnSpeed: number;
  counterSteerAssist: number;

  // Drivetrain & Tires
  engineForce: number;
  brakeForce: number;
  topSpeedKmh: number;
  lowGearTopSpeedKmh: number;
  lowGearTorqueMult: number;
  frontGrip: number;
  rearGrip: number;
  corneringStiffness: number;
  handbrakeSlipMult: number;
}

export const DEFAULT_PAJERO_TUNING: VehicleTuningParams = {
  mass: 1460,
  comOffsetY: -0.08,
  comOffsetZ: 0.05,
  tireForceArmY: 0.25,

  restLength: 0.48,
  rideHeightOffset: -0.045, // +4.5cm lifted 4x4 stance for clean arch travel
  springStiffness: 23500,
  bumpStopStiffness: 68000,
  dampingCompression: 2350,
  dampingRelaxation: 4150,
  antiRollFront: 5200,
  antiRollRear: 4400,

  maxSteerDeg: 34,
  highSpeedSteerDeg: 14,
  steerSpeed: 4.8,
  steerReturnSpeed: 6.8,
  counterSteerAssist: 0.32,

  engineForce: 14800,
  brakeForce: 16500,
  topSpeedKmh: 96,
  lowGearTopSpeedKmh: 30,
  lowGearTorqueMult: 1.85,
  frontGrip: 1.28,
  rearGrip: 1.22,
  corneringStiffness: 5.2,
  handbrakeSlipMult: 0.44,
};

export interface VehicleInputState {
  throttle: number; // 0..1 (W / Up)
  brakeReverse: number; // 0..1 (S / Down)
  steer: number; // -1 (Right) .. +1 (Left)
  handbrake: boolean;
}

export interface WheelTelemetry {
  id: SplitWheelVisual['id'];
  grounded: boolean;
  compression: number;
  compressionRatio: number; // 0 (full droop) .. 1 (bottomed out)
  normalLoad: number;
  slipRatio: number;
  lateralSlip: number;
  contactPoint: THREE.Vector3;
  contactNormal: THREE.Vector3;
  steerAngle: number;
  spinAngle: number;
}

interface InternalWheelState {
  visual: SplitWheelVisual;
  hardpointLocal: THREE.Vector3;
  currentLength: number;
  prevCompression: number;
  filteredSuspVel: number;
  steerAngle: number;
  spinAngle: number;
  angularVel: number;
  grounded: boolean;
  compressionRatio: number;
  normalLoad: number;
  lateralSlip: number;
  slipRatio: number;
  contactPoint: THREE.Vector3;
  contactNormal: THREE.Vector3;
  prevHubLocalY: number;
  currHubLocalY: number;
}

const ARC_SAMPLES = [-0.45, 0.0, 0.45] as const;

export class PajeroVehicle {
  public readonly model: LoadedPajeroModel;
  public readonly chassisBody: RAPIER.RigidBody;
  public readonly params: VehicleTuningParams;

  public lowGear = false;
  public gearLabel: 'D' | 'N' | 'R' = 'N';
  public steerInputSmoothed = 0;

  private readonly world: RAPIER.World;
  private readonly wheels: InternalWheelState[] = [];
  private reverseEngaged = false;

  // Interpolation poses between 120 Hz physics ticks and display refresh
  private readonly prevPos = new THREE.Vector3();
  private readonly currPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly currQuat = new THREE.Quaternion();

  // Scratch math objects to avoid per-substep GC churn
  private readonly _bodyPos = new THREE.Vector3();
  private readonly _bodyQuat = new THREE.Quaternion();
  private readonly _worldCom = new THREE.Vector3();
  private readonly _linVel = new THREE.Vector3();
  private readonly _angVel = new THREE.Vector3();
  private readonly _chassisUp = new THREE.Vector3();
  private readonly _chassisForward = new THREE.Vector3();
  private readonly _chassisLeft = new THREE.Vector3();
  private readonly _hardpointWorld = new THREE.Vector3();
  private readonly _wheelForward = new THREE.Vector3();
  private readonly _rayOrigin = new THREE.Vector3();
  private readonly _rayDir = new THREE.Vector3();
  private readonly _velAtPoint = new THREE.Vector3();
  private readonly _rVec = new THREE.Vector3();
  private readonly _tangentLong = new THREE.Vector3();
  private readonly _tangentLat = new THREE.Vector3();
  private readonly _impulse = new THREE.Vector3();
  private readonly _forcePoint = new THREE.Vector3();
  private readonly _rapierRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });

  constructor(
    world: RAPIER.World,
    model: LoadedPajeroModel,
    spawnPos: THREE.Vector3,
    tuning?: Partial<VehicleTuningParams>
  ) {
    this.world = world;
    this.model = model;
    this.params = { ...DEFAULT_PAJERO_TUNING, ...tuning };

    // Create dynamic chassis rigid body
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(spawnPos.x, spawnPos.y, spawnPos.z)
      .setLinearDamping(0.12)
      .setAngularDamping(0.45)
      .setCcdEnabled(true)
      .setCanSleep(false);

    this.chassisBody = world.createRigidBody(bodyDesc);

    // Compound rounded chassis colliders:
    // 1) Lower tub/frame hull (sits cleanly above normal tire contact, protects belly on big crests)
    const lowerHull = RAPIER.ColliderDesc.roundCuboid(0.78, 0.24, 1.86, 0.08)
      .setTranslation(0, 0.24, 0.03)
      .setFriction(0.35)
      .setRestitution(0.05)
      .setMass(0);
    // 2) Upper cabin/greenhouse (protects roof & pillars on rollovers)
    const upperCabin = RAPIER.ColliderDesc.roundCuboid(0.72, 0.34, 1.18, 0.08)
      .setTranslation(0, 0.84, -0.14)
      .setFriction(0.4)
      .setRestitution(0.05)
      .setMass(0);

    world.createCollider(lowerHull, this.chassisBody);
    world.createCollider(upperCabin, this.chassisBody);

    this.syncMassProperties();

    // Initialize 4 articulated wheel states
    const nominalSag = 0.165;
    for (const w of model.wheels) {
      const restHubY = w.modeledCenter.y + this.params.rideHeightOffset;
      const hardpointLocal = new THREE.Vector3(
        w.modeledCenter.x,
        restHubY + (this.params.restLength - nominalSag),
        w.modeledCenter.z
      );
      const initLen = this.params.restLength - nominalSag;

      this.wheels.push({
        visual: w,
        hardpointLocal,
        currentLength: initLen,
        prevCompression: nominalSag,
        filteredSuspVel: 0,
        steerAngle: 0,
        spinAngle: 0,
        angularVel: 0,
        grounded: false,
        compressionRatio: nominalSag / this.params.restLength,
        normalLoad: 0,
        lateralSlip: 0,
        slipRatio: 0,
        contactPoint: new THREE.Vector3(),
        contactNormal: new THREE.Vector3(0, 1, 0),
        prevHubLocalY: restHubY,
        currHubLocalY: restHubY,
      });
    }

    this.prevPos.copy(spawnPos);
    this.currPos.copy(spawnPos);
    this.model.rootGroup.position.copy(spawnPos);
  }

  /**
   * Updates RigidBody mass, CoM, and principal inertia tensor whenever tuning sliders change.
   */
  public syncMassProperties(): void {
    const m = this.params.mass;
    // Realistic SUV box inertia tensor (slightly higher pitch/yaw inertia for composed dirt slides)
    const ix = m * ((1.55 * 1.55 + 3.85 * 3.85) / 12) * 0.92; // pitch
    const iy = m * ((1.75 * 1.75 + 3.95 * 3.95) / 12) * 1.02; // yaw
    const iz = m * ((1.75 * 1.75 + 1.50 * 1.50) / 12) * 1.08; // roll

    this.chassisBody.setAdditionalMassProperties(
      m,
      { x: 0, y: this.params.comOffsetY, z: this.params.comOffsetZ },
      { x: ix, y: iy, z: iz },
      { x: 0, y: 0, z: 0, w: 1 },
      true
    );

    // Also keep hardpoint Y synced with restLength & rideHeightOffset
    const nominalSag = 0.165;
    for (const w of this.wheels) {
      const restHubY = w.visual.modeledCenter.y + this.params.rideHeightOffset;
      w.hardpointLocal.set(
        w.visual.modeledCenter.x,
        restHubY + (this.params.restLength - nominalSag),
        w.visual.modeledCenter.z
      );
    }
  }

  private getPointVelocity(worldPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    this._rVec.subVectors(worldPoint, this._worldCom);
    out.crossVectors(this._angVel, this._rVec).add(this._linVel);
    return out;
  }

  /**
   * Advances vehicle suspension, steering, and 4WD tire forces by one fixed physics step `dt`.
   */
  public stepPhysics(dt: number, input: VehicleInputState): void {
    const t = this.chassisBody.translation();
    const r = this.chassisBody.rotation();
    const lv = this.chassisBody.linvel();
    const av = this.chassisBody.angvel();
    const wc = this.chassisBody.worldCom();

    this.prevPos.copy(this.currPos);
    this.prevQuat.copy(this.currQuat);

    this._bodyPos.set(t.x, t.y, t.z);
    this._bodyQuat.set(r.x, r.y, r.z, r.w);
    this._linVel.set(lv.x, lv.y, lv.z);
    this._angVel.set(av.x, av.y, av.z);
    this._worldCom.set(wc.x, wc.y, wc.z);

    this._chassisUp.set(0, 1, 0).applyQuaternion(this._bodyQuat);
    this._chassisForward.set(0, 0, 1).applyQuaternion(this._bodyQuat);
    this._chassisLeft.set(1, 0, 0).applyQuaternion(this._bodyQuat);
    this._rayDir.copy(this._chassisUp).negate();

    const forwardSpeed = this._linVel.dot(this._chassisForward);
    const lateralSpeed = this._linVel.dot(this._chassisLeft);
    const speedAbs = Math.abs(forwardSpeed);
    const speedKmh = speedAbs * 3.6;

    // 1. Auto-reverse & gear logic
    if (input.throttle > 0.05 && forwardSpeed > -1.4) {
      this.reverseEngaged = false;
    } else if (input.brakeReverse > 0.05 && forwardSpeed < 1.4 && input.throttle < 0.05) {
      this.reverseEngaged = true;
    }

    let driveInput = 0; // -1..+1 signed drive torque request
    let brakeInput = 0; // 0..1 service brake request

    if (!this.reverseEngaged) {
      driveInput = input.throttle;
      brakeInput = input.brakeReverse;
    } else {
      driveInput = -input.brakeReverse * 0.78;
      brakeInput = input.throttle;
    }

    if (Math.abs(driveInput) < 0.02 && speedAbs < 0.4) {
      this.gearLabel = 'N';
    } else {
      this.gearLabel = this.reverseEngaged ? 'R' : 'D';
    }

    // 2. Speed-sensitive steering + gentle counter-steer assist on dirt slides
    const rate =
      Math.abs(input.steer) > Math.abs(this.steerInputSmoothed)
        ? this.params.steerSpeed
        : this.params.steerReturnSpeed;
    this.steerInputSmoothed +=
      (input.steer - this.steerInputSmoothed) * Math.min(1, rate * dt);

    const speedFactor = THREE.MathUtils.clamp(speedKmh / 90, 0, 1);
    const maxSteerRad = THREE.MathUtils.degToRad(
      THREE.MathUtils.lerp(this.params.maxSteerDeg, this.params.highSpeedSteerDeg, speedFactor)
    );

    let targetCenterSteer = this.steerInputSmoothed * maxSteerRad;

    // Subtle self-aligning counter-steer assist when sliding forward
    if (forwardSpeed > 3.5 && this.params.counterSteerAssist > 0) {
      const chassisSlipAngle = Math.atan2(lateralSpeed, forwardSpeed);
      const maxAssist = THREE.MathUtils.degToRad(14) * this.params.counterSteerAssist;
      const assist = THREE.MathUtils.clamp(-chassisSlipAngle * this.params.counterSteerAssist, -maxAssist, maxAssist);
      targetCenterSteer = THREE.MathUtils.clamp(
        targetCenterSteer + assist * (1 - Math.abs(input.steer) * 0.45),
        -THREE.MathUtils.degToRad(this.params.maxSteerDeg),
        THREE.MathUtils.degToRad(this.params.maxSteerDeg)
      );
    }

    // Ackermann steering geometry on front wheels (wheelbase ~2.46m, track ~1.48m)
    const wheelbase = 2.46;
    const halfTrack = 0.74;
    for (const w of this.wheels) {
      if (!w.visual.isFront) {
        w.steerAngle = 0;
        continue;
      }
      if (Math.abs(targetCenterSteer) < 1e-4) {
        w.steerAngle = 0;
      } else {
        const turnRadius = wheelbase / Math.tan(Math.abs(targetCenterSteer));
        const turningLeft = targetCenterSteer > 0;
        const isInner = (turningLeft && w.visual.isLeft) || (!turningLeft && !w.visual.isLeft);
        const effRadius = isInner ? Math.max(1.2, turnRadius - halfTrack) : turnRadius + halfTrack;
        w.steerAngle = Math.sign(targetCenterSteer) * Math.atan(wheelbase / effRadius);
      }
    }

    // 3. Suspension raycast pass (3-sample circular tire bottom arc per wheel)
    const restLen = this.params.restLength;
    const minLen = Math.max(0.14, restLen - 0.30); // max 30cm total stroke

    for (const w of this.wheels) {
      w.prevHubLocalY = w.currHubLocalY;

      this._hardpointWorld.copy(w.hardpointLocal).applyQuaternion(this._bodyQuat).add(this._bodyPos);

      // Steered wheel forward vector in world space
      this._wheelForward
        .set(Math.sin(w.steerAngle), 0, Math.cos(w.steerAngle))
        .applyQuaternion(this._bodyQuat);

      const R = w.visual.radius;
      const probeTopExtra = 0.18;
      let bestLength = Infinity;
      let hitFound = false;
      let bestNormalX = 0;
      let bestNormalY = 1;
      let bestNormalZ = 0;
      let bestHitX = 0;
      let bestHitY = 0;
      let bestHitZ = 0;

      for (let si = 0; si < ARC_SAMPLES.length; si++) {
        const frac = ARC_SAMPLES[si];
        const sOffset = frac * R;
        const arcRise = R - Math.sqrt(Math.max(0, R * R - sOffset * sOffset));

        this._rayOrigin
          .copy(this._hardpointWorld)
          .addScaledVector(this._wheelForward, sOffset)
          .addScaledVector(this._chassisUp, probeTopExtra);

        this._rapierRay.origin.x = this._rayOrigin.x;
        this._rapierRay.origin.y = this._rayOrigin.y;
        this._rapierRay.origin.z = this._rayOrigin.z;
        this._rapierRay.dir.x = this._rayDir.x;
        this._rapierRay.dir.y = this._rayDir.y;
        this._rapierRay.dir.z = this._rayDir.z;

        const maxToi = probeTopExtra + restLen + R - arcRise;
        const hit = this.world.castRayAndGetNormal(
          this._rapierRay,
          maxToi,
          true,
          undefined,
          undefined,
          undefined,
          this.chassisBody
        );

        if (hit) {
          const impliedStrutLen = hit.timeOfImpact - probeTopExtra - (R - arcRise);
          if (impliedStrutLen < bestLength) {
            bestLength = impliedStrutLen;
            hitFound = true;
            bestNormalX = hit.normal.x;
            bestNormalY = hit.normal.y;
            bestNormalZ = hit.normal.z;
            bestHitX = this._rayOrigin.x + this._rayDir.x * hit.timeOfImpact;
            bestHitY = this._rayOrigin.y + this._rayDir.y * hit.timeOfImpact;
            bestHitZ = this._rayOrigin.z + this._rayDir.z * hit.timeOfImpact;
          }
        }
      }

      if (hitFound && bestLength <= restLen) {
        w.grounded = true;
        w.currentLength = THREE.MathUtils.clamp(bestLength, minLen, restLen);
        const compression = restLen - w.currentLength;
        const rawSuspVel = (compression - w.prevCompression) / dt;
        w.filteredSuspVel = THREE.MathUtils.lerp(w.filteredSuspVel, rawSuspVel, 0.55);
        w.prevCompression = compression;
        w.compressionRatio = THREE.MathUtils.clamp(compression / (restLen - minLen), 0, 1);

        w.contactPoint.set(bestHitX, bestHitY, bestHitZ);
        w.contactNormal.set(bestNormalX, bestNormalY, bestNormalZ).normalize();
        // Guard against inverted backface normals
        if (w.contactNormal.dot(this._chassisUp) < 0) {
          w.contactNormal.negate();
        }

        // Compute spring + progressive cubic bump stop + asymmetric damper
        const fSpring = this.params.springStiffness * compression;
        const bumpZone = THREE.MathUtils.clamp((w.compressionRatio - 0.70) / 0.30, 0, 1);
        const fBump = this.params.bumpStopStiffness * (bumpZone * bumpZone * bumpZone);
        const damperCoeff =
          w.filteredSuspVel >= 0
            ? this.params.dampingCompression
            : this.params.dampingRelaxation;
        const fDamper = THREE.MathUtils.clamp(damperCoeff * w.filteredSuspVel, -9000, 16000);

        const slopeAlign = THREE.MathUtils.clamp(w.contactNormal.dot(this._chassisUp), 0.35, 1.0);
        w.normalLoad = Math.max(0, (fSpring + fBump + fDamper) * slopeAlign);
      } else {
        w.grounded = false;
        // Smooth droop extension in mid-air
        w.currentLength = Math.min(restLen, w.currentLength + 2.4 * dt);
        w.prevCompression = restLen - w.currentLength;
        w.filteredSuspVel = 0;
        w.compressionRatio = 0;
        w.normalLoad = 0;
      }

      w.currHubLocalY = w.hardpointLocal.y - w.currentLength;
    }

    // 4. Anti-Roll Bars (FL=0, FR=1, RL=2, RR=3)
    this.applyAxleAntiRoll(this.wheels[0], this.wheels[1], this.params.antiRollFront);
    this.applyAxleAntiRoll(this.wheels[2], this.wheels[3], this.params.antiRollRear);

    // 5. Apply Suspension Impulses + Planar 4WD Tire Impulses
    let groundedCount = 0;
    const maxSpeedMs =
      (this.lowGear ? this.params.lowGearTopSpeedKmh : this.params.topSpeedKmh) / 3.6;
    const speedRatio = THREE.MathUtils.clamp(speedAbs / maxSpeedMs, 0, 1.15);
    // Torque curve tapers smoothly near top speed
    const torqueEnvelope = Math.max(0, 1 - Math.pow(speedRatio, 1.85));
    const totalEngineForce =
      driveInput *
      this.params.engineForce *
      (this.lowGear ? this.params.lowGearTorqueMult : 1.0) *
      torqueEnvelope;

    for (const w of this.wheels) {
      if (!w.grounded) {
        w.lateralSlip = 0;
        w.slipRatio = 0;
        // Spin wheel smoothly with throttle or decay in air
        if (Math.abs(driveInput) > 0.05) {
          w.angularVel = THREE.MathUtils.lerp(
            w.angularVel,
            (driveInput * maxSpeedMs * 0.7) / w.visual.radius,
            4 * dt
          );
        } else {
          w.angularVel *= Math.max(0, 1 - 1.8 * dt);
        }
        w.spinAngle += w.angularVel * dt;
        continue;
      }

      groundedCount++;

      // 5a. Apply upward/normal suspension impulse at hardpoint X/Z
      this._hardpointWorld.copy(w.hardpointLocal).applyQuaternion(this._bodyQuat).add(this._bodyPos);
      this._impulse.copy(w.contactNormal).multiplyScalar(w.normalLoad * dt);
      this.chassisBody.applyImpulseAtPoint(this._impulse, this._hardpointWorld, true);

      // 5b. Tire planar coordinate frame on ground surface
      this._wheelForward
        .set(Math.sin(w.steerAngle), 0, Math.cos(w.steerAngle))
        .applyQuaternion(this._bodyQuat);

      this._tangentLong
        .copy(this._wheelForward)
        .addScaledVector(w.contactNormal, -this._wheelForward.dot(w.contactNormal));
      if (this._tangentLong.lengthSq() < 1e-5) {
        this._tangentLong.copy(this._chassisForward);
      } else {
        this._tangentLong.normalize();
      }
      this._tangentLat.crossVectors(w.contactNormal, this._tangentLong).normalize();

      // Sample velocity at contact patch
      this.getPointVelocity(w.contactPoint, this._velAtPoint);
      const vLong = this._velAtPoint.dot(this._tangentLong);
      const vLat = this._velAtPoint.dot(this._tangentLat);

      // 5c. Longitudinal Force (4WD Drive + Service Brakes + Low-Gear Engine Braking + Handbrake)
      const torqueSplit = this.lowGear ? 0.25 : w.visual.isFront ? 0.22 : 0.28;
      let fLong = totalEngineForce * torqueSplit;

      // Rolling resistance + engine braking (stronger in 4L Low-Gear for controlled hill descents!)
      if (Math.abs(driveInput) < 0.05) {
        const dragCoeff = this.lowGear ? 620 : 120;
        fLong += -vLong * dragCoeff;
        // Subtle tire rolling stiction on nearly-flat ground so idle car settles to 0.0 km/h
        if (Math.abs(vLong) < 0.35 && w.contactNormal.y > 0.985) {
          fLong += THREE.MathUtils.clamp((-vLong * this.params.mass * 0.22) / dt, -260, 260);
        }
      }

      // Service brakes
      const isHandbrakeWheel = input.handbrake && !w.visual.isFront;
      if (brakeInput > 0.01) {
        const bShare = w.visual.isFront ? 0.31 : 0.19;
        const maxStopForce = Math.abs(vLong * (this.params.mass * 0.28)) / dt;
        const rawBrake = brakeInput * this.params.brakeForce * bShare;
        fLong += -Math.sign(vLong || 1) * Math.min(rawBrake, maxStopForce + 900);
      }

      // Handbrake locks rear wheels to initiate crisp dirt slides
      if (isHandbrakeWheel) {
        const lockForce = Math.min(9500, (Math.abs(vLong) * this.params.mass * 0.25) / dt + 1400);
        fLong = -Math.sign(vLong) * lockForce;
      }

      // Hold rock-solid on steep hills when stopped and braking / in 4L idle
      const wantsHold =
        (brakeInput > 0.1 || isHandbrakeWheel || (this.lowGear && Math.abs(driveInput) < 0.03)) &&
        Math.abs(vLong) < 0.55;
      if (wantsHold) {
        fLong += THREE.MathUtils.clamp((-vLong * this.params.mass * 0.25) / dt, -4500, 4500);
      }

      // 5d. Lateral Tire Force (Pacejka-lite slip curve + low-speed static camber hold)
      let baseGrip = w.visual.isFront ? this.params.frontGrip : this.params.rearGrip;
      if (isHandbrakeWheel) {
        baseGrip *= this.params.handbrakeSlipMult;
      }

      // Subtle load-sensitivity so heavily loaded outer tires grip progressively
      const refLoad = this.params.mass * 9.81 * 0.25;
      const loadFactor = 1.0 - 0.08 * THREE.MathUtils.clamp((w.normalLoad - refLoad) / refLoad, 0, 1.5);
      const maxTireForce = w.normalLoad * baseGrip * loadFactor;

      const slipAngle = Math.atan2(vLat, Math.max(1.35, Math.abs(vLong)));
      const normalizedSlip = THREE.MathUtils.clamp(
        (2 / Math.PI) * Math.atan(this.params.corneringStiffness * slipAngle),
        -1,
        1
      );
      const dynamicLatForce = -normalizedSlip * maxTireForce;

      // Low-speed static arrest prevents sideways creep when parked on sloped camber
      const lowSpeedBlend = THREE.MathUtils.clamp((Math.abs(vLong) - 0.35) / 1.4, 0, 1);
      const staticLatForce = THREE.MathUtils.clamp(
        (-vLat * (this.params.mass * 0.26)) / dt,
        -maxTireForce,
        maxTireForce
      );
      let fLat = THREE.MathUtils.lerp(staticLatForce, dynamicLatForce, lowSpeedBlend);

      // 5e. Friction Circle coupling (powerslides naturally loosen rear lateral grip!)
      const combined = Math.hypot(fLong, fLat);
      if (combined > maxTireForce && maxTireForce > 1e-3) {
        // Keep slightly higher lateral priority on front steered wheels for turn-in authority
        if (w.visual.isFront && !isHandbrakeWheel) {
          const latCap = maxTireForce * 0.92;
          if (Math.abs(fLat) > latCap) fLat = Math.sign(fLat) * latCap;
          const remLong = Math.sqrt(Math.max(0, maxTireForce * maxTireForce - fLat * fLat));
          fLong = THREE.MathUtils.clamp(fLong, -remLong, remLong);
        } else {
          const scale = maxTireForce / combined;
          fLong *= scale;
          fLat *= scale;
        }
      }

      w.lateralSlip = Math.abs(vLat) > 0.8 ? Math.abs(slipAngle) : 0;
      w.slipRatio = maxTireForce > 100 ? Math.min(1, Math.abs(fLong) / maxTireForce) : 0;

      // Apply planar tire impulse at controlled roll-center lever arm below CoM
      // so corners produce satisfying body roll without shopping-cart tip-overs!
      this._forcePoint
        .set(
          w.hardpointLocal.x,
          this.params.comOffsetY - this.params.tireForceArmY,
          w.hardpointLocal.z
        )
        .applyQuaternion(this._bodyQuat)
        .add(this._bodyPos);

      this._impulse
        .copy(this._tangentLong)
        .multiplyScalar(fLong * dt)
        .addScaledVector(this._tangentLat, fLat * dt);

      this.chassisBody.applyImpulseAtPoint(this._impulse, this._forcePoint, true);

      // Update visual wheel spin (+rotation.x = forward roll in +Z forward space)
      if (isHandbrakeWheel && Math.abs(vLong) > 1.2) {
        w.angularVel = 0; // Locked rear wheel skids visually on dirt!
      } else {
        const rollingOmega = vLong / w.visual.radius;
        const wheelspinExtra =
          Math.abs(driveInput) > 0.6 && w.slipRatio > 0.82 ? driveInput * 8.0 : 0;
        w.angularVel = rollingOmega + wheelspinExtra;
      }
      w.spinAngle += w.angularVel * dt;
    }

    // 6. Subtle mid-air pitch/roll damping so tabletop jumps feel clean & controlled
    if (groundedCount === 0) {
      this.chassisBody.setAngularDamping(1.35);
    } else {
      this.chassisBody.setAngularDamping(0.45);
    }

    // Capture post-step pose? Note: world.step() runs right after stepPhysics(),
    // so capturePostStepPose() will read the updated translation/rotation!
  }

  public capturePostStepPose(): void {
    const t = this.chassisBody.translation();
    const r = this.chassisBody.rotation();
    this.currPos.set(t.x, t.y, t.z);
    this.currQuat.set(r.x, r.y, r.z, r.w);
  }

  private applyAxleAntiRoll(
    left: InternalWheelState,
    right: InternalWheelState,
    stiffness: number
  ): void {
    if (stiffness <= 0 || (!left.grounded && !right.grounded)) return;
    const diff = left.prevCompression - right.prevCompression;
    const arb = diff * stiffness;
    if (left.grounded) left.normalLoad = Math.max(0, left.normalLoad + arb);
    if (right.grounded) right.normalLoad = Math.max(0, right.normalLoad - arb);
  }

  /**
   * Smoothly interpolates visual chassis & 4 wheel assemblies for butter-smooth rendering.
   */
  public syncVisuals(alpha: number): void {
    this.model.rootGroup.position.lerpVectors(this.prevPos, this.currPos, alpha);
    this.model.rootGroup.quaternion.slerpQuaternions(this.prevQuat, this.currQuat, alpha);

    // Prevent visual tire polygon clipping through painted fender arch at extreme compression
    for (const w of this.wheels) {
      const maxVisualY = w.visual.modeledCenter.y + 0.088;
      const interpY = THREE.MathUtils.lerp(w.prevHubLocalY, w.currHubLocalY, alpha);
      w.visual.knuckleGroup.position.y = Math.min(maxVisualY, interpY);
      w.visual.knuckleGroup.rotation.y = w.steerAngle;
      w.visual.spinGroup.rotation.x = w.spinAngle;
    }
  }

  /**
   * Rights the car smoothly above its current (x, z) position if flipped or stuck.
   */
  public recoverFlip(groundHeight: number): void {
    const pos = this.chassisBody.translation();
    const euler = new THREE.Euler().setFromQuaternion(this.currQuat, 'YXZ');
    const flatQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, euler.y, 0, 'YXZ'));

    const safeY = Math.max(pos.y + 0.8, groundHeight + 1.15);
    this.chassisBody.setTranslation({ x: pos.x, y: safeY, z: pos.z }, true);
    this.chassisBody.setRotation(
      { x: flatQuat.x, y: flatQuat.y, z: flatQuat.z, w: flatQuat.w },
      true
    );
    this.chassisBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.chassisBody.setAngvel({ x: 0, y: 0, z: 0 }, true);

    this.currPos.set(pos.x, safeY, pos.z);
    this.prevPos.copy(this.currPos);
    this.currQuat.copy(flatQuat);
    this.prevQuat.copy(flatQuat);
  }

  /**
   * Teleports and settles the vehicle cleanly onto `(x, z)` facing yaw `yawRad`.
   */
  public respawnAt(x: number, groundHeight: number, z: number, yawRad = 0): void {
    const spawnY = groundHeight + 0.95;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);

    this.chassisBody.setTranslation({ x, y: spawnY, z }, true);
    this.chassisBody.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    this.chassisBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.chassisBody.setAngvel({ x: 0, y: 0, z: 0 }, true);

    this.currPos.set(x, spawnY, z);
    this.prevPos.copy(this.currPos);
    this.currQuat.copy(q);
    this.prevQuat.copy(q);
    this.reverseEngaged = false;
    this.steerInputSmoothed = 0;

    for (const w of this.wheels) {
      w.angularVel = 0;
      w.filteredSuspVel = 0;
    }
  }

  public getSpeedKmh(): number {
    const lv = this.chassisBody.linvel();
    return Math.hypot(lv.x, lv.y, lv.z) * 3.6;
  }

  public getPitchRollDeg(): { pitch: number; roll: number } {
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(this.currQuat);
    const left = new THREE.Vector3(1, 0, 0).applyQuaternion(this.currQuat);
    const pitch = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(forward.y, -1, 1)));
    const roll = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(-left.y, -1, 1)));
    return { pitch, roll };
  }

  public getWheelTelemetry(): WheelTelemetry[] {
    return this.wheels.map((w) => ({
      id: w.visual.id,
      grounded: w.grounded,
      compression: w.prevCompression,
      compressionRatio: w.compressionRatio,
      normalLoad: w.normalLoad,
      slipRatio: w.slipRatio,
      lateralSlip: w.lateralSlip,
      contactPoint: w.contactPoint,
      contactNormal: w.contactNormal,
      steerAngle: w.steerAngle,
      spinAngle: w.spinAngle,
    }));
  }
}

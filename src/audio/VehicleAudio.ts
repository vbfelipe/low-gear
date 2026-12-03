import * as THREE from 'three';
import { OffroadVehicle, VehicleInputState, WheelTelemetry } from '../vehicle/OffroadVehicle';
import { assetUrl } from '../config/QualityManager';

export interface AudioMixConfig {
  muted: boolean;
  masterVolume: number;
  engineVolume: number;
  tiresVolume: number;
  mechanicalVolume: number;
  ambienceVolume: number;
}

export const DEFAULT_AUDIO_MIX: AudioMixConfig = {
  muted: false,
  masterVolume: 0.85,
  engineVolume: 0.82,
  tiresVolume: 0.78,
  mechanicalVolume: 0.85,
  ambienceVolume: 0.65,
};

interface SoundBank {
  engineStart: AudioBuffer | null;
  engineIdle: AudioBuffer | null;
  engineMid: AudioBuffer | null;
  engineHigh: AudioBuffer | null;
  tireDirt: AudioBuffer | null;
  tireMud: AudioBuffer | null;
  waterWade: AudioBuffer | null;
  transferClunk: AudioBuffer | null;
  suspensionCreak: AudioBuffer | null;
  ambience: AudioBuffer | null;
}

/**
 * Runtime equal-power crossfade helper for guaranteeing click-free Web Audio looping
 * on any decoded AudioBuffer (complements our pre-crossfaded .ogg assets).
 */
export function createSeamlessLoopBuffer(
  ctx: BaseAudioContext,
  src: AudioBuffer,
  fadeSec = 0.08
): AudioBuffer {
  const sr = src.sampleRate;
  const fadeSamples = Math.min(Math.floor(fadeSec * sr), Math.floor(src.length * 0.25));
  if (fadeSamples < 16 || src.length <= fadeSamples * 2) return src;

  const outLen = src.length - fadeSamples;
  const out = ctx.createBuffer(src.numberOfChannels, outLen, sr);

  for (let ch = 0; ch < src.numberOfChannels; ch++) {
    const inData = src.getChannelData(ch);
    const outData = out.getChannelData(ch);
    outData.set(inData.subarray(0, outLen));

    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const headG = Math.sin(t * Math.PI * 0.5);
      const tailG = Math.cos(t * Math.PI * 0.5);
      outData[i] = outData[i] * headG + inData[outLen + i] * tailG;
    }
  }
  return out;
}

/**
 * Complete Web Audio engine for LOW-GEAR:
 * - Virtual 4-speed 4H automatic + 3-speed 4L low-gear crawler RPM simulation
 * - 3-band equal-power crossfaded engine synth (idle / mid / high) + dynamic throttle-load filter
 * - Ignition crank & catch startup crossfading smoothly into idle
 * - Surface-aware dirt roll, drift slip spray, wheelspin-driven mud churn & water wading/splashes
 * - Transfer case clunk, suspension articulation creak & procedural landing/collision sub-thuds
 * - Stereo countryside ambience with subtle high-RPM ducking + master DynamicsCompressorNode
 */
export class VehicleAudio {
  public readonly mix: AudioMixConfig = { ...DEFAULT_AUDIO_MIX };

  /** Live simulated engine RPM (750 .. 5500) */
  public rpm = 760;
  /** Normalized RPM [0..1] for HUD bar */
  public rpmNormalized = 0;
  /** Display gear string (N, R, D1..D4, L1..L3) */
  public gearDisplay = 'N';
  /** True once user interaction has unlocked the AudioContext & audio graph is running */
  public unlocked = false;

  private ctx: AudioContext | null = null;
  private isLoadingBuffers = false;
  private buffersReady = false;
  private loopsStarted = false;

  private readonly bank: SoundBank = {
    engineStart: null,
    engineIdle: null,
    engineMid: null,
    engineHigh: null,
    tireDirt: null,
    tireMud: null,
    waterWade: null,
    transferClunk: null,
    suspensionCreak: null,
    ambience: null,
  };

  private noiseBuffer: AudioBuffer | null = null;

  // Master & bus gain nodes
  private masterGain: GainNode | null = null;
  private muteGain: GainNode | null = null;
  private engineBus: GainNode | null = null;
  private tiresBus: GainNode | null = null;
  private mechBus: GainNode | null = null;
  private ambienceBus: GainNode | null = null;

  // Engine DSP nodes
  private engineLowpass: BiquadFilterNode | null = null;
  private engineGrowl: BiquadFilterNode | null = null;
  private idleSrc: AudioBufferSourceNode | null = null;
  private midSrc: AudioBufferSourceNode | null = null;
  private highSrc: AudioBufferSourceNode | null = null;
  private idleGain: GainNode | null = null;
  private midGain: GainNode | null = null;
  private highGain: GainNode | null = null;
  private engineStartFade = 0; // ramps 0 -> 1 as ignition finishes into idle

  // Surface loop nodes
  private dirtSrc: AudioBufferSourceNode | null = null;
  private dirtGain: GainNode | null = null;
  private slipSrc: AudioBufferSourceNode | null = null;
  private slipFilter: BiquadFilterNode | null = null;
  private slipGain: GainNode | null = null;
  private mudSrc: AudioBufferSourceNode | null = null;
  private mudGain: GainNode | null = null;
  private waterSrc: AudioBufferSourceNode | null = null;
  private waterGain: GainNode | null = null;
  private ambienceDuckGain: GainNode | null = null;

  // Virtual drivetrain state
  private currentForwardGear = 1; // 1..4 in 4H, 1..3 in 4L
  private shiftDipTimer = 0;
  private smoothedThrottle = 0;

  // Telemetry state for edge-triggered SFX (creaks, splashes, landings, collisions)
  private prevWheelComp = [0.5, 0.5, 0.5, 0.5];
  private prevGroundedCount = 4;
  private prevMaxWaterDepth = 0;
  private prevLinVel = new THREE.Vector3();
  private hasPrevVel = false;

  private creakCooldown = 0;
  private splashCooldown = 0;
  private impactCooldown = 0;
  private onUnlockCallback?: () => void;

  constructor(onUnlock?: () => void) {
    this.onUnlockCallback = onUnlock;
  }

  /**
   * Unlocks/resumes Web Audio cleanly on first user gesture (click, keypress, or gamepad input).
   * Safe to call multiple times; triggers ignition startup once buffers are decoded.
   */
  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.setupGraph(this.ctx);
      void this.loadAllBuffers();
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().then(() => this.markUnlocked());
    } else if (this.ctx.state === 'running') {
      this.markUnlocked();
    }
  }

  private markUnlocked(): void {
    if (!this.unlocked) {
      this.unlocked = true;
      this.onUnlockCallback?.();
    }
    if (this.buffersReady && !this.loopsStarted) {
      this.startLoopsWithIgnition();
    }
  }

  private setupGraph(ctx: AudioContext): void {
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -12;
    compressor.knee.value = 18;
    compressor.ratio.value = 5.5;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.16;
    compressor.connect(ctx.destination);

    this.muteGain = ctx.createGain();
    this.muteGain.gain.value = this.mix.muted ? 0 : 1;
    this.muteGain.connect(compressor);

    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.mix.masterVolume;
    this.masterGain.connect(this.muteGain);

    // Engine bus: low-mid growl EQ -> dynamic throttle low-pass filter -> engineBus
    this.engineBus = ctx.createGain();
    this.engineBus.gain.value = this.mix.engineVolume;
    this.engineBus.connect(this.masterGain);

    this.engineLowpass = ctx.createBiquadFilter();
    this.engineLowpass.type = 'lowpass';
    this.engineLowpass.frequency.value = 1400;
    this.engineLowpass.Q.value = 0.7;
    this.engineLowpass.connect(this.engineBus);

    this.engineGrowl = ctx.createBiquadFilter();
    this.engineGrowl.type = 'peaking';
    this.engineGrowl.frequency.value = 155;
    this.engineGrowl.Q.value = 0.9;
    this.engineGrowl.gain.value = 1.5;
    this.engineGrowl.connect(this.engineLowpass);

    // Tires / terrain bus
    this.tiresBus = ctx.createGain();
    this.tiresBus.gain.value = this.mix.tiresVolume;
    this.tiresBus.connect(this.masterGain);

    // Mechanical & procedural impacts bus
    this.mechBus = ctx.createGain();
    this.mechBus.gain.value = this.mix.mechanicalVolume;
    this.mechBus.connect(this.masterGain);

    // Ambience bus with RPM ducking node
    this.ambienceBus = ctx.createGain();
    this.ambienceBus.gain.value = this.mix.ambienceVolume;
    this.ambienceBus.connect(this.masterGain);

    this.ambienceDuckGain = ctx.createGain();
    this.ambienceDuckGain.gain.value = 0.85;
    this.ambienceDuckGain.connect(this.ambienceBus);

    // Synthesize reusable 1.5s white noise buffer for splash & collision thud transients
    const nLen = Math.floor(ctx.sampleRate * 1.5);
    this.noiseBuffer = ctx.createBuffer(1, nLen, ctx.sampleRate);
    const ch0 = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < nLen; i++) {
      ch0[i] = Math.random() * 2 - 1;
    }
  }

  private async loadAllBuffers(): Promise<void> {
    if (this.isLoadingBuffers || !this.ctx) return;
    this.isLoadingBuffers = true;

    const ctx = this.ctx;
    const loadOne = async (url: string): Promise<AudioBuffer | null> => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const ab = await res.arrayBuffer();
        return await ctx.decodeAudioData(ab);
      } catch (err) {
        console.warn(`Audio load failed (${url}):`, err);
        return null;
      }
    };

    const [
      engineStart,
      engineIdle,
      engineMid,
      engineHigh,
      tireDirt,
      tireMud,
      waterWade,
      transferClunk,
      suspensionCreak,
      ambience,
    ] = await Promise.all([
      loadOne(assetUrl('assets/sounds/engine_start.ogg')),
      loadOne(assetUrl('assets/sounds/engine_idle.ogg')),
      loadOne(assetUrl('assets/sounds/engine_mid.ogg')),
      loadOne(assetUrl('assets/sounds/engine_high.ogg')),
      loadOne(assetUrl('assets/sounds/tire_dirt.ogg')),
      loadOne(assetUrl('assets/sounds/tire_mud.ogg')),
      loadOne(assetUrl('assets/sounds/water_wade.ogg')),
      loadOne(assetUrl('assets/sounds/transfer_clunk.ogg')),
      loadOne(assetUrl('assets/sounds/suspension_creak.ogg')),
      loadOne(assetUrl('assets/sounds/countryside_ambience.ogg')),
    ]);

    this.bank.engineStart = engineStart;
    this.bank.engineIdle = engineIdle;
    this.bank.engineMid = engineMid;
    this.bank.engineHigh = engineHigh;
    this.bank.tireDirt = tireDirt;
    this.bank.tireMud = tireMud;
    this.bank.waterWade = waterWade;
    this.bank.transferClunk = transferClunk;
    this.bank.suspensionCreak = suspensionCreak;
    this.bank.ambience = ambience;

    this.buffersReady = true;
    if (this.unlocked && !this.loopsStarted) {
      this.startLoopsWithIgnition();
    }
  }

  private createLoopNode(
    buffer: AudioBuffer | null,
    dest: AudioNode,
    initialGain = 0
  ): { src: AudioBufferSourceNode; gain: GainNode } | null {
    if (!this.ctx || !buffer) return null;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = initialGain;
    src.connect(gain);
    gain.connect(dest);
    src.start(0);
    return { src, gain };
  }

  private startLoopsWithIgnition(): void {
    if (!this.ctx || !this.engineGrowl || !this.tiresBus || !this.ambienceDuckGain) return;
    this.loopsStarted = true;
    const now = this.ctx.currentTime;

    // 1. Start 3-band engine loops silently; crossfade in as ignition catches!
    const idleNode = this.createLoopNode(this.bank.engineIdle, this.engineGrowl, 0);
    if (idleNode) {
      this.idleSrc = idleNode.src;
      this.idleGain = idleNode.gain;
    }
    const midNode = this.createLoopNode(this.bank.engineMid, this.engineGrowl, 0);
    if (midNode) {
      this.midSrc = midNode.src;
      this.midGain = midNode.gain;
    }
    const highNode = this.createLoopNode(this.bank.engineHigh, this.engineGrowl, 0);
    if (highNode) {
      this.highSrc = highNode.src;
      this.highGain = highNode.gain;
    }

    // Play ignition startup once and blend seamlessly into running engine loops
    if (this.bank.engineStart && this.engineBus) {
      const startSrc = this.ctx.createBufferSource();
      startSrc.buffer = this.bank.engineStart;
      const startGain = this.ctx.createGain();
      startGain.gain.setValueAtTime(0.95, now);
      startSrc.connect(startGain);
      startGain.connect(this.engineBus);
      startSrc.start(now);
      this.engineStartFade = 0; // ramps to 1.0 in update() around t = 1.65s..2.35s
    } else {
      this.engineStartFade = 1;
    }

    // 2. Surface loops: dry dirt roll, filtered drift/slip spray, mud churn, water wade
    const dirtNode = this.createLoopNode(this.bank.tireDirt, this.tiresBus, 0);
    if (dirtNode) {
      this.dirtSrc = dirtNode.src;
      this.dirtGain = dirtNode.gain;
    }

    if (this.bank.tireDirt) {
      this.slipFilter = this.ctx.createBiquadFilter();
      this.slipFilter.type = 'bandpass';
      this.slipFilter.frequency.value = 1450;
      this.slipFilter.Q.value = 0.85;
      this.slipFilter.connect(this.tiresBus);

      const slipNode = this.createLoopNode(this.bank.tireDirt, this.slipFilter, 0);
      if (slipNode) {
        this.slipSrc = slipNode.src;
        this.slipGain = slipNode.gain;
      }
    }

    const mudNode = this.createLoopNode(this.bank.tireMud, this.tiresBus, 0);
    if (mudNode) {
      this.mudSrc = mudNode.src;
      this.mudGain = mudNode.gain;
    }

    const waterNode = this.createLoopNode(this.bank.waterWade, this.tiresBus, 0);
    if (waterNode) {
      this.waterSrc = waterNode.src;
      this.waterGain = waterNode.gain;
    }

    // 3. Stereo countryside ambience
    const ambNode = this.createLoopNode(this.bank.ambience, this.ambienceDuckGain, 0);
    if (ambNode) {
      ambNode.gain.gain.setValueAtTime(0, now);
      ambNode.gain.gain.linearRampToValueAtTime(0.9, now + 1.2);
    }
  }

  /**
   * Syncs GUI volume sliders & mute state smoothly without clicks.
   */
  public syncMix(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const tau = 0.02;
    this.masterGain?.gain.setTargetAtTime(this.mix.masterVolume, now, tau);
    this.engineBus?.gain.setTargetAtTime(this.mix.engineVolume, now, tau);
    this.tiresBus?.gain.setTargetAtTime(this.mix.tiresVolume, now, tau);
    this.mechBus?.gain.setTargetAtTime(this.mix.mechanicalVolume, now, tau);
    this.ambienceBus?.gain.setTargetAtTime(this.mix.ambienceVolume, now, tau);
    // Smooth 60ms mute ramp (tau = 0.02s -> ~95% settled in 60ms)
    this.muteGain?.gain.setTargetAtTime(this.mix.muted ? 0 : 1, now, 0.02);
  }

  public toggleMute(): boolean {
    this.mix.muted = !this.mix.muted;
    this.syncMix();
    return this.mix.muted;
  }

  /**
   * Cleanly suspends or resumes Web Audio playback when the game enters/exits Pause
   * or when the mobile app moves to background / screen locks.
   */
  public setPaused(paused: boolean): void {
    if (!this.ctx) return;
    if (paused && this.ctx.state === 'running') {
      void this.ctx.suspend();
    } else if (!paused && this.unlocked && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  /**
   * Resets previous-frame velocity tracking so teleports/respawns never trigger a false impact thud.
   */
  public resetImpactTracking(): void {
    this.hasPrevVel = false;
    this.prevGroundedCount = 4;
    this.prevMaxWaterDepth = 0;
  }

  /**
   * Plays mechanical transfer case clunk on `L` toggle (4H <-> 4L).
   */
  public playTransferClunk(engagingLowGear: boolean): void {
    if (!this.ctx || !this.mechBus || !this.bank.transferClunk || !this.unlocked) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.bank.transferClunk;
    // Heavier, lower mechanical clunk into 4L; crisper snap returning to 4H
    src.playbackRate.value = engagingLowGear ? 0.86 : 1.1;

    const gain = this.ctx.createGain();
    gain.gain.value = engagingLowGear ? 0.92 : 0.78;
    src.connect(gain);
    gain.connect(this.mechBus);
    src.start(this.ctx.currentTime);
  }

  private playSuspensionCreak(intensity: number): void {
    if (!this.ctx || !this.mechBus || !this.bank.suspensionCreak || !this.unlocked) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.bank.suspensionCreak;
    src.playbackRate.value = 0.92 + Math.random() * 0.18;

    const gain = this.ctx.createGain();
    const vol = THREE.MathUtils.clamp(intensity * 0.34, 0.08, 0.36);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.65);

    const hp = this.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 180;

    src.connect(hp);
    hp.connect(gain);
    gain.connect(this.mechBus);

    // Random offset into the 1.6s creak recording for organic variety
    const offset = Math.random() * Math.max(0, this.bank.suspensionCreak.duration - 0.7);
    src.start(now, offset, 0.7);
  }

  private playWaterSplashBurst(speedMs: number, waterDepth: number): void {
    if (!this.ctx || !this.tiresBus || !this.unlocked) return;
    const now = this.ctx.currentTime;
    const strength = THREE.MathUtils.clamp(
      ((speedMs - 2.2) / 14) * THREE.MathUtils.clamp(waterDepth / 0.18, 0.4, 1.25),
      0.15,
      1.0
    );

    // 1. Short random-offset burst of water_wade.ogg
    if (this.bank.waterWade) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.bank.waterWade;
      src.playbackRate.value = 0.95 + Math.random() * 0.25;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.01, now);
      g.gain.linearRampToValueAtTime(0.75 * strength, now + 0.03);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      src.connect(g);
      g.connect(this.tiresBus);
      const off = Math.random() * Math.max(0, this.bank.waterWade.duration - 0.35);
      src.start(now, off, 0.48);
    }

    // 2. Bandpass-filtered white-noise spray transient
    if (this.noiseBuffer) {
      const nSrc = this.ctx.createBufferSource();
      nSrc.buffer = this.noiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1650, now);
      bp.frequency.exponentialRampToValueAtTime(520, now + 0.36);
      bp.Q.value = 0.7;

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.32 * strength, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

      nSrc.connect(bp);
      bp.connect(g);
      g.connect(this.tiresBus);
      nSrc.start(now, Math.random() * 0.6, 0.42);
    }
  }

  /**
   * Procedural chassis landing / boulder / tree impact sub-thud:
   * 85Hz -> 32Hz pitch-enveloped sine + short low-passed noise burst.
   */
  public playImpactThud(intensity: number): void {
    if (!this.ctx || !this.mechBus || !this.unlocked) return;
    const now = this.ctx.currentTime;
    const lvl = THREE.MathUtils.clamp(intensity, 0.12, 1.0);

    // Sub-bass sine drop (85Hz -> 32Hz)
    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(86 + lvl * 18, now);
    osc.frequency.exponentialRampToValueAtTime(31, now + 0.18);

    const oscGain = this.ctx.createGain();
    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(0.72 * lvl, now + 0.008);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);

    osc.connect(oscGain);
    oscGain.connect(this.mechBus);
    osc.start(now);
    osc.stop(now + 0.26);

    // Short muffled structural crunch/thump noise
    if (this.noiseBuffer) {
      const nSrc = this.ctx.createBufferSource();
      nSrc.buffer = this.noiseBuffer;
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(240 + lvl * 280, now);
      lp.frequency.exponentialRampToValueAtTime(95, now + 0.14);

      const nGain = this.ctx.createGain();
      nGain.gain.setValueAtTime(0.001, now);
      nGain.gain.linearRampToValueAtTime(0.42 * lvl, now + 0.006);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

      nSrc.connect(lp);
      lp.connect(nGain);
      nGain.connect(this.mechBus);
      nSrc.start(now, Math.random() * 0.5, 0.18);
    }
  }

  /**
   * Advances virtual RPM/gearbox simulation and updates all Web Audio parameters per frame.
   */
  public update(
    dt: number,
    vehicle: OffroadVehicle,
    input: VehicleInputState,
    telemetry: WheelTelemetry[]
  ): void {
    const lv = vehicle.chassisBody.linvel();
    const speedMs = Math.hypot(lv.x, lv.z);
    const speedKmh = speedMs * 3.6;
    const forwardMs = vehicle.getForwardSpeedMs();
    const forwardKmh = Math.max(0, forwardMs * 3.6);
    const reverseKmh = Math.max(0, -forwardMs * 3.6);

    // Aggregate live wheel telemetry
    let groundedCount = 0;
    let avgTreadSpeed = 0;
    let avgForwardTreadMs = 0;
    let avgReverseTreadMs = 0;
    let drivenGroundedCount = 0;
    let maxSlip = 0;
    let avgDry = 0;
    let avgMud = 0;
    let maxWater = 0;
    let maxCompVel = 0;

    for (let i = 0; i < telemetry.length; i++) {
      const w = telemetry[i];
      const compVel = Math.abs(w.compressionRatio - this.prevWheelComp[i]) / Math.max(0.004, dt);
      if (compVel > maxCompVel) maxCompVel = compVel;
      this.prevWheelComp[i] = w.compressionRatio;

      const signedWheelMs = w.angularVel * 0.365;
      avgTreadSpeed += Math.abs(signedWheelMs);

      const isDriven = vehicle.fourWheelDrive || vehicle.lowGear || i >= 2;
      if (w.grounded) {
        groundedCount++;
        if (isDriven) {
          drivenGroundedCount++;
          avgForwardTreadMs += Math.max(0, signedWheelMs);
          avgReverseTreadMs += Math.max(0, -signedWheelMs);
        }
        const dryW = w.surfaceWeights.trail + w.surfaceWeights.rock * 1.1 + w.surfaceWeights.grass * 0.65;
        avgDry += dryW;
        avgMud += w.surfaceWeights.mud;
        if (w.waterDepth > maxWater) maxWater = w.waterDepth;
        const slipMetric = w.lateralSlip * 1.4 + (input.handbrake && i >= 2 && speedMs > 2.2 ? 0.65 : 0);
        if (slipMetric > maxSlip) maxSlip = slipMetric;
      }
    }
    avgTreadSpeed /= 4;
    if (drivenGroundedCount > 0) {
      avgForwardTreadMs /= drivenGroundedCount;
      avgReverseTreadMs /= drivenGroundedCount;
    }
    if (groundedCount > 0) {
      avgDry /= groundedCount;
      avgMud /= groundedCount;
    }

    // ------------------------------------------------------------------------
    // 1. Realistic Automatic / 4x4 Torque-Converter RPM & Transmission Model
    //    (Never revs wildly when airborne/falling, rolling backwards off-gas, or braking!)
    // ------------------------------------------------------------------------
    const inReverse = vehicle.gearLabel === 'R';
    const activeThrottle = inReverse ? input.brakeReverse : input.throttle;
    const activeBrake = inReverse ? input.throttle : input.brakeReverse;

    this.smoothedThrottle = THREE.MathUtils.lerp(
      this.smoothedThrottle,
      activeThrottle,
      1 - Math.exp(-9 * dt)
    );

    if (this.shiftDipTimer > 0) {
      this.shiftDipTimer = Math.max(0, this.shiftDipTimer - dt);
    }

    let targetRpm = 760;
    let engineBrakingLoad = 0;

    if (drivenGroundedCount === 0) {
      // Airborne / falling: driven wheels are unloaded — free-rev ONLY from throttle,
      // dropping smoothly back to idle when off-throttle instead of revving from falling speed!
      if (inReverse) {
        this.gearDisplay = 'R';
      } else if (vehicle.gearLabel === 'N') {
        this.gearDisplay = 'N';
      } else {
        this.gearDisplay = vehicle.lowGear ? `L${this.currentForwardGear}` : `D${this.currentForwardGear}`;
      }
      targetRpm = 780 + this.smoothedThrottle * (vehicle.lowGear ? 2900 : 3400);
    } else if (vehicle.gearLabel === 'N' && speedKmh < 1.5 && activeThrottle < 0.05) {
      this.currentForwardGear = 1;
      this.gearDisplay = 'N';
      targetRpm = 760;
    } else if (inReverse) {
      this.currentForwardGear = 1;
      this.gearDisplay = 'R';
      if (this.smoothedThrottle < 0.05 || activeBrake > 0.1 || forwardMs > 0.4) {
        // Coasting or braking in Reverse: torque converter slips down toward idle
        targetRpm = 780 + Math.min(480, reverseKmh * 22);
      } else {
        const spinBonusKmh = Math.max(0, avgReverseTreadMs * 3.6 - reverseKmh) * 0.45;
        const effectiveRevKmh = reverseKmh + spinBonusKmh;
        const revRatio = vehicle.lowGear ? 165 : 95;
        targetRpm = Math.min(4100, 920 + effectiveRevKmh * revRatio + this.smoothedThrottle * 620);
      }
    } else if (forwardMs < -0.35 && this.smoothedThrottle < 0.08) {
      // Rolling backwards down a hill while in Drive/Neutral with no gas -> stay at idle!
      this.currentForwardGear = 1;
      this.gearDisplay = 'N';
      targetRpm = 760 + Math.min(120, reverseKmh * 5);
    } else if (vehicle.lowGear) {
      // 4L Low-Gear 3-speed Crawler: locked transfer-case gearing + downhill engine braking
      const upThresholds = [11.5, 21.5, 999];
      const downThresholds = [0, 8.5, 17.0];
      const ratios = [265, 175, 125]; // RPM per km/h

      if (this.currentForwardGear > 3) this.currentForwardGear = 3;
      if (forwardKmh > upThresholds[this.currentForwardGear - 1] && this.currentForwardGear < 3) {
        this.currentForwardGear++;
        this.shiftDipTimer = 0.16;
      } else if (forwardKmh < downThresholds[this.currentForwardGear - 1] && this.currentForwardGear > 1) {
        this.currentForwardGear--;
      }

      this.gearDisplay = `L${this.currentForwardGear}`;
      if (activeBrake > 0.12 && this.smoothedThrottle < 0.05) {
        targetRpm = 800 + Math.min(700, forwardKmh * 35);
      } else if (this.smoothedThrottle < 0.05) {
        // Authentic 4L downhill engine-braking coupling (moderate RPM, never runaway)
        targetRpm = Math.min(3400, 840 + forwardKmh * (ratios[this.currentForwardGear - 1] * 0.58));
        engineBrakingLoad =
          forwardKmh > 4.0 ? THREE.MathUtils.clamp((forwardKmh - 4.0) / 14.0, 0, 0.85) : 0;
      } else {
        const spinBonusKmh = Math.max(0, avgForwardTreadMs * 3.6 - forwardKmh) * 0.55;
        const gearRpm = 900 + (forwardKmh + spinBonusKmh) * ratios[this.currentForwardGear - 1];
        const loadFlare = this.smoothedThrottle * (420 + avgMud * 380);
        targetRpm = gearRpm + loadFlare;
      }
    } else {
      // 4H / 2H High-Range 4-speed Automatic with realistic torque-converter coasting & shifting
      const upThresholds = [28, 53, 79, 999];
      const downThresholds = [0, 21, 43, 66];
      const ratios = [142, 84, 58, 43]; // RPM per km/h

      if (forwardKmh > upThresholds[this.currentForwardGear - 1] && this.currentForwardGear < 4) {
        this.currentForwardGear++;
        this.shiftDipTimer = 0.19;
      } else if (forwardKmh < downThresholds[this.currentForwardGear - 1] && this.currentForwardGear > 1) {
        this.currentForwardGear--;
      }

      this.gearDisplay = `D${this.currentForwardGear}`;
      if (this.smoothedThrottle < 0.05 || activeBrake > 0.12) {
        // Off-throttle coasting or braking: torque converter relaxes gently toward idle + light coupling
        const coastCoupling = Math.min(1150, forwardKmh * 18);
        targetRpm = 780 + coastCoupling * (activeBrake > 0.12 ? 0.55 : 1.0);
      } else {
        const spinBonusKmh = Math.max(0, avgForwardTreadMs * 3.6 - forwardKmh) * 0.55;
        const gearRpm = 840 + (forwardKmh + spinBonusKmh) * ratios[this.currentForwardGear - 1];
        const tcSlip = this.smoothedThrottle * (this.currentForwardGear === 1 ? 620 : 360);
        targetRpm = gearRpm + tcSlip;
      }
    }

    // Momentary upshift RPM drop for crisp automatic transmission feel
    if (this.shiftDipTimer > 0) {
      targetRpm *= 0.84;
    }
    targetRpm = THREE.MathUtils.clamp(targetRpm, 740, 5500);

    const rpmLerpSpeed = targetRpm > this.rpm ? 9.5 : 5.2;
    this.rpm = THREE.MathUtils.lerp(this.rpm, targetRpm, 1 - Math.exp(-rpmLerpSpeed * dt));
    this.rpmNormalized = THREE.MathUtils.clamp((this.rpm - 750) / (5500 - 750), 0, 1);

    // ------------------------------------------------------------------------
    // 2. Cooldowns & Edge-Triggered Events (Landings, Collisions, Creaks, Splashes)
    // ------------------------------------------------------------------------
    this.creakCooldown = Math.max(0, this.creakCooldown - dt);
    this.splashCooldown = Math.max(0, this.splashCooldown - dt);
    this.impactCooldown = Math.max(0, this.impactCooldown - dt);

    if (this.unlocked && this.ctx && this.loopsStarted) {
      const now = this.ctx.currentTime;

      // Crossfade ignition startup cleanly into steady engine loops over 0.65s
      if (this.engineStartFade < 1) {
        this.engineStartFade = Math.min(1, this.engineStartFade + dt * 0.58);
      }
      const engineMasterEnv = THREE.MathUtils.smoothstep(this.engineStartFade, 0.55, 1.0);

      // --- 3-Band Equal-Power Engine Crossfade + Gentle Pitch Tracking (0.78x .. 1.32x) ---
      const rpm = this.rpm;
      const wIdle = 1 - THREE.MathUtils.smoothstep(rpm, 1350, 2350);
      const wMidIn = THREE.MathUtils.smoothstep(rpm, 1250, 2250);
      const wMidOut = 1 - THREE.MathUtils.smoothstep(rpm, 3350, 4450);
      const wMid = wMidIn * wMidOut;
      const wHigh = THREE.MathUtils.smoothstep(rpm, 3150, 4250);

      const loadVolBoost = 0.72 + this.smoothedThrottle * 0.34 + engineBrakingLoad * 0.16;
      const shiftCut = this.shiftDipTimer > 0 ? 0.86 : 1.0;

      if (this.idleGain && this.idleSrc) {
        const g = Math.sqrt(Math.max(0, wIdle)) * 0.56 * loadVolBoost * engineMasterEnv;
        this.idleGain.gain.setTargetAtTime(g, now, 0.03);
        const rate = THREE.MathUtils.clamp(rpm / 920, 0.8, 1.32);
        this.idleSrc.playbackRate.setTargetAtTime(rate, now, 0.03);
      }

      if (this.midGain && this.midSrc) {
        const g = Math.sqrt(Math.max(0, wMid)) * 0.68 * loadVolBoost * shiftCut * engineMasterEnv;
        this.midGain.gain.setTargetAtTime(g, now, 0.03);
        const rate = THREE.MathUtils.clamp(rpm / 2450, 0.78, 1.32);
        this.midSrc.playbackRate.setTargetAtTime(rate, now, 0.03);
      }

      if (this.highGain && this.highSrc) {
        const g = Math.sqrt(Math.max(0, wHigh)) * 0.78 * loadVolBoost * shiftCut * engineMasterEnv;
        this.highGain.gain.setTargetAtTime(g, now, 0.03);
        const rate = THREE.MathUtils.clamp(rpm / 4300, 0.78, 1.3);
        this.highSrc.playbackRate.setTargetAtTime(rate, now, 0.03);
      }

      // Dynamic throttle-load BiquadFilter (opens bright under throttle; darker off-throttle)
      if (this.engineLowpass && this.engineGrowl) {
        const loadFactor = Math.max(this.smoothedThrottle, engineBrakingLoad * 0.65);
        const targetCutoff = 920 + this.rpmNormalized * 2400 + loadFactor * 2100;
        this.engineLowpass.frequency.setTargetAtTime(targetCutoff, now, 0.04);

        const growlDb = 0.5 + loadFactor * 4.5 + (vehicle.lowGear ? 1.5 : 0);
        this.engineGrowl.gain.setTargetAtTime(growlDb, now, 0.05);
      }

      // --- Surface-Aware Tire, Drift, Mud & Water Mixer ---
      const drySpeedNorm = THREE.MathUtils.clamp((speedKmh - 2.5) / 52, 0, 1);
      const dryGain = groundedCount > 0 ? drySpeedNorm * Math.min(1, avgDry) * 0.52 : 0;
      if (this.dirtGain && this.dirtSrc) {
        this.dirtGain.gain.setTargetAtTime(dryGain, now, 0.05);
        this.dirtSrc.playbackRate.setTargetAtTime(
          THREE.MathUtils.clamp(0.76 + (speedKmh / 85) * 0.52, 0.76, 1.32),
          now,
          0.05
        );
      }

      // Gravel/dirt lateral slip & handbrake spray layer
      const slipIntensity =
        groundedCount > 0 && speedMs > 2.0
          ? THREE.MathUtils.clamp((maxSlip - 0.14) * 1.45, 0, 1) * Math.min(1, avgDry + 0.25)
          : 0;
      if (this.slipGain && this.slipSrc && this.slipFilter) {
        this.slipGain.gain.setTargetAtTime(slipIntensity * 0.72, now, 0.04);
        this.slipSrc.playbackRate.setTargetAtTime(1.12 + slipIntensity * 0.26, now, 0.04);
        this.slipFilter.frequency.setTargetAtTime(1150 + slipIntensity * 900, now, 0.05);
      }

      // Mud squelch driven by WHEEL ANGULAR SPEED (churns even when bogged down!)
      const mudChurnNorm = THREE.MathUtils.clamp((avgTreadSpeed - 0.6) / 11.0, 0, 1);
      const mudGainTarget = groundedCount > 0 ? mudChurnNorm * Math.min(1, avgMud * 1.35) * 0.78 : 0;
      if (this.mudGain && this.mudSrc) {
        this.mudGain.gain.setTargetAtTime(mudGainTarget, now, 0.05);
        this.mudSrc.playbackRate.setTargetAtTime(
          THREE.MathUtils.clamp(0.78 + mudChurnNorm * 0.45, 0.78, 1.28),
          now,
          0.05
        );
      }

      // Water wading loop + splash burst on puddle entry
      const depthNorm = THREE.MathUtils.clamp(maxWater / 0.2, 0, 1);
      const waterSpeedNorm = THREE.MathUtils.clamp((Math.max(speedMs, avgTreadSpeed * 0.7) - 0.8) / 10, 0, 1);
      const waterGainTarget = groundedCount > 0 && maxWater > 0.015 ? depthNorm * waterSpeedNorm * 0.78 : 0;
      if (this.waterGain && this.waterSrc) {
        this.waterGain.gain.setTargetAtTime(waterGainTarget, now, 0.04);
        this.waterSrc.playbackRate.setTargetAtTime(0.84 + waterSpeedNorm * 0.36, now, 0.05);
      }

      if (
        this.prevMaxWaterDepth < 0.015 &&
        maxWater >= 0.025 &&
        speedMs > 2.8 &&
        this.splashCooldown <= 0
      ) {
        this.playWaterSplashBurst(speedMs, maxWater);
        this.splashCooldown = 0.75;
      }

      // --- Suspension Creak on High Articulation / Low-Med Speed Jounce ---
      const articulation =
        Math.abs(telemetry[0].compressionRatio - telemetry[1].compressionRatio) +
        Math.abs(telemetry[2].compressionRatio - telemetry[3].compressionRatio);
      if (
        groundedCount >= 2 &&
        speedKmh < 34 &&
        this.creakCooldown <= 0 &&
        (articulation > 0.42 || maxCompVel > 1.85)
      ) {
        const creakIntensity = Math.min(1, articulation * 0.9 + maxCompVel * 0.22);
        this.playSuspensionCreak(creakIntensity);
        this.creakCooldown = 0.95 + Math.random() * 0.6;
      }

      // --- Procedural Landing & Collision Sub-Thuds ---
      if (this.hasPrevVel && this.impactCooldown <= 0) {
        // 1) Hard jump landing: transitioning from airborne (<=1 grounded) to landed (>=2 grounded)
        const landedFromAir = this.prevGroundedCount <= 1 && groundedCount >= 2;
        const downImpactSpeed = Math.max(0, -this.prevLinVel.y);
        if (landedFromAir && downImpactSpeed > 2.2) {
          const intensity = THREE.MathUtils.clamp((downImpactSpeed - 1.8) / 7.5, 0.2, 1.0);
          this.playImpactThud(intensity);
          this.impactCooldown = 0.25;
        } else {
          // 2) Sudden horizontal velocity jolt (hitting a boulder or tree trunk collider!)
          const dvx = lv.x - this.prevLinVel.x;
          const dvz = lv.z - this.prevLinVel.z;
          const horizJolt = Math.hypot(dvx, dvz);
          if (horizJolt > 2.4) {
            const intensity = THREE.MathUtils.clamp((horizJolt - 2.0) / 10.0, 0.22, 1.0);
            this.playImpactThud(intensity);
            this.impactCooldown = 0.22;
          }
        }
      }

      // --- Ambience Ducking (~32% softer when engine roars at high RPM) ---
      if (this.ambienceDuckGain) {
        const duckTarget = THREE.MathUtils.lerp(0.92, 0.62, this.rpmNormalized);
        this.ambienceDuckGain.gain.setTargetAtTime(duckTarget, now, 0.25);
      }
    }

    this.prevGroundedCount = groundedCount;
    this.prevMaxWaterDepth = maxWater;
    this.prevLinVel.set(lv.x, lv.y, lv.z);
    this.hasPrevVel = true;
  }
}

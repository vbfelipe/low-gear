import { TouchSteeringMode } from '../config/QualityManager';

export interface TouchInputSnapshot {
  throttle: number;
  brakeReverse: number;
  /** Target steering (-1 right .. +1 left) */
  steer: number;
  /** True when coming from analog virtual slider or analog stick (skip digital button ramp) */
  steerIsAnalog: boolean;
  handbrake: boolean;
}

export interface TouchActionCallbacks {
  onTogglePause: () => void;
  onToggleLowGear: () => void;
  onToggle4WD: () => void;
  onCycleCamera: () => void;
  onRecoverFlip: () => void;
  onRespawn: () => void;
  onUserInteraction: () => void;
}

/**
 * Ergonomic landscape multi-touch driving controls powered strictly by Pointer Events
 * with per-control `pointerId` tracking so Gas + Steer + Handbrake + Camera Orbit
 * all work simultaneously without input conflicts or stuck keys.
 * Supports 3 steering styles: Arrow Buttons, Steering Slider, and Analog Thumbstick.
 */
export class TouchControls {
  private readonly rootEl: HTMLElement;
  private readonly steerButtonsGroup: HTMLElement;
  private readonly steerSliderGroup: HTMLElement;
  private readonly steerAnalogGroup: HTMLElement;
  private readonly sliderTrack: HTMLElement;
  private readonly sliderThumb: HTMLElement;
  private readonly analogBase: HTMLElement;
  private readonly analogStick: HTMLElement;

  private readonly btnSteerLeft: HTMLElement;
  private readonly btnSteerRight: HTMLElement;
  private readonly btnGas: HTMLElement;
  private readonly btnBrake: HTMLElement;
  private readonly btnHandbrake: HTMLElement;
  private readonly btnRange: HTMLElement;
  private readonly btn4wd: HTMLElement;
  private readonly btnCam: HTMLElement;
  private readonly btnFlip: HTMLElement;
  private readonly btnMenu: HTMLElement;

  private enabled = false;
  private steerMode: TouchSteeringMode = 'buttons';

  // Active pointerId sets for true simultaneous multi-touch
  private readonly leftPointers = new Set<number>();
  private readonly rightPointers = new Set<number>();
  private readonly gasPointers = new Set<number>();
  private readonly brakePointers = new Set<number>();
  private readonly handbrakePointers = new Set<number>();

  // Virtual steering slider pointer tracking
  private sliderPointerId: number | null = null;
  private sliderSteerValue = 0;

  // Virtual analog joystick pointer tracking
  private analogPointerId: number | null = null;
  private analogSteerValue = 0;

  // Long-press on Reset/Flip triggers full respawn at Spawn Clearing
  private flipHoldTimer: number | null = null;
  private flipDidRespawn = false;

  private readonly callbacks: TouchActionCallbacks;

  constructor(callbacks: TouchActionCallbacks, initialEnabled: boolean, initialMode: TouchSteeringMode) {
    this.callbacks = callbacks;

    this.rootEl = document.getElementById('touch-controls')!;
    this.steerButtonsGroup = document.getElementById('touch-steer-buttons')!;
    this.steerSliderGroup = document.getElementById('touch-steer-slider-wrap')!;
    this.steerAnalogGroup = document.getElementById('touch-steer-analog-wrap')!;
    this.sliderTrack = document.getElementById('touch-steer-slider-track')!;
    this.sliderThumb = document.getElementById('touch-steer-slider-thumb')!;
    this.analogBase = document.getElementById('touch-analog-base')!;
    this.analogStick = document.getElementById('touch-analog-stick')!;

    this.btnSteerLeft = document.getElementById('tc-steer-left')!;
    this.btnSteerRight = document.getElementById('tc-steer-right')!;
    this.btnGas = document.getElementById('tc-gas')!;
    this.btnBrake = document.getElementById('tc-brake')!;
    this.btnHandbrake = document.getElementById('tc-handbrake')!;

    this.btnRange = document.getElementById('tc-range')!;
    this.btn4wd = document.getElementById('tc-4wd')!;
    this.btnCam = document.getElementById('tc-cam')!;
    this.btnFlip = document.getElementById('tc-flip')!;
    this.btnMenu = document.getElementById('tc-menu')!;

    this.bindHoldControl(this.btnSteerLeft, this.leftPointers);
    this.bindHoldControl(this.btnSteerRight, this.rightPointers);
    this.bindHoldControl(this.btnGas, this.gasPointers);
    this.bindHoldControl(this.btnBrake, this.brakePointers);
    this.bindHoldControl(this.btnHandbrake, this.handbrakePointers);
    this.bindSteeringSlider();
    this.bindAnalogStick();
    this.bindQuickActions();

    // Release any stuck touch inputs on backgrounding, focus loss, or visibility drop
    window.addEventListener('blur', () => this.clearAll());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clearAll();
    });

    this.setSteerMode(initialMode);
    this.setEnabled(initialEnabled);
  }

  private bindHoldControl(el: HTMLElement, activeSet: Set<number>): void {
    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onUserInteraction();
      activeSet.add(e.pointerId);
      el.classList.add('pressed');
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture is unsupported on synthetic pointer events
      }
    };

    const onRelease = (e: PointerEvent) => {
      if (!activeSet.has(e.pointerId)) return;
      e.preventDefault();
      e.stopPropagation();
      activeSet.delete(e.pointerId);
      if (activeSet.size === 0) {
        el.classList.remove('pressed');
      }
    };

    el.addEventListener('pointerdown', onDown, { passive: false });
    el.addEventListener('pointerup', onRelease, { passive: false });
    el.addEventListener('pointercancel', onRelease, { passive: false });
    el.addEventListener('lostpointercapture', onRelease);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private bindSteeringSlider(): void {
    const updateFromClientX = (clientX: number) => {
      const rect = this.sliderTrack.getBoundingClientRect();
      if (rect.width <= 1) return;
      const norm = ((clientX - rect.left) / rect.width) * 2 - 1; // -1 left .. +1 right
      const clamped = Math.max(-1, Math.min(1, norm));
      // Vehicle steer convention: +1 = Left, -1 = Right
      const deadzone = 0.06;
      if (Math.abs(clamped) < deadzone) {
        this.sliderSteerValue = 0;
      } else {
        const mag = (Math.abs(clamped) - deadzone) / (1 - deadzone);
        this.sliderSteerValue = -Math.sign(clamped) * Math.pow(mag, 1.15);
      }
      const pct = 50 + clamped * 39;
      this.sliderThumb.style.left = `${pct.toFixed(1)}%`;
    };

    this.sliderTrack.addEventListener(
      'pointerdown',
      (e: PointerEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUserInteraction();
        this.sliderPointerId = e.pointerId;
        this.sliderTrack.classList.add('pressed');
        try {
          this.sliderTrack.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        updateFromClientX(e.clientX);
      },
      { passive: false }
    );

    this.sliderTrack.addEventListener(
      'pointermove',
      (e: PointerEvent) => {
        if (this.sliderPointerId !== e.pointerId) return;
        e.preventDefault();
        e.stopPropagation();
        updateFromClientX(e.clientX);
      },
      { passive: false }
    );

    const releaseSlider = (e: PointerEvent) => {
      if (this.sliderPointerId !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      this.resetSlider();
    };

    this.sliderTrack.addEventListener('pointerup', releaseSlider, { passive: false });
    this.sliderTrack.addEventListener('pointercancel', releaseSlider, { passive: false });
    this.sliderTrack.addEventListener('lostpointercapture', releaseSlider);
    this.sliderTrack.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private bindAnalogStick(): void {
    const updateFromClient = (clientX: number, clientY: number) => {
      const rect = this.analogBase.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const maxRadius = rect.width * 0.34;

      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > maxRadius && dist > 1e-4) {
        const scale = maxRadius / dist;
        dx *= scale;
        dy *= scale;
      }

      // Move physical thumbstick puck smoothly inside the circular bezel
      this.analogStick.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${(dy * 0.65).toFixed(1)}px))`;

      const normX = Math.max(-1, Math.min(1, dx / maxRadius));
      const deadzone = 0.08;
      if (Math.abs(normX) < deadzone) {
        this.analogSteerValue = 0;
      } else {
        const mag = (Math.abs(normX) - deadzone) / (1 - deadzone);
        // Vehicle steer convention: +1 = Left, -1 = Right
        this.analogSteerValue = -Math.sign(normX) * Math.pow(mag, 1.2);
      }
    };

    this.analogBase.addEventListener(
      'pointerdown',
      (e: PointerEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUserInteraction();
        this.analogPointerId = e.pointerId;
        this.analogBase.classList.add('pressed');
        try {
          this.analogBase.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        updateFromClient(e.clientX, e.clientY);
      },
      { passive: false }
    );

    this.analogBase.addEventListener(
      'pointermove',
      (e: PointerEvent) => {
        if (this.analogPointerId !== e.pointerId) return;
        e.preventDefault();
        e.stopPropagation();
        updateFromClient(e.clientX, e.clientY);
      },
      { passive: false }
    );

    const releaseAnalog = (e: PointerEvent) => {
      if (this.analogPointerId !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      this.resetAnalog();
    };

    this.analogBase.addEventListener('pointerup', releaseAnalog, { passive: false });
    this.analogBase.addEventListener('pointercancel', releaseAnalog, { passive: false });
    this.analogBase.addEventListener('lostpointercapture', releaseAnalog);
    this.analogBase.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private resetSlider(): void {
    this.sliderPointerId = null;
    this.sliderSteerValue = 0;
    this.sliderTrack.classList.remove('pressed');
    this.sliderThumb.style.left = '50%';
  }

  private resetAnalog(): void {
    this.analogPointerId = null;
    this.analogSteerValue = 0;
    this.analogBase.classList.remove('pressed');
    this.analogStick.style.transform = 'translate(-50%, -50%)';
  }

  private bindQuickActions(): void {
    const bindTap = (el: HTMLElement, action: () => void) => {
      el.addEventListener(
        'pointerdown',
        (e: PointerEvent) => {
          e.preventDefault();
          e.stopPropagation();
          this.callbacks.onUserInteraction();
          el.classList.add('pressed');
        },
        { passive: false }
      );
      el.addEventListener(
        'pointerup',
        (e: PointerEvent) => {
          e.preventDefault();
          e.stopPropagation();
          el.classList.remove('pressed');
          action();
        },
        { passive: false }
      );
      el.addEventListener('pointercancel', () => el.classList.remove('pressed'));
      el.addEventListener('pointerleave', () => el.classList.remove('pressed'));
      el.addEventListener('contextmenu', (e) => e.preventDefault());
    };

    bindTap(this.btnRange, () => this.callbacks.onToggleLowGear());
    bindTap(this.btn4wd, () => this.callbacks.onToggle4WD());
    bindTap(this.btnCam, () => this.callbacks.onCycleCamera());
    bindTap(this.btnMenu, () => this.callbacks.onTogglePause());

    // Reset/Flip arrow button: short tap = recover flip upright; hold >= 650ms = respawn at clearing
    this.btnFlip.addEventListener(
      'pointerdown',
      (e: PointerEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUserInteraction();
        this.btnFlip.classList.add('pressed');
        this.flipDidRespawn = false;
        if (this.flipHoldTimer !== null) window.clearTimeout(this.flipHoldTimer);
        this.flipHoldTimer = window.setTimeout(() => {
          this.flipDidRespawn = true;
          this.btnFlip.classList.remove('pressed');
          this.callbacks.onRespawn();
        }, 650);
      },
      { passive: false }
    );

    const endFlip = (e: PointerEvent, triggerTap: boolean) => {
      e.preventDefault();
      e.stopPropagation();
      this.btnFlip.classList.remove('pressed');
      if (this.flipHoldTimer !== null) {
        window.clearTimeout(this.flipHoldTimer);
        this.flipHoldTimer = null;
      }
      if (triggerTap && !this.flipDidRespawn) {
        this.callbacks.onRecoverFlip();
      }
    };

    this.btnFlip.addEventListener('pointerup', (e) => endFlip(e, true), { passive: false });
    this.btnFlip.addEventListener('pointercancel', (e) => endFlip(e, false), { passive: false });
    this.btnFlip.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    document.body.classList.toggle('touch-mode', enabled);
    this.rootEl.classList.toggle('hidden', !enabled);
    if (!enabled) {
      this.clearAll();
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setSteerMode(mode: TouchSteeringMode): void {
    this.steerMode = mode;
    this.clearAll();
    this.steerButtonsGroup.classList.toggle('hidden', mode !== 'buttons');
    this.steerSliderGroup.classList.toggle('hidden', mode !== 'slider');
    this.steerAnalogGroup.classList.toggle('hidden', mode !== 'analog');
  }

  public getSteerMode(): TouchSteeringMode {
    return this.steerMode;
  }

  public syncIndicators(
    lowGear: boolean,
    fourWheelDrive: boolean,
    cameraLabel: string
  ): void {
    this.btnRange.classList.toggle('mode-4l', lowGear);
    this.btnRange.classList.toggle('mode-4h', !lowGear);
    this.btnRange.setAttribute('aria-label', lowGear ? 'Low Range 4L' : 'High Range 4H');

    const awdActive = fourWheelDrive || lowGear;
    this.btn4wd.classList.toggle('is-4wd', awdActive);
    this.btn4wd.classList.toggle('is-2wd', !awdActive);
    this.btn4wd.setAttribute('aria-label', awdActive ? '4WD Active' : '2WD Rear Drive');

    this.btnCam.setAttribute('title', `Camera: ${cameraLabel}`);
  }

  public clearAll(): void {
    this.leftPointers.clear();
    this.rightPointers.clear();
    this.gasPointers.clear();
    this.brakePointers.clear();
    this.handbrakePointers.clear();

    this.btnSteerLeft.classList.remove('pressed');
    this.btnSteerRight.classList.remove('pressed');
    this.btnGas.classList.remove('pressed');
    this.btnBrake.classList.remove('pressed');
    this.btnHandbrake.classList.remove('pressed');
    this.btnFlip.classList.remove('pressed');

    if (this.flipHoldTimer !== null) {
      window.clearTimeout(this.flipHoldTimer);
      this.flipHoldTimer = null;
    }
    this.resetSlider();
    this.resetAnalog();
  }

  public getInputSnapshot(): TouchInputSnapshot {
    if (!this.enabled) {
      return { throttle: 0, brakeReverse: 0, steer: 0, steerIsAnalog: false, handbrake: false };
    }

    const throttle = this.gasPointers.size > 0 ? 1 : 0;
    const brakeReverse = this.brakePointers.size > 0 ? 1 : 0;
    const handbrake = this.handbrakePointers.size > 0;

    if (this.steerMode === 'slider') {
      return {
        throttle,
        brakeReverse,
        steer: this.sliderSteerValue,
        steerIsAnalog: true,
        handbrake,
      };
    }

    if (this.steerMode === 'analog') {
      return {
        throttle,
        brakeReverse,
        steer: this.analogSteerValue,
        steerIsAnalog: true,
        handbrake,
      };
    }

    const left = this.leftPointers.size > 0 ? 1 : 0;
    const right = this.rightPointers.size > 0 ? 1 : 0;
    return {
      throttle,
      brakeReverse,
      steer: left - right,
      steerIsAnalog: false,
      handbrake,
    };
  }
}

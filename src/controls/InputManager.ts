import { VehicleInputState } from '../vehicle/PajeroVehicle';

export interface ActionCallbacks {
  onToggleLowGear: () => void;
  onCycleCamera: () => void;
  onRecoverFlip: () => void;
  onRespawn: () => void;
  onToggleGui: () => void;
  onToggleMute: () => void;
  onUserInteraction?: () => void;
}

export class InputManager {
  private readonly keys = new Set<string>();
  private prevGpButtons: boolean[] = [];

  constructor(callbacks: ActionCallbacks) {
    window.addEventListener('keydown', (e) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }

      if (e.code === 'Space' || e.code.startsWith('Arrow')) {
        e.preventDefault();
      }

      const wasDown = this.keys.has(e.code);
      this.keys.add(e.code);
      callbacks.onUserInteraction?.();

      if (!wasDown) {
        switch (e.code) {
          case 'KeyL':
            callbacks.onToggleLowGear();
            break;
          case 'KeyC':
            callbacks.onCycleCamera();
            break;
          case 'KeyR':
            callbacks.onRecoverFlip();
            break;
          case 'Digit0':
          case 'Backspace':
            callbacks.onRespawn();
            break;
          case 'KeyG':
            callbacks.onToggleGui();
            break;
          case 'KeyM':
            callbacks.onToggleMute();
            break;
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
    });
  }

  public sample(callbacks?: ActionCallbacks): VehicleInputState {
    let throttle = this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0;
    let brakeReverse = this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0;

    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0;
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0;
    let steer = left - right;
    let handbrake = this.keys.has('Space');

    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const gp = pads[0];
    if (gp) {
      const rawStickX = gp.axes[0] ?? 0;
      const deadzone = 0.12;
      if (Math.abs(rawStickX) > deadzone) {
        const norm = (Math.abs(rawStickX) - deadzone) / (1 - deadzone);
        steer = -Math.sign(rawStickX) * Math.pow(norm, 1.35);
      }

      const rt = gp.buttons[7]?.value ?? 0;
      const lt = gp.buttons[6]?.value ?? 0;
      if (rt > 0.05 || lt > 0.05 || Math.abs(rawStickX) > deadzone || gp.buttons.some((b) => b.pressed)) {
        callbacks?.onUserInteraction?.();
      }
      if (rt > 0.05) throttle = Math.max(throttle, rt);
      if (lt > 0.05) brakeReverse = Math.max(brakeReverse, lt);
      if (gp.buttons[0]?.pressed) handbrake = true;

      if (callbacks) {
        const justPressed = (idx: number) =>
          Boolean(gp.buttons[idx]?.pressed) && !this.prevGpButtons[idx];
        if (justPressed(4) || justPressed(5)) callbacks.onToggleLowGear();
        if (justPressed(3)) callbacks.onCycleCamera();
        if (justPressed(2)) callbacks.onRecoverFlip();
      }
      this.prevGpButtons = gp.buttons.map((b) => b.pressed);
    }

    return {
      throttle,
      brakeReverse,
      steer,
      handbrake,
    };
  }
}

import * as THREE from 'three';
import { Terrain } from '../terrain/Terrain';

/**
 * Forza Horizon-inspired translucent circular heading-up minimap baked directly
 * from the actual Rolling Hills heightmap & splatmap (showing elevation contours,
 * winding dirt trails, rocky ridges, mud puddles, and a live player arrow).
 */
export class Minimap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly mapCanvas: HTMLCanvasElement;
  private readonly worldWidth: number;
  private readonly worldDepth: number;
  private readonly logicalSize = 172;
  private readonly pixelScale = 2;
  private readonly mapPixelSize = 385;
  /** World meters visible across the minimap diameter */
  private readonly viewDiameterMeters = 155;

  private readonly _forward = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, terrain: Terrain) {
    this.canvas = canvas;
    this.canvas.width = this.logicalSize * this.pixelScale;
    this.canvas.height = this.logicalSize * this.pixelScale;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not initialize 2D context for Minimap');
    this.ctx = ctx;

    this.worldWidth = terrain.data.worldWidth;
    this.worldDepth = terrain.data.worldDepth;

    // Bake the full 384m x 384m Rolling Hills terrain once into an offscreen map canvas
    this.mapCanvas = document.createElement('canvas');
    this.mapCanvas.width = this.mapPixelSize;
    this.mapCanvas.height = this.mapPixelSize;
    this.bakeTerrainMap(terrain);
  }

  private bakeTerrainMap(terrain: Terrain): void {
    const { width, depth, heights, splatRgba, minHeight, maxHeight } = terrain.data;
    const mctx = this.mapCanvas.getContext('2d')!;
    const img = mctx.createImageData(width, depth);
    const out = img.data;
    const span = Math.max(1, maxHeight - minHeight);

    for (let iz = 0; iz < depth; iz++) {
      for (let ix = 0; ix < width; ix++) {
        const idx = iz * width + ix;
        const h = heights[idx];
        const p = idx * 4;

        const mud = splatRgba[p] / 255;
        const trail = splatRgba[p + 2] / 255;
        const rock = splatRgba[p + 3] / 255;

        // Subtle topographic shade from elevation + crisp 3m contour lines
        const elevNorm = Math.max(0, Math.min(1, (h - minHeight) / span));
        const contourMod = Math.abs((((h + 50) / 3.0) % 1) - 0.5);
        const contourLine = contourMod < 0.045 ? 1 : 0;

        // Base minimalist Forza-style slate-green translucent palette
        let r = 34 + elevNorm * 32;
        let g = 46 + elevNorm * 36;
        let b = 40 + elevNorm * 30;

        // Subtle rocky ridge highlight
        if (rock > 0.2) {
          const k = Math.min(1, rock);
          r = r * (1 - k * 0.45) + 108 * (k * 0.45);
          g = g * (1 - k * 0.45) + 104 * (k * 0.45);
          b = b * (1 - k * 0.45) + 96 * (k * 0.45);
        }

        // Contour accent
        if (contourLine) {
          r += 14;
          g += 16;
          b += 14;
        }

        // Mud hollows & shallow water puddles (clear blue-teal pools surrounded by earthy brown)
        if (h < terrain.waterLevel) {
          r = 72;
          g = 152;
          b = 184;
        } else if (mud > 0.35) {
          const k = Math.min(1, mud);
          r = r * (1 - k * 0.7) + 115 * (k * 0.7);
          g = g * (1 - k * 0.7) + 86 * (k * 0.7);
          b = b * (1 - k * 0.7) + 64 * (k * 0.7);
        }

        // Winding dirt trails & Spawn Clearing (crisp bright Forza-style trail lines!)
        if (trail > 0.25) {
          const k = Math.min(1, (trail - 0.25) / 0.55);
          r = r * (1 - k) + 216 * k;
          g = g * (1 - k) + 210 * k;
          b = b * (1 - k) + 195 * k;
        }

        out[p] = Math.min(255, Math.round(r));
        out[p + 1] = Math.min(255, Math.round(g));
        out[p + 2] = Math.min(255, Math.round(b));
        out[p + 3] = 230;
      }
    }

    mctx.putImageData(img, 0, 0);
  }

  /**
   * Renders the heading-up rotating circular minimap centered on the Trailfox 4x4.
   */
  public update(carPos: THREE.Vector3, carQuat: THREE.Quaternion): void {
    const ctx = this.ctx;
    const size = this.logicalSize;
    const half = size * 0.5;
    const radius = half - 4;

    ctx.setTransform(this.pixelScale, 0, 0, this.pixelScale, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // Compute car heading yaw in world XZ (+Z = North / 0 rad, +X = West/Left in Three.js RH coords)
    this._forward.set(0, 0, 1).applyQuaternion(carQuat);
    // In canvas top-down coordinates: map +X goes right, map +Z goes down.
    // To rotate world `forward` (`fx, fz`) straight UP (`0, -1`) on the canvas:
    const headingAngle = Math.atan2(this._forward.x, -this._forward.z);

    // Clip to crisp circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.clip();

    // Subtle frosted dark base behind map bounds
    ctx.fillStyle = 'rgba(14, 18, 22, 0.45)';
    ctx.fillRect(0, 0, size, size);

    // Transform so car world position sits at canvas center & car nose points straight UP
    const pxPerMeter = size / this.viewDiameterMeters;
    const carMapX = ((carPos.x + this.worldWidth * 0.5) / this.worldWidth) * this.mapPixelSize;
    const carMapZ = ((carPos.z + this.worldDepth * 0.5) / this.worldDepth) * this.mapPixelSize;
    const scaleToCanvas = (this.worldWidth / this.mapPixelSize) * pxPerMeter;

    ctx.save();
    ctx.translate(half, half);
    // Top-down (+X right, +Z down) rotated by -headingAngle aligns car forward to UP (-Y)
    // while keeping car's left (+X when facing +Z) on the LEFT and car's right (-X) on the RIGHT!
    ctx.rotate(-headingAngle);
    ctx.scale(scaleToCanvas, scaleToCanvas);
    ctx.globalAlpha = 0.84;
    ctx.drawImage(this.mapCanvas, -carMapX, -carMapZ);
    ctx.restore();

    // Subtle radial edge vignette inside the circular radar
    const vig = ctx.createRadialGradient(half, half, radius * 0.62, half, half, radius);
    vig.addColorStop(0, 'rgba(10, 14, 18, 0)');
    vig.addColorStop(1, 'rgba(10, 14, 18, 0.48)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, size, size);

    // Center Trailfox 4x4 directional chevron (pointing straight UP)
    ctx.save();
    ctx.translate(half, half);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 5;
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(6.5, 7);
    ctx.lineTo(0, 3.5);
    ctx.lineTo(-6.5, 7);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = 'rgba(224, 108, 58, 0.95)';
    ctx.stroke();
    ctx.restore();

    ctx.restore(); // end circular clip

    // Thin translucent outer glass ring
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Rotating North ('N') compass marker on the outer bezel!
    // World North (+Z) in screen space (with X flipped & rotated by headingAngle):
    // World (0, +1) -> rotated by headingAngle -> (-sin(h), cos(h)), X-flipped -> (+sin(h), cos(h))
    // Wait: when heading=+Z (headingAngle=PI): (+sin(PI), cos(PI)) = (0, -1) = TOP (12 o'clock)!
    // When turning LEFT toward +X (headingAngle=+PI/2): North (+Z) should move to the RIGHT (3 o'clock = (+1, 0))!
    // Check (+sin(PI/2), cos(PI/2)) = (+1, 0) = 3 o'clock (RIGHT)!! EXACT!
    const nx = half + Math.sin(headingAngle) * (radius - 1);
    const ny = half + Math.cos(headingAngle) * (radius - 1);
    ctx.save();
    ctx.beginPath();
    ctx.arc(nx, ny, 8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(14, 18, 24, 0.78)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 9px Inter, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.5);
    ctx.restore();
  }
}

import * as THREE from 'three';
import { Terrain } from '../terrain/Terrain';

function mapNoise2(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function smoothMapNoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = mapNoise2(ix, iy);
  const b = mapNoise2(ix + 1, iy);
  const c = mapNoise2(ix, iy + 1);
  const d = mapNoise2(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/**
 * Natural 3D hillshaded satellite-relief Minimap & Full Map Viewer baked directly from the
 * live Rolling Hills heightmap & splatmap — showing sunlit ridges, shaded gullies, mottled
 * countryside meadows, organic marshy mud flats, slate-teal shallow creeks, and winding dirt tracks.
 */
export class Minimap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private fullCanvas: HTMLCanvasElement | null = null;
  private fullCtx: CanvasRenderingContext2D | null = null;
  private readonly fullLogicalSize = 512;
  private readonly mapCanvas: HTMLCanvasElement;
  private readonly worldWidth: number;
  private readonly worldDepth: number;
  private readonly logicalSize = 172;
  private readonly pixelScale = 2;
  private readonly mapPixelSize: number;
  /** World meters visible across the circular minimap diameter */
  private readonly viewDiameterMeters = 195;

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
    this.mapPixelSize = terrain.data.width;

    this.mapCanvas = document.createElement('canvas');
    this.mapCanvas.width = terrain.data.width;
    this.mapCanvas.height = terrain.data.depth;
    this.bakeTerrainMap(terrain);
  }

  /**
   * Renders a rich, realistic satellite-relief topographic map with directional NW sun hillshading,
   * organic vegetation mottling, soft damp mud transitions, muted natural river water, and subtle trails.
   */
  private bakeTerrainMap(terrain: Terrain): void {
    const { width, depth, worldWidth, worldDepth, heights, splatRgba, minHeight, maxHeight } = terrain.data;
    const mctx = this.mapCanvas.getContext('2d')!;
    const img = mctx.createImageData(width, depth);
    const out = img.data;
    const span = Math.max(1, maxHeight - minHeight);
    const cellX = worldWidth / Math.max(1, width - 1);
    const cellZ = worldDepth / Math.max(1, depth - 1);

    // Sun coming from upper-left (North-West in North-Up display -> +X, +Z in world coords)
    const sunX = 0.56;
    const sunY = 0.64;
    const sunZ = 0.52;

    for (let iz = 0; iz < depth; iz++) {
      const zm = Math.max(0, iz - 1);
      const zp = Math.min(depth - 1, iz + 1);

      for (let ix = 0; ix < width; ix++) {
        const xm = Math.max(0, ix - 1);
        const xp = Math.min(width - 1, ix + 1);

        const idx = iz * width + ix;
        const h = heights[idx];
        const p = idx * 4;

        // 1. Real 3D Terrain Normal & Directional Hillshade (gives crisp 3D ridges, valleys & gullies!)
        const dhdx = (heights[iz * width + xp] - heights[iz * width + xm]) / ((xp - xm) * cellX);
        const dhdz = (heights[zp * width + ix] - heights[zm * width + ix]) / ((zp - zm) * cellZ);
        const invLen = 1 / Math.sqrt(dhdx * dhdx + 1 + dhdz * dhdz);
        const nx = -dhdx * invLen;
        const ny = invLen;
        const nz = -dhdz * invLen;

        // Exaggerate hillshade gently so rolling hills pop cleanly like a real satellite relief map
        const ndotl = nx * sunX * 1.55 + ny * sunY + nz * sunZ * 1.55;
        const hillshade = Math.max(0.56, Math.min(1.28, 0.44 + ndotl * 0.78));

        // 2. Organic micro-variation (forest canopy mottle + soil texture)
        const nMacro = smoothMapNoise(ix * 0.045, iz * 0.045);
        const nMicro = smoothMapNoise(ix * 0.22, iz * 0.22);
        const elevNorm = Math.max(0, Math.min(1, (h - minHeight) / span));

        const mud = splatRgba[p] / 255;
        const grass = splatRgba[p + 1] / 255;
        const trail = splatRgba[p + 2] / 255;
        const rock = splatRgba[p + 3] / 255;

        // 3. Natural Satellite Biome Base Colors (warm olive countryside, pine groves, weathered rock)
        // Lush meadow / rolling hills (sun-warmed olive-sage transitioning to richer forest green in hollows)
        const forestMottle = nMacro * 0.65 + nMicro * 0.35;
        const gR = 86 + elevNorm * 34 + (forestMottle - 0.5) * 24;
        const gG = 108 + elevNorm * 28 + (forestMottle - 0.5) * 22;
        const gB = 62 + elevNorm * 18 + (forestMottle - 0.5) * 14;

        // Organic damp bottomland mud (earthy olive-brown & dark wet silt — blends softly with hills!)
        const mR = 86 + (nMicro - 0.5) * 18;
        const mG = 72 + (nMicro - 0.5) * 15;
        const mB = 54 + (nMicro - 0.5) * 12;

        // Natural backcountry dirt track (warm dusty ochre/sand — NOT bright MS-Paint white!)
        const tR = 166 + (nMicro - 0.5) * 18;
        const tG = 148 + (nMicro - 0.5) * 16;
        const tB = 118 + (nMicro - 0.5) * 14;

        // Weathered sandstone / mountain rock
        const rR = 132 + elevNorm * 26 + (nMicro - 0.5) * 16;
        const rG = 124 + elevNorm * 24 + (nMicro - 0.5) * 15;
        const rB = 108 + elevNorm * 22 + (nMicro - 0.5) * 14;

        // Smooth physical splat blend
        let r = gR * grass + mR * mud + tR * trail + rR * rock;
        let g = gG * grass + mG * mud + tG * trail + rG * rock;
        let b = gB * grass + mB * mud + tB * trail + rB * rock;

        // Subtle dark pine-grove canopy speckle on gentle grassy hills (matches real tree groves!)
        if (grass > 0.68 && ny > 0.90 && nMacro > 0.52 && nMicro > 0.56) {
          const canopy = Math.min(1, (nMicro - 0.56) * 2.6) * 0.32;
          r *= 1 - canopy * 0.45;
          g *= 1 - canopy * 0.25;
          b *= 1 - canopy * 0.40;
        }

        // Apply 3D sun hillshading to all land surfaces!
        r *= hillshade;
        g *= hillshade;
        b *= hillshade;

        // Ultra-subtle elevation contour threads (4m interval, faint cartographic texture)
        const cMod = Math.abs((((h + 60) / 4.0) % 1) - 0.5);
        if (cMod < 0.028 && ny < 0.992) {
          r *= 0.93;
          g *= 0.93;
          b *= 0.93;
        }

        // Wet darkened shoreline rim just above waterLevel (~0.35m damp silt transition)
        const aboveWater = h - terrain.waterLevel;
        if (aboveWater >= 0 && aboveWater < 0.36) {
          const damp = 1 - aboveWater / 0.36;
          r *= 1 - damp * 0.26;
          g *= 1 - damp * 0.24;
          b *= 1 - damp * 0.20;
        }

        // Natural muted countryside creek water (depth-shaded slate-teal with subtle sunlit bank sheen)
        if (aboveWater < 0) {
          const depthNorm = Math.min(1, -aboveWater / 0.24);
          // Shallow muddy-teal edge -> slightly deeper clear creek blue-slate in center
          const wR = 72 - depthNorm * 22;
          const wG = 104 - depthNorm * 14;
          const wB = 108 + depthNorm * 14;
          const alpha = Math.min(1, 0.52 + depthNorm * 0.48);
          r = r * (1 - alpha) + wR * alpha;
          g = g * (1 - alpha) + wG * alpha;
          b = b * (1 - alpha) + wB * alpha;
        }

        out[p] = Math.max(0, Math.min(255, Math.round(r)));
        out[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
        out[p + 2] = Math.max(0, Math.min(255, Math.round(b)));
        out[p + 3] = 242;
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
    const headingAngle = Math.atan2(this._forward.x, -this._forward.z);

    // Clip to crisp circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = 'rgba(20, 26, 22, 0.65)';
    ctx.fillRect(0, 0, size, size);

    const pxPerMeter = size / this.viewDiameterMeters;
    const carMapX = ((carPos.x + this.worldWidth * 0.5) / this.worldWidth) * this.mapPixelSize;
    const carMapZ = ((carPos.z + this.worldDepth * 0.5) / this.worldDepth) * this.mapPixelSize;
    const scaleToCanvas = (this.worldWidth / this.mapPixelSize) * pxPerMeter;

    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(-headingAngle);
    ctx.scale(scaleToCanvas, scaleToCanvas);
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 0.90;
    ctx.drawImage(this.mapCanvas, -carMapX, -carMapZ);
    ctx.restore();

    // Subtle radial edge vignette inside the circular radar
    const vig = ctx.createRadialGradient(half, half, radius * 0.60, half, half, radius);
    vig.addColorStop(0, 'rgba(10, 14, 18, 0)');
    vig.addColorStop(1, 'rgba(10, 14, 18, 0.52)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, size, size);

    // Center Trailfox 4x4 directional chevron (pointing straight UP)
    ctx.save();
    ctx.translate(half, half);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.68)';
    ctx.shadowBlur = 5;
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(6.5, 7);
    ctx.lineTo(0, 3.5);
    ctx.lineTo(-6.5, 7);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = 'rgba(224, 108, 58, 0.95)';
    ctx.stroke();
    ctx.restore();

    ctx.restore(); // end circular clip

    // Thin translucent outer glass ring
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Rotating North ('N') compass marker on the outer bezel
    const nx = half + Math.sin(headingAngle) * (radius - 1);
    const ny = half + Math.cos(headingAngle) * (radius - 1);
    ctx.save();
    ctx.beginPath();
    ctx.arc(nx, ny, 8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(14, 18, 24, 0.80)';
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

  /**
   * Attaches the square full-map viewer canvas (rendered live whenever the viewer is open).
   */
  public attachFullMapCanvas(canvas: HTMLCanvasElement): void {
    this.fullCanvas = canvas;
    canvas.width = this.fullLogicalSize * 2;
    canvas.height = this.fullLogicalSize * 2;
    this.fullCtx = canvas.getContext('2d');
  }

  /**
   * Renders the complete 768m x 768m Rolling Hills satellite-relief map North-Up (+Z = Top, +X = Left)
   * with live player position, heading arrow, and North compass badge.
   */
  public renderFullMap(carPos: THREE.Vector3, carQuat: THREE.Quaternion): void {
    if (!this.fullCanvas || !this.fullCtx) return;

    const ctx = this.fullCtx;
    const size = this.fullLogicalSize;
    const half = size * 0.5;

    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // Draw the entire 768m x 768m hillshaded satellite map North-Up (+Z = UP, +X = LEFT)
    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(Math.PI);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.mapCanvas, -half, -half, size, size);
    ctx.restore();

    // Soft natural edge shadow
    const vig = ctx.createRadialGradient(half, half, size * 0.38, half, half, size * 0.72);
    vig.addColorStop(0, 'rgba(10, 14, 18, 0)');
    vig.addColorStop(1, 'rgba(10, 14, 18, 0.32)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, size, size);

    // North-Up live vehicle position & heading arrow (+Z = UP, +X = LEFT)
    const carPx = (0.5 - carPos.x / this.worldWidth) * size;
    const carPy = (0.5 - carPos.z / this.worldDepth) * size;
    this._forward.set(0, 0, 1).applyQuaternion(carQuat);
    const arrowAngle = Math.atan2(-this._forward.x, this._forward.z);

    ctx.save();
    ctx.translate(carPx, carPy);
    const halo = ctx.createRadialGradient(0, 0, 2, 0, 0, 20);
    halo.addColorStop(0, 'rgba(74, 222, 128, 0.42)');
    halo.addColorStop(1, 'rgba(74, 222, 128, 0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, 20, 0, Math.PI * 2);
    ctx.fill();

    ctx.rotate(arrowAngle);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.76)';
    ctx.shadowBlur = 7;
    ctx.beginPath();
    ctx.moveTo(0, -13);
    ctx.lineTo(9.5, 10);
    ctx.lineTo(0, 5);
    ctx.lineTo(-9.5, 10);
    ctx.closePath();
    ctx.fillStyle = '#4ade80';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();
    ctx.restore();

    // Crisp North ('N') compass badge at top center
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, 20, 12, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(14, 18, 24, 0.80)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 12px Inter, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', half, 20.5);
    ctx.restore();
  }
}

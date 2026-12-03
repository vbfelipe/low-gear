import * as THREE from 'three';

export type QualityPreference = 'auto' | 'low' | 'medium' | 'high';
export type ResolvedQualityTier = 'low' | 'medium' | 'high';
export type TouchSteeringMode = 'buttons' | 'slider' | 'analog';

export interface QualityPreset {
  tier: ResolvedQualityTier;
  label: string;
  maxPixelRatio: number;
  shadowMapSize: number;
  shadowMapType: THREE.ShadowMapType;
  shadowExtent: number;
  treeCastShadow: boolean;
  treeDensity: number;
  treeLodDistance: number;
  treeMaxDist: number;
  grassDensity: number;
  grassRadius: number;
  maxParticles: number;
  terrainSimpleMode: boolean;
  anisotropyCap: number;
}

const QUALITY_STORAGE_KEY = 'lowgear.quality.v1';
const STEER_MODE_STORAGE_KEY = 'lowgear.touchSteerMode.v1';
const PERF_HUD_STORAGE_KEY = 'lowgear.perfOverlay.v1';

/**
 * Resolves a public/static asset path relative to Vite's `base` (`./` for Capacitor builds).
 */
export function assetUrl(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, '');
  const base = import.meta.env.BASE_URL || './';
  return `${base.endsWith('/') ? base : `${base}/`}${clean}`;
}

/**
 * Detects whether the current runtime is a touch/mobile device (Android Chrome, Capacitor WebView, iOS, tablets).
 */
export function isTouchMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarsePointer = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const noHover = window.matchMedia?.('(hover: none)').matches ?? false;
  const hasTouchPoints = (navigator.maxTouchPoints ?? 0) > 0;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile|Capacitor/i.test(navigator.userAgent || '');
  return coarsePointer || (hasTouchPoints && (noHover || mobileUa)) || mobileUa;
}

export const QUALITY_PRESETS: Record<ResolvedQualityTier, QualityPreset> = {
  low: {
    tier: 'low',
    label: 'Low',
    maxPixelRatio: 1.0,
    shadowMapSize: 512,
    shadowMapType: THREE.BasicShadowMap,
    shadowExtent: 26,
    treeCastShadow: false,
    treeDensity: 0.45,
    treeLodDistance: 38,
    treeMaxDist: 220,
    grassDensity: 0.2,
    grassRadius: 20,
    maxParticles: 64,
    terrainSimpleMode: true,
    anisotropyCap: 2,
  },
  medium: {
    tier: 'medium',
    label: 'Medium',
    maxPixelRatio: 1.35,
    shadowMapSize: 1024,
    shadowMapType: THREE.PCFShadowMap,
    shadowExtent: 32,
    treeCastShadow: true,
    treeDensity: 0.65,
    treeLodDistance: 55,
    treeMaxDist: 285,
    grassDensity: 0.45,
    grassRadius: 30,
    maxParticles: 130,
    terrainSimpleMode: false,
    anisotropyCap: 4,
  },
  high: {
    tier: 'high',
    label: 'High',
    maxPixelRatio: 2.0,
    shadowMapSize: 2048,
    shadowMapType: THREE.PCFSoftShadowMap,
    shadowExtent: 36,
    treeCastShadow: true,
    treeDensity: 0.78,
    treeLodDistance: 85,
    treeMaxDist: 360,
    grassDensity: 0.85,
    grassRadius: 35.4,
    maxParticles: 220,
    terrainSimpleMode: false,
    anisotropyCap: 8,
  },
};

function safeReadStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/private mode errors
  }
}

export function loadTouchSteeringMode(): TouchSteeringMode {
  const v = safeReadStorage(STEER_MODE_STORAGE_KEY);
  if (v === 'slider' || v === 'analog') return v;
  return 'buttons';
}

export function saveTouchSteeringMode(mode: TouchSteeringMode): void {
  safeWriteStorage(STEER_MODE_STORAGE_KEY, mode);
}

export function loadPerfOverlayEnabled(): boolean {
  return safeReadStorage(PERF_HUD_STORAGE_KEY) === '1';
}

export function savePerfOverlayEnabled(enabled: boolean): void {
  safeWriteStorage(PERF_HUD_STORAGE_KEY, enabled ? '1' : '0');
}

/**
 * Centralized Quality & Device Tier Manager.
 * Auto-selects an optimal preset for Android/mobile hardware vs desktop,
 * persists user overrides to localStorage, and notifies subsystems on live tier switches.
 */
export class QualityManager {
  public readonly isMobile: boolean;
  public readonly physicsHz: number;
  public readonly fixedDt: number;
  public readonly maxSubsteps: number;

  private preference: QualityPreference = 'auto';
  private resolvedTier: ResolvedQualityTier;
  private listeners: Array<(preset: QualityPreset, pref: QualityPreference) => void> = [];

  constructor() {
    this.isMobile = isTouchMobileDevice();
    // 60 Hz fixed physics step on mobile saves ~50% CPU/battery; 120 Hz on desktop
    this.physicsHz = this.isMobile ? 60 : 120;
    this.fixedDt = 1 / this.physicsHz;
    this.maxSubsteps = this.isMobile ? 3 : 6;

    const stored = safeReadStorage(QUALITY_STORAGE_KEY);
    if (stored === 'auto' || stored === 'low' || stored === 'medium' || stored === 'high') {
      this.preference = stored;
    }

    this.resolvedTier = this.resolveTier(this.preference);
  }

  private detectAutoTier(): ResolvedQualityTier {
    const cores = navigator.hardwareConcurrency ?? 4;
    const memGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
    const dpr = window.devicePixelRatio ?? 1;

    if (!this.isMobile) {
      return cores <= 4 && memGb <= 4 ? 'medium' : 'high';
    }

    // Mobile auto-tier: conservative on low-core / low-RAM Android devices, Medium on mid/flagship phones
    if (cores <= 4 || memGb <= 3 || dpr < 1.75) {
      return 'low';
    }
    return 'medium';
  }

  private resolveTier(pref: QualityPreference): ResolvedQualityTier {
    return pref === 'auto' ? this.detectAutoTier() : pref;
  }

  public getPreference(): QualityPreference {
    return this.preference;
  }

  public getResolvedTier(): ResolvedQualityTier {
    return this.resolvedTier;
  }

  public getPreset(): QualityPreset {
    return QUALITY_PRESETS[this.resolvedTier];
  }

  public getDisplayBadge(): string {
    const tierLabel = this.getPreset().label;
    return this.preference === 'auto' ? `Auto (${tierLabel})` : tierLabel;
  }

  public setPreference(pref: QualityPreference): QualityPreset {
    this.preference = pref;
    safeWriteStorage(QUALITY_STORAGE_KEY, pref);
    this.resolvedTier = this.resolveTier(pref);
    const preset = this.getPreset();
    for (const fn of this.listeners) {
      fn(preset, this.preference);
    }
    return preset;
  }

  public cyclePreference(): QualityPreset {
    const order: QualityPreference[] = ['auto', 'low', 'medium', 'high'];
    const idx = order.indexOf(this.preference);
    return this.setPreference(order[(idx + 1) % order.length]);
  }

  public onChange(fn: (preset: QualityPreset, pref: QualityPreference) => void): void {
    this.listeners.push(fn);
  }
}

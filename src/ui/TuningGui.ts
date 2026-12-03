import * as THREE from 'three';
import GUI from 'lil-gui';
import {
  DEFAULT_TRAILFOX_TUNING,
  OffroadVehicle,
  VehicleTuningParams,
} from '../vehicle/OffroadVehicle';
import { Terrain, TerrainRenderMode } from '../terrain/Terrain';
import { WaterPlane } from '../terrain/WaterPlane';
import { TireDustSystem } from '../effects/TireDustSystem';
import { FoliageSystem } from '../foliage/FoliageSystem';
import { GrassField } from '../foliage/GrassField';
import { VehicleAudio } from '../audio/VehicleAudio';
import { DEFAULT_WATER_LEVEL } from '../terrain/heightmap';
import {
  QualityManager,
  QualityPreference,
  TouchSteeringMode,
} from '../config/QualityManager';

export interface TeleportTarget {
  label: string;
  x: number;
  z: number;
  yawDeg: number;
}

const TELEPORT_SPOTS: TeleportTarget[] = [
  { label: 'Spawn Clearing', x: 0, z: 0, yawDeg: 0 },
  { label: 'West Mud Bog Park', x: -115, z: 105, yawDeg: -50 },
  { label: 'East Mud Corridor', x: 175, z: 24, yawDeg: -10 },
  { label: 'South Clay Mud Bowl', x: -48, z: -152, yawDeg: -145 },
  { label: 'North Mud Crossing', x: -12, z: 180, yawDeg: 10 },
  { label: 'High Rim Overlook', x: 224, z: 215, yawDeg: -135 },
];

type HandlingPresetKey = 'trail' | 'trophy' | 'crawler' | 'rally';

const HANDLING_PRESETS: Record<HandlingPresetKey, Partial<VehicleTuningParams> & { lowGear?: boolean }> = {
  trail: {
    ...DEFAULT_TRAILFOX_TUNING,
    lowGear: false,
  },
  trophy: {
    springStiffness: 19500,
    dampingCompression: 2200,
    dampingRelaxation: 3900,
    bumpStopStiffness: 76000,
    antiRollFront: 3400,
    antiRollRear: 2800,
    rideHeightOffset: -0.055,
    engineForce: 15600,
    topSpeedKmh: 112,
    frontGrip: 1.3,
    rearGrip: 1.24,
    tireForceArmY: 0.23,
    lowGear: false,
  },
  crawler: {
    springStiffness: 20500,
    dampingCompression: 2400,
    dampingRelaxation: 4400,
    antiRollFront: 900,
    antiRollRear: 800,
    rideHeightOffset: -0.06,
    frontGrip: 1.48,
    rearGrip: 1.46,
    maxSteerDeg: 38,
    lowGear: true,
  },
  rally: {
    springStiffness: 27500,
    dampingCompression: 3200,
    dampingRelaxation: 4800,
    antiRollFront: 6400,
    antiRollRear: 5800,
    rideHeightOffset: -0.03,
    engineForce: 14800,
    frontGrip: 1.34,
    rearGrip: 1.08,
    handbrakeSlipMult: 0.35,
    counterSteerAssist: 0.38,
    tireForceArmY: 0.22,
    lowGear: false,
  },
};

export class TuningGui {
  public readonly gui: GUI;
  private visible = false;
  private readonly uiState: {
    quality: QualityPreference;
    touchControls: boolean;
    touchSteerMode: TouchSteeringMode;
    perfOverlay: boolean;
    handlingPreset: HandlingPresetKey;
    renderMode: TerrainRenderMode;
    waterLevel: number;
    exposure: number;
    windStrength: number;
    showGrid: boolean;
    showContours: boolean;
    wireframe: boolean;
    teleportZone: string;
  };

  constructor(
    vehicle: OffroadVehicle,
    terrain: Terrain,
    waterPlane: WaterPlane,
    foliage: FoliageSystem,
    grassField: GrassField,
    particles: TireDustSystem,
    audio: VehicleAudio,
    renderer: THREE.WebGLRenderer,
    qualityManager: QualityManager,
    callbacks: {
      onTeleport: (x: number, z: number, yawRad: number) => void;
      onMuteChanged?: () => void;
      onTouchControlsToggle?: (enabled: boolean) => void;
      onTouchSteerModeChange?: (mode: TouchSteeringMode) => void;
      onPerfOverlayToggle?: (enabled: boolean) => void;
      getTouchControlsEnabled: () => boolean;
      getTouchSteerMode: () => TouchSteeringMode;
      getPerfOverlayEnabled: () => boolean;
    }
  ) {
    this.gui = new GUI({ title: 'Trailfox 4x4 Dev Tuning', width: 300 });
    // Hidden by default during gameplay (and completely hidden on mobile unless Dev Tuning is toggled)
    this.gui.show(false);

    this.uiState = {
      quality: qualityManager.getPreference(),
      touchControls: callbacks.getTouchControlsEnabled(),
      touchSteerMode: callbacks.getTouchSteerMode(),
      perfOverlay: callbacks.getPerfOverlayEnabled(),
      handlingPreset: 'trail' as HandlingPresetKey,
      renderMode: 'textured' as TerrainRenderMode,
      waterLevel: DEFAULT_WATER_LEVEL,
      exposure: renderer.toneMappingExposure,
      windStrength: foliage.config.windStrength,
      showGrid: true,
      showContours: true,
      wireframe: false,
      teleportZone: 'Spawn Clearing',
    };
    const uiState = this.uiState;

    // 0. Mobile, Quality & Perf QA
    const mobileFolder = this.gui.addFolder('Mobile & Quality');
    mobileFolder
      .add(uiState, 'quality', {
        Auto: 'auto',
        Low: 'low',
        Medium: 'medium',
        High: 'high',
      })
      .name('Quality Tier')
      .onChange((pref: QualityPreference) => {
        qualityManager.setPreference(pref);
      });

    mobileFolder
      .add(uiState, 'touchControls')
      .name('Touch Controls')
      .onChange((v: boolean) => callbacks.onTouchControlsToggle?.(v));

    mobileFolder
      .add(uiState, 'touchSteerMode', {
        'Arrow Buttons': 'buttons',
        'Steering Slider': 'slider',
        'Analog Stick': 'analog',
      })
      .name('Touch Steering')
      .onChange((m: TouchSteeringMode) => callbacks.onTouchSteerModeChange?.(m));

    mobileFolder
      .add(uiState, 'perfOverlay')
      .name('Perf Overlay')
      .onChange((v: boolean) => callbacks.onPerfOverlayToggle?.(v));

    // 1. Foliage, Boulders & Wind (Open by default for Step 3 tuning!)
    const foliageFolder = this.gui.addFolder('Foliage, Boulders & Wind');
    foliageFolder
      .add(foliage.config, 'treeDensity', 0.0, 1.0, 0.05)
      .name('Tree Density')
      .onChange(() => foliage.syncColliderStates());

    foliageFolder
      .add(foliage.config, 'treeLodDistance', 30, 160, 5)
      .name('Tree LOD Dist (m)');

    foliageFolder
      .add(grassField, 'density', 0.0, 1.0, 0.05)
      .name('3D Grass Density');

    foliageFolder
      .add(foliage.config, 'bouldersEnabled')
      .name('Boulders')
      .onChange(() => foliage.syncColliderStates());

    foliageFolder
      .add(uiState, 'windStrength', 0.0, 2.5, 0.05)
      .name('Wind Strength')
      .onChange((v: number) => {
        foliage.config.windStrength = v;
        grassField.windStrength = v;
      });

    // 2. Environment, Render Mode & Teleport
    const envFolder = this.gui.addFolder('Environment & Zones');
    envFolder
      .add(uiState, 'renderMode', {
        'Textured PBR (Splatmap)': 'textured',
        'Graybox (Grid + Topo)': 'graybox',
      })
      .name('Render Mode')
      .onChange((mode: TerrainRenderMode) => {
        terrain.setVisualConfig({ renderMode: mode });
      });

    envFolder
      .add(uiState, 'waterLevel', -1.60, -1.21, 0.01)
      .name('Puddle Level (m)')
      .onChange((lvl: number) => {
        terrain.setWaterLevel(lvl, false);
        waterPlane.setLevel(lvl);
      })
      .onFinishChange((lvl: number) => {
        terrain.setWaterLevel(lvl, true);
      });

    envFolder
      .add(
        uiState,
        'teleportZone',
        TELEPORT_SPOTS.map((s) => s.label)
      )
      .name('Teleport To')
      .onChange((label: string) => {
        const spot = TELEPORT_SPOTS.find((s) => s.label === label);
        if (spot) {
          callbacks.onTeleport(spot.x, spot.z, (spot.yawDeg * Math.PI) / 180);
        }
      });

    envFolder.add(particles, 'enabled').name('Tire Particles');
    envFolder
      .add(uiState, 'exposure', 0.55, 1.55, 0.02)
      .name('HDR Exposure')
      .onChange((v: number) => {
        renderer.toneMappingExposure = v;
      });
    envFolder
      .add(uiState, 'wireframe')
      .name('Terrain Wireframe')
      .onChange((v: boolean) => terrain.setVisualConfig({ wireframe: v }));

    // 3. Vehicle Setup & Suspension
    const suspFolder = this.gui.addFolder('Vehicle & Suspension');
    suspFolder
      .add(uiState, 'handlingPreset', {
        'Balanced Trail 4x4 (Default)': 'trail',
        'Plush Trophy Desert': 'trophy',
        'Rock & Mud Crawler (4L)': 'crawler',
        'Rally Loose Dirt': 'rally',
      })
      .name('Setup Preset')
      .onChange((key: HandlingPresetKey) => {
        const p = HANDLING_PRESETS[key];
        const { lowGear, ...tuningPatch } = p;
        Object.assign(vehicle.params, DEFAULT_TRAILFOX_TUNING, tuningPatch);
        if (lowGear !== undefined) vehicle.lowGear = lowGear;
        vehicle.syncMassProperties();
        this.gui.controllersRecursive().forEach((c) => {
          if (c.object === vehicle.params || c.object === vehicle) c.updateDisplay();
        });
      });

    suspFolder.add(vehicle.params, 'springStiffness', 10000, 48000, 500).name('Spring (N/m)');
    suspFolder.add(vehicle.params, 'dampingCompression', 800, 7000, 50).name('Bump Damp');
    suspFolder.add(vehicle.params, 'dampingRelaxation', 1200, 9000, 50).name('Rebound Damp');
    suspFolder.add(vehicle.params, 'bumpStopStiffness', 10000, 120000, 1000).name('Bump Stop');
    suspFolder
      .add(vehicle.params, 'rideHeightOffset', -0.09, 0.02, 0.005)
      .name('Stance Lift')
      .onChange(() => vehicle.syncMassProperties());
    suspFolder.add(vehicle.params, 'antiRollFront', 0, 12000, 200).name('Front Swaybar');
    suspFolder.add(vehicle.params, 'antiRollRear', 0, 12000, 200).name('Rear Swaybar');
    suspFolder.close();

    // 4. Steering, Grip & Mud Physics
    const steerFolder = this.gui.addFolder('Steering, Grip & Mud');
    steerFolder.add(vehicle.params, 'maxSteerDeg', 20, 44, 1).name('Low-Spd Steer°');
    steerFolder.add(vehicle.params, 'highSpeedSteerDeg', 8, 28, 1).name('Hi-Spd Steer°');
    steerFolder.add(vehicle.params, 'steerSpeed', 2.0, 10.0, 0.2).name('Steer Rate');
    steerFolder.add(vehicle.params, 'counterSteerAssist', 0, 0.7, 0.02).name('Slide Assist');
    steerFolder.add(vehicle.params, 'frontGrip', 0.6, 2.0, 0.02).name('Front Grip');
    steerFolder.add(vehicle.params, 'rearGrip', 0.6, 2.0, 0.02).name('Rear Grip');
    steerFolder.add(vehicle.params, 'mudGripMult', 0.25, 1.0, 0.02).name('Mud Grip Mult');
    steerFolder.add(vehicle.params, 'mudDrag', 0.0, 2.5, 0.05).name('Mud/Water Drag');
    steerFolder.add(vehicle.params, 'tireForceArmY', 0.08, 0.44, 0.01).name('Body Roll Arm');
    steerFolder.close();

    // 5. Drivetrain
    const driveFolder = this.gui.addFolder('4WD Drivetrain');
    driveFolder.add(vehicle, 'fourWheelDrive').name('4WD Engaged (F)').listen();
    driveFolder.add(vehicle, 'lowGear').name('Low-Gear (4L)').listen();
    driveFolder.add(vehicle.params, 'engineForce', 6000, 26000, 200).name('Engine Force');
    driveFolder.add(vehicle.params, 'topSpeedKmh', 50, 150, 2).name('4H Top Km/h');
    driveFolder.add(vehicle.params, 'lowGearTopSpeedKmh', 15, 50, 1).name('4L Top Km/h');
    driveFolder
      .add(vehicle.params, 'mass', 950, 2400, 20)
      .name('Vehicle Mass')
      .onChange(() => vehicle.syncMassProperties());
    driveFolder.close();

    // 6. Web Audio Mixer
    const audioFolder = this.gui.addFolder('Audio');
    audioFolder
      .add(audio.mix, 'muted')
      .name('Mute (M)')
      .listen()
      .onChange(() => {
        audio.syncMix();
        callbacks.onMuteChanged?.();
      });
    audioFolder
      .add(audio.mix, 'masterVolume', 0, 1.2, 0.02)
      .name('Master')
      .onChange(() => audio.syncMix());
    audioFolder
      .add(audio.mix, 'engineVolume', 0, 1.4, 0.02)
      .name('Engine')
      .onChange(() => audio.syncMix());
    audioFolder
      .add(audio.mix, 'tiresVolume', 0, 1.4, 0.02)
      .name('Tires & Terrain')
      .onChange(() => audio.syncMix());
    audioFolder
      .add(audio.mix, 'mechanicalVolume', 0, 1.4, 0.02)
      .name('Mechanical & Impacts')
      .onChange(() => audio.syncMix());
    audioFolder
      .add(audio.mix, 'ambienceVolume', 0, 1.4, 0.02)
      .name('Ambience')
      .onChange(() => audio.syncMix());
    audioFolder.close();
  }

  public syncExternalState(patch: {
    quality?: QualityPreference;
    touchControls?: boolean;
    touchSteerMode?: TouchSteeringMode;
    perfOverlay?: boolean;
  }): void {
    if (patch.quality !== undefined) this.uiState.quality = patch.quality;
    if (patch.touchControls !== undefined) this.uiState.touchControls = patch.touchControls;
    if (patch.touchSteerMode !== undefined) this.uiState.touchSteerMode = patch.touchSteerMode;
    if (patch.perfOverlay !== undefined) this.uiState.perfOverlay = patch.perfOverlay;
    this.gui.controllersRecursive().forEach((c) => c.updateDisplay());
  }

  public toggle(): boolean {
    this.visible = !this.visible;
    this.gui.show(this.visible);
    return this.visible;
  }

  public setVisible(show: boolean): void {
    this.visible = show;
    this.gui.show(show);
  }

  public isVisible(): boolean {
    return this.visible;
  }
}

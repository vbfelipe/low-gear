import GUI from 'lil-gui';
import { DEFAULT_PAJERO_TUNING, PajeroVehicle, VehicleTuningParams } from '../vehicle/PajeroVehicle';
import { Terrain } from '../terrain/Terrain';
import {
  encodeHeightmapToPngDataUrl,
  generateProceduralHeightmap,
  loadHeightmapFromImageUrl,
  TerrainPreset,
} from '../terrain/heightmap';

export interface TeleportTarget {
  label: string;
  x: number;
  z: number;
  yawDeg: number;
}

const TELEPORT_SPOTS: TeleportTarget[] = [
  { label: 'Spawn Pad', x: 0, z: 0, yawDeg: 0 },
  { label: 'Washboard Strip', x: 0, z: 18, yawDeg: 0 },
  { label: 'Tabletop Jumps', x: 0, z: 66, yawDeg: 0 },
  { label: 'Mogul Field', x: 24, z: 0, yawDeg: 90 },
  { label: 'Crater Drift Bowl', x: -16, z: -60, yawDeg: -135 },
  { label: 'East Climb Ridge', x: 84, z: 0, yawDeg: 90 },
];

type HandlingPresetKey = 'trail' | 'trophy' | 'crawler' | 'rally';

const HANDLING_PRESETS: Record<HandlingPresetKey, Partial<VehicleTuningParams> & { lowGear?: boolean }> = {
  trail: {
    ...DEFAULT_PAJERO_TUNING,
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
    antiRollFront: 900, // Disconnected sway bar for maximum axle articulation!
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
  private visible = true;

  constructor(
    vehicle: PajeroVehicle,
    terrain: Terrain,
    callbacks: {
      onTeleport: (x: number, z: number, yawRad: number) => void;
      onTerrainRebuilt: () => void;
      onOpenFilePicker: () => void;
    }
  ) {
    this.gui = new GUI({ title: 'Pajero & Terrain Tuning', width: 295 });

    const uiState = {
      handlingPreset: 'trail' as HandlingPresetKey,
      terrainSource: 'png' as 'png' | TerrainPreset,
      seed: 42,
      heightScale: 1.0,
      showGrid: true,
      showContours: true,
      wireframe: false,
      teleportZone: 'Spawn Pad',
      loadCustomPng: () => callbacks.onOpenFilePicker(),
      exportPng: () => {
        const url = encodeHeightmapToPngDataUrl(terrain.data);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'low-gear-heightmap.png';
        a.click();
      },
    };

    // 1. Quick Presets & Teleport
    const quickFolder = this.gui.addFolder('Quick Setup & Zones');
    quickFolder
      .add(uiState, 'handlingPreset', {
        'Balanced Trail 4x4 (Default)': 'trail',
        'Plush Trophy Desert': 'trophy',
        'Rock Crawler (Flex + 4L)': 'crawler',
        'Rally Loose Dirt': 'rally',
      })
      .name('Setup Preset')
      .onChange((key: HandlingPresetKey) => {
        const p = HANDLING_PRESETS[key];
        const { lowGear, ...tuningPatch } = p;
        Object.assign(vehicle.params, DEFAULT_PAJERO_TUNING, tuningPatch);
        if (lowGear !== undefined) vehicle.lowGear = lowGear;
        vehicle.syncMassProperties();
        this.gui.controllersRecursive().forEach((c) => {
          if (c.object === vehicle.params || c.object === vehicle) c.updateDisplay();
        });
      });

    quickFolder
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

    // 2. Suspension Tuning (Open by default since Step 1 focuses on suspension feel!)
    const suspFolder = this.gui.addFolder('Suspension');
    suspFolder
      .add(vehicle.params, 'springStiffness', 10000, 48000, 500)
      .name('Spring (N/m)');
    suspFolder
      .add(vehicle.params, 'dampingCompression', 800, 7000, 50)
      .name('Bump Damp');
    suspFolder
      .add(vehicle.params, 'dampingRelaxation', 1200, 9000, 50)
      .name('Rebound Damp');
    suspFolder
      .add(vehicle.params, 'bumpStopStiffness', 10000, 120000, 1000)
      .name('Bump Stop');
    suspFolder
      .add(vehicle.params, 'rideHeightOffset', -0.09, 0.02, 0.005)
      .name('Stance Lift')
      .onChange(() => vehicle.syncMassProperties());
    suspFolder
      .add(vehicle.params, 'antiRollFront', 0, 12000, 200)
      .name('Front Swaybar');
    suspFolder
      .add(vehicle.params, 'antiRollRear', 0, 12000, 200)
      .name('Rear Swaybar');

    // 3. Steering & Tires
    const steerFolder = this.gui.addFolder('Steering & Grip');
    steerFolder.add(vehicle.params, 'maxSteerDeg', 20, 44, 1).name('Low-Spd Steer°');
    steerFolder.add(vehicle.params, 'highSpeedSteerDeg', 8, 28, 1).name('Hi-Spd Steer°');
    steerFolder.add(vehicle.params, 'steerSpeed', 2.0, 10.0, 0.2).name('Steer Rate');
    steerFolder.add(vehicle.params, 'counterSteerAssist', 0, 0.7, 0.02).name('Slide Assist');
    steerFolder.add(vehicle.params, 'frontGrip', 0.6, 2.0, 0.02).name('Front Grip');
    steerFolder.add(vehicle.params, 'rearGrip', 0.6, 2.0, 0.02).name('Rear Grip');
    steerFolder.add(vehicle.params, 'tireForceArmY', 0.08, 0.44, 0.01).name('Body Roll Arm');
    steerFolder.close();

    // 4. Drivetrain
    const driveFolder = this.gui.addFolder('4WD Drivetrain');
    driveFolder.add(vehicle, 'lowGear').name('Low-Gear (4L)').listen();
    driveFolder.add(vehicle.params, 'engineForce', 6000, 26000, 200).name('Engine Force');
    driveFolder.add(vehicle.params, 'topSpeedKmh', 50, 150, 2).name('4H Top Km/h');
    driveFolder.add(vehicle.params, 'lowGearTopSpeedKmh', 15, 50, 1).name('4L Top Km/h');
    driveFolder
      .add(vehicle.params, 'mass', 950, 2400, 20)
      .name('Vehicle Mass')
      .onChange(() => vehicle.syncMassProperties());
    driveFolder.close();

    // 5. Graybox Terrain & Heightmap
    const terrainFolder = this.gui.addFolder('Heightmap & Terrain');
    const applyTerrainSource = async () => {
      if (uiState.terrainSource === 'png') {
        const hm = await loadHeightmapFromImageUrl('/heightmaps/offroad_graybox.png');
        if (uiState.heightScale !== 1.0) {
          for (let i = 0; i < hm.heights.length; i++) hm.heights[i] *= uiState.heightScale;
        }
        terrain.rebuild(hm);
      } else {
        const hm = generateProceduralHeightmap({
          preset: uiState.terrainSource,
          seed: uiState.seed,
          heightScale: uiState.heightScale,
        });
        terrain.rebuild(hm);
      }
      callbacks.onTerrainRebuilt();
    };

    terrainFolder
      .add(uiState, 'terrainSource', {
        'Heightmap PNG (offroad_graybox.png)': 'png',
        'Procedural: Off-Road Playground': 'playground',
        'Procedural: Desert Dunes': 'dunes',
        'Procedural: Mogul Field': 'moguls',
        'Procedural: Rolling Hills': 'hills',
      })
      .name('Source')
      .onChange(() => {
        void applyTerrainSource();
      });

    terrainFolder
      .add(uiState, 'seed', 1, 999, 1)
      .name('Noise Seed')
      .onFinishChange(() => {
        if (uiState.terrainSource === 'png') uiState.terrainSource = 'playground';
        void applyTerrainSource();
      });

    terrainFolder
      .add(uiState, 'heightScale', 0.3, 2.2, 0.05)
      .name('Elevation Scale')
      .onFinishChange(() => {
        void applyTerrainSource();
      });

    terrainFolder
      .add(uiState, 'showGrid')
      .name('1m / 10m Grid')
      .onChange((v: boolean) => terrain.setVisualConfig({ showGrid: v }));
    terrainFolder
      .add(uiState, 'showContours')
      .name('Topo Contours')
      .onChange((v: boolean) => terrain.setVisualConfig({ showContours: v }));
    terrainFolder
      .add(uiState, 'wireframe')
      .name('Wireframe')
      .onChange((v: boolean) => terrain.setVisualConfig({ wireframe: v }));

    terrainFolder.add(uiState, 'loadCustomPng').name('Load Custom PNG/JPG...');
    terrainFolder.add(uiState, 'exportPng').name('Download Heightmap PNG');
    terrainFolder.close();
  }

  public toggle(): void {
    this.visible = !this.visible;
    this.gui.show(this.visible);
  }
}

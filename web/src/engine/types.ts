export interface WorldBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface HeroDescriptor {
  entityId: number;
  key: string;
  npcName: string;
  playerId: number;
  playerSlot: number;
  playerName: string;
  team: number; // 2=Radiant, 3=Dire
  heroId: number;
}

export interface BuildingDescriptor {
  entityId: number;
  name: string;
  kind: string;
  team: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  maxHp: number;
}

export interface ChunkIndexEntry {
  index: number;
  from: number;
  to: number;
  frames: number;
  file: string;
}

export interface TimelineMarker {
  t: number;
  kind: string;
  team: number;
  label: string;
  x?: number;
  y?: number;
  z?: number;
  actor?: string;
  target?: string;
}

export interface GoldPoint {
  minute: number;
  radiant: number;
  dire: number;
  lead: number;
}

export interface ReplayStats {
  totalFrames: number;
  totalEntitiesTracked: number;
  projectileCount: number;
  particleCount?: number;
  combatEventCount: number;
  pingCount: number;
  treeEventCount: number;
  sourceFormat: string;
  demFile?: string;
  demBytes?: number;
  extractedAt: string;
}

export interface ReplayManifest {
  schema: string;
  matchId: number;
  mapName: string;
  gameMode: number;
  gameWinner: number;
  startTime: number;
  endTime: number;
  duration: number;
  gameStartRaw: number;
  tickInterval: number;
  sampleHz: number;
  chunkDurationSec: number;
  hasFull3D: boolean;
  hasVisionMask: boolean;
  worldBounds: WorldBounds;
  heroes: HeroDescriptor[];
  buildings: BuildingDescriptor[];
  stringTable: string[];
  chunks: ChunkIndexEntry[];
  timeline: TimelineMarker[];
  goldGraph: GoldPoint[];
  stats: ReplayStats;
}

// [nameIdx, level, cooldownRemainingTenths, cooldownTotalTenths]
export type AbilitySnap = [number, number, number, number];

// [slotIndex, cooldownRemainingTenths, cooldownTotalTenths]; only slots actually cooling down.
export type ItemCooldown = [number, number, number];

export interface EntityFrame {
  id: number;
  k: 'H' | 'I' | 'B' | 'C' | 'N' | 'W' | 'K' | 'S' | 'R' | string;
  n: number;
  tm: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  hp: number;
  mhp: number;
  mp?: number;
  mmp?: number;
  lv?: number;
  al: number;
  vis?: number;
  st?: number;
  act?: number;
  nw?: number;
  lh?: number;
  dn?: number;
  kl?: number;
  dt?: number;
  as?: number;
  it?: number[];
  ab?: AbilitySnap[];
  icd?: ItemCooldown[];
}

export interface ReplayFrame {
  t: number;
  day: boolean;
  tod: number;
  rScore: number;
  dScore: number;
  entities: EntityFrame[];
}

export interface ProjectileEvent {
  handle: number;
  type: 'linear' | 'tracking';
  tStart: number;
  tEnd: number;
  srcId?: number;
  tgtId?: number;
  sx: number;
  sy: number;
  sz: number;
  vx?: number;
  vy?: number;
  tx?: number;
  ty?: number;
  tz?: number;
  speed?: number;
  radius?: number;
  distance?: number;
  isAttack?: boolean;
  team?: number;
  nameIdx?: number;
  /** stringTable index of the projectile's real Source 2 `.vpcf` particle system. */
  vpcf?: number;
}

export interface SpatialEvent {
  t: number;
  type: string;
  actorIdx: number;
  targetIdx: number;
  abilityIdx: number;
  x: number;
  y: number;
  z: number;
  team?: number;
  value?: number;
}

export interface PingEvent {
  t: number;
  playerId: number;
  team: number;
  x: number;
  y: number;
  z: number;
  pingType: number;
  direct: boolean;
}

export interface TreeEvent {
  t: number;
  action: 'cut' | 'spawn' | 'remove';
  id?: number;
  x: number;
  y: number;
  z: number;
}

/**
 * One Source 2 particle effect instance (spell / item VFX).
 * `h` = stringTable index of the particle type hash, `ab` = stringTable index of the
 * correlated ability/item name (-1 when unknown). `cp` = [controlPoint, x, y, z],
 * `ce` = [controlPoint, entityId] for control points that follow an entity.
 */
export interface ParticleEvent {
  idx: number;
  t0: number;
  t1: number;
  h: number;
  ab: number;
  own?: number;
  tm?: number;
  at: number;
  ox?: number;
  oy?: number;
  oz?: number;
  cp?: number[][];
  ce?: number[][];
}

export interface ReplayChunk {
  index: number;
  from: number;
  to: number;
  frames: ReplayFrame[];
  projectiles: ProjectileEvent[];
  events: SpatialEvent[];
  pings: PingEvent[];
  trees: TreeEvent[];
  particles?: ParticleEvent[];
}

export interface MapTransformConfig {
  scale: number;
  heightScale: number;
  modelScale: number;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  rotYDeg: number;
  flipZ: boolean;
  useReplayZ: boolean;
}

export interface ModelAssetSpec {
  model: string;
  scale?: number;
  yawOffsetDeg?: number;
  yOffset?: number;
  autoDiscovered?: boolean;
  clips?: {
    idle?: string;
    move?: string;
    attack?: string;
    cast?: string;
    death?: string;
  };
}

export interface AssetManifest {
  schema: string;
  assetsDir: string;
  map: {
    model: string | null;
    minimapTexture: string | null;
    heightmap: string | null;
    treesModel?: string | null;
    treesData?: string | null;
    discoveredFiles?: string[];
    transform: MapTransformConfig;
  };
  heroes: Record<string, ModelAssetSpec>;
  buildings: Record<string, ModelAssetSpec>;
  units: Record<string, ModelAssetSpec>;
  wards: Record<string, ModelAssetSpec>;
}

export type VisionMode = 'all' | 'radiant' | 'dire';
export type CameraPreset = 'dota' | 'cinematic' | 'topdown';

export interface SceneLayers {
  creeps: boolean;
  wards: boolean;
  visionRings: boolean;
  projectiles: boolean;
  spells: boolean;
  trails: boolean;
  nameplates: boolean;
  grid: boolean;
  trees: boolean;
  /** Plays the game's Source 2 sounds for replay events (see `ReplayAudio.ts`). */
  audio: boolean;
}

export interface InterpolatedProjectile {
  key: string;
  type: 'linear' | 'tracking';
  x: number;
  y: number;
  z: number;
  yaw: number;
  radius: number;
  isAttack: boolean;
  team: number;
  progress: number;
  name: string;
  srcName?: string;
  /** Real Source 2 `.vpcf` path for this projectile (when resolved from the replay). */
  vpcf?: string;
  srcId?: number;
  tgtId?: number;
  /** Launch position (Dota world units). */
  sx: number;
  sy: number;
  sz: number;
  /** Current destination (live target position for tracking projectiles). */
  tx: number;
  ty: number;
  tz: number;
  vx?: number;
  vy?: number;
  speed?: number;
  tStart: number;
}

export interface InterpolatedState {
  t: number;
  day: boolean;
  tod: number;
  rScore: number;
  dScore: number;
  entities: EntityFrame[];
  entityMap: Map<number, EntityFrame>;
  projectiles: InterpolatedProjectile[];
  activeParticles: ParticleEvent[];
  activeEvents: Array<SpatialEvent & { age: number }>;
  activePings: Array<PingEvent & { age: number }>;
  cutTrees: TreeEvent[];
}

export interface ProjectedPlate {
  id: number;
  k: string;
  name: string;
  rawName: string;
  team: number;
  screenX: number;
  screenY: number;
  hp: number;
  mhp: number;
  mp: number;
  mmp: number;
  lv: number;
  st: number;
  selected: boolean;
}

export interface ReplayListItem {
  id: string;
  matchId: number;
  mapName: string;
  duration: number;
  sampleHz: number;
  hasFull3D: boolean;
  hasVisionMask: boolean;
  gameWinner: number;
  heroes: HeroDescriptor[];
  chunks: number;
  stats: ReplayStats;
  hasOriginalDem: boolean;
}

export interface ReplayJob {
  jobId: string;
  replayId: string;
  matchId: number;
  kind: 'download' | 'upload';
  status: 'running' | 'done' | 'failed';
  stage: string;
  message: string;
  bytes: number;
  totalBytes: number | null;
  edgeIp?: string | null;
  speedBps?: number;
  error?: string | null;
  summary?: Record<string, unknown> | null;
}

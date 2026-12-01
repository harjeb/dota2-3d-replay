import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { AssetManager, type AssetLoadReport, type BoundInstance } from './AssetManager';
import { CameraController } from './CameraController';
import { DEFAULT_TRANSFORM, dotaToScene, dotaYawToSceneRotY } from './CoordinateSystem';
import { FogOfWarSystem } from './FogOfWar';
import { createProceduralEntity, type ProceduralEntityRig } from './ProceduralModels';
import { ProceduralTerrain } from './ProceduralTerrain';
import { ReplayAudioSystem } from './ReplayAudio';
import { SpellEffectsSystem } from './SpellEffects';
import type {
  AssetManifest,
  CameraPreset,
  EntityFrame,
  InterpolatedState,
  MapTransformConfig,
  ProjectedPlate,
  ReplayManifest,
  SceneLayers,
  VisionMode,
} from './types';

interface SceneEntityRecord {
  id: number;
  kind: string;
  name: string;
  team: number;
  root: THREE.Group;
  procedural: ProceduralEntityRig | null;
  custom: BoundInstance | null;
  trailLine?: THREE.Line;
  trailPts: THREE.Vector3[];
  lastTrailTime: number;
}

export interface SceneCallbacks {
  onSelectEntity?: (id: number | null) => void;
  onPlatesUpdate?: (plates: ProjectedPlate[]) => void;
  onAssetReport?: (report: AssetLoadReport) => void;
}

/**
 * Complete Three.js WebGL 3D Dota 2 Replay Engine.
 * Manages lighting (Day/Night cycle), custom or procedural 3D map, dynamic Fog of War,
 * rigged custom glTF or procedural 3D entities, projectiles, spell ripples, pings,
 * trails, raycasting unit selection, and 3D->2D HUD plate projection.
 */
export class ReplayScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly cameraCtrl: CameraController;
  public readonly assets: AssetManager;

  private terrain: ProceduralTerrain;
  private customMapHolder = new THREE.Group();
  private customTreesGroup = new THREE.Group();
  private customTreeMeshes: Array<{
    mesh: THREE.InstancedMesh;
    entries: Array<{ x: number; y: number; z: number; yaw: number; scale: number; cut: boolean }>;
  }> = [];
  private fog: FogOfWarSystem;
  private entitiesGroup = new THREE.Group();
  private trailsGroup = new THREE.Group();
  private spellFx = new SpellEffectsSystem();
  private audio = new ReplayAudioSystem();
  private heroKeyById = new Map<number, string>();

  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private rimLight: THREE.DirectionalLight;
  private envRT: THREE.WebGLRenderTarget | null = null;

  private entities = new Map<number, SceneEntityRecord>();

  private transform: MapTransformConfig = { ...DEFAULT_TRANSFORM };
  private layers: SceneLayers = {
    creeps: true,
    wards: true,
    visionRings: true,
    projectiles: true,
    spells: true,
    trails: true,
    nameplates: true,
    grid: false,
    trees: true,
    audio: true,
  };
  private selectedEntityId: number | null = null;
  private followEntityId: number | null = null;
  private manifest: ReplayManifest | null = null;
  private lastState: InterpolatedState | null = null;
  private callbacks: SceneCallbacks;

  private raycaster = new THREE.Raycaster();
  private pointerDownPos = { x: 0, y: 0 };
  private clock = new THREE.Clock();
  private rafId = 0;
  private disposed = false;
  private plateTick = 0;

  constructor(container: HTMLElement, callbacks: SceneCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x101824);
    this.scene.fog = new THREE.Fog(0x101824, 260, 620);

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(44, w / h, 0.5, 600);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const gl = this.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const glRenderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : '';
    const isSoftwareGL = /swiftshader|llvmpipe|softpipe|mesa offscreen/i.test(glRenderer);
    this.renderer.shadowMap.enabled = !isSoftwareGL;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.28;
    container.appendChild(this.renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRT.texture;
    (this.scene as THREE.Scene & { environmentIntensity?: number }).environmentIntensity = 0.32;
    pmrem.dispose();

    // Three-point outdoor lighting that shifts between Dota Day & Night
    this.hemiLight = new THREE.HemisphereLight(0xdbeaff, 0x465264, 1.05);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff3dc, 1.75);
    this.sunLight.position.set(-60, 110, 65);
    this.sunLight.castShadow = !isSoftwareGL;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.left = -105;
    this.sunLight.shadow.camera.right = 105;
    this.sunLight.shadow.camera.top = 105;
    this.sunLight.shadow.camera.bottom = -105;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 260;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);

    this.rimLight = new THREE.DirectionalLight(0x8ab8eb, 0.58);
    this.rimLight.position.set(70, 50, -70);
    this.scene.add(this.rimLight);

    this.terrain = new ProceduralTerrain(this.transform);
    this.scene.add(this.terrain.group);
    this.scene.add(this.customMapHolder);

    this.fog = new FogOfWarSystem(this.transform);
    this.scene.add(this.fog.mesh);

    this.scene.add(this.trailsGroup);
    this.scene.add(this.entitiesGroup);
    this.scene.add(this.spellFx.group);

    this.cameraCtrl = new CameraController(this.camera, this.renderer.domElement, this.transform);
    this.assets = new AssetManager(() => this.onAssetsReloaded());
    this.audio.setEnabled(this.layers.audio);

    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('resize', this.onResize);

    this.startLoop();
  }

  setReplayManifest(manifest: ReplayManifest | null) {
    this.manifest = manifest;
    this.heroKeyById = new Map((manifest?.heroes ?? []).map((h) => [h.entityId, h.key]));
    this.audio.loadForHeroes((manifest?.heroes ?? []).map((h) => h.key));
    this.clearEntities();
    this.selectedEntityId = null;
    this.followEntityId = null;
    if (manifest?.heroes?.[0]) {
      this.cameraCtrl.focusDotaPos(0, 0, 200, true);
    }
  }

  async applyAssetManifest(assetManifest: AssetManifest): Promise<AssetLoadReport> {
    this.setMapTransform(assetManifest.map.transform);
    const report = await this.assets.setManifest(assetManifest);
    this.callbacks.onAssetReport?.(report);
    return report;
  }

  private onAssetsReloaded() {
    // Swap between custom user 3D map and procedural terrain
    this.customMapHolder.clear();
    this.customTreesGroup.clear();
    this.customTreeMeshes = [];
    const customMap = this.assets.getCustomMap();
    if (customMap) {
      this.customMapHolder.add(customMap);
      this.rebuildCustomTrees();
      this.customMapHolder.add(this.customTreesGroup);
      this.applyCustomMapTransform();
      this.terrain.group.visible = false;
    } else {
      this.terrain.group.visible = true;
    }
    // Rebuild entities so newly provided custom hero/unit/building models take effect immediately
    this.clearEntities();
    if (this.lastState) {
      this.syncState(this.lastState, 0);
    }
    this.callbacks.onAssetReport?.(this.assets.getReport());
  }

  private rebuildCustomTrees() {
    this.customTreesGroup.clear();
    this.customTreeMeshes = [];
    const trees = this.assets.getCustomTrees();
    if (!trees) return;

    const byType = new Map<string, Array<{ x: number; y: number; z: number; yaw: number; scale: number; cut: boolean }>>();
    for (const [dx, dy, dz, yaw, sc, tidx] of trees.instances) {
      const tname = trees.types[tidx];
      if (!tname || !trees.palette.has(tname)) continue;
      let arr = byType.get(tname);
      if (!arr) {
        arr = [];
        byType.set(tname, arr);
      }
      arr.push({ x: dx, y: dy, z: dz, yaw, scale: sc, cut: false });
    }

    const dummy = new THREE.Object3D();
    for (const [tname, entries] of byType) {
      const item = trees.palette.get(tname);
      if (!item || entries.length === 0) continue;
      const inst = new THREE.InstancedMesh(item.geometry, item.material, entries.length);
      inst.castShadow = false;
      inst.receiveShadow = true;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        // Map_dota space is Source 2 Hammer units right-handed: (dx, dz, -dy)
        dummy.position.set(e.x, e.z, -e.y);
        dummy.rotation.set(0, (-e.yaw * Math.PI) / 180, 0);
        dummy.scale.setScalar(e.scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.customTreesGroup.add(inst);
      this.customTreeMeshes.push({ mesh: inst, entries });
    }
    this.customTreesGroup.visible = this.layers.trees;
  }

  private syncCustomCutTrees(cutEvents: Array<{ x: number; y: number; action: string }>) {
    if (this.customTreeMeshes.length === 0) return;
    const dummy = new THREE.Object3D();
    for (const bucket of this.customTreeMeshes) {
      let dirty = false;
      for (let i = 0; i < bucket.entries.length; i++) {
        const e = bucket.entries[i];
        let isCut = false;
        for (const ev of cutEvents) {
          if (ev.action === 'cut' && Math.hypot(ev.x - e.x, ev.y - e.y) < 160) {
            isCut = true;
            break;
          }
        }
        if (isCut !== e.cut) {
          e.cut = isCut;
          dirty = true;
          dummy.position.set(e.x, e.z, -e.y);
          dummy.rotation.set(0, (-e.yaw * Math.PI) / 180, 0);
          dummy.scale.setScalar(isCut ? 0.001 : e.scale);
          dummy.updateMatrix();
          bucket.mesh.setMatrixAt(i, dummy.matrix);
        }
      }
      if (dirty) {
        bucket.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  setMapTransform(t: MapTransformConfig) {
    this.transform = { ...t };
    this.terrain.applyTransform(this.transform);
    this.fog.applyTransform(this.transform);
    this.cameraCtrl.setTransform(this.transform);
    this.applyCustomMapTransform();
    if (this.lastState) {
      this.syncState(this.lastState, 0);
    }
  }

  private applyCustomMapTransform() {
    const s = (this.transform.scale || 0.01) * (this.transform.modelScale || 1.0);
    this.customMapHolder.scale.set(s, (this.transform.heightScale || 0.01) * (this.transform.modelScale || 1.0), s);
    this.customMapHolder.position.set(this.transform.offsetX, this.transform.offsetY, this.transform.offsetZ);
    this.customMapHolder.rotation.y = (this.transform.rotYDeg * Math.PI) / 180;
  }

  setLayers(layers: SceneLayers) {
    this.layers = { ...layers };
    this.terrain.setGridVisible(layers.grid);
    this.terrain.setTreesVisible(layers.trees);
    this.customTreesGroup.visible = layers.trees;
    this.trailsGroup.visible = layers.trails;
    this.spellFx.group.visible = layers.spells || layers.projectiles;
    if (!layers.spells && !layers.projectiles) this.spellFx.clear();
    this.audio.setEnabled(layers.audio);
    if (this.lastState) {
      this.syncState(this.lastState, 0);
    }
  }

  setVisionMode(mode: VisionMode) {
    this.fog.setMode(mode);
    if (this.lastState) {
      this.syncState(this.lastState, 0);
    }
  }

  setSelectedEntity(id: number | null) {
    this.selectedEntityId = id;
    for (const [eid, rec] of this.entities) {
      if (rec.procedural) {
        rec.procedural.selectionRing.visible = eid === id;
      }
    }
  }

  setFollowEntity(id: number | null) {
    this.followEntityId = id;
  }

  setCameraPreset(preset: CameraPreset) {
    if (preset === 'topdown') this.followEntityId = null;
    this.cameraCtrl.setPreset(preset);
  }

  focusDota(x: number, y: number, z = 256, immediate = false) {
    this.followEntityId = null;
    this.cameraCtrl.focusDotaPos(x, y, z, immediate);
  }

  clearTrails() {
    for (const rec of this.entities.values()) {
      rec.trailPts = [];
      if (rec.trailLine) {
        rec.trailLine.geometry.setFromPoints([]);
      }
    }
  }

  private clearEntities() {
    this.spellFx.clear();
    for (const rec of this.entities.values()) {
      this.entitiesGroup.remove(rec.root);
      if (rec.trailLine) this.trailsGroup.remove(rec.trailLine);
    }
    this.entities.clear();
  }

  /** Pushes an interpolated frame state into the 3D WebGL scene. */
  syncState(state: InterpolatedState, dt = 0.016) {
    const prevStateT = this.lastState?.t ?? state.t;
    const animDt =
      dt > 0 ? dt : state.t > prevStateT && state.t - prevStateT <= 0.6 ? state.t - prevStateT : 0;
    this.lastState = state;
    const strings = this.manifest?.stringTable ?? [];
    const hasVisionMask = Boolean(this.manifest?.hasVisionMask);

    // 1. Dynamic Day/Night atmosphere lighting (keep night moonlit & crisp, clearly distinct from Fog-of-War)
    const targetSunInt = state.day ? 1.75 : 1.18;
    const targetHemiInt = state.day ? 1.05 : 0.82;
    const targetRimInt = state.day ? 0.58 : 0.65;
    this.sunLight.intensity += (targetSunInt - this.sunLight.intensity) * 0.08;
    this.hemiLight.intensity += (targetHemiInt - this.hemiLight.intensity) * 0.08;
    this.rimLight.intensity += (targetRimInt - this.rimLight.intensity) * 0.08;
    this.sunLight.color.setHex(state.day ? 0xfff3dc : 0xa8c8f5);
    this.hemiLight.color.setHex(state.day ? 0xdbeaff : 0x9bbce8);
    this.hemiLight.groundColor.setHex(state.day ? 0x465264 : 0x354357);

    // 2. Sync dynamic cut trees & Fog of War
    this.terrain.syncCutTrees(state.cutTrees);
    this.syncCustomCutTrees(state.cutTrees);
    this.fog.update(state.entities, state.day, strings);

    // 3. Sync all 3D entities (heroes, illusions, buildings, creeps, neutrals, wards, couriers, summons, runes)
    const activeIds = new Set<number>();
    const posBuf = new THREE.Vector3();

    for (const e of state.entities) {
      if ((e.k === 'C' || e.k === 'N' || e.k === 'S') && !this.layers.creeps) continue;
      if (e.k === 'W' && !this.layers.wards) continue;

      const visibleInFog = this.fog.isEntityVisible(e, state.entities, state.day, strings, hasVisionMask);
      const name = strings[e.n] ?? `entity_${e.id}`;
      activeIds.add(e.id);

      let rec = this.entities.get(e.id);
      // Source 2 reuses entity indices: a different unit (e.g. a new neutral species) needs a fresh model.
      if (rec && (rec.name !== name || rec.kind !== e.k)) {
        this.entitiesGroup.remove(rec.root);
        if (rec.trailLine) this.trailsGroup.remove(rec.trailLine);
        this.entities.delete(e.id);
        rec = undefined;
      }
      if (!rec) {
        rec = this.createEntityRecord(e, name);
        this.entities.set(e.id, rec);
        this.entitiesGroup.add(rec.root);
      }

      dotaToScene(e.x, e.y, e.z, this.transform, posBuf);
      rec.root.position.copy(posBuf);
      const yawOffset = rec.custom?.spec.yawOffsetDeg ?? 0;
      rec.root.rotation.y = dotaYawToSceneRotY(e.yaw, this.transform, yawOffset);

      const isDead = e.al === 0;
      rec.root.visible = visibleInFog && !(isDead && e.k !== 'B' && e.k !== 'H');

      if (rec.custom) {
        AssetManager.setActivity(rec.custom, e.act ?? 0);
        if (rec.custom.mixer && animDt > 0) rec.custom.mixer.update(animDt);
      } else if (rec.procedural) {
        rec.procedural.selectionRing.visible = e.id === this.selectedEntityId;
        if (rec.procedural.visionRing) {
          rec.procedural.visionRing.visible = this.layers.visionRings && visibleInFog;
        }
        // Subtle procedural motion feedback (walk bob / attack lunge / dead rubble scale)
        if (isDead) {
          rec.procedural.body.scale.set(1, e.k === 'B' ? 0.18 : 0.25, 1);
          rec.procedural.body.position.y = 0;
        } else {
          rec.procedural.body.scale.set(1, 1, 1);
          if (e.act === 1) {
            rec.procedural.body.position.y = Math.abs(Math.sin(state.t * 9 + e.id)) * 0.18;
          } else if (e.act === 2 || e.act === 3) {
            rec.procedural.body.position.y = Math.abs(Math.sin(state.t * 14 + e.id)) * 0.28;
          } else {
            rec.procedural.body.position.y = 0;
          }
        }
      }

      // Hero movement trails
      if (e.k === 'H' && rec.trailLine) {
        if (!visibleInFog || isDead) {
          rec.trailLine.visible = false;
        } else {
          rec.trailLine.visible = this.layers.trails;
          if (Math.abs(state.t - rec.lastTrailTime) > 1.5) {
            // Reset trail on big timeline seek
            rec.trailPts = [];
          }
          const lastPt = rec.trailPts[rec.trailPts.length - 1];
          const trailPt = posBuf.clone().add(new THREE.Vector3(0, 0.2, 0));
          if (!lastPt || lastPt.distanceTo(trailPt) > 0.35) {
            if (lastPt && lastPt.distanceTo(trailPt) > 8) {
              rec.trailPts = [trailPt];
            } else {
              rec.trailPts.push(trailPt);
              if (rec.trailPts.length > 28) rec.trailPts.shift();
            }
            const attr = rec.trailLine.geometry.getAttribute('position') as THREE.BufferAttribute;
            const arr = attr.array as Float32Array;
            const n = Math.min(28, rec.trailPts.length);
            for (let i = 0; i < n; i++) {
              arr[i * 3] = rec.trailPts[i].x;
              arr[i * 3 + 1] = rec.trailPts[i].y;
              arr[i * 3 + 2] = rec.trailPts[i].z;
            }
            attr.needsUpdate = true;
            rec.trailLine.geometry.setDrawRange(0, n);
          }
          rec.lastTrailTime = state.t;
        }
      }

      // Follow camera target if locked onto this unit
      if (this.followEntityId === e.id && !isDead) {
        this.cameraCtrl.focusDotaPos(e.x, e.y, e.z, false);
      }
    }

    // Remove entities no longer present in this frame
    for (const [id, rec] of this.entities) {
      if (!activeIds.has(id)) {
        this.entitiesGroup.remove(rec.root);
        if (rec.trailLine) this.trailsGroup.remove(rec.trailLine);
        this.entities.delete(id);
      }
    }

    // 4. Authentic Source 2 VPK particles: spells, projectiles, status effects & world pings
    const fxCtx = {
      t: state.t,
      dt: animDt,
      transform: this.transform,
      entityMap: state.entityMap,
      strings,
      heroKeyById: this.heroKeyById,
      isEntityVisible: (id: number) => this.entities.get(id)?.root.visible ?? true,
    };
    this.spellFx.update(this.layers.spells ? (state.activeParticles ?? []) : [], fxCtx);
    this.spellFx.updateProjectiles(this.layers.projectiles ? state.projectiles : [], fxCtx);
    this.spellFx.updateStatus(this.layers.spells ? state.entities : [], fxCtx);
    this.spellFx.updatePings(this.layers.spells ? state.activePings : [], fxCtx);

    // 5. Replay audio: same events, played from the extracted Source 2 sound library.
    if (this.layers.audio) {
      // `dotaToScene` allocates one Vector3 per event; events are few per frame and the
      // audio system keeps the position until the clip is decoded, so no shared scratch.
      this.audio.update(state, animDt, {
        toScene: (x, y, z) => dotaToScene(x, y, z, this.transform),
        heroKeyOf: (id) => this.heroKeyById.get(id),
        stringOf: (idx) => strings[idx] ?? '',
        listener: this.cameraCtrl.getAudioListenerPose(),
      });
    }
  }

  private createEntityRecord(e: EntityFrame, name: string): SceneEntityRecord {
    const clean = name.toLowerCase().replace(/^npc_dota_hero_/, '').replace(/^npc_dota_/, '');
    let category: 'hero' | 'building' | 'unit' | 'ward' = 'unit';
    const keysToTry: string[] = [clean];

    if (e.k === 'H' || e.k === 'I') {
      category = 'hero';
    } else if (e.k === 'B') {
      category = 'building';
      const side = e.tm === 2 ? 'radiant' : 'dire';
      if (clean.includes('fort') || clean.includes('ancient')) keysToTry.push(`ancient_${side}`, 'ancient');
      else if (clean.includes('rax') || clean.includes('barracks')) {
        if (clean.includes('range')) keysToTry.push(`barracks_ranged_${side}`);
        keysToTry.push(`barracks_${side}`, 'barracks');
      } else if (clean.includes('fountain')) keysToTry.push(`fountain_${side}`, 'fountain');
      else if (clean.includes('outpost')) keysToTry.push('outpost');
      else keysToTry.push(`tower_${side}`, 'tower');
    } else if (e.k === 'W') {
      category = 'ward';
      keysToTry.push(clean.includes('observer') ? 'observer' : 'sentry');
    } else if (e.k === 'C') {
      const side = e.tm === 2 ? 'radiant' : 'dire';
      if (clean.includes('flagbearer')) {
        keysToTry.push(`creep_flagbearer_${side}`, `creep_melee_${side}`);
      } else if (clean.includes('siege')) {
        keysToTry.push(`creep_siege_${side}`, `creep_ranged_${side}`);
      } else if (clean.includes('ranged')) {
        keysToTry.push(`creep_ranged_${side}`);
      }
      keysToTry.push(`creep_melee_${side}`, `creep_${side}`, 'creep');
    } else if (e.k === 'K') {
      keysToTry.push('courier');
    } else if (e.k === 'N') {
      if (clean.includes('roshan')) keysToTry.push('roshan');
      else if (clean.includes('miniboss')) keysToTry.push('tormentor');
      else {
        if (clean.includes('mud_golem')) keysToTry.push('neutral_mud_golem');
        if (clean.includes('granite_golem')) keysToTry.push('neutral_rock_golem');
        if (clean.includes('tadpole')) keysToTry.push('neutral_tadpole', 'neutral_froglet');
        if (clean.includes('froglet_mage')) keysToTry.push('neutral_froglet_mage', 'neutral_froglet');
        if (clean.includes('grown_frog_mage')) keysToTry.push('neutral_grown_frog_mage', 'neutral_grown_frog');
        if (clean.includes('ancient_frog_mage')) keysToTry.push('neutral_ancient_frog_mage', 'neutral_ancient_frog');
        if (clean.includes('eimermole_foreman')) keysToTry.push('neutral_kobold_taskmaster', 'neutral_kobold');
        else if (clean.includes('eimermole')) keysToTry.push('neutral_kobold_tunneler', 'neutral_kobold');
        if (clean.includes('odobenus_frostmage')) keysToTry.push('neutral_ice_shaman', 'neutral_ogre_magi');
        else if (clean.includes('odobenus')) keysToTry.push('neutral_polar_furbolg_champion', 'neutral_ogre_mauler');
        if (clean.includes('ogre_seal_pup')) keysToTry.push('neutral_ogre_mauler', 'neutral_polar_furbolg_champion');
        else if (clean.includes('ogre_seal')) keysToTry.push('neutral_polar_furbolg_ursa_warrior', 'neutral_ogre_mauler');
        if (clean.includes('radigull')) keysToTry.push('neutral_harpy_storm', 'neutral_harpy_scout');
        if (clean.includes('skeleton')) keysToTry.push('neutral_dark_troll');
        keysToTry.push('neutral');
      }
    } else if (e.k === 'S') {
      if (clean.includes('skeleton')) keysToTry.push('neutral_dark_troll');
      if (clean.includes('radigull')) keysToTry.push('neutral_harpy_scout');
    }

    const custom = this.assets.instantiateCustom(category, keysToTry);
    let root: THREE.Group;
    let procedural: ProceduralEntityRig | null = null;
    if (custom) {
      root = custom.root;
      if (e.k === 'H' || e.k === 'I') {
        const ringGeo = new THREE.RingGeometry(0.62, 0.82, 28);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          color: e.tm === 2 ? 0x42b874 : 0xda5245,
          transparent: true,
          opacity: e.k === 'I' ? 0.35 : 0.72,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const teamRing = new THREE.Mesh(ringGeo, ringMat);
        teamRing.position.y = 0.08;
        root.add(teamRing);
      }
    } else {
      procedural = createProceduralEntity(e.k, name, e.tm);
      root = procedural.root;
    }
    root.userData.entityId = e.id;
    root.traverse((child) => {
      child.userData.entityId = e.id;
    });

    let trailLine: THREE.Line | undefined;
    if (e.k === 'H') {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(28 * 3), 3));
      geo.setDrawRange(0, 0);
      const mat = new THREE.LineBasicMaterial({
        color: e.tm === 2 ? 0x42b874 : 0xda5245,
        transparent: true,
        opacity: 0.45,
      });
      trailLine = new THREE.Line(geo, mat);
      this.trailsGroup.add(trailLine);
    }

    return {
      id: e.id,
      kind: e.k,
      name,
      team: e.tm,
      root,
      procedural,
      custom,
      trailLine,
      trailPts: [],
      lastTrailTime: -999,
    };
  }

  private emitProjectedPlates() {
    if (!this.callbacks.onPlatesUpdate) return;
    if (!this.layers.nameplates || !this.lastState) {
      this.callbacks.onPlatesUpdate([]);
      return;
    }

    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const strings = this.manifest?.stringTable ?? [];
    const plates: ProjectedPlate[] = [];
    const v = new THREE.Vector3();

    for (const e of this.lastState.entities) {
      if (e.al === 0 || e.k === 'I') continue;
      // Show floating 3D bars for heroes, buildings with damage, Roshan/Tormentor (illusions stay clean)
      const show =
        e.k === 'H' ||
        (e.k === 'B' && e.hp < e.mhp) ||
        (e.k === 'N' && e.mhp > 2000) ||
        e.id === this.selectedEntityId;
      if (!show) continue;

      const rec = this.entities.get(e.id);
      if (!rec || !rec.root.visible) continue;

      const heightOffset = e.k === 'B' ? 4.4 : e.k === 'N' ? 3.2 : 2.65;
      v.copy(rec.root.position);
      v.y += heightOffset;
      v.project(this.camera);
      if (v.z > 1) continue; // Behind camera

      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      if (sx < -60 || sx > w + 60 || sy < -40 || sy > h + 40) continue;

      const rawName = strings[e.n] ?? '';
      const cleanName = rawName.replace(/^npc_dota_hero_/, '').replace(/^npc_dota_/, '').replace(/_/g, ' ');
      plates.push({
        id: e.id,
        k: e.k,
        name: cleanName,
        rawName,
        team: e.tm,
        screenX: Math.round(sx),
        screenY: Math.round(sy),
        hp: e.hp,
        mhp: Math.max(1, e.mhp),
        mp: e.mp ?? 0,
        mmp: e.mmp ?? 0,
        lv: e.lv ?? 0,
        st: e.st ?? 0,
        selected: e.id === this.selectedEntityId,
      });
    }
    this.callbacks.onPlatesUpdate(plates);
  }

  private onPointerDown = (e: PointerEvent) => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private onPointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || e.altKey) return;
    if (Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y) > 5) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.entitiesGroup.children, true);
    const picked = hits.find((hit) => typeof hit.object.userData?.entityId === 'number');
    const id = picked ? (picked.object.userData.entityId as number) : null;
    this.setSelectedEntity(id);
    this.callbacks.onSelectEntity?.(id);
  };

  private onResize = () => {
    if (this.disposed) return;
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  };

  private startLoop() {
    const tick = () => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, this.clock.getDelta());
      const elapsed = this.clock.elapsedTime;

      const userPanned = this.cameraCtrl.update(dt);
      if (userPanned) {
        this.followEntityId = null;
      }
      this.terrain.animate(elapsed);
      this.renderer.render(this.scene, this.camera);

      // Update projected 3D->2D HUD nameplates at ~30 Hz
      this.plateTick++;
      if (this.plateTick % 2 === 0) {
        this.emitProjectedPlates();
      }
    };
    tick();
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.cameraCtrl.dispose();
    this.renderer.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('resize', this.onResize);
    this.spellFx.dispose();
    this.audio.dispose();
    this.envRT?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

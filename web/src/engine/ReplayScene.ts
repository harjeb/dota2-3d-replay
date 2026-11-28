import * as THREE from 'three';
import { AssetManager, type AssetLoadReport, type BoundInstance } from './AssetManager';
import { CameraController } from './CameraController';
import { DEFAULT_TRANSFORM, dotaToScene, dotaYawToSceneRotY } from './CoordinateSystem';
import { FogOfWarSystem } from './FogOfWar';
import { createProceduralEntity, createProjectileMesh, type ProceduralEntityRig } from './ProceduralModels';
import { ProceduralTerrain } from './ProceduralTerrain';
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
  private projectilesGroup = new THREE.Group();
  private fxGroup = new THREE.Group();
  private trailsGroup = new THREE.Group();

  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private rimLight: THREE.DirectionalLight;

  private entities = new Map<number, SceneEntityRecord>();
  private projMeshes = new Map<string, THREE.Group>();
  private fxPool: THREE.Mesh[] = [];

  private transform: MapTransformConfig = { ...DEFAULT_TRANSFORM };
  private layers: SceneLayers = {
    creeps: true,
    wards: true,
    visionRings: true,
    projectiles: true,
    trails: true,
    nameplates: true,
    grid: false,
    trees: true,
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
    this.scene.background = new THREE.Color(0x070b11);
    this.scene.fog = new THREE.FogExp2(0x070b11, 0.0028);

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
    this.renderer.toneMappingExposure = 1.15;
    container.appendChild(this.renderer.domElement);

    // Three-point outdoor lighting that shifts between Dota Day & Night
    this.hemiLight = new THREE.HemisphereLight(0xbcd6f5, 0x202733, 0.78);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff1d6, 1.45);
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

    this.rimLight = new THREE.DirectionalLight(0x5288c4, 0.42);
    this.rimLight.position.set(70, 50, -70);
    this.scene.add(this.rimLight);

    this.terrain = new ProceduralTerrain(this.transform);
    this.scene.add(this.terrain.group);
    this.scene.add(this.customMapHolder);

    this.fog = new FogOfWarSystem(this.transform);
    this.scene.add(this.fog.mesh);

    this.scene.add(this.trailsGroup);
    this.scene.add(this.entitiesGroup);
    this.scene.add(this.projectilesGroup);
    this.scene.add(this.fxGroup);

    this.cameraCtrl = new CameraController(this.camera, this.renderer.domElement, this.transform);
    this.assets = new AssetManager(() => this.onAssetsReloaded());

    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('resize', this.onResize);

    this.startLoop();
  }

  setReplayManifest(manifest: ReplayManifest | null) {
    this.manifest = manifest;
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
    this.projectilesGroup.visible = layers.projectiles;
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
    for (const rec of this.entities.values()) {
      this.entitiesGroup.remove(rec.root);
      if (rec.trailLine) this.trailsGroup.remove(rec.trailLine);
    }
    this.entities.clear();
    for (const m of this.projMeshes.values()) {
      this.projectilesGroup.remove(m);
    }
    this.projMeshes.clear();
  }

  /** Pushes an interpolated frame state into the 3D WebGL scene. */
  syncState(state: InterpolatedState, dt = 0.016) {
    const prevStateT = this.lastState?.t ?? state.t;
    const animDt =
      dt > 0 ? dt : state.t > prevStateT && state.t - prevStateT <= 0.6 ? state.t - prevStateT : 0;
    this.lastState = state;
    const strings = this.manifest?.stringTable ?? [];
    const hasVisionMask = Boolean(this.manifest?.hasVisionMask);

    // 1. Dynamic Day/Night atmosphere lighting
    const targetSunInt = state.day ? 1.5 : 0.62;
    const targetHemiInt = state.day ? 0.8 : 0.42;
    this.sunLight.intensity += (targetSunInt - this.sunLight.intensity) * 0.08;
    this.hemiLight.intensity += (targetHemiInt - this.hemiLight.intensity) * 0.08;
    this.sunLight.color.setHex(state.day ? 0xfff0d4 : 0x7ca7db);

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
        if (rec.procedural.bkbDome) {
          rec.procedural.bkbDome.visible = Boolean((e.st ?? 0) & 4) && !isDead;
        }
        if (rec.procedural.stunHalo) {
          rec.procedural.stunHalo.visible = Boolean((e.st ?? 0) & 1) && !isDead;
          rec.procedural.stunHalo.rotation.z += animDt * 4;
        }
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

    // 4. Sync 3D linear & tracking projectiles
    const activeProjs = new Set<string>();
    if (this.layers.projectiles) {
      for (const p of state.projectiles) {
        activeProjs.add(p.key);
        let mesh = this.projMeshes.get(p.key);
        if (!mesh) {
          mesh = createProjectileMesh(p.type, p.isAttack, p.team);
          this.projMeshes.set(p.key, mesh);
          this.projectilesGroup.add(mesh);
        }
        dotaToScene(p.x, p.y, p.z, this.transform, posBuf);
        mesh.position.copy(posBuf);
        mesh.rotation.y = dotaYawToSceneRotY(p.yaw, this.transform);
      }
    }
    for (const [k, m] of this.projMeshes) {
      if (!activeProjs.has(k)) {
        this.projectilesGroup.remove(m);
        this.projMeshes.delete(k);
      }
    }

    // 5. Render transient 3D spell rings, death pulses & map ping beacons
    this.renderTransientEffects(state);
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
      const sub = clean.includes('ranged') ? 'ranged' : 'melee';
      keysToTry.push(`creep_${sub}_${side}`, `creep_${side}`, 'creep');
    } else if (e.k === 'K') {
      keysToTry.push('courier');
    } else if (e.k === 'N') {
      if (clean.includes('roshan')) keysToTry.push('roshan');
      else if (clean.includes('miniboss')) keysToTry.push('tormentor');
      else keysToTry.push('neutral');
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

  private renderTransientEffects(state: InterpolatedState) {
    let idx = 0;
    const ensureRing = (color: number) => {
      let mesh = this.fxPool[idx];
      if (!mesh) {
        const geo = new THREE.RingGeometry(0.75, 1.0, 28);
        geo.rotateX(-Math.PI / 2);
        const mat = new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.85,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        mesh = new THREE.Mesh(geo, mat);
        this.fxPool.push(mesh);
        this.fxGroup.add(mesh);
      }
      mesh.visible = true;
      (mesh.material as THREE.MeshBasicMaterial).color.setHex(color);
      idx++;
      return mesh;
    };

    const posBuf = new THREE.Vector3();

    for (const ev of state.activeEvents) {
      if (ev.x === 0 && ev.y === 0) continue;
      const p = ev.age / 1.6;
      const color =
        ev.type === 'death'
          ? 0xff5247
          : ev.type === 'roshan' || ev.type === 'aegis'
            ? 0xf5c84c
            : ev.type === 'building'
              ? 0xff9b38
              : ev.team === 2
                ? 0x4de08c
                : 0x62a8ff;
      const mesh = ensureRing(color);
      dotaToScene(ev.x, ev.y, ev.z, this.transform, posBuf);
      mesh.position.set(posBuf.x, posBuf.y + 0.16, posBuf.z);
      const maxScale = ev.type === 'death' || ev.type === 'building' ? 5.2 : 3.2;
      mesh.scale.setScalar(0.8 + p * maxScale);
      (mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, (1 - p) * 0.85);
    }

    for (const pg of state.activePings) {
      const p = (pg.age % 1.0) / 1.0;
      const fade = Math.max(0, 1 - pg.age / 3.2);
      const mesh = ensureRing(pg.pingType === 1 ? 0xff4d4d : 0xf4cf6b);
      dotaToScene(pg.x, pg.y, pg.z, this.transform, posBuf);
      mesh.position.set(posBuf.x, posBuf.y + 0.25, posBuf.z);
      mesh.scale.setScalar(1.2 + p * 6.5);
      (mesh.material as THREE.MeshBasicMaterial).opacity = fade * (1 - p);
    }

    for (let i = idx; i < this.fxPool.length; i++) {
      this.fxPool[i].visible = false;
    }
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
      if (e.al === 0) continue;
      // Show floating 3D bars for heroes, illusions, buildings with damage, Roshan/Tormentor
      const show =
        e.k === 'H' ||
        e.k === 'I' ||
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
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

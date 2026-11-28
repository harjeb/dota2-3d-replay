import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { AssetManifest, ModelAssetSpec } from './types';

export interface LoadedModelEntry {
  url: string;
  spec: ModelAssetSpec;
  scene: THREE.Object3D;
  animations: THREE.AnimationClip[];
}

export interface BoundInstance {
  root: THREE.Group;
  mixer: THREE.AnimationMixer | null;
  clips: Partial<Record<'idle' | 'move' | 'attack' | 'cast' | 'death', THREE.AnimationAction>>;
  currentAction: string | null;
  spec: ModelAssetSpec;
  isCustom: boolean;
}

export interface AssetLoadReport {
  customMapLoaded: boolean;
  customMapUrl: string | null;
  minimapTextureUrl: string | null;
  loadedModels: string[];
  failedModels: Array<{ key: string; url: string; error: string }>;
}

const CLIP_MATCHERS: Record<'idle' | 'move' | 'attack' | 'cast' | 'death', RegExp> = {
  idle: /idle|stand|wait|breathe/i,
  move: /run|walk|move|sprint|haste/i,
  attack: /attack|hit|swing|slash/i,
  cast: /cast|spell|ability|channel/i,
  death: /death|die|dead|fall/i,
};

/**
 * Pluggable 3D Asset Registry & Loader.
 * Loads user-supplied `.glb`/`.gltf` map & unit models from `/assets/*` (declared or auto-discovered
 * in `assets/manifest.json`), clones rigged skeletons safely via `SkeletonUtils.clone`, and binds
 * animation clips automatically. Gracefully reports missing models so procedural fallbacks take over.
 */
export class AssetManager {
  private gltfLoader: GLTFLoader;
  private texLoader: THREE.TextureLoader;
  private manifest: AssetManifest | null = null;
  private cache = new Map<string, LoadedModelEntry>();
  private inflight = new Map<string, Promise<LoadedModelEntry | null>>();
  private failed = new Map<string, { url: string; error: string }>();
  private mapGltf: THREE.Object3D | null = null;
  private minimapTex: THREE.Texture | null = null;
  private onUpdate?: () => void;

  constructor(onUpdate?: () => void) {
    this.onUpdate = onUpdate;
    this.gltfLoader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
    this.gltfLoader.setDRACOLoader(draco);
    this.texLoader = new THREE.TextureLoader();
  }

  getManifest(): AssetManifest | null {
    return this.manifest;
  }

  getCustomMap(): THREE.Object3D | null {
    return this.mapGltf;
  }

  getMinimapTexture(): THREE.Texture | null {
    return this.minimapTex;
  }

  async setManifest(manifest: AssetManifest): Promise<AssetLoadReport> {
    this.manifest = manifest;
    this.cache.clear();
    this.inflight.clear();
    this.failed.clear();
    this.mapGltf = null;
    this.minimapTex = null;

    // Load custom 3D map if user provided one in assets/map/
    if (manifest.map?.model) {
      try {
        const gltf = await this.loadRawGltf(manifest.map.model);
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            obj.receiveShadow = true;
            obj.castShadow = true;
          }
        });
        this.mapGltf = gltf.scene;
      } catch (err) {
        this.failed.set('map', {
          url: manifest.map.model,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Load optional custom minimap texture
    if (manifest.map?.minimapTexture) {
      try {
        this.minimapTex = await this.texLoader.loadAsync(manifest.map.minimapTexture);
        this.minimapTex.colorSpace = THREE.SRGBColorSpace;
      } catch (err) {
        this.failed.set('minimapTexture', {
          url: manifest.map.minimapTexture,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Preload declared/discovered models in parallel
    const tasks: Array<Promise<unknown>> = [];
    for (const [cat, bucket] of [
      ['hero', manifest.heroes],
      ['building', manifest.buildings],
      ['unit', manifest.units],
      ['ward', manifest.wards],
    ] as const) {
      for (const [key, spec] of Object.entries(bucket ?? {})) {
        if (spec?.model) {
          tasks.push(this.preloadModel(`${cat}:${key}`, spec));
        }
      }
    }
    await Promise.allSettled(tasks);
    this.onUpdate?.();
    return this.getReport();
  }

  private loadRawGltf(url: string): Promise<GLTF> {
    // Bust browser cache on reload so newly dropped files appear immediately
    const busted = `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}`;
    return new Promise((resolve, reject) => {
      this.gltfLoader.load(busted, resolve, undefined, reject);
    });
  }

  private async preloadModel(cacheKey: string, spec: ModelAssetSpec): Promise<LoadedModelEntry | null> {
    if (this.cache.has(cacheKey)) return this.cache.get(cacheKey)!;
    const existing = this.inflight.get(cacheKey);
    if (existing) return existing;

    const p = this.loadRawGltf(spec.model)
      .then((gltf) => {
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            obj.castShadow = true;
            obj.receiveShadow = true;
          }
        });
        const entry: LoadedModelEntry = {
          url: spec.model,
          spec,
          scene: gltf.scene,
          animations: gltf.animations ?? [],
        };
        this.cache.set(cacheKey, entry);
        return entry;
      })
      .catch((err) => {
        this.failed.set(cacheKey, {
          url: spec.model,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      })
      .finally(() => {
        this.inflight.delete(cacheKey);
      });

    this.inflight.set(cacheKey, p);
    return p;
  }

  /**
   * Attempts to instantiate a user-provided custom 3D model for an entity.
   * Returns `null` if the user hasn't dropped a matching `.glb`/`.gltf` yet (so fallback mesh is used).
   */
  instantiateCustom(category: 'hero' | 'building' | 'unit' | 'ward', keysToTry: string[]): BoundInstance | null {
    for (const rawKey of keysToTry) {
      const k = rawKey.toLowerCase().replace(/^npc_dota_hero_/, '').replace(/^npc_dota_/, '');
      const entry = this.cache.get(`${category}:${k}`);
      if (!entry) continue;

      const root = new THREE.Group();
      const cloned = SkeletonUtils.clone(entry.scene);
      const s = entry.spec.scale ?? 1.0;
      cloned.scale.setScalar(s);
      if (entry.spec.yOffset) cloned.position.y = entry.spec.yOffset;
      root.add(cloned);

      let mixer: THREE.AnimationMixer | null = null;
      const clips: BoundInstance['clips'] = {};
      if (entry.animations.length > 0) {
        mixer = new THREE.AnimationMixer(cloned);
        for (const state of ['idle', 'move', 'attack', 'cast', 'death'] as const) {
          const explicitName = entry.spec.clips?.[state];
          const found = explicitName
            ? entry.animations.find((c) => c.name.toLowerCase() === explicitName.toLowerCase())
            : entry.animations.find((c) => CLIP_MATCHERS[state].test(c.name));
          if (found) {
            const action = mixer.clipAction(found);
            if (state === 'death') {
              action.setLoop(THREE.LoopOnce, 1);
              action.clampWhenFinished = true;
            }
            clips[state] = action;
          }
        }
        // Fallback: first animation clip becomes idle
        if (!clips.idle && entry.animations[0]) {
          clips.idle = mixer.clipAction(entry.animations[0]);
        }
      }

      return {
        root,
        mixer,
        clips,
        currentAction: null,
        spec: entry.spec,
        isCustom: true,
      };
    }
    return null;
  }

  /** Switches skeletal animation smoothly based on entity activity code (0..4). */
  static setActivity(inst: BoundInstance, activityCode: number) {
    if (!inst.mixer) return;
    const desired: 'idle' | 'move' | 'attack' | 'cast' | 'death' =
      activityCode === 4
        ? 'death'
        : activityCode === 3
          ? 'cast'
          : activityCode === 2
            ? 'attack'
            : activityCode === 1
              ? 'move'
              : 'idle';
    const nextAction = inst.clips[desired] ?? inst.clips.idle;
    if (!nextAction) return;
    if (inst.currentAction === desired) return;
    const prev = inst.currentAction ? inst.clips[inst.currentAction as keyof typeof inst.clips] : null;
    nextAction.reset().fadeIn(0.15).play();
    if (prev && prev !== nextAction) {
      prev.fadeOut(0.15);
    }
    inst.currentAction = desired;
  }

  getReport(): AssetLoadReport {
    return {
      customMapLoaded: Boolean(this.mapGltf),
      customMapUrl: this.manifest?.map?.model ?? null,
      minimapTextureUrl: this.manifest?.map?.minimapTexture ?? null,
      loadedModels: [...this.cache.keys()].sort(),
      failedModels: [...this.failed.entries()].map(([key, v]) => ({ key, ...v })),
    };
  }
}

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
  actionStartedAt?: number;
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

export interface CustomTreesData {
  palette: Map<string, { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[] }>;
  types: Array<string | null>;
  /** Each entry: [dotaX, dotaY, dotaZ, yawDeg, scale, typeIdx] */
  instances: Array<[number, number, number, number, number, number]>;
}

interface DotaMultiblendMeta {
  tex1?: number | null;
  tex2?: number | null;
  tex3?: number | null;
  uv?: number[][];
  tint?: number[][];
  twoLayer?: boolean;
}

/**
 * Patches a Three.js MeshStandardMaterial to evaluate Valve Source 2's 4-layer
 * height-blended terrain shader (`Dota/Multiblend`) using vertex attributes
 * `_dota_blend`, `_dota_soft`, per-layer biome tints, and embedded glTF textures `tex1..tex3`.
 */
function applyDotaMultiblendShader(
  mat: THREE.MeshStandardMaterial,
  tex1: THREE.Texture | null,
  tex2: THREE.Texture | null,
  tex3: THREE.Texture | null,
  meta: DotaMultiblendMeta,
) {
  const uv = meta.uv ?? [];
  const uvVec = (i: number) => {
    const a = uv[i] ?? [1, 0, 0, 0];
    return new THREE.Vector4(a[0] || 1, a[1] || 0, a[2] || 0, a[3] || 0);
  };
  const tint = meta.tint ?? [];
  const tintVec = (i: number) => {
    const a = tint[i] ?? [1, 1, 1];
    return new THREE.Vector3(a[0] ?? 1, a[1] ?? 1, a[2] ?? 1);
  };
  const fallbackTex = mat.map ?? tex1 ?? tex2 ?? tex3;
  if (!fallbackTex) return;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMbTex1 = { value: tex1 ?? fallbackTex };
    shader.uniforms.uMbTex2 = { value: tex2 ?? fallbackTex };
    shader.uniforms.uMbTex3 = { value: tex3 ?? fallbackTex };
    shader.uniforms.uMbHas1 = { value: tex1 ? 1.0 : 0.0 };
    shader.uniforms.uMbHas2 = { value: tex2 ? 1.0 : 0.0 };
    shader.uniforms.uMbHas3 = { value: tex3 ? 1.0 : 0.0 };
    shader.uniforms.uMbTwoLayer = { value: meta.twoLayer ? 1.0 : 0.0 };
    shader.uniforms.uMbUv0 = { value: uvVec(0) };
    shader.uniforms.uMbUv1 = { value: uvVec(1) };
    shader.uniforms.uMbUv2 = { value: uvVec(2) };
    shader.uniforms.uMbUv3 = { value: uvVec(3) };
    shader.uniforms.uMbTint0 = { value: tintVec(0) };
    shader.uniforms.uMbTint1 = { value: tintVec(1) };
    shader.uniforms.uMbTint2 = { value: tintVec(2) };
    shader.uniforms.uMbTint3 = { value: tintVec(3) };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 _dota_blend;
attribute vec4 _dota_soft;
varying vec3 vDotaBlend;
varying vec3 vDotaSoft;
varying vec2 vDotaUv;`,
      )
      .replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
vDotaBlend = _dota_blend.xyz;
vDotaSoft = _dota_soft.xyz;
vDotaUv = uv;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform sampler2D uMbTex1;
uniform sampler2D uMbTex2;
uniform sampler2D uMbTex3;
uniform float uMbHas1;
uniform float uMbHas2;
uniform float uMbHas3;
uniform float uMbTwoLayer;
uniform vec4 uMbUv0;
uniform vec4 uMbUv1;
uniform vec4 uMbUv2;
uniform vec4 uMbUv3;
uniform vec3 uMbTint0;
uniform vec3 uMbTint1;
uniform vec3 uMbTint2;
uniform vec3 uMbTint3;
varying vec3 vDotaBlend;
varying vec3 vDotaSoft;
varying vec2 vDotaUv;

vec2 dotaMbUv(vec2 baseUv, vec4 p) {
  float scale = max(abs(p.x), 0.0001);
  float ang = p.y * 0.0174532924;
  float ca = cos(ang);
  float sa = sin(ang);
  vec2 centered = vec2(baseUv.x, 1.0 - baseUv.y) - 0.5;
  vec2 rot = vec2(ca * centered.x + sa * centered.y, -sa * centered.x + ca * centered.y);
  vec2 res = rot / scale + vec2(p.z, -p.w) + 0.5;
  return vec2(res.x, 1.0 - res.y);
}`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
  vec3 c0 = texture2D( map, dotaMbUv( vDotaUv, uMbUv0 ) ).rgb * uMbTint0;
  vec4 c1 = texture2D( uMbTex1, dotaMbUv( vDotaUv, uMbUv1 ) );
  vec4 c2 = texture2D( uMbTex2, dotaMbUv( vDotaUv, uMbUv2 ) );
  vec4 c3 = texture2D( uMbTex3, dotaMbUv( vDotaUv, uMbUv3 ) );
  c1.rgb *= uMbTint1;
  c2.rgb *= uMbTint2;
  c3.rgb *= uMbTint3;
  vec3 soft = max( vDotaSoft, vec3( 0.001 ) );

  float w1 = uMbHas1 * smoothstep( max( c1.a - soft.x, 0.0 ), min( c1.a + soft.x, 1.0 ), vDotaBlend.x );
  float rem = 1.0 - w1;
  float w2 = (1.0 - uMbTwoLayer) * uMbHas2 * min( rem, smoothstep( max( c2.a - soft.y, 0.0 ), min( c2.a + soft.y, 1.0 ), vDotaBlend.y ) );
  rem -= w2;
  float w3 = (1.0 - uMbTwoLayer) * uMbHas3 * min( rem, smoothstep( max( c3.a - soft.z, 0.0 ), min( c3.a + soft.z, 1.0 ), vDotaBlend.z ) );
  float w0 = max( 0.0, rem - w3 );
  diffuseColor.rgb *= ( c0 * w0 + c1.rgb * w1 + c2.rgb * w2 + c3.rgb * w3 );
#endif`,
      );
  };
  mat.customProgramCacheKey = () => 'dota-multiblend-v2';
  mat.needsUpdate = true;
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
  private normalizedCache = new Map<string, LoadedModelEntry>();
  private inflight = new Map<string, Promise<LoadedModelEntry | null>>();
  private failed = new Map<string, { url: string; error: string }>();
  private mapGltf: THREE.Object3D | null = null;
  private minimapTex: THREE.Texture | null = null;
  private customTrees: CustomTreesData | null = null;
  private onUpdate?: () => void;

  constructor(onUpdate?: () => void) {
    this.onUpdate = onUpdate;
    this.gltfLoader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
    this.gltfLoader.setDRACOLoader(draco);
    this.gltfLoader.register((parser) => ({
      name: 'DOTA_multiblend',
      afterRoot: async (gltf) => {
        const mats = new Set<THREE.MeshStandardMaterial>();
        const additiveReplacement = new Map<THREE.Material, THREE.MeshBasicMaterial>();
        gltf.scene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          let replaced = false;
          const nextList = list.map((m) => {
            if (!m) return m;
            if (m.userData?.dotaAdditive) {
              let basic = additiveReplacement.get(m);
              if (!basic) {
                const std = m as THREE.MeshStandardMaterial;
                basic = new THREE.MeshBasicMaterial({
                  name: m.name,
                  map: std.map ?? null,
                  color: std.color ? std.color.clone() : new THREE.Color(0xffffff),
                  transparent: true,
                  opacity: typeof m.userData.dotaOpacity === 'number' ? m.userData.dotaOpacity : 0.7,
                  blending: THREE.AdditiveBlending,
                  depthWrite: false,
                  side: THREE.DoubleSide,
                  toneMapped: false,
                });
                additiveReplacement.set(m, basic);
              }
              replaced = true;
              return basic;
            }
            if (m.userData?.dotaDecal) {
              m.depthWrite = false;
              m.polygonOffset = true;
              m.polygonOffsetFactor = -1;
              m.polygonOffsetUnits = -1;
            }
            if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial && m.userData?.dotaMultiblend) {
              mats.add(m as THREE.MeshStandardMaterial);
            }
            return m;
          });
          if (replaced) {
            mesh.material = Array.isArray(mesh.material) ? nextList : nextList[0];
          }
        });
        if (mats.size > 0) {
          const loadTex = async (idx: number | null | undefined): Promise<THREE.Texture | null> => {
            if (typeof idx !== 'number') return null;
            try {
              const t = (await parser.getDependency('texture', idx)) as THREE.Texture;
              t.colorSpace = THREE.SRGBColorSpace;
              t.wrapS = THREE.RepeatWrapping;
              t.wrapT = THREE.RepeatWrapping;
              t.needsUpdate = true;
              return t;
            } catch {
              return null;
            }
          };

          await Promise.all(
            [...mats].map(async (m) => {
              const meta = m.userData.dotaMultiblend as DotaMultiblendMeta;
              const [t1, t2, t3] = await Promise.all([
                loadTex(meta.tex1),
                loadTex(meta.tex2),
                loadTex(meta.tex3),
              ]);
              applyDotaMultiblendShader(m, t1, t2, t3, meta);
            }),
          );
        }

        // Hydrate GPU-instanced static map props stored via extras.dotaInstanceAccessor (MAT4)
        const instTargets: Array<{ mesh: THREE.Mesh; accIdx: number }> = [];
        gltf.scene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          const accIdx = mesh.userData?.dotaInstanceAccessor ?? mesh.parent?.userData?.dotaInstanceAccessor;
          if (typeof accIdx === 'number') {
            instTargets.push({ mesh, accIdx });
          }
        });
        if (instTargets.length > 0) {
          const m4 = new THREE.Matrix4();
          await Promise.all(
            instTargets.map(async ({ mesh, accIdx }) => {
              const parent = mesh.parent;
              if (!parent) return;
              try {
                const attr = (await parser.getDependency('accessor', accIdx)) as THREE.BufferAttribute;
                const arr = attr.array as Float32Array;
                const count = Math.floor(arr.length / 16);
                if (count <= 0) return;
                const inst = new THREE.InstancedMesh(mesh.geometry, mesh.material, count);
                inst.name = mesh.name;
                inst.receiveShadow = true;
                inst.castShadow = false;
                inst.frustumCulled = false;
                for (let i = 0; i < count; i++) {
                  m4.fromArray(arr, i * 16);
                  inst.setMatrixAt(i, m4);
                }
                inst.instanceMatrix.needsUpdate = true;
                parent.add(inst);
                parent.remove(mesh);
              } catch {
                // Keep prototype mesh if accessor failed
              }
            }),
          );
        }
      },
    }));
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

  getCustomTrees(): CustomTreesData | null {
    return this.customTrees;
  }

  async setManifest(manifest: AssetManifest): Promise<AssetLoadReport> {
    this.manifest = manifest;
    this.cache.clear();
    this.normalizedCache.clear();
    this.inflight.clear();
    this.failed.clear();
    this.mapGltf = null;
    this.minimapTex = null;
    this.customTrees = null;

    // Load custom 3D map if user provided one in assets/map/
    if (manifest.map?.model) {
      try {
        const gltf = await this.loadRawGltf(manifest.map.model);
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            obj.receiveShadow = true;
            obj.castShadow = false;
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

    // Load optional real Dota 2 instanced trees palette + placements
    if (manifest.map?.treesModel && manifest.map?.treesData) {
      try {
        const [treeGltf, treeResp] = await Promise.all([
          this.loadRawGltf(manifest.map.treesModel),
          fetch(`${manifest.map.treesData}?v=${Date.now()}`),
        ]);
        if (treeResp.ok) {
          const treeJson = (await treeResp.json()) as {
            types: Array<string | null>;
            instances: Array<[number, number, number, number, number, number]>;
          };
          const palette = new Map<string, { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[] }>();
          for (const child of treeGltf.scene.children) {
            const name = child.name;
            let foundMesh: THREE.Mesh | null = null;
            child.traverse((o) => {
              if (!foundMesh && (o as THREE.Mesh).isMesh) foundMesh = o as THREE.Mesh;
            });
            if (foundMesh && name) {
              const m = foundMesh as THREE.Mesh;
              palette.set(name, { geometry: m.geometry, material: m.material });
            }
          }
          if (palette.size > 0 && treeJson.instances?.length > 0) {
            this.customTrees = { palette, types: treeJson.types, instances: treeJson.instances };
          }
        }
      } catch {
        // Optional enhancement; fall back gracefully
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
        const [cat, raw] = cacheKey.split(':');
        if (cat && raw) {
          this.normalizedCache.set(`${cat}:${raw.replace(/_/g, '')}`, entry);
        }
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
      const entry =
        this.cache.get(`${category}:${k}`) ??
        this.normalizedCache.get(`${category}:${k.replace(/_/g, '')}`);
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
        actionStartedAt: 0,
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
    // Track the resolved clip key so fallback idle can be reused and faded out correctly.
    const resolved = inst.clips[desired] ? desired : 'idle';
    const nextAction = inst.clips[resolved];
    if (!nextAction) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Let a triggered attack swing finish briefly before dropping back to idle.
    if (
      inst.currentAction === 'attack' &&
      resolved === 'idle' &&
      now - (inst.actionStartedAt ?? 0) < 350
    ) {
      return;
    }
    if (inst.currentAction === resolved) return;
    const prev = inst.currentAction ? inst.clips[inst.currentAction as keyof typeof inst.clips] : null;
    const fadeSec = resolved === 'attack' || resolved === 'cast' ? 0.07 : 0.15;
    // Different clip keys can also refer to the same AnimationAction.
    if (prev !== nextAction) {
      nextAction.reset().fadeIn(fadeSec).play();
      prev?.fadeOut(fadeSec);
    }
    inst.currentAction = resolved;
    inst.actionStartedAt = now;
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

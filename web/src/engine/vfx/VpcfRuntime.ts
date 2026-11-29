/**
 * Source 2 .vpcf Three.js WebGL Runtime Renderer.
 * Loads /assets/particles/vfx_manifest.json and lazily fetches real extracted
 * .png textures (with VTEX_EXTRA_DATA_SHEET atlas UVs), composed .vmat decals,
 * and animated .glb spell models to render authentic Source 2 effects.
 */

import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { dotaToScene } from '../CoordinateSystem';
import type { MapTransformConfig } from '../types';
import { VpcfSystemSim } from './VpcfSim';
import {
  type ControlPoint,
  evalFloat,
  evalVec,
  type ParticleFloatInput,
  type ParticleVecInput,
  type SheetSequence,
  type SimParticle,
  type VfxManifest,
  type VpcfNode,
  type VpcfSystemDef,
} from './VpcfTypes';

const BASE_PARTICLES_URL = '/assets/particles/';

/** Replay-authoritative projectile position (Dota world units) pinned onto the root particle. */
export interface ProjectilePin {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
}
const UNITY_TO_THREE_ENTITY = 0.01 / 0.0254;
const TMP_POS = new THREE.Vector3();
const TMP_POS2 = new THREE.Vector3();
const TMP_RIGHT = new THREE.Vector3();
const TMP_UP = new THREE.Vector3();
const TMP_FWD = new THREE.Vector3();
const TMP_MAT = new THREE.Matrix4();
const TMP_QUAT = new THREE.Quaternion();
const TMP_VEC: [number, number, number] = [0, 0, 0];

const VERTEX_SHADER = `
attribute vec4 color;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vUv = uv;
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAGMENT_SHADER = `
uniform sampler2D uMap;
uniform sampler2D uAlphaMap;
uniform float uOverbright;
uniform float uAdd;
uniform float uMod2x;
uniform float uRgbAlpha;
uniform float uHasAlphaMap;
uniform float uAlphaMapRgb;
uniform vec2 uUvScale;
uniform vec2 uUvOff;
uniform float uClampUv;
uniform float uCableFade;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  // Source 2 m_flFinalTextureScaleU/V scales the texture footprint on the quad (e.g. 0.2 = 20%-wide narrow ribbon)
  vec2 uv0 = (vUv - 0.5) / uUvScale + 0.5 + uUvOff;
  if (uClampUv > 0.5) {
    if (uv0.x < 0.0 || uv0.x > 1.0 || uv0.y < 0.0 || uv0.y > 1.0) discard;
  }
  vec4 tex = texture2D(uMap, uv0);
  float srgbLum = pow(max(tex.r, max(tex.g, tex.b)), 1.0 / 2.2);
  float texAlpha = uRgbAlpha > 0.5 ? smoothstep(0.03, 0.92, srgbLum) : tex.a;
  if (uHasAlphaMap > 0.5) {
    vec4 am = texture2D(uAlphaMap, vUv);
    float mA = uAlphaMapRgb > 0.5 ? pow(max(am.r, max(am.g, am.b)), 1.0 / 2.2) : am.a;
    texAlpha *= mA;
  }
  if (uCableFade > 0.5) {
    // Cylindrical Fresnel/silhouette edge falloff for Source 2 cables.vfx ribbons
    float edge = sin(clamp(vUv.x, 0.0, 1.0) * 3.14159265);
    texAlpha *= edge * edge;
  }
  if (uMod2x > 0.5) {
    float a = clamp(texAlpha * vColor.a, 0.0, 1.0);
    if (a <= 0.004) discard;
    // Output directly in sRGB framebuffer space so 0.5 is exact identity under 2*src*dst blending
    vec3 texSrgb = pow(max(tex.rgb, vec3(0.0)), vec3(1.0 / 2.2));
    vec3 srgbCol = clamp(texSrgb * vColor.rgb, 0.0, 1.0);
    vec3 modCol = mix(vec3(0.5), srgbCol, a);
    gl_FragColor = vec4(modCol, 1.0);
    return;
  }
  float a = texAlpha * vColor.a;
  if (a <= 0.002) discard;
  // Convert authored sRGB particle vertex color to linear once (prevents double-gamma washout)
  vec3 vColLin = pow(max(vColor.rgb, vec3(0.0)), vec3(2.2));
  vec3 lin = tex.rgb * vColLin * uOverbright;
  if (uAdd > 0.5) {
    // Emit linear radiance directly to additive backbuffer so stacked soft halos stay tight and saturated
    gl_FragColor = vec4(lin, a);
    return;
  }
  gl_FragColor = vec4(lin, a);
  #include <colorspace_fragment>
}
`;

export class VpcfAssetCache {
  manifest: VfxManifest | null = null;
  activeCamera: THREE.Camera | null = null;
  private manifestPromise: Promise<VfxManifest | null> | null = null;
  private textures = new Map<string, THREE.Texture>();
  private texPending = new Set<string>();
  private gltfs = new Map<string, GLTF>();
  private gltfPending = new Set<string>();
  private materials = new Map<string, THREE.ShaderMaterial>();
  private systems = new Map<string, VpcfSystemDef>();
  private shardsRequested = new Set<string>();
  private softGlowTex: THREE.CanvasTexture;
  private loadingBlankTex: THREE.DataTexture;
  private texLoader = new THREE.TextureLoader();
  private gltfLoader: GLTFLoader;
  private dracoLoader: DRACOLoader;

  constructor() {
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
    this.softGlowTex = this.createRadialGlowTexture();
    this.loadingBlankTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.loadingBlankTex.needsUpdate = true;
  }

  private createRadialGlowTexture(): THREE.CanvasTexture {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.4, 'rgba(255,255,255,0.65)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  loadManifest(): Promise<VfxManifest | null> {
    if (this.manifestPromise) return this.manifestPromise;
    this.manifestPromise = fetch(`${BASE_PARTICLES_URL}vfx_manifest.json`)
      .then((res) => (res.ok ? (res.json() as Promise<VfxManifest>) : null))
      .then((data) => {
        this.manifest = data;
        if (data?.systems) {
          for (const [key, def] of Object.entries(data.systems)) this.systems.set(key, def);
        }
        if (data) this.prewarmCommonAssets(data);
        return data;
      })
      .catch(() => null);
    return this.manifestPromise;
  }

  /** Shard name for a `.vpcf` path, mirroring `shard_key` in split_vfx_manifest.py. */
  private static shardOf(vpcfPath: string): string {
    const slash = vpcfPath.lastIndexOf('/');
    if (slash <= 0) return 'root';
    return vpcfPath.slice(0, slash).replace(/\//g, '__');
  }

  /**
   * Fetch the system shards covering `paths`, once each.
   *
   * A full VPK library is ~27k systems, so the manifest ships an index plus one shard per
   * VPK folder. Callers stay synchronous: unknown systems simply do not render yet, and
   * appear on a later frame once their shard lands.
   */
  ensureSystems(paths: Iterable<string>): void {
    const manifest = this.manifest;
    if (!manifest?.shardDir) return;
    for (const raw of paths) {
      const key = (raw ?? '').toLowerCase();
      if (!key || this.systems.has(key)) continue;
      const shard = VpcfAssetCache.shardOf(key);
      if (this.shardsRequested.has(shard)) continue;
      this.shardsRequested.add(shard);
      void fetch(`${BASE_PARTICLES_URL}${manifest.shardDir}/${shard}.json`)
        .then((res) => (res.ok ? (res.json() as Promise<Record<string, VpcfSystemDef>>) : null))
        .then((data) => {
          if (!data) {
            this.shardsRequested.delete(shard);
            return;
          }
          for (const [key2, def] of Object.entries(data)) this.systems.set(key2, def);
        })
        .catch(() => this.shardsRequested.delete(shard));
    }
  }

  private prewarmCommonAssets(m: VfxManifest): void {
    // Prewarm frequently spawned status / attack / ping textures so first frames never wait
    const hotTex = [
      'materials/particle/swoop_01.vtex',
      'materials/particle/particle_swirl_04c.vtex',
      'materials/particle/ping_danger.vtex',
      'materials/particle/particle_glow_04.vtex',
      'materials/particle/particle_glow_05.vtex',
      'materials/particle/base_trail.vtex',
      'materials/particle/beam_chain.vtex',
      'materials/particle/bendibeam2.vtex',
      'materials/particle/bluespark.vtex',
      'materials/particle/beam_hotblue2.vtex',
      'materials/particle/particle_flares/particle_flare_004b_mod.vtex',
      'materials/particle/particle_flares/aircraft_blue2.vtex',
      'materials/particle/particle_glow_08.vtex',
      'materials/particle/particle_ring_wave_12.vtex',
      'materials/particle/particle_ring_wavy7.vtex',
      'materials/particle/lava/lava_splash/lava_splash.vtex',
      'materials/particle/lava/lava_trails/lava_trail_liquid_center.vtex',
      'materials/particle/smoke1/smoke1.vtex',
      'materials/particle/smoke3/smoke3b.vtex',
      'materials/particle/beam_ethereal.vtex',
      'materials/particle/beam_hotwhite.vtex',
      'materials/particle/beam_fast_swipe.vtex',
      'materials/particle/particle_square_gradient_2.vtex',
      'materials/particle/juggernaut/juggernaut_blade_fury.vtex',
      'materials/particle/ring01.vtex',
      'materials/particle/particle_ring_wave.vtex',
      'materials/particle/glyphs/glyph1.vtex',
      'materials/particle/glyphs/glyphs_language/glyphs_language.vtex',
      'materials/particle/leaf/leafdead.vtex',
      'materials/particle/particle_flares/particle_flare_001.vtex',
      'materials/particle/particle_flares/particle_flare_002.vtex',
    ];
    for (const k of hotTex) {
      const rel = m.textures[k];
      if (rel) this.getTexture(rel, false);
    }
    this.getGltf('models/props_gameplay/status_silence01.vmdl');
    this.getGltf('models/props_gameplay/tower_dire_projectiles.vmdl');
    this.getGltf('models/props_destruction/rockyspikes_dynamic.vmdl');
    this.getGltf('models/heroes/pudge/righthook.vmdl');
    this.getGltf('models/heroes/dawnbreaker/dawnbreaker_weapon.vmdl');
  }

  getSystemDef(vpcfPath: string): VpcfSystemDef | undefined {
    const key = vpcfPath.toLowerCase();
    return this.systems.get(key) ?? this.manifest?.systems?.[key];
  }

  getSheet(vtexKey: string): SheetSequence[] | undefined {
    return this.manifest?.sheets[vtexKey];
  }

  getTexture(relPath: string, wrapRepeatV = false): THREE.Texture {
    const url = `${BASE_PARTICLES_URL}${relPath}`;
    const cacheKey = wrapRepeatV ? `${url}::rep` : url;
    const cached = this.textures.get(cacheKey);
    if (cached) return cached;

    if (!this.texPending.has(cacheKey)) {
      this.texPending.add(cacheKey);
      this.texLoader.load(
        url,
        (tex) => {
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = false;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = wrapRepeatV ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
          tex.needsUpdate = true;
          this.textures.set(cacheKey, tex);
          this.texPending.delete(cacheKey);
          // Update any materials bound to fallback texture
          for (const [mKey, mat] of this.materials) {
            if (mKey.startsWith(`${cacheKey}|`)) {
              mat.uniforms.uMap.value = tex;
              mat.needsUpdate = true;
            }
            if (mat.userData.alphaTexKey === cacheKey) {
              mat.uniforms.uAlphaMap.value = tex;
              mat.needsUpdate = true;
            }
          }
        },
        undefined,
        () => {
          this.texPending.delete(cacheKey);
        },
      );
    }
    return this.loadingBlankTex;
  }

  getMaterial(
    relPath: string | null,
    blendMode: string,
    overbright: number,
    disableDepthTest: boolean,
    wrapRepeatV = false,
    rgbAlpha = false,
    alphaMaskRelPath: string | null = null,
    alphaMaskRgb = false,
    uvScaleU = 1,
    uvOffU = 0,
    clampUv = false,
    cableFade = false,
  ): THREE.ShaderMaterial {
    const isAdd = blendMode === 'PARTICLE_OUTPUT_BLEND_MODE_ADD' || blendMode === 'PARTICLE_OUTPUT_BLEND_MODE_HALF_BLEND_ADD';
    const isMod2x = blendMode === 'PARTICLE_OUTPUT_BLEND_MODE_MOD2X';
    const texKey = relPath ? `${BASE_PARTICLES_URL}${relPath}${wrapRepeatV ? '::rep' : ''}` : '__glow__';
    const alphaTexKey = alphaMaskRelPath ? `${BASE_PARTICLES_URL}${alphaMaskRelPath}` : '';
    // Compress Source 2 HDR overbright smoothly for LDR WebGL while keeping linear additive cores vivid
    const safeOb = Number.isFinite(overbright) ? overbright : 1;
    const ob = isAdd
      ? Math.max(0.6, Math.min(2.5, 1.15 + (Math.max(1, safeOb) - 1) * 0.2))
      : Math.max(0.5, Math.min(1.6, 1 + (Math.max(1, safeOb) - 1) * 0.14));
    const matKey = `${texKey}|${isAdd ? 'add' : isMod2x ? 'mod' : 'norm'}|${ob.toFixed(2)}|${disableDepthTest ? 1 : 0}|${rgbAlpha ? 1 : 0}|${alphaTexKey}|${alphaMaskRgb ? 1 : 0}|${uvScaleU.toFixed(2)}|${uvOffU.toFixed(2)}|${clampUv ? 1 : 0}|${cableFade ? 1 : 0}`;

    const cached = this.materials.get(matKey);
    if (cached) return cached;

    const map = relPath ? this.getTexture(relPath, wrapRepeatV) : this.softGlowTex;
    const alphaMap = alphaMaskRelPath ? this.getTexture(alphaMaskRelPath, false) : this.softGlowTex;
    const mat = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uMap: { value: map },
        uAlphaMap: { value: alphaMap },
        uOverbright: { value: ob },
        uAdd: { value: isAdd ? 1.0 : 0.0 },
        uMod2x: { value: isMod2x ? 1.0 : 0.0 },
        uRgbAlpha: { value: rgbAlpha ? 1.0 : 0.0 },
        uHasAlphaMap: { value: alphaMaskRelPath ? 1.0 : 0.0 },
        uAlphaMapRgb: { value: alphaMaskRgb ? 1.0 : 0.0 },
        uUvScale: { value: new THREE.Vector2(uvScaleU, 1) },
        uUvOff: { value: new THREE.Vector2(uvOffU, 0) },
        uClampUv: { value: clampUv ? 1.0 : 0.0 },
        uCableFade: { value: cableFade ? 1.0 : 0.0 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: !disableDepthTest,
      side: THREE.DoubleSide,
      blending: isAdd
        ? THREE.AdditiveBlending
        : isMod2x
          ? THREE.CustomBlending
          : THREE.NormalBlending,
      ...(isMod2x
        ? {
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.DstColorFactor,
            blendDst: THREE.SrcColorFactor,
          }
        : {}),
    });
    if (alphaTexKey) mat.userData.alphaTexKey = alphaTexKey;
    this.materials.set(matKey, mat);
    return mat;
  }

  getGltf(vmdlKey: string): GLTF | null {
    const norm = vmdlKey.toLowerCase();
    const rel = this.manifest?.models[norm];
    if (!rel) return null;
    const cached = this.gltfs.get(norm);
    if (cached) return cached;
    if (!this.gltfPending.has(norm)) {
      this.gltfPending.add(norm);
      this.gltfLoader.load(
        `${BASE_PARTICLES_URL}${rel}`,
        (gltf) => {
          this.gltfs.set(norm, gltf);
          this.gltfPending.delete(norm);
        },
        undefined,
        () => {
          this.gltfPending.delete(norm);
        },
      );
    }
    return null;
  }

  dispose(): void {
    this.softGlowTex.dispose();
    this.loadingBlankTex.dispose();
    for (const tex of this.textures.values()) tex.dispose();
    this.textures.clear();
    for (const mat of this.materials.values()) mat.dispose();
    this.materials.clear();
    this.gltfs.clear();
    this.dracoLoader.dispose();
  }
}

interface QuadBatch {
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  posArr: Float32Array;
  uvArr: Float32Array;
  colArr: Float32Array;
  maxQuads: number;
  usedQuads: number;
}

interface ModelSlot {
  wrapper: THREE.Group;
  modelKey: string;
  mixer: THREE.AnimationMixer | null;
  actions: THREE.AnimationAction[];
  activeSeq: number;
  lastAge: number;
}

function createQuadBatch(maxQuads: number, mat: THREE.ShaderMaterial, renderOrder: number): QuadBatch {
  const posArr = new Float32Array(maxQuads * 4 * 3);
  const uvArr = new Float32Array(maxQuads * 4 * 2);
  const colArr = new Float32Array(maxQuads * 4 * 4);
  const indices = new Uint16Array(maxQuads * 6);
  for (let i = 0; i < maxQuads; i++) {
    const v = i * 4;
    const o = i * 6;
    indices[o] = v;
    indices[o + 1] = v + 1;
    indices[o + 2] = v + 2;
    indices[o + 3] = v;
    indices[o + 4] = v + 2;
    indices[o + 5] = v + 3;
  }
  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(posArr, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const uvAttr = new THREE.BufferAttribute(uvArr, 2);
  uvAttr.setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(colArr, 4);
  colAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('uv', uvAttr);
  geo.setAttribute('color', colAttr);
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.setDrawRange(0, 0);

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.raycast = () => {};
  mesh.renderOrder = renderOrder;
  return { mesh, geo, posArr, uvArr, colArr, maxQuads, usedQuads: 0 };
}

function dirToScene(dx: number, dy: number, dz: number, transform: MapTransformConfig, out: THREE.Vector3): THREE.Vector3 {
  const sy = dz;
  const sz = transform.flipZ ? -dy : dy;
  out.set(dx, sy, sz);
  if (transform.rotYDeg) {
    out.applyAxisAngle(new THREE.Vector3(0, 1, 0), (transform.rotYDeg * Math.PI) / 180);
  }
  return out;
}

class SimRendererView {
  readonly group = new THREE.Group();
  readonly sim: VpcfSystemSim;
  private assets: VpcfAssetCache;
  private quadBatches: Map<number, QuadBatch> = new Map();
  private modelPools: Map<number, ModelSlot[]> = new Map();
  private lastCamMatrix = new THREE.Matrix4();
  private transform: MapTransformConfig | null = null;
  private hasModels = false;

  constructor(sim: VpcfSystemSim, assets: VpcfAssetCache) {
    this.sim = sim;
    this.assets = assets;
  }

  private getActiveTexInputs(node: VpcfNode): Array<{
    m_hTexture?: string;
    m_bEnabled?: boolean;
    m_nTextureChannels?: string;
    m_TextureControls?: {
      m_flFinalTextureScaleU?: ParticleFloatInput;
      m_flFinalTextureScaleV?: ParticleFloatInput;
      m_flFinalTextureOffsetU?: ParticleFloatInput;
      m_flFinalTextureOffsetV?: ParticleFloatInput;
      m_bClampUVs?: boolean;
    };
  }> {
    const raw = node.m_vecTexturesInput as
      | Array<{
          m_hTexture?: string;
          m_bEnabled?: boolean;
          m_nTextureChannels?: string;
          m_TextureControls?: {
            m_flFinalTextureScaleU?: ParticleFloatInput;
            m_flFinalTextureScaleV?: ParticleFloatInput;
            m_flFinalTextureOffsetU?: ParticleFloatInput;
            m_flFinalTextureOffsetV?: ParticleFloatInput;
            m_bClampUVs?: boolean;
          };
        }>
      | undefined;
    if (!raw) return [];
    return raw.filter((item) => item && item.m_bEnabled !== false && item.m_hTexture);
  }

  private resolveRendererTexture(node: VpcfNode): { vtexKey: string; relPath: string | null } {
    if (node._class === 'C_OP_RenderDeferredLight') {
      const hTex = node.m_hTexture as string | undefined;
      if (!hTex || hTex.toLowerCase().includes('warp')) {
        return { vtexKey: '', relPath: null };
      }
      const k = hTex.toLowerCase();
      return { vtexKey: k, relPath: this.assets.manifest?.textures[k] ?? null };
    }
    const texInputs = this.getActiveTexInputs(node);
    if (texInputs.length > 0 && texInputs[0].m_hTexture) {
      const k = texInputs[0].m_hTexture.toLowerCase();
      return { vtexKey: k, relPath: this.assets.manifest?.textures[k] ?? null };
    }
    const hTex = node.m_hTexture as string | undefined;
    if (hTex) {
      const k = hTex.toLowerCase();
      return { vtexKey: k, relPath: this.assets.manifest?.textures[k] ?? null };
    }
    const hMat =
      (node.m_hProjectedMaterial as string | undefined) ??
      (node.m_hMaterial as string | undefined) ??
      ((node.m_vecProjectedMaterials as Array<{ m_hMaterial?: string }> | undefined)?.[0]?.m_hMaterial);
    if (hMat) {
      const matMeta = this.assets.manifest?.materials[hMat.toLowerCase()];
      return { vtexKey: hMat.toLowerCase(), relPath: matMeta?.tex ?? null };
    }
    return { vtexKey: '', relPath: null };
  }

  private getOrCreateQuadBatch(rIdx: number, r: VpcfNode, maxQuads: number, wrapRepeatV = false): QuadBatch {
    const existing = this.quadBatches.get(rIdx);
    if (existing) return existing;

    const { relPath } = this.resolveRendererTexture(r);
    const texInputs = this.getActiveTexInputs(r);
    const firstChan = texInputs[0]?.m_nTextureChannels ?? '';
    const relLow = (relPath ?? '').toLowerCase();
    const rgbAlpha =
      firstChan === 'SPRITECARD_TEXTURE_CHANNEL_MIX_A_RGBALPHA' ||
      firstChan === 'SPRITECARD_TEXTURE_CHANNEL_MIX_RGBA_RGBALPHA' ||
      firstChan === 'SPRITECARD_TEXTURE_CHANNEL_MIX_RALPHA' ||
      relLow.includes('lava_trail_liquid_center') ||
      relLow.includes('lava_splash') ||
      relLow.includes('lava_flaps_beam');

    // Optional secondary alpha-mask texture (e.g. particle_square_gradient_2 fading vertical wind streaks)
    let alphaMaskRel: string | null = null;
    let alphaMaskRgb = false;
    for (let ti = 1; ti < texInputs.length; ti++) {
      const ch = texInputs[ti].m_nTextureChannels ?? '';
      if (
        ch === 'SPRITECARD_TEXTURE_CHANNEL_MIX_A' ||
        ch === 'SPRITECARD_TEXTURE_CHANNEL_MIX_A_RGBALPHA' ||
        ch === 'SPRITECARD_TEXTURE_CHANNEL_MIX_RALPHA'
      ) {
        const mk = texInputs[ti].m_hTexture?.toLowerCase();
        const mRel = mk ? (this.assets.manifest?.textures[mk] ?? null) : null;
        if (mRel) {
          alphaMaskRel = mRel;
          alphaMaskRgb = ch !== 'SPRITECARD_TEXTURE_CHANNEL_MIX_A';
          break;
        }
      }
    }

    const ctx = this.sim.getEvalCtx();
    const tc0 = texInputs[0]?.m_TextureControls;
    const rawScaleU = tc0?.m_flFinalTextureScaleU ? evalFloat(tc0.m_flFinalTextureScaleU, null, ctx, 1) : 1;
    const uvScaleU = r._class === 'C_OP_RenderSprites' && rawScaleU > 0 && rawScaleU !== 1 ? rawScaleU : 1;
    const uvOffU = r._class === 'C_OP_RenderSprites' && tc0?.m_flFinalTextureOffsetU ? evalFloat(tc0.m_flFinalTextureOffsetU, null, ctx, 0) : 0;
    const clampUv = Boolean(tc0?.m_bClampUVs) && (uvScaleU !== 1 || uvOffU !== 0);

    let blend = String(r.m_nOutputBlendMode ?? '');
    if (r._class === 'C_OP_RenderDeferredLight') blend = 'PARTICLE_OUTPUT_BLEND_MODE_ADD';
    const addSelf = evalFloat(r.m_flAddSelfAmount as ParticleFloatInput, null, ctx, 0);
    if (!blend && rgbAlpha && addSelf >= 1) {
      blend = 'PARTICLE_OUTPUT_BLEND_MODE_ADD';
    }
    let overbright = evalFloat(r.m_flOverbrightFactor as ParticleFloatInput, null, ctx, 1);
    if (r._class === 'C_OP_RenderProjected' || r._class === 'C_OP_RenderCables') {
      const hMat =
        (r.m_hProjectedMaterial as string | undefined) ??
        (r.m_hMaterial as string | undefined) ??
        ((r.m_vecProjectedMaterials as Array<{ m_hMaterial?: string }> | undefined)?.[0]?.m_hMaterial);
      const meta = hMat ? this.assets.manifest?.materials[hMat.toLowerCase()] : undefined;
      if (meta?.additive) blend = 'PARTICLE_OUTPUT_BLEND_MODE_ADD';
      else if (meta?.mod2x) blend = 'PARTICLE_OUTPUT_BLEND_MODE_MOD2X';
      if (meta?.overbright) overbright = Math.max(overbright, meta.overbright);
    }

    const disableZ = Boolean(r.m_bDisableZBuffering);
    const cableFade = r._class === 'C_OP_RenderCables';
    const mat = this.assets.getMaterial(
      relPath,
      blend,
      overbright,
      disableZ,
      wrapRepeatV,
      rgbAlpha,
      alphaMaskRel,
      alphaMaskRgb,
      uvScaleU,
      uvOffU,
      clampUv,
      cableFade,
    );
    const order = blend === 'PARTICLE_OUTPUT_BLEND_MODE_ADD' ? 24 : r._class === 'C_OP_RenderProjected' ? 18 : 22;
    const batch = createQuadBatch(Math.max(1, maxQuads), mat, order);
    batch.mesh.onBeforeRender = (_renderer, _scene, cam) => {
      // Capture active camera on frame 1 and re-billboard immediately when orbiting while paused
      if (this.assets.activeCamera !== cam || !this.lastCamMatrix.equals(cam.matrixWorld)) {
        this.assets.activeCamera = cam;
        this.lastCamMatrix.copy(cam.matrixWorld);
        if (this.transform) this.updateGeometry(this.transform, 0, cam);
      }
    };
    this.quadBatches.set(rIdx, batch);
    this.group.add(batch.mesh);
    return batch;
  }

  updateGeometry(transform: MapTransformConfig, dt: number, camOverride?: THREE.Camera): void {
    this.transform = transform;
    const renderers = this.sim.def.renderers ?? [];
    const ps = this.sim.particles;
    const scale = transform.scale;
    const cam = camOverride ?? this.assets.activeCamera ?? undefined;

    let camRightX = 1, camRightY = 0, camRightZ = 0;
    let camUpX = 0, camUpY = 1, camUpZ = 0;
    let camPosX = 0, camPosY = 10, camPosZ = 10;
    if (cam) {
      const e = cam.matrixWorld.elements;
      camRightX = e[0];
      camRightY = e[1];
      camRightZ = e[2];
      camUpX = e[4];
      camUpY = e[5];
      camUpZ = e[6];
      camPosX = e[12];
      camPosY = e[13];
      camPosZ = e[14];
    }

    const ctx = this.sim.getEvalCtx();
    for (let rIdx = 0; rIdx < renderers.length; rIdx++) {
      const r = renderers[rIdx];
      const cls = r._class;
      // Skip non-billboard renderers: screen shake, velocity rotate, refract warps, and deferred point lights
      // (C_OP_RenderDeferredLight illuminates geometry in Source 2's deferred pass — never a floating billboard disc)
      if (
        cls === 'C_OP_RenderScreenShake' ||
        cls === 'C_OP_RenderScreenVelocityRotate' ||
        cls === 'C_OP_RenderDeferredLight' ||
        r.m_bRefract
      ) {
        continue;
      }

      if (cls === 'C_OP_RenderModels') {
        this.hasModels = true;
        this.updateModels(rIdx, r, ps, transform, dt);
        continue;
      }

      if (ps.length === 0) {
        const b = this.quadBatches.get(rIdx);
        if (b) b.geo.setDrawRange(0, 0);
        continue;
      }

      const maxQ = cls === 'C_OP_RenderRopes' || cls === 'C_OP_RenderCables' ? Math.max(4, ps.length * 2) : Math.max(4, this.sim.def.maxP || ps.length);
      const wrapRepeat = cls === 'C_OP_RenderRopes' || cls === 'C_OP_RenderCables';
      const batch = this.getOrCreateQuadBatch(rIdx, r, maxQ, wrapRepeat);
      const { vtexKey } = this.resolveRendererTexture(r);
      const sheet = this.assets.getSheet(vtexKey);
      const animRate = evalFloat(r.m_flAnimationRate as ParticleFloatInput, null, ctx, 0);
      const animateInFps = Boolean(r.m_bAnimateInFPS);
      const alphaScale = evalFloat(r.m_flAlphaScale as ParticleFloatInput, null, ctx, 1);
      evalVec(r.m_vecColorScale as ParticleVecInput, null, ctx, TMP_VEC, [1, 1, 1]);
      const colScaleR = TMP_VEC[0], colScaleG = TMP_VEC[1], colScaleB = TMP_VEC[2];

      let q = 0;
      if (cls === 'C_OP_RenderRopes' || cls === 'C_OP_RenderCables') {
        if (ps.length >= 2) {
          const vWorld = Math.max(16, evalFloat(r.m_flTextureVWorldSize as ParticleFloatInput, null, ctx, 128));
          const vScroll = evalFloat(r.m_flTextureVScrollRate as ParticleFloatInput, null, ctx, 0);
          const ropeTex0 = this.getActiveTexInputs(r)[0]?.m_TextureControls;
          const vCtrlOff = ropeTex0?.m_flFinalTextureOffsetV
            ? evalFloat(ropeTex0.m_flFinalTextureOffsetV, null, ctx, 0)
            : 0;
          const flipRopeU = ropeTex0?.m_flFinalTextureScaleU
            ? evalFloat(ropeTex0.m_flFinalTextureScaleU, null, ctx, 1) < 0
            : false;
          const uLeft = flipRopeU ? 1 : 0;
          const uRight = flipRopeU ? 0 : 1;
          const vOff = evalFloat(r.m_flTextureVOffset as ParticleFloatInput, null, ctx, 0) + vCtrlOff;
          const radScale = evalFloat(r.m_flRadiusScale as ParticleFloatInput, null, ctx, 1);
          const worldZ = r.m_nOrientationType === 'PARTICLE_ORIENTATION_WORLD_Z_ALIGNED';
          const closedLoop = Boolean(r.m_bClosedLoop) && ps.length >= 3;
          const segCount = closedLoop ? ps.length : ps.length - 1;

          let accV = vOff + this.sim.collectionAge * vScroll;
          for (let i = 0; i < segCount && q < batch.maxQuads; i++) {
            const p0 = ps[i];
            const p1 = ps[(i + 1) % ps.length];
            dotaToScene(p0.px, p0.py, p0.pz, transform, TMP_POS);
            dotaToScene(p1.px, p1.py, p1.pz, transform, TMP_POS2);
            const segHammer = Math.hypot(p1.px - p0.px, p1.py - p0.py, p1.pz - p0.pz);
            const nextV = accV + segHammer / vWorld;

            const tx = TMP_POS2.x - TMP_POS.x;
            const ty = TMP_POS2.y - TMP_POS.y;
            const tz = TMP_POS2.z - TMP_POS.z;
            if (worldZ) {
              TMP_RIGHT.set(-tz, 0, tx);
            } else {
              const mx = (TMP_POS.x + TMP_POS2.x) * 0.5;
              const my = (TMP_POS.y + TMP_POS2.y) * 0.5;
              const mz = (TMP_POS.z + TMP_POS2.z) * 0.5;
              TMP_FWD.set(camPosX - mx, camPosY - my, camPosZ - mz);
              TMP_RIGHT.set(ty * TMP_FWD.z - tz * TMP_FWD.y, tz * TMP_FWD.x - tx * TMP_FWD.z, tx * TMP_FWD.y - ty * TMP_FWD.x);
            }
            if (TMP_RIGHT.lengthSq() < 1e-8) TMP_RIGHT.set(1, 0, 0);
            TMP_RIGHT.normalize();

            const w0 = p0.radius * radScale * scale * 0.45;
            const w1 = p1.radius * radScale * scale * 0.45;
            const a0 = Math.max(0, Math.min(1, p0.alpha * p0.alpha2 * alphaScale * 0.85));
            const a1 = Math.max(0, Math.min(1, p1.alpha * p1.alpha2 * alphaScale * 0.85));

            this.writeQuad(
              batch,
              q++,
              TMP_POS.x - TMP_RIGHT.x * w0, TMP_POS.y - TMP_RIGHT.y * w0, TMP_POS.z - TMP_RIGHT.z * w0,
              TMP_POS.x + TMP_RIGHT.x * w0, TMP_POS.y + TMP_RIGHT.y * w0, TMP_POS.z + TMP_RIGHT.z * w0,
              TMP_POS2.x + TMP_RIGHT.x * w1, TMP_POS2.y + TMP_RIGHT.y * w1, TMP_POS2.z + TMP_RIGHT.z * w1,
              TMP_POS2.x - TMP_RIGHT.x * w1, TMP_POS2.y - TMP_RIGHT.y * w1, TMP_POS2.z - TMP_RIGHT.z * w1,
              uLeft, accV, uRight, nextV,
              p0.r * colScaleR, p0.g * colScaleG, p0.b * colScaleB, a0,
              p1.r * colScaleR, p1.g * colScaleG, p1.b * colScaleB, a1,
            );
            accV = nextV;
          }
        }
      } else if (cls === 'C_OP_RenderTrails') {
        const lenFade = Math.max(0.01, evalFloat(r.m_flLengthFadeInTime as ParticleFloatInput, null, ctx, 0.2));
        const maxLen = evalFloat(r.m_flMaxLength as ParticleFloatInput, null, ctx, 200);
        const minLen = evalFloat(r.m_flMinLength as ParticleFloatInput, null, ctx, 2);
        const tailAlphaScale = evalFloat(r.m_flTailAlphaScale as ParticleFloatInput, null, ctx, 0);
        const texCtrls = (
          r.m_vecTexturesInput as Array<{ m_TextureControls?: { m_flFinalTextureScaleV?: ParticleFloatInput } }> | undefined
        )?.[0]?.m_TextureControls;
        const flipTrailV = evalFloat(texCtrls?.m_flFinalTextureScaleV, null, ctx, 1) < 0;

        for (let i = 0; i < ps.length && q < batch.maxQuads; i++) {
          const p = ps[i];
          const radScale = evalFloat(r.m_flRadiusScale as ParticleFloatInput, p, ctx, 1);
          const halfW = Math.max(0.02, p.radius * radScale * scale);
          dotaToScene(p.px, p.py, p.pz, transform, TMP_POS);
          const speed = Math.hypot(p.vx, p.vy, p.vz);
          const trailHammer = Math.max(minLen, Math.min(maxLen, speed * p.trailLen * Math.min(1, p.age / lenFade)));
          if (speed > 1e-2) {
            dirToScene(-p.vx / speed, -p.vy / speed, -p.vz / speed, transform, TMP_UP);
          } else {
            TMP_UP.set(0, 1, 0);
          }
          TMP_POS2.copy(TMP_POS).addScaledVector(TMP_UP, trailHammer * scale);

          TMP_FWD.set(camPosX - TMP_POS.x, camPosY - TMP_POS.y, camPosZ - TMP_POS.z);
          TMP_RIGHT.crossVectors(TMP_UP, TMP_FWD);
          if (TMP_RIGHT.lengthSq() < 1e-8) TMP_RIGHT.set(1, 0, 0);
          TMP_RIGHT.normalize().multiplyScalar(halfW);

          const [u0, v0, u1, v1] = this.sampleSheetUv(sheet, p, animRate, animateInFps);
          const vTail = flipTrailV ? v0 : v1;
          const vHead = flipTrailV ? v1 : v0;
          const ha = Math.max(0, Math.min(1, p.alpha * p.alpha2 * alphaScale));
          const ta = ha * tailAlphaScale;
          this.writeQuad(
            batch,
            q++,
            TMP_POS2.x - TMP_RIGHT.x, TMP_POS2.y - TMP_RIGHT.y, TMP_POS2.z - TMP_RIGHT.z,
            TMP_POS2.x + TMP_RIGHT.x, TMP_POS2.y + TMP_RIGHT.y, TMP_POS2.z + TMP_RIGHT.z,
            TMP_POS.x + TMP_RIGHT.x, TMP_POS.y + TMP_RIGHT.y, TMP_POS.z + TMP_RIGHT.z,
            TMP_POS.x - TMP_RIGHT.x, TMP_POS.y - TMP_RIGHT.y, TMP_POS.z - TMP_RIGHT.z,
            u0, vTail, u1, vHead,
            p.r * colScaleR, p.g * colScaleG, p.b * colScaleB, ta,
            p.r * colScaleR, p.g * colScaleG, p.b * colScaleB, ha,
          );
        }
      } else {
        // C_OP_RenderSprites, C_OP_RenderProjected
        const isProjected = cls === 'C_OP_RenderProjected';
        const orient = String(r.m_nOrientationType ?? '');
        const worldZ = isProjected || orient === 'PARTICLE_ORIENTATION_WORLD_Z_ALIGNED';
        const screenZ = orient === 'PARTICLE_ORIENTATION_SCREEN_Z_ALIGNED';
        const alignNormal = orient === 'PARTICLE_ORIENTATION_ALIGN_TO_PARTICLE_NORMAL';

        for (let i = 0; i < ps.length && q < batch.maxQuads; i++) {
          const p = ps[i];
          const radScale = evalFloat(r.m_flRadiusScale as ParticleFloatInput, p, ctx, 1);
          const half = Math.max(0.015, p.radius * radScale * scale);
          dotaToScene(p.px, p.py, p.pz, transform, TMP_POS);
          if (worldZ) TMP_POS.y += isProjected ? 0.035 : 0.02;

          if (worldZ) {
            const ang = p.roll + p.yaw;
            const c = Math.cos(ang) * half;
            const s = Math.sin(ang) * half;
            TMP_RIGHT.set(c, 0, -s);
            TMP_UP.set(-s, 0, -c);
          } else if (screenZ) {
            // Cylindrical billboard locked to vertical world +Y (Hammer +Z) facing camera horizontally
            const hx = camPosX - TMP_POS.x;
            const hz = camPosZ - TMP_POS.z;
            const hLen = Math.hypot(hx, hz) || 1;
            const rx = hz / hLen;
            const rz = -hx / hLen;
            const c = Math.cos(p.roll) * half;
            const s = Math.sin(p.roll) * half;
            TMP_RIGHT.set(rx * c, s, rz * c);
            TMP_UP.set(-rx * s, c, -rz * s);
          } else if (alignNormal) {
            dirToScene(p.nx, p.ny, p.nz, transform, TMP_FWD);
            if (TMP_FWD.lengthSq() < 1e-6) TMP_FWD.set(0, 1, 0);
            TMP_FWD.normalize();
            const ref = Math.abs(TMP_FWD.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
            TMP_RIGHT.crossVectors(ref, TMP_FWD).normalize();
            TMP_UP.crossVectors(TMP_FWD, TMP_RIGHT).normalize();
            const c = Math.cos(p.roll) * half;
            const s = Math.sin(p.roll) * half;
            const rx = TMP_RIGHT.x * c + TMP_UP.x * s;
            const ry = TMP_RIGHT.y * c + TMP_UP.y * s;
            const rz = TMP_RIGHT.z * c + TMP_UP.z * s;
            const ux = -TMP_RIGHT.x * s + TMP_UP.x * c;
            const uy = -TMP_RIGHT.y * s + TMP_UP.y * c;
            const uz = -TMP_RIGHT.z * s + TMP_UP.z * c;
            TMP_RIGHT.set(rx, ry, rz);
            TMP_UP.set(ux, uy, uz);
          } else {
            const c = Math.cos(p.roll) * half;
            const s = Math.sin(p.roll) * half;
            TMP_RIGHT.set(camRightX * c + camUpX * s, camRightY * c + camUpY * s, camRightZ * c + camUpZ * s);
            TMP_UP.set(-camRightX * s + camUpX * c, -camRightY * s + camUpY * c, -camRightZ * s + camUpZ * c);
          }

          const [u0Raw, v0, u1Raw, v1] = this.sampleSheetUv(sheet, p, animRate, animateInFps);
          const u0 = p.yawFlip < 0 ? u1Raw : u0Raw;
          const u1 = p.yawFlip < 0 ? u0Raw : u1Raw;
          const a = Math.max(0, Math.min(1, p.alpha * p.alpha2 * alphaScale));

          this.writeQuad(
            batch,
            q++,
            TMP_POS.x - TMP_RIGHT.x - TMP_UP.x, TMP_POS.y - TMP_RIGHT.y - TMP_UP.y, TMP_POS.z - TMP_RIGHT.z - TMP_UP.z,
            TMP_POS.x + TMP_RIGHT.x - TMP_UP.x, TMP_POS.y + TMP_RIGHT.y - TMP_UP.y, TMP_POS.z + TMP_RIGHT.z - TMP_UP.z,
            TMP_POS.x + TMP_RIGHT.x + TMP_UP.x, TMP_POS.y + TMP_RIGHT.y + TMP_UP.y, TMP_POS.z + TMP_RIGHT.z + TMP_UP.z,
            TMP_POS.x - TMP_RIGHT.x + TMP_UP.x, TMP_POS.y - TMP_RIGHT.y + TMP_UP.y, TMP_POS.z - TMP_RIGHT.z + TMP_UP.z,
            u0, v1, u1, v0,
            p.r * colScaleR, p.g * colScaleG, p.b * colScaleB, a,
            p.r * colScaleR, p.g * colScaleG, p.b * colScaleB, a,
          );
        }
      }

      batch.usedQuads = q;
      batch.geo.setDrawRange(0, q * 6);
      (batch.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (batch.geo.attributes.uv as THREE.BufferAttribute).needsUpdate = true;
      (batch.geo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  private sampleSheetUv(
    sheet: SheetSequence[] | undefined,
    p: SimParticle,
    animRate: number,
    animateInFps: boolean,
  ): [number, number, number, number] {
    if (!sheet || sheet.length === 0) return [0, 0, 1, 1];
    const seq = sheet[Math.min(sheet.length - 1, Math.max(0, p.seq))];
    if (!seq || seq.frames.length === 0) return [0, 0, 1, 1];
    const frames = seq.frames;
    let fIdx = 0;
    if (frames.length > 1) {
      let fFloat = 0;
      if (animateInFps || animRate >= 3) {
        fFloat = p.age * (animRate || 30);
      } else {
        const lifeFrac = p.age / Math.max(0.05, p.life);
        fFloat = lifeFrac * Math.max(1, animRate) * frames.length;
      }
      if (seq.clamp) {
        fIdx = Math.min(frames.length - 1, Math.max(0, Math.floor(fFloat)));
      } else {
        fIdx = ((Math.floor(fFloat) % frames.length) + frames.length) % frames.length;
      }
    }
    const f = frames[fIdx];
    return [f[0], f[1], f[2], f[3]];
  }

  private writeQuad(
    batch: QuadBatch,
    qi: number,
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
    x3: number, y3: number, z3: number,
    u0: number, vBottom: number, u1: number, vTop: number,
    r0: number, g0: number, b0: number, a0: number,
    r1: number, g1: number, b1: number, a1: number,
  ): void {
    if (
      !Number.isFinite(x0 + y0 + z0 + x1 + y1 + z1 + x2 + y2 + z2 + x3 + y3 + z3 + u0 + u1 + vTop + vBottom)
    ) {
      return;
    }
    const pOff = qi * 12;
    batch.posArr[pOff] = x0; batch.posArr[pOff + 1] = y0; batch.posArr[pOff + 2] = z0;
    batch.posArr[pOff + 3] = x1; batch.posArr[pOff + 4] = y1; batch.posArr[pOff + 5] = z1;
    batch.posArr[pOff + 6] = x2; batch.posArr[pOff + 7] = y2; batch.posArr[pOff + 8] = z2;
    batch.posArr[pOff + 9] = x3; batch.posArr[pOff + 10] = y3; batch.posArr[pOff + 11] = z3;

    const uOff = qi * 8;
    batch.uvArr[uOff] = u0; batch.uvArr[uOff + 1] = vBottom;
    batch.uvArr[uOff + 2] = u1; batch.uvArr[uOff + 3] = vBottom;
    batch.uvArr[uOff + 4] = u1; batch.uvArr[uOff + 5] = vTop;
    batch.uvArr[uOff + 6] = u0; batch.uvArr[uOff + 7] = vTop;

    const cOff = qi * 16;
    batch.colArr[cOff] = r0; batch.colArr[cOff + 1] = g0; batch.colArr[cOff + 2] = b0; batch.colArr[cOff + 3] = a0;
    batch.colArr[cOff + 4] = r0; batch.colArr[cOff + 5] = g0; batch.colArr[cOff + 6] = b0; batch.colArr[cOff + 7] = a0;
    batch.colArr[cOff + 8] = r1; batch.colArr[cOff + 9] = g1; batch.colArr[cOff + 10] = b1; batch.colArr[cOff + 11] = a1;
    batch.colArr[cOff + 12] = r1; batch.colArr[cOff + 13] = g1; batch.colArr[cOff + 14] = b1; batch.colArr[cOff + 15] = a1;
  }

  private updateModels(
    rIdx: number,
    r: VpcfNode,
    ps: SimParticle[],
    transform: MapTransformConfig,
    dt: number,
  ): void {
    const modelList = r.m_ModelList as Array<{ m_model?: string }> | undefined;
    const rawKey = modelList?.[0]?.m_model?.toLowerCase();
    if (!rawKey || rawKey.endsWith('invisiblebox.vmdl')) return;

    const gltf = this.assets.getGltf(rawKey);
    if (!gltf) return;

    let pool = this.modelPools.get(rIdx);
    if (!pool) {
      pool = [];
      this.modelPools.set(rIdx, pool);
    }

    const ctx = this.sim.getEvalCtx();
    const animRate = evalFloat(r.m_flAnimationRate as ParticleFloatInput, null, ctx, 1);
    const need = Math.min(24, ps.length);

    for (let i = 0; i < need; i++) {
      const p = ps[i];
      let slot = pool[i];
      if (!slot) {
        const wrapper = new THREE.Group();
        const cloned = cloneSkinned(gltf.scene);
        // When a model renderer selects a bodygroup (e.g. Dire tower boulder variants .0..4), display only one variant
        if (r.m_nBodyGroupField !== undefined) {
          const meshes: THREE.Object3D[] = [];
          cloned.traverse((obj) => {
            if ((obj as THREE.Mesh).isMesh) meshes.push(obj);
          });
          if (meshes.length > 1) {
            const pick = Math.floor(Math.abs(p.f18 || p.id)) % meshes.length;
            for (let mi = 0; mi < meshes.length; mi++) meshes[mi].visible = mi === pick;
          }
        }
        wrapper.add(cloned);
        let mixer: THREE.AnimationMixer | null = null;
        const actions: THREE.AnimationAction[] = [];
        if (r.m_bAnimated && gltf.animations.length > 0) {
          mixer = new THREE.AnimationMixer(cloned);
          for (const clip of gltf.animations) {
            const act = mixer.clipAction(clip);
            if (!r.m_bForceLoopingAnimation) {
              act.setLoop(THREE.LoopOnce, 1);
              act.clampWhenFinished = true;
            }
            actions.push(act);
          }
          const idx = Math.min(actions.length - 1, Math.max(0, p.seq));
          actions[idx]?.play();
        }
        slot = { wrapper, modelKey: rawKey, mixer, actions, activeSeq: p.seq, lastAge: p.age };
        pool.push(slot);
        this.group.add(wrapper);
      }

      slot.wrapper.visible = p.alpha * p.alpha2 > 0.02;
      dotaToScene(p.px, p.py, p.pz, transform, slot.wrapper.position);
      const radScale = evalFloat(r.m_flRadiusScale as ParticleFloatInput, p, ctx, 1);
      const sc = UNITY_TO_THREE_ENTITY * Math.max(0.05, Math.min(20, p.radius * radScale));
      slot.wrapper.scale.setScalar(sc);

      // Orient: normal (field 21) -> +Z forward, unless m_bOrientZ keeps upright +Y
      if (!r.m_bOrientZ && (p.nx !== 0 || p.ny !== 0 || p.nz !== 1)) {
        dirToScene(p.nx, p.ny, p.nz, transform, TMP_FWD).normalize();
        TMP_UP.set(0, 1, 0);
        if (Math.abs(TMP_FWD.y) > 0.96) TMP_UP.set(1, 0, 0);
        TMP_RIGHT.crossVectors(TMP_UP, TMP_FWD).normalize();
        TMP_UP.crossVectors(TMP_FWD, TMP_RIGHT).normalize();
        TMP_MAT.makeBasis(TMP_RIGHT, TMP_UP, TMP_FWD);
        TMP_QUAT.setFromRotationMatrix(TMP_MAT);
        slot.wrapper.quaternion.copy(TMP_QUAT);
        if (p.roll !== 0) slot.wrapper.rotateZ(p.roll);
        if (p.pitch !== 0) slot.wrapper.rotateX(p.pitch);
        if (p.yaw !== 0) slot.wrapper.rotateY(p.yaw);
      } else {
        slot.wrapper.rotation.set(p.pitch, p.yaw, p.roll, 'YXZ');
      }

      if (slot.mixer && dt > 0) {
        const seqIdx = Math.min(slot.actions.length - 1, Math.max(0, p.seq));
        if (seqIdx !== slot.activeSeq && slot.actions[seqIdx]) {
          slot.actions[slot.activeSeq]?.fadeOut(0.1);
          slot.actions[seqIdx].reset().play();
          slot.activeSeq = seqIdx;
        }
        const rateMul = r.m_bScaleAnimationRate ? Math.max(0.5, animRate / 30) : animRate > 0 ? Math.min(3, animRate) : 1;
        slot.mixer.update(dt * rateMul);
      }
    }

    for (let i = need; i < pool.length; i++) {
      pool[i].wrapper.visible = false;
    }
  }

  dispose(): void {
    for (const b of this.quadBatches.values()) {
      this.group.remove(b.mesh);
      b.geo.dispose();
    }
    this.quadBatches.clear();
    if (this.hasModels) {
      for (const pool of this.modelPools.values()) {
        for (const slot of pool) {
          slot.mixer?.stopAllAction();
          slot.wrapper.traverse((obj) => {
            const m = obj as THREE.Mesh;
            if (m.isMesh && m.geometry) m.geometry.dispose();
          });
          this.group.remove(slot.wrapper);
        }
      }
      this.modelPools.clear();
    }
  }
}

export class VpcfInstance {
  readonly group = new THREE.Group();
  readonly views: SimRendererView[] = [];
  readonly sims: VpcfSystemSim[] = [];
  readonly rootCps: ControlPoint[] = [];
  readonly assets: VpcfAssetCache;
  released = false;
  releaseAge = 0;

  constructor(
    rootPath: string,
    def: VpcfSystemDef,
    cps: ControlPoint[],
    seed: number,
    assets: VpcfAssetCache,
  ) {
    this.assets = assets;
    this.rootCps = cps;
    this.spawnSim(rootPath, def, cps, seed, null, 0);
  }

  private spawnSim(
    path: string,
    def: VpcfSystemDef,
    cps: ControlPoint[],
    seed: number,
    parent: VpcfSystemSim | null,
    delay: number,
  ): void {
    const sim = new VpcfSystemSim(path, def, cps, seed, parent, delay);
    const view = new SimRendererView(sim, this.assets);
    this.sims.push(sim);
    this.views.push(view);
    this.group.add(view.group);
    if (parent) parent.children.push(sim);
  }

  triggerEndCap(): void {
    if (this.released) return;
    this.released = true;
    this.releaseAge = 0;
    for (const s of this.sims) s.triggerEndCap();
  }

  step(dt: number, transform: MapTransformConfig, pin?: ProjectilePin): void {
    if (this.released) this.releaseAge += dt;

    for (let i = 0; i < this.sims.length && i < 48; i++) {
      this.sims[i].step(dt, (ref, delay, _endCap, cps, parent) => {
        const childDef = this.assets.getSystemDef(ref);
        if (childDef) {
          this.spawnSim(ref, childDef, cps, (i + 1) * 97 + Math.round(dt * 1000), parent, delay);
        }
      });
      // Immediately pin root projectile particle & publish CP 3+ BEFORE children step
      if (i === 0 && pin) this.applyPin(pin);
    }

    for (let i = 0; i < this.views.length; i++) {
      this.views[i].updateGeometry(transform, dt);
    }
  }

  /**
   * Locks the root projectile particle to the replay-authoritative projectile position and
   * re-publishes the child control points it drives (C_OP_SetChildControlPoints /
   * C_OP_SetControlPointsToParticle), exactly as the Dota client moves projectile particles.
   */
  private applyPin(pin: ProjectilePin): void {
    const root = this.sims[0];
    if (!root) return;
    for (const p of root.particles) {
      p.px = pin.x;
      p.py = pin.y;
      p.pz = pin.z;
      p.vx = pin.vx;
      p.vy = pin.vy;
      p.vz = pin.vz;
    }
    const yawDeg = (Math.atan2(pin.vy, pin.vx) * 180) / Math.PI;
    for (const op of root.def.ops ?? []) {
      if (op._class !== 'C_OP_SetChildControlPoints' && op._class !== 'C_OP_SetControlPointsToParticle') continue;
      const first = Number(op.m_nFirstControlPoint ?? 0);
      const cp = this.rootCps[first];
      if (!cp) continue;
      cp.x = pin.x;
      cp.y = pin.y;
      cp.z = pin.z;
      cp.yawDeg = yawDeg;
    }
  }

  fastForward(elapsedSec: number, transform: MapTransformConfig): void {
    if (elapsedSec <= 0.02) return;
    const total = Math.min(2.5, elapsedSec);
    const steps = Math.min(45, Math.max(1, Math.ceil(total / 0.05)));
    const subDt = total / steps;
    for (let s = 0; s < steps; s++) {
      for (let i = 0; i < this.sims.length && i < 48; i++) {
        this.sims[i].step(subDt, (ref, delay, _endCap, cps, parent) => {
          const childDef = this.assets.getSystemDef(ref);
          if (childDef) {
            this.spawnSim(ref, childDef, cps, (i + 1) * 97 + s * 31, parent, delay);
          }
        });
      }
    }
    for (let i = 0; i < this.views.length; i++) {
      this.views[i].updateGeometry(transform, 0);
    }
  }

  isFinished(): boolean {
    if (this.released && this.releaseAge > 1.6) return true;
    return this.sims.every((s) => s.isFinished());
  }

  dispose(): void {
    for (const v of this.views) {
      this.group.remove(v.group);
      v.dispose();
    }
    this.views.length = 0;
    this.sims.length = 0;
  }
}

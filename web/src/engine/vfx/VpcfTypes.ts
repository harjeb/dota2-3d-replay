/**
 * Source 2 .vpcf normalized runtime manifest types and expression evaluators
 * matching the output of `scripts/extract_vpk_particles.py`.
 */

export interface SheetFrameRect {
  0: number; // u0
  1: number; // v0
  2: number; // u1
  3: number; // v1
  4: number; // displayTime
}

export interface SheetSequence {
  clamp: boolean;
  totalTime: number;
  frames: number[][];
}

export interface VmatMeta {
  tex?: string;
  color?: [number, number, number];
  alpha?: number;
  additive?: boolean;
  mod2x?: boolean;
  overbright?: number;
}

export interface VpcfChildRef {
  ref: string;
  delay?: number;
  endCap?: boolean;
  disable?: boolean;
}

export interface SplinePoint {
  x: number;
  y: number;
}

export interface ParticleFloatInput {
  m_nType?: string;
  m_nMapType?: string;
  m_flLiteralValue?: number;
  m_flRandomMin?: number;
  m_flRandomMax?: number;
  m_bHasRandomSignFlip?: boolean;
  m_nRandomMode?: string;
  m_nBiasType?: string;
  m_flBiasParameter?: number;
  m_nControlPoint?: number;
  m_nScalarAttribute?: number;
  m_nVectorAttribute?: number;
  m_nVectorComponent?: number;
  m_bReverseOrder?: boolean;
  m_nInputMode?: string;
  m_flMultFactor?: number;
  m_flInput0?: number;
  m_flInput1?: number;
  m_flOutput0?: number;
  m_flOutput1?: number;
  m_Curve?: { m_spline?: SplinePoint[] };
}

export interface GradientStop {
  m_flPosition?: number;
  m_Color?: number[];
}

export interface ParticleVecInput {
  m_nType?: string;
  m_vLiteralValue?: number[];
  m_LiteralColor?: number[];
  m_vRandomMin?: number[];
  m_vRandomMax?: number[];
  m_nControlPoint?: number;
  m_nDeltaControlPoint?: number;
  m_nVectorAttribute?: number;
  m_vCPValueScale?: number[];
  m_vVectorAttributeScale?: number[];
  m_vCPRelativePosition?: number[];
  m_vCPRelativeDir?: number[];
  m_FloatComponentX?: ParticleFloatInput | number;
  m_FloatComponentY?: ParticleFloatInput | number;
  m_FloatComponentZ?: ParticleFloatInput | number;
  m_FloatInterp?: ParticleFloatInput | number;
  m_flInterpInput0?: number;
  m_flInterpInput1?: number;
  m_vInterpOutput0?: number[];
  m_vInterpOutput1?: number[];
  m_Gradient?: { m_Stops?: GradientStop[] };
}

export interface VpcfNode {
  _class: string;
  [key: string]: unknown;
}

export interface VpcfSystemDef {
  maxP: number;
  initP?: number;
  cRadius: number;
  cColor?: number[];
  cLife?: number;
  cSeq?: number;
  cSeq1?: number;
  preSim?: number;
  children?: VpcfChildRef[];
  preOps?: VpcfNode[];
  emitters?: VpcfNode[];
  inits?: VpcfNode[];
  ops?: VpcfNode[];
  renderers?: VpcfNode[];
}

export interface VfxManifest {
  schema: string;
  roots: string[];
  textures: Record<string, string>;
  sheets: Record<string, SheetSequence[]>;
  materials: Record<string, VmatMeta>;
  models: Record<string, string>;
  /**
   * Inline system definitions. Present on small "monolithic" drops; absent once the library
   * is sharded, in which case systems are fetched from `shardDir` on demand.
   */
  systems?: Record<string, VpcfSystemDef>;
  /** Folder holding the per-VPK-folder system shards, e.g. `vfx`. */
  shardDir?: string;
  /** Shard name -> system count, for diagnostics. */
  shards?: Record<string, number>;
  systemCount?: number;
}

/** Source 2 Z-up Hammer unit simulation state for a single particle. */
export interface SimParticle {
  id: number;
  px: number;
  py: number;
  pz: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  initPx: number;
  initPy: number;
  initPz: number;
  vx: number;
  vy: number;
  vz: number;
  radius: number;
  initRadius: number;
  r: number;
  g: number;
  b: number;
  initR: number;
  initG: number;
  initB: number;
  alpha: number;
  initAlpha: number;
  alpha2: number;
  initAlpha2: number;
  roll: number;
  initRoll: number;
  rollSpeed: number;
  initRollSpeed: number;
  yaw: number;
  initYaw: number;
  pitch: number;
  initPitch: number;
  trailLen: number;
  initTrailLen: number;
  seq: number;
  seq1: number;
  nx: number;
  ny: number;
  nz: number;
  age: number;
  life: number;
  creationTime: number;
  /** Per-particle deterministic [0,1) seed for CONSTANT random mode. */
  randSeed: number;
  yawFlip: number;
  f18: number;
  initF18: number;
  f26: number;
  initF26: number;
  f27: number;
  initF27: number;
  v17x: number;
  v17y: number;
  v17z: number;
  initV17x: number;
  initV17y: number;
  initV17z: number;
  v30x: number;
  v30y: number;
  v30z: number;
  initV30x: number;
  initV30y: number;
  initV30z: number;
  /** 1 = normal, 2 = endcap fading */
  dead: boolean;
}

export interface ControlPoint {
  x: number;
  y: number;
  z: number;
  yawDeg?: number;
  pitchDeg?: number;
  entityId?: number;
  /** Offset relative to bound entity origin in Hammer units (e.g. attach height). */
  offZ?: number;
}

export interface EvalContext {
  collectionAge: number;
  endCapAge: number;
  inEndCap: boolean;
  maxParticles: number;
  cps: ControlPoint[];
  rng: () => number;
}

export const DEG_TO_RAD = Math.PI / 180;
export const ROTATION_FIELDS = new Set([4, 5, 12, 20]);

export function seededHash(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

export function getScalarAttr(p: SimParticle, attr: number): number {
  switch (attr) {
    case 1:
      return p.life;
    case 3:
      return p.radius;
    case 4:
      return p.roll;
    case 5:
      return p.rollSpeed;
    case 7:
      return p.alpha;
    case 8:
      return p.creationTime;
    case 9:
      return p.seq1;
    case 10:
      return p.trailLen;
    case 12:
      return p.yaw;
    case 13:
      return p.seq;
    case 16:
      return p.alpha2;
    case 18:
      return p.f18;
    case 20:
      return p.pitch;
    case 26:
      return p.f26;
    case 27:
      return p.f27;
    default:
      return p.radius;
  }
}

export function getInitialScalarAttr(p: SimParticle, attr: number): number {
  switch (attr) {
    case 1:
      return p.life;
    case 3:
      return p.initRadius;
    case 4:
      return p.initRoll;
    case 5:
      return p.initRollSpeed;
    case 7:
      return p.initAlpha;
    case 8:
      return p.creationTime;
    case 10:
      return p.initTrailLen;
    case 12:
      return p.initYaw;
    case 13:
      return p.seq;
    case 16:
      return p.initAlpha2;
    case 18:
      return p.initF18;
    case 20:
      return p.initPitch;
    case 26:
      return p.initF26;
    case 27:
      return p.initF27;
    default:
      return p.initRadius;
  }
}

export function setScalarAttr(p: SimParticle, attr: number, val: number): void {
  switch (attr) {
    case 1:
      p.life = Math.max(0.02, val);
      break;
    case 3:
      p.radius = val;
      break;
    case 4:
      p.roll = val;
      break;
    case 5:
      p.rollSpeed = val;
      break;
    case 7:
      p.alpha = val;
      break;
    case 9:
      p.seq1 = Math.floor(val);
      break;
    case 10:
      p.trailLen = val;
      break;
    case 12:
      p.yaw = val;
      break;
    case 13:
      p.seq = Math.max(0, Math.floor(val));
      break;
    case 16:
      p.alpha2 = val;
      break;
    case 18:
      p.f18 = val;
      break;
    case 20:
      p.pitch = val;
      break;
    case 26:
      p.f26 = val;
      break;
    case 27:
      p.f27 = val;
      break;
  }
}

export function getVecAttr(p: SimParticle, attr: number, out: [number, number, number]): void {
  switch (attr) {
    case 0:
      out[0] = p.px;
      out[1] = p.py;
      out[2] = p.pz;
      break;
    case 2:
      out[0] = p.prevX;
      out[1] = p.prevY;
      out[2] = p.prevZ;
      break;
    case 6:
    case 22:
      out[0] = p.r;
      out[1] = p.g;
      out[2] = p.b;
      break;
    case 17:
      out[0] = p.v17x;
      out[1] = p.v17y;
      out[2] = p.v17z;
      break;
    case 21:
      out[0] = p.nx;
      out[1] = p.ny;
      out[2] = p.nz;
      break;
    case 30:
      out[0] = p.v30x;
      out[1] = p.v30y;
      out[2] = p.v30z;
      break;
    default:
      out[0] = 0;
      out[1] = 0;
      out[2] = 0;
  }
}

export function getInitialVecAttr(p: SimParticle, attr: number, out: [number, number, number]): void {
  switch (attr) {
    case 0:
    case 2:
      out[0] = p.initPx;
      out[1] = p.initPy;
      out[2] = p.initPz;
      break;
    case 6:
    case 22:
      out[0] = p.initR;
      out[1] = p.initG;
      out[2] = p.initB;
      break;
    case 17:
      out[0] = p.initV17x;
      out[1] = p.initV17y;
      out[2] = p.initV17z;
      break;
    case 30:
      out[0] = p.initV30x;
      out[1] = p.initV30y;
      out[2] = p.initV30z;
      break;
    default:
      getVecAttr(p, attr, out);
  }
}

export function setVecAttr(p: SimParticle, attr: number, x: number, y: number, z: number): void {
  switch (attr) {
    case 0:
      p.px = x;
      p.py = y;
      p.pz = z;
      break;
    case 2:
      p.prevX = x;
      p.prevY = y;
      p.prevZ = z;
      break;
    case 6:
    case 22:
      p.r = x;
      p.g = y;
      p.b = z;
      break;
    case 17:
      p.v17x = x;
      p.v17y = y;
      p.v17z = z;
      break;
    case 21:
      p.nx = x;
      p.ny = y;
      p.nz = z;
      break;
    case 30:
      p.v30x = x;
      p.v30y = y;
      p.v30z = z;
      break;
  }
}

const VEC_METHOD_BUF: [number, number, number] = [0, 0, 0];

export function applyVecMethod(
  p: SimParticle,
  attr: number,
  x: number,
  y: number,
  z: number,
  method?: string,
): void {
  switch (method) {
    case 'PARTICLE_SET_ADD_TO_INITIAL_VALUE':
      getInitialVecAttr(p, attr, VEC_METHOD_BUF);
      setVecAttr(p, attr, VEC_METHOD_BUF[0] + x, VEC_METHOD_BUF[1] + y, VEC_METHOD_BUF[2] + z);
      break;
    case 'PARTICLE_SET_ADD_TO_CURRENT_VALUE':
    case 'PARTICLE_SET_RAMP_CURRENT_VALUE':
      getVecAttr(p, attr, VEC_METHOD_BUF);
      setVecAttr(p, attr, VEC_METHOD_BUF[0] + x, VEC_METHOD_BUF[1] + y, VEC_METHOD_BUF[2] + z);
      break;
    case 'PARTICLE_SET_SCALE_INITIAL_VALUE':
      getInitialVecAttr(p, attr, VEC_METHOD_BUF);
      setVecAttr(p, attr, VEC_METHOD_BUF[0] * x, VEC_METHOD_BUF[1] * y, VEC_METHOD_BUF[2] * z);
      break;
    case 'PARTICLE_SET_SCALE_CURRENT_VALUE':
      getVecAttr(p, attr, VEC_METHOD_BUF);
      setVecAttr(p, attr, VEC_METHOD_BUF[0] * x, VEC_METHOD_BUF[1] * y, VEC_METHOD_BUF[2] * z);
      break;
    default:
      setVecAttr(p, attr, x, y, z);
  }
}

export function applyScalarMethod(
  p: SimParticle,
  attr: number,
  val: number,
  method?: string,
): void {
  switch (method) {
    case 'PARTICLE_SET_SCALE_INITIAL_VALUE':
      setScalarAttr(p, attr, getInitialScalarAttr(p, attr) * val);
      break;
    case 'PARTICLE_SET_SCALE_CURRENT_VALUE':
      setScalarAttr(p, attr, getScalarAttr(p, attr) * val);
      break;
    case 'PARTICLE_SET_ADD_TO_INITIAL_VALUE':
      setScalarAttr(p, attr, getInitialScalarAttr(p, attr) + val);
      break;
    case 'PARTICLE_SET_ADD_TO_CURRENT_VALUE':
      setScalarAttr(p, attr, getScalarAttr(p, attr) + val);
      break;
    case 'PARTICLE_SET_RAMP_CURRENT_VALUE':
      setScalarAttr(p, attr, getScalarAttr(p, attr) + val);
      break;
    default:
      setScalarAttr(p, attr, val);
  }
}

function evalSpline(spline: SplinePoint[] | undefined, x: number, inputMode?: string): number {
  if (!spline || spline.length === 0) return x;
  if (spline.length === 1) return spline[0].y;
  const xMin = spline[0].x;
  const xMax = spline[spline.length - 1].x;
  let t = x;
  if (inputMode === 'PF_INPUT_MODE_LOOPED' && xMax > xMin) {
    const span = xMax - xMin;
    t = xMin + ((((x - xMin) % span) + span) % span);
  } else {
    t = Math.max(xMin, Math.min(xMax, x));
  }
  for (let i = 0; i < spline.length - 1; i++) {
    const a = spline[i];
    const b = spline[i + 1];
    if (t <= b.x || i === spline.length - 2) {
      const span = b.x - a.x;
      const u = span > 1e-6 ? Math.max(0, Math.min(1, (t - a.x) / span)) : 0;
      return a.y + (b.y - a.y) * u;
    }
  }
  return spline[spline.length - 1].y;
}

export function evalFloat(
  input: ParticleFloatInput | number | undefined,
  p: SimParticle | null,
  ctx: EvalContext,
  fallback = 0,
): number {
  if (input === undefined || input === null) return fallback;
  if (typeof input === 'number') return input;

  const typ = input.m_nType ?? 'PF_TYPE_LITERAL';
  let raw = fallback;

  switch (typ) {
    case 'PF_TYPE_LITERAL':
      raw = input.m_flLiteralValue ?? fallback;
      break;
    case 'PF_TYPE_RANDOM_UNIFORM':
    case 'PF_TYPE_RANDOM_BIASED': {
      const lo = input.m_flRandomMin ?? 0;
      const hi = input.m_flRandomMax ?? 1;
      let r =
        p && input.m_nRandomMode !== 'PF_RANDOM_MODE_VARYING'
          ? seededHash(p.id * 19.37 + lo * 3.1 + hi * 7.7)
          : ctx.rng();
      if (typ === 'PF_TYPE_RANDOM_BIASED') {
        const bias = input.m_flBiasParameter ?? 0;
        const exp = Math.pow(2, -bias);
        r = Math.pow(r, exp);
      }
      raw = lo + (hi - lo) * r;
      if (input.m_bHasRandomSignFlip) {
        const signR = p ? seededHash(p.id * 53.1 + lo) : ctx.rng();
        if (signR < 0.5) raw = -raw;
      }
      break;
    }
    case 'PF_TYPE_PARTICLE_FLOAT':
      raw = p ? getScalarAttr(p, input.m_nScalarAttribute ?? 3) : fallback;
      break;
    case 'PF_TYPE_PARTICLE_INITIAL_FLOAT':
      raw = p ? getInitialScalarAttr(p, input.m_nScalarAttribute ?? 3) : fallback;
      break;
    case 'PF_TYPE_PARTICLE_AGE':
      raw = p ? p.age : ctx.collectionAge;
      break;
    case 'PF_TYPE_PARTICLE_AGE_NORMALIZED':
      raw = p ? Math.min(1, p.age / Math.max(0.02, p.life)) : 0;
      break;
    case 'PF_TYPE_PARTICLE_NUMBER':
      raw = p ? p.id : 0;
      break;
    case 'PF_TYPE_PARTICLE_NUMBER_NORMALIZED':
      raw = p ? Math.min(1, p.id / Math.max(1, ctx.maxParticles - 1)) : 0;
      break;
    case 'PF_TYPE_COLLECTION_AGE':
      raw = ctx.collectionAge;
      break;
    case 'PF_TYPE_ENDCAP_AGE':
      raw = ctx.inEndCap ? ctx.endCapAge : 0;
      break;
    case 'PF_TYPE_CONTROL_POINT_COMPONENT': {
      const cp = ctx.cps[input.m_nControlPoint ?? 0];
      if (!cp) {
        raw = input.m_flLiteralValue ?? fallback;
      } else {
        const c = input.m_nVectorComponent ?? 0;
        raw = c === 0 ? cp.x : c === 1 ? cp.y : cp.z;
      }
      break;
    }
    case 'PF_TYPE_PARTICLE_VECTOR_COMPONENT': {
      if (p) {
        const buf: [number, number, number] = [0, 0, 0];
        getVecAttr(p, input.m_nVectorAttribute ?? 6, buf);
        raw = buf[input.m_nVectorComponent ?? 0] ?? 0;
      }
      break;
    }
    case 'PF_TYPE_PARTICLE_NOISE':
      raw = p ? 0.5 + 0.5 * Math.sin(p.px * 0.05 + p.py * 0.07 + ctx.collectionAge * 2) : 0.5;
      break;
    default:
      raw = input.m_flLiteralValue ?? fallback;
  }

  const mapType = input.m_nMapType ?? 'PF_MAP_TYPE_DIRECT';
  let mapped = raw;
  if (mapType === 'PF_MAP_TYPE_MULT') {
    mapped = raw * (input.m_flMultFactor ?? 1);
  } else if (mapType === 'PF_MAP_TYPE_REMAP') {
    const i0 = input.m_flInput0 ?? 0;
    const i1 = input.m_flInput1 ?? 1;
    const o0 = input.m_flOutput0 ?? 0;
    const o1 = input.m_flOutput1 ?? 1;
    const span = i1 - i0;
    let frac = Math.abs(span) > 1e-6 ? (raw - i0) / span : 0;
    if (input.m_nInputMode === 'PF_INPUT_MODE_LOOPED') {
      frac = ((frac % 1) + 1) % 1;
    } else {
      frac = Math.max(0, Math.min(1, frac));
    }
    mapped = o0 + (o1 - o0) * frac;
  } else if (mapType === 'PF_MAP_TYPE_CURVE') {
    mapped = evalSpline(input.m_Curve?.m_spline, raw, input.m_nInputMode);
    if (input.m_flMultFactor !== undefined && input.m_flMultFactor !== 1) {
      mapped *= input.m_flMultFactor;
    }
  }

  if (input.m_bReverseOrder) {
    mapped = 1 - mapped;
  }
  return Number.isFinite(mapped) ? mapped : fallback;
}

export function evalVec(
  input: ParticleVecInput | number[] | undefined,
  p: SimParticle | null,
  ctx: EvalContext,
  out: [number, number, number],
  fallback: [number, number, number] = [0, 0, 0],
): void {
  if (!input) {
    out[0] = fallback[0];
    out[1] = fallback[1];
    out[2] = fallback[2];
    return;
  }
  if (Array.isArray(input)) {
    out[0] = input[0] ?? fallback[0];
    out[1] = input[1] ?? fallback[1];
    out[2] = input[2] ?? fallback[2];
    return;
  }

  const typ = input.m_nType ?? 'PVEC_TYPE_LITERAL';
  switch (typ) {
    case 'PVEC_TYPE_LITERAL': {
      const v = input.m_vLiteralValue ?? fallback;
      out[0] = v[0] ?? 0;
      out[1] = v[1] ?? 0;
      out[2] = v[2] ?? 0;
      return;
    }
    case 'PVEC_TYPE_LITERAL_COLOR': {
      const c = input.m_LiteralColor ?? [255, 255, 255];
      out[0] = (c[0] ?? 255) / 255;
      out[1] = (c[1] ?? 255) / 255;
      out[2] = (c[2] ?? 255) / 255;
      return;
    }
    case 'PVEC_TYPE_CP_VALUE':
    case 'PVEC_TYPE_CLOSEST_CAMERA_POSITION': {
      const cp = ctx.cps[input.m_nControlPoint ?? 0];
      const sc = input.m_vCPValueScale ?? [1, 1, 1];
      if (cp) {
        out[0] = cp.x * (sc[0] ?? 1);
        out[1] = cp.y * (sc[1] ?? 1);
        out[2] = cp.z * (sc[2] ?? 1);
      } else {
        out[0] = fallback[0];
        out[1] = fallback[1];
        out[2] = fallback[2];
      }
      return;
    }
    case 'PVEC_TYPE_CP_RELATIVE_POSITION': {
      const cp = ctx.cps[input.m_nControlPoint ?? 0];
      const rel = input.m_vCPRelativePosition ?? [0, 0, 0];
      out[0] = (cp?.x ?? 0) + (rel[0] ?? 0);
      out[1] = (cp?.y ?? 0) + (rel[1] ?? 0);
      out[2] = (cp?.z ?? 0) + (rel[2] ?? 0);
      return;
    }
    case 'PVEC_TYPE_PARTICLE_VECTOR':
    case 'PVEC_TYPE_PARTICLE_INITIAL_VECTOR': {
      if (p) {
        if (typ === 'PVEC_TYPE_PARTICLE_INITIAL_VECTOR') {
          getInitialVecAttr(p, input.m_nVectorAttribute ?? 0, out);
        } else {
          getVecAttr(p, input.m_nVectorAttribute ?? 0, out);
        }
        const sc = input.m_vVectorAttributeScale ?? [1, 1, 1];
        out[0] *= sc[0] ?? 1;
        out[1] *= sc[1] ?? 1;
        out[2] *= sc[2] ?? 1;
      } else {
        out[0] = fallback[0];
        out[1] = fallback[1];
        out[2] = fallback[2];
      }
      return;
    }
    case 'PVEC_TYPE_FLOAT_COMPONENTS': {
      out[0] = evalFloat(input.m_FloatComponentX, p, ctx, 0);
      out[1] = evalFloat(input.m_FloatComponentY, p, ctx, 0);
      out[2] = evalFloat(input.m_FloatComponentZ, p, ctx, 0);
      return;
    }
    case 'PVEC_TYPE_RANDOM_UNIFORM':
    case 'PVEC_TYPE_RANDOM_UNIFORM_OFFSET': {
      const mn = input.m_vRandomMin ?? [0, 0, 0];
      const mx = input.m_vRandomMax ?? [0, 0, 0];
      out[0] = mn[0] + (mx[0] - mn[0]) * ctx.rng();
      out[1] = mn[1] + (mx[1] - mn[1]) * ctx.rng();
      out[2] = mn[2] + (mx[2] - mn[2]) * ctx.rng();
      return;
    }
    case 'PVEC_TYPE_FLOAT_INTERP_CLAMPED': {
      const tVal = evalFloat(input.m_FloatInterp, p, ctx, 0);
      const i0 = input.m_flInterpInput0 ?? 0;
      const i1 = input.m_flInterpInput1 ?? 1;
      const frac = Math.abs(i1 - i0) > 1e-6 ? Math.max(0, Math.min(1, (tVal - i0) / (i1 - i0))) : 0;
      const o0 = input.m_vInterpOutput0 ?? [0, 0, 0];
      const o1 = input.m_vInterpOutput1 ?? [1, 1, 1];
      out[0] = o0[0] + (o1[0] - o0[0]) * frac;
      out[1] = o0[1] + (o1[1] - o0[1]) * frac;
      out[2] = o0[2] + (o1[2] - o0[2]) * frac;
      return;
    }
    case 'PVEC_TYPE_FLOAT_INTERP_GRADIENT': {
      const stops = input.m_Gradient?.m_Stops;
      if (!stops || stops.length === 0) {
        out[0] = 1;
        out[1] = 1;
        out[2] = 1;
        return;
      }
      const u = Math.max(0, Math.min(1, evalFloat(input.m_FloatInterp, p, ctx, 0)));
      if (u <= (stops[0].m_flPosition ?? 0) || stops.length === 1) {
        const c = stops[0].m_Color ?? [255, 255, 255];
        out[0] = c[0] / 255;
        out[1] = c[1] / 255;
        out[2] = c[2] / 255;
        return;
      }
      for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i];
        const b = stops[i + 1];
        const p0 = a.m_flPosition ?? 0;
        const p1 = b.m_flPosition ?? 1;
        if (u <= p1 || i === stops.length - 2) {
          const frac = p1 > p0 ? Math.max(0, Math.min(1, (u - p0) / (p1 - p0))) : 0;
          const c0 = a.m_Color ?? [255, 255, 255];
          const c1 = b.m_Color ?? [255, 255, 255];
          out[0] = (c0[0] + (c1[0] - c0[0]) * frac) / 255;
          out[1] = (c0[1] + (c1[1] - c0[1]) * frac) / 255;
          out[2] = (c0[2] + (c1[2] - c0[2]) * frac) / 255;
          return;
        }
      }
      return;
    }
    default: {
      const v = input.m_vLiteralValue ?? fallback;
      out[0] = v[0] ?? 0;
      out[1] = v[1] ?? 0;
      out[2] = v[2] ?? 0;
    }
  }
}

/**
 * Source 2 .vpcf particle system simulation kernel (Z-up Hammer units).
 * Simulates PreEmissionOperators, Emitters, Initializers, Operators, ForceGenerators,
 * Constraints, EndCap transitions, and recursive child particle trees.
 */

import {
  applyScalarMethod,
  applyVecMethod,
  type ControlPoint,
  DEG_TO_RAD,
  type EvalContext,
  evalFloat,
  evalVec,
  getInitialScalarAttr,
  getScalarAttr,
  getVecAttr,
  type ParticleFloatInput,
  type ParticleVecInput,
  ROTATION_FIELDS,
  seededHash,
  setScalarAttr,
  setVecAttr,
  type SimParticle,
  type VpcfNode,
  type VpcfSystemDef,
} from './VpcfTypes';

const VEC_BUF: [number, number, number] = [0, 0, 0];
const VEC_BUF2: [number, number, number] = [0, 0, 0];

function getCpIndex(node: VpcfNode, fallback = 0): number {
  const ti = (node.m_TransformInput ?? node.m_transformInput) as { m_nType?: string; m_nControlPoint?: number } | undefined;
  if (ti && ti.m_nType !== 'PT_TYPE_INVALID' && typeof ti.m_nControlPoint === 'number') {
    return ti.m_nControlPoint;
  }
  if (typeof node.m_nControlPointNumber === 'number') return node.m_nControlPointNumber;
  if (typeof node.m_nCP === 'number') return node.m_nCP;
  return fallback;
}

function getCp(cps: ControlPoint[], idx: number): ControlPoint {
  return cps[idx] ?? cps[0] ?? { x: 0, y: 0, z: 0 };
}

function setCp(cps: ControlPoint[], idx: number, x: number, y: number, z: number): void {
  if (!cps[idx]) {
    cps[idx] = { x, y, z };
  } else {
    cps[idx].x = x;
    cps[idx].y = y;
    cps[idx].z = z;
  }
}

function operatorEnabled(node: VpcfNode, age: number, inEndCap: boolean): number {
  if (node.m_nToolsState === 'PARTICLE_TOOLS_STATE_TOOLS_ONLY') return 0;
  const ec = node.m_nOpEndCapState as string | undefined;
  if (ec === 'PARTICLE_ENDCAP_ENDCAP_ON' && !inEndCap) return 0;
  if (ec === 'PARTICLE_ENDCAP_ENDCAP_OFF' && inEndCap) return 0;

  const sIn = Number(node.m_flOpStartFadeInTime ?? 0);
  const eIn = Number(node.m_flOpEndFadeInTime ?? 0);
  const sOut = Number(node.m_flOpStartFadeOutTime ?? -1);
  const eOut = Number(node.m_flOpEndFadeOutTime ?? -1);

  if (eIn > sIn && age < sIn) return 0;
  let w = 1;
  if (eIn > sIn && age < eIn) {
    w *= (age - sIn) / (eIn - sIn);
  }
  if (eOut > sOut && sOut >= 0 && age > sOut) {
    if (age >= eOut) return 0;
    w *= 1 - (age - sOut) / (eOut - sOut);
  }
  return w;
}

function makeRng(seed: number): () => number {
  let s = (seed | 0) ^ 0x9e3779b9;
  if (s === 0) s = 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1000000) / 1000000;
  };
}

export class VpcfSystemSim {
  readonly def: VpcfSystemDef;
  readonly path: string;
  readonly particles: SimParticle[] = [];
  readonly children: VpcfSystemSim[] = [];
  readonly childConfigs: Array<{ ref: string; delay: number; endCap: boolean; spawned: boolean }> = [];
  readonly cps: ControlPoint[];
  private prevCpPos: Array<{ x: number; y: number; z: number }> = [];

  collectionAge = 0;
  endCapAge = 0;
  inEndCap = false;
  stopped = false;
  nextParticleId = 0;
  emitAccum: number[] = [];
  instantEmitted: boolean[] = [];
  seqShuffleIdx = 0;
  readonly rng: () => number;
  parentSim: VpcfSystemSim | null = null;
  private spawnDelay: number;
  private rigidAttached = false;
  private rigidX = 0;
  private rigidY = 0;
  private rigidZ = 0;
  private readonly hasNormalDecay: boolean;

  constructor(
    path: string,
    def: VpcfSystemDef,
    cps: ControlPoint[],
    seed: number,
    parentSim: VpcfSystemSim | null = null,
    spawnDelay = 0,
  ) {
    this.path = path;
    this.def = def;
    this.cps = cps;
    this.parentSim = parentSim;
    this.spawnDelay = spawnDelay;
    this.rng = makeRng(seed);
    this.hasNormalDecay = (def.ops ?? []).some(
      (o) =>
        (o._class === 'C_OP_Decay' || o._class === 'C_OP_FadeAndKill' || o._class === 'C_OP_AlphaDecay') &&
        o.m_nOpEndCapState !== 'PARTICLE_ENDCAP_ENDCAP_ON',
    );

    for (let i = 0; i < cps.length; i++) {
      this.prevCpPos[i] = { x: cps[i]?.x ?? 0, y: cps[i]?.y ?? 0, z: cps[i]?.z ?? 0 };
    }

    const emitters = def.emitters ?? [];
    this.emitAccum = new Array(emitters.length).fill(0);
    this.instantEmitted = new Array(emitters.length).fill(false);

    if (def.children) {
      for (const ch of def.children) {
        if (!ch.disable && ch.ref) {
          this.childConfigs.push({
            ref: ch.ref,
            delay: ch.delay ?? 0,
            endCap: Boolean(ch.endCap),
            spawned: false,
          });
        }
      }
    }

    // Spawn m_nInitialParticles immediately if specified
    if ((def.initP ?? 0) > 0 && spawnDelay <= 0) {
      const cnt = Math.min(def.maxP || 100, def.initP ?? 0);
      for (let i = 0; i < cnt; i++) {
        this.spawnOne();
      }
    }

    // Run m_flPreSimulationTime if > 0
    if ((def.preSim ?? 0) > 0 && spawnDelay <= 0) {
      const steps = Math.min(20, Math.max(1, Math.ceil((def.preSim ?? 0) / 0.05)));
      const subDt = (def.preSim ?? 0) / steps;
      for (let s = 0; s < steps; s++) {
        this.step(subDt);
      }
    }
  }

  getEvalCtx(): EvalContext {
    return {
      collectionAge: this.collectionAge,
      endCapAge: this.endCapAge,
      inEndCap: this.inEndCap,
      maxParticles: Math.max(1, this.def.maxP || 100),
      cps: this.cps,
      rng: this.rng,
    };
  }

  triggerEndCap(): void {
    if (this.inEndCap) return;
    this.inEndCap = true;
    this.endCapAge = 0;
    for (const ch of this.children) {
      ch.triggerEndCap();
    }
  }

  isFinished(): boolean {
    if (this.spawnDelay > 0) return false;
    if (this.children.some((c) => !c.isFinished())) return false;
    if (this.particles.length > 0) return false;
    if (this.inEndCap) return true;
    if (this.stopped) return true;
    const emitters = this.def.emitters ?? [];
    if (emitters.length === 0) return (this.def.initP ?? 0) === 0;
    for (let i = 0; i < emitters.length; i++) {
      const em = emitters[i];
      if (em._class === 'C_OP_InstantaneousEmitter') {
        if (!this.instantEmitted[i]) return false;
      } else {
        const dur = evalFloat(em.m_flEmissionDuration as ParticleFloatInput, null, this.getEvalCtx(), 0);
        const start = evalFloat(em.m_flStartTime as ParticleFloatInput, null, this.getEvalCtx(), 0);
        if (dur <= 0 || this.collectionAge < start + dur) return false;
      }
    }
    return true;
  }

  private runPreEmissionOperators(): void {
    const preOps = this.def.preOps;
    if (!preOps) return;
    const ctx = this.getEvalCtx();
    for (const op of preOps) {
      const w = operatorEnabled(op, this.collectionAge, this.inEndCap);
      if (w <= 0) continue;
      switch (op._class) {
        case 'C_OP_SetSingleControlPointPosition': {
          if (op.m_bSetOnce && this.collectionAge > 0.05) break;
          const str = evalFloat(op.m_flOpStrength as ParticleFloatInput, null, ctx, 1);
          if (str <= 0) break;
          const cpIdx = Number(op.m_nCP1 ?? 1);
          const ti = (op.m_transformInput ?? op.m_TransformInput) as
            | { m_nType?: string; m_nControlPoint?: number }
            | undefined;
          evalVec(op.m_vecCP1Pos as ParticleVecInput, null, ctx, VEC_BUF);
          if (op.m_bUseWorldLocation || (ti?.m_nType === 'PT_TYPE_INVALID' && op.m_nHeadLocation === undefined)) {
            setCp(this.cps, cpIdx, VEC_BUF[0], VEC_BUF[1], VEC_BUF[2]);
          } else {
            const headIdx = getCpIndex(op, Number(op.m_nHeadLocation ?? 0));
            const head = getCp(this.cps, headIdx);
            setCp(this.cps, cpIdx, head.x + VEC_BUF[0], head.y + VEC_BUF[1], head.z + VEC_BUF[2]);
          }
          break;
        }
        case 'C_OP_SetControlPointFieldToScalarExpression': {
          const outCp = Number(op.m_nOutputCP ?? 0);
          const outField = Number(op.m_nOutputCPField ?? 0);
          const a = evalFloat(op.m_flInput1 as ParticleFloatInput, null, ctx, 0);
          const b = evalFloat(op.m_flInput2 as ParticleFloatInput, null, ctx, 0);
          const res = this.evalScalarExpr(op.m_nExpression as string | undefined, a, b);
          const cur = getCp(this.cps, outCp);
          setCp(
            this.cps,
            outCp,
            outField === 0 ? res : cur.x,
            outField === 1 ? res : cur.y,
            outField === 2 ? res : cur.z,
          );
          break;
        }
        case 'C_OP_SetControlPointPositions': {
          if (op.m_bSetOnce && this.collectionAge > 0.05) break;
          const head = getCp(this.cps, Number(op.m_nHeadLocation ?? 0));
          const world = Boolean(op.m_bUseWorldLocation);
          const pairs: Array<[unknown, unknown]> = [
            [op.m_nCP1, op.m_vecCP1Pos],
            [op.m_nCP2, op.m_vecCP2Pos],
            [op.m_nCP3, op.m_vecCP3Pos],
            [op.m_nCP4, op.m_vecCP4Pos],
          ];
          for (const [idxVal, posVal] of pairs) {
            if (typeof idxVal === 'number' && posVal) {
              evalVec(posVal as ParticleVecInput, null, ctx, VEC_BUF);
              setCp(
                this.cps,
                idxVal,
                world ? VEC_BUF[0] : head.x + VEC_BUF[0],
                world ? VEC_BUF[1] : head.y + VEC_BUF[1],
                world ? VEC_BUF[2] : head.z + VEC_BUF[2],
              );
            }
          }
          break;
        }
        case 'C_OP_DistanceBetweenCPsToCP': {
          const sCp = getCp(this.cps, Number(op.m_nStartCP ?? 0));
          const eCp = getCp(this.cps, Number(op.m_nEndCP ?? 1));
          const outCp = Number(op.m_nOutputCP ?? 2);
          const dist = Math.hypot(eCp.x - sCp.x, eCp.y - sCp.y, eCp.z - sCp.z);
          const i0 = Number(op.m_flInputMin ?? 0);
          const i1 = Number(op.m_flInputMax ?? 100);
          const o0 = Number(op.m_flOutputMin ?? 0);
          const o1 = Number(op.m_flOutputMax ?? 1);
          const f = i1 > i0 ? Math.max(0, Math.min(1, (dist - i0) / (i1 - i0))) : 0;
          setCp(this.cps, outCp, o0 + (o1 - o0) * f, 0, 0);
          break;
        }
        case 'C_OP_StopAfterCPDuration': {
          const dur = evalFloat(op.m_flDuration as ParticleFloatInput, null, ctx, 1);
          if (this.collectionAge >= dur) this.stopped = true;
          break;
        }
        case 'C_OP_SetControlPointToVectorExpression': {
          const outCp = Number(op.m_nOutputCP ?? 10);
          evalVec(op.m_vInput1 as ParticleVecInput, null, ctx, VEC_BUF, [0, 0, 0]);
          evalVec(op.m_vInput2 as ParticleVecInput, null, ctx, VEC_BUF2, [0, 0, 0]);
          const expr = String(op.m_nExpression ?? 'VECTOR_EXPRESSION_ADD');
          if (expr === 'VECTOR_EXPRESSION_SUBTRACT') {
            setCp(this.cps, outCp, VEC_BUF[0] - VEC_BUF2[0], VEC_BUF[1] - VEC_BUF2[1], VEC_BUF[2] - VEC_BUF2[2]);
          } else if (expr === 'VECTOR_EXPRESSION_MUL') {
            setCp(this.cps, outCp, VEC_BUF[0] * VEC_BUF2[0], VEC_BUF[1] * VEC_BUF2[1], VEC_BUF[2] * VEC_BUF2[2]);
          } else {
            setCp(this.cps, outCp, VEC_BUF[0] + VEC_BUF2[0], VEC_BUF[1] + VEC_BUF2[1], VEC_BUF[2] + VEC_BUF2[2]);
          }
          break;
        }
      }
    }
  }

  private spawnOne(parentParticle?: SimParticle): void {
    const maxP = Math.max(1, this.def.maxP || 100);
    if (this.particles.length >= maxP) return;

    const cc = this.def.cColor ?? [255, 255, 255, 255];
    const cp0 = getCp(this.cps, 0);
    const id = this.nextParticleId++;

    const p: SimParticle = {
      id,
      px: cp0.x,
      py: cp0.y,
      pz: cp0.z,
      prevX: cp0.x,
      prevY: cp0.y,
      prevZ: cp0.z,
      initPx: cp0.x,
      initPy: cp0.y,
      initPz: cp0.z,
      vx: 0,
      vy: 0,
      vz: 0,
      radius: this.def.cRadius ?? 5,
      initRadius: this.def.cRadius ?? 5,
      r: (cc[0] ?? 255) / 255,
      g: (cc[1] ?? 255) / 255,
      b: (cc[2] ?? 255) / 255,
      initR: (cc[0] ?? 255) / 255,
      initG: (cc[1] ?? 255) / 255,
      initB: (cc[2] ?? 255) / 255,
      alpha: (cc[3] ?? 255) / 255,
      initAlpha: (cc[3] ?? 255) / 255,
      alpha2: 1,
      initAlpha2: 1,
      roll: 0,
      initRoll: 0,
      rollSpeed: 0,
      initRollSpeed: 0,
      yaw: 0,
      initYaw: 0,
      pitch: 0,
      initPitch: 0,
      trailLen: 0.2,
      initTrailLen: 0.2,
      seq: this.def.cSeq ?? 0,
      seq1: this.def.cSeq1 ?? 0,
      nx: 0,
      ny: 0,
      nz: 1,
      age: 0,
      life: Math.max(0.05, this.def.cLife ?? 1),
      creationTime: this.collectionAge,
      randSeed: seededHash(id + 1),
      yawFlip: 1,
      f18: 0,
      initF18: 0,
      f26: 0,
      initF26: 0,
      f27: 0,
      initF27: 0,
      v17x: 0,
      v17y: 0,
      v17z: 0,
      initV17x: 0,
      initV17y: 0,
      initV17z: 0,
      v30x: 0,
      v30y: 0,
      v30z: 0,
      initV30x: 0,
      initV30y: 0,
      initV30z: 0,
      dead: false,
    };

    if (parentParticle) {
      p.px = parentParticle.px;
      p.py = parentParticle.py;
      p.pz = parentParticle.pz;
      p.prevX = parentParticle.px;
      p.prevY = parentParticle.py;
      p.prevZ = parentParticle.pz;
    }

    const ctx = this.getEvalCtx();
    const inits = this.def.inits ?? [];
    for (const init of inits) {
      this.applyInitializer(init, p, ctx, parentParticle);
    }

    // Store snapshot initial values for SCALE_INITIAL / InterpolateRadius / etc.
    p.initPx = p.px;
    p.initPy = p.py;
    p.initPz = p.pz;
    p.initRadius = p.radius;
    p.initR = p.r;
    p.initG = p.g;
    p.initB = p.b;
    p.initAlpha = p.alpha;
    p.initAlpha2 = p.alpha2;
    p.initRoll = p.roll;
    p.initRollSpeed = p.rollSpeed;
    p.initYaw = p.yaw;
    p.initPitch = p.pitch;
    p.initTrailLen = p.trailLen;
    p.initF18 = p.f18;
    p.initF26 = p.f26;
    p.initF27 = p.f27;
    p.initV17x = p.v17x;
    p.initV17y = p.v17y;
    p.initV17z = p.v17z;
    p.initV30x = p.v30x;
    p.initV30y = p.v30y;
    p.initV30z = p.v30z;

    this.particles.push(p);
  }

  private evalScalarExpr(expr: string | undefined, a: number, b: number): number {
    switch (expr) {
      case 'SCALAR_EXPRESSION_SUBTRACT':
        return a - b;
      case 'SCALAR_EXPRESSION_MUL':
        return a * b;
      case 'SCALAR_EXPRESSION_DIVIDE':
        return Math.abs(b) > 1e-5 ? a / b : a;
      case 'SCALAR_EXPRESSION_MIN':
        return Math.min(a, b);
      case 'SCALAR_EXPRESSION_MAX':
        return Math.max(a, b);
      case 'SCALAR_EXPRESSION_GT':
        return a > b ? 1 : 0;
      case 'SCALAR_EXPRESSION_LT':
        return a < b ? 1 : 0;
      case 'SCALAR_EXPRESSION_EQ':
        return Math.abs(a - b) < 1e-4 ? 1 : 0;
      case 'SCALAR_EXPRESSION_MOD':
        return Math.abs(b) > 1e-5 ? ((a % b) + b) % b : 0;
      case 'SCALAR_EXPRESSION_INPUT_1':
        return a;
      case 'SCALAR_EXPRESSION_ADD':
      default:
        return a + b;
    }
  }

  private applyVectorExprNode(node: VpcfNode, p: SimParticle, ctx: EvalContext, dt = 0): void {
    const outFld = Number(node.m_nOutputField ?? 0);
    evalVec(node.m_vInput1 as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
    evalVec(node.m_vInput2 as ParticleVecInput, p, ctx, VEC_BUF2, [0, 0, 0]);
    const expr = node.m_nExpression as string | undefined;
    // Scale per-tick prevPos->pos displacement smoothly by frame dt (Source 2 runs ~60Hz)
    const in1 = node.m_vInput1 as ParticleVecInput | undefined;
    const isPrevPosStep =
      dt > 0 &&
      outFld === 0 &&
      in1 &&
      in1.m_nType === 'PVEC_TYPE_PARTICLE_VECTOR' &&
      in1.m_nVectorAttribute === 2 &&
      (!expr || expr === 'VECTOR_EXPRESSION_ADD' || expr === 'VECTOR_EXPRESSION_SUBTRACT');
    const stepScale = isPrevPosStep ? Math.min(2.2, dt * 60) : 1;

    let rx = VEC_BUF[0];
    let ry = VEC_BUF[1];
    let rz = VEC_BUF[2];
    switch (expr) {
      case 'VECTOR_EXPRESSION_SUBTRACT':
        rx = VEC_BUF[0] - VEC_BUF2[0] * stepScale;
        ry = VEC_BUF[1] - VEC_BUF2[1] * stepScale;
        rz = VEC_BUF[2] - VEC_BUF2[2] * stepScale;
        break;
      case 'VECTOR_EXPRESSION_MUL':
        rx = VEC_BUF[0] * VEC_BUF2[0];
        ry = VEC_BUF[1] * VEC_BUF2[1];
        rz = VEC_BUF[2] * VEC_BUF2[2];
        break;
      case 'VECTOR_EXPRESSION_DIVIDE':
        rx = Math.abs(VEC_BUF2[0]) > 1e-5 ? VEC_BUF[0] / VEC_BUF2[0] : VEC_BUF[0];
        ry = Math.abs(VEC_BUF2[1]) > 1e-5 ? VEC_BUF[1] / VEC_BUF2[1] : VEC_BUF[1];
        rz = Math.abs(VEC_BUF2[2]) > 1e-5 ? VEC_BUF[2] / VEC_BUF2[2] : VEC_BUF[2];
        break;
      case 'VECTOR_EXPRESSION_LERP': {
        const t = Math.max(0, Math.min(1, evalFloat(node.m_flLerp as ParticleFloatInput, p, ctx, 0.5)));
        rx = VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * t;
        ry = VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * t;
        rz = VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * t;
        break;
      }
      case 'VECTOR_EXPRESSION_CROSSPRODUCT':
        rx = VEC_BUF[1] * VEC_BUF2[2] - VEC_BUF[2] * VEC_BUF2[1];
        ry = VEC_BUF[2] * VEC_BUF2[0] - VEC_BUF[0] * VEC_BUF2[2];
        rz = VEC_BUF[0] * VEC_BUF2[1] - VEC_BUF[1] * VEC_BUF2[0];
        break;
      case 'VECTOR_EXPRESSION_INPUT_1':
        break;
      case 'VECTOR_EXPRESSION_ADD':
      default:
        rx = VEC_BUF[0] + VEC_BUF2[0] * stepScale;
        ry = VEC_BUF[1] + VEC_BUF2[1] * stepScale;
        rz = VEC_BUF[2] + VEC_BUF2[2] * stepScale;
        break;
    }
    applyVecMethod(p, outFld, rx, ry, rz, node.m_nSetMethod as string | undefined);
  }

  private applyScalarExprNode(node: VpcfNode, p: SimParticle, ctx: EvalContext): void {
    const outFld = Number(node.m_nOutputField ?? 3);
    const a = evalFloat(node.m_flInput1 as ParticleFloatInput, p, ctx, 0);
    const b = evalFloat(node.m_flInput2 as ParticleFloatInput, p, ctx, 0);
    const res = this.evalScalarExpr(node.m_nExpression as string | undefined, a, b);
    applyScalarMethod(p, outFld, res, node.m_nSetMethod as string | undefined);
  }

  private applyVecFloatExprNode(node: VpcfNode, p: SimParticle, ctx: EvalContext): void {
    const outFld = Number(node.m_nOutputField ?? 3);
    evalVec(node.m_vInput1 as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
    evalVec(node.m_vInput2 as ParticleVecInput, p, ctx, VEC_BUF2, [0, 0, 0]);
    let res = 0;
    switch (node.m_nExpression) {
      case 'VECTOR_FLOAT_EXPRESSION_DISTANCE':
        res = Math.hypot(VEC_BUF[0] - VEC_BUF2[0], VEC_BUF[1] - VEC_BUF2[1], VEC_BUF[2] - VEC_BUF2[2]);
        break;
      case 'VECTOR_FLOAT_EXPRESSION_DISTANCE_SQR': {
        const dx = VEC_BUF[0] - VEC_BUF2[0];
        const dy = VEC_BUF[1] - VEC_BUF2[1];
        const dz = VEC_BUF[2] - VEC_BUF2[2];
        res = dx * dx + dy * dy + dz * dz;
        break;
      }
      case 'VECTOR_FLOAT_EXPRESSION_DOTPRODUCT':
        res = VEC_BUF[0] * VEC_BUF2[0] + VEC_BUF[1] * VEC_BUF2[1] + VEC_BUF[2] * VEC_BUF2[2];
        break;
      case 'VECTOR_FLOAT_EXPRESSION_INPUT1_LENGTH':
      default:
        res = Math.hypot(VEC_BUF[0], VEC_BUF[1], VEC_BUF[2]);
        break;
    }
    applyScalarMethod(p, outFld, res, node.m_nSetMethod as string | undefined);
  }

  private applyInitializer(
    init: VpcfNode,
    p: SimParticle,
    ctx: EvalContext,
    parentParticle?: SimParticle,
  ): void {
    switch (init._class) {
      case 'C_INIT_InitFloat': {
        const attr = Number(init.m_nOutputField ?? 3);
        let v = evalFloat(init.m_InputValue as ParticleFloatInput, p, ctx, getScalarAttr(p, attr));
        if (ROTATION_FIELDS.has(attr) && init.m_nSetMethod !== 'PARTICLE_SET_SCALE_INITIAL_VALUE' && init.m_nSetMethod !== 'PARTICLE_SET_SCALE_CURRENT_VALUE') {
          v *= DEG_TO_RAD;
        }
        applyScalarMethod(p, attr, v, init.m_nSetMethod as string | undefined);
        break;
      }
      case 'C_INIT_InitVec': {
        const attr = Number(init.m_nOutputField ?? 0);
        evalVec(init.m_InputValue as ParticleVecInput, p, ctx, VEC_BUF);
        if (init.m_nSetMethod === 'PARTICLE_SET_ADD_TO_INITIAL_VALUE' || init.m_nSetMethod === 'PARTICLE_SET_ADD_TO_CURRENT_VALUE') {
          getVecAttr(p, attr, VEC_BUF2);
          setVecAttr(p, attr, VEC_BUF2[0] + VEC_BUF[0], VEC_BUF2[1] + VEC_BUF[1], VEC_BUF2[2] + VEC_BUF[2]);
        } else {
          setVecAttr(p, attr, VEC_BUF[0], VEC_BUF[1], VEC_BUF[2]);
        }
        break;
      }
      case 'C_INIT_RandomLifeTime': {
        const mn = Number(init.m_fLifetimeMin ?? 0.5);
        const mx = Number(init.m_fLifetimeMax ?? 1.0);
        p.life = Math.max(0.05, mn + (mx - mn) * this.rng());
        break;
      }
      case 'C_INIT_RandomRadius': {
        const mn = Number(init.m_flRadiusMin ?? 5);
        const mx = Number(init.m_flRadiusMax ?? 10);
        p.radius = mn + (mx - mn) * this.rng();
        break;
      }
      case 'C_INIT_RandomRotation': {
        const mn = Number(init.m_flDegreesMin ?? 0);
        const mx = Number(init.m_flDegreesMax ?? 360);
        p.roll = (mn + (mx - mn) * this.rng()) * DEG_TO_RAD;
        break;
      }
      case 'C_INIT_RandomAlpha': {
        const mn = Number(init.m_nAlphaMin ?? 255);
        const mx = Number(init.m_nAlphaMax ?? 255);
        p.alpha = (mn + (mx - mn) * this.rng()) / 255;
        break;
      }
      case 'C_INIT_RandomColor': {
        const cMin = (init.m_ColorMin as number[]) ?? [255, 255, 255, 255];
        const cMax = (init.m_ColorMax as number[]) ?? cMin;
        const u = this.rng();
        let r = (cMin[0] + (cMax[0] - cMin[0]) * u) / 255;
        let g = (cMin[1] + (cMax[1] - cMin[1]) * u) / 255;
        let b = (cMin[2] + (cMax[2] - cMin[2]) * u) / 255;
        const tPerc = Number(init.m_flTintPerc ?? 0);
        if (tPerc > 0) {
          const tMin = (init.m_TintMin as number[]) ?? [255, 255, 255];
          const tMax = (init.m_TintMax as number[]) ?? [255, 255, 255];
          const tu = this.rng();
          const tr = (tMin[0] + (tMax[0] - tMin[0]) * tu) / 255;
          const tg = (tMin[1] + (tMax[1] - tMin[1]) * tu) / 255;
          const tb = (tMin[2] + (tMax[2] - tMin[2]) * tu) / 255;
          r = r * (1 - tPerc) + tr * tPerc;
          g = g * (1 - tPerc) + tg * tPerc;
          b = b * (1 - tPerc) + tb * tPerc;
        }
        const fld = Number(init.m_nFieldOutput ?? 6);
        setVecAttr(p, fld, r, g, b);
        if (cMin[3] !== undefined && cMin[3] < 255 && fld === 6) {
          const aMin = (cMin[3] ?? 255) / 255;
          const aMax = (cMax[3] ?? cMin[3] ?? 255) / 255;
          p.alpha *= aMin + (aMax - aMin) * u;
        }
        break;
      }
      case 'C_INIT_RandomSequence': {
        const wList = init.m_WeightedList as Array<{ m_nSequence?: number; m_flWeight?: number }> | undefined;
        if (wList && wList.length > 0) {
          const pick = wList[Math.floor(this.rng() * wList.length)];
          p.seq = pick.m_nSequence ?? 0;
        } else {
          const sMin = Number(init.m_nSequenceMin ?? 0);
          const sMax = Number(init.m_nSequenceMax ?? sMin);
          if (init.m_bLinear) {
            const span = Math.max(1, sMax - sMin + 1);
            p.seq = sMin + (this.seqShuffleIdx++ % span);
          } else {
            p.seq = sMin + Math.floor(this.rng() * Math.max(1, sMax - sMin + 1));
          }
        }
        break;
      }
      case 'C_INIT_RandomYawFlip': {
        if (this.rng() < 0.5) p.yawFlip = -1;
        break;
      }
      case 'C_INIT_RadiusFromCPObject': {
        // Model-scale CPs default to 1.0 so subsequent Remap(0..10 -> 0..15) keeps 1.5x model scale
        p.radius = 1;
        p.initRadius = 1;
        break;
      }
      case 'C_INIT_RemapParticleCountToScalar': {
        const iMin = Number(init.m_nInputMin ?? 0);
        const iMax = Number(init.m_nInputMax ?? 10);
        const oMin = Number(init.m_flOutputMin ?? 0);
        const oMax = Number(init.m_flOutputMax ?? 1);
        let frac = iMax > iMin ? Math.max(0, Math.min(1, (p.id - iMin) / (iMax - iMin))) : 0;
        if (init.m_bInvert) frac = 1 - frac;
        let val = oMin + (oMax - oMin) * frac;
        const fld = Number(init.m_nFieldOutput ?? 3);
        if (ROTATION_FIELDS.has(fld) && init.m_nSetMethod !== 'PARTICLE_SET_SCALE_INITIAL_VALUE') {
          val *= DEG_TO_RAD;
        }
        applyScalarMethod(p, fld, val, init.m_nSetMethod as string | undefined);
        break;
      }
      case 'C_INIT_CreateWithinSphere':
      case 'C_INIT_CreateWithinSphereTransform':
      case 'C_INIT_CreateOnModel': {
        const cp = getCp(this.cps, getCpIndex(init, 0));
        const rMin = evalFloat(init.m_fRadiusMin as ParticleFloatInput, p, ctx, 0);
        const rMax = evalFloat(init.m_fRadiusMax as ParticleFloatInput, p, ctx, init._class === 'C_INIT_CreateOnModel' ? 24 : 0);
        const rad = rMin + (rMax - rMin) * Math.cbrt(this.rng());
        const theta = this.rng() * Math.PI * 2;
        const cosPhi = 2 * this.rng() - 1;
        const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
        let dx = sinPhi * Math.cos(theta);
        let dy = sinPhi * Math.sin(theta);
        let dz = init._class === 'C_INIT_CreateOnModel' ? (0.3 + 0.7 * this.rng()) * 1.4 : cosPhi;

        evalVec(init.m_vecDistanceBias as ParticleVecInput, p, ctx, VEC_BUF, [1, 1, 1]);
        const ox = dx * rad * VEC_BUF[0];
        const oy = dy * rad * VEC_BUF[1];
        const oz = dz * rad * VEC_BUF[2];
        p.px = cp.x + ox;
        p.py = cp.y + oy;
        p.pz = cp.z + oz;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;

        const spdMin = evalFloat(init.m_fSpeedMin as ParticleFloatInput, p, ctx, 0);
        const spdMax = evalFloat(init.m_fSpeedMax as ParticleFloatInput, p, ctx, 0);
        if (spdMin !== 0 || spdMax !== 0) {
          const spd = spdMin + (spdMax - spdMin) * this.rng();
          const norm = Math.hypot(ox, oy, oz) || 1;
          p.vx += (ox / norm) * spd;
          p.vy += (oy / norm) * spd;
          p.vz += (oz / norm) * spd;
        }
        evalVec(init.m_LocalCoordinateSystemSpeedMin as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
        evalVec(init.m_LocalCoordinateSystemSpeedMax as ParticleVecInput, p, ctx, VEC_BUF2, VEC_BUF);
        p.vx += VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * this.rng();
        p.vy += VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * this.rng();
        p.vz += VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * this.rng();
        break;
      }
      case 'C_INIT_RingWave': {
        const cp = getCp(this.cps, getCpIndex(init, 0));
        const initRad = evalFloat(init.m_flInitialRadius as ParticleFloatInput, p, ctx, 32);
        const thick = evalFloat(init.m_flThickness as ParticleFloatInput, p, ctx, 0);
        const perOrbit = evalFloat(init.m_flParticlesPerOrbit as ParticleFloatInput, p, ctx, Math.max(8, this.def.maxP || 16));
        const angle = init.m_bEvenDistribution
          ? ((p.id % Math.max(1, perOrbit)) / Math.max(1, perOrbit)) * Math.PI * 2
          : this.rng() * Math.PI * 2;
        const r = Math.max(0, initRad + (this.rng() - 0.5) * 2 * thick);
        const yawOff = evalFloat(init.m_flYaw as ParticleFloatInput, p, ctx, 0) * DEG_TO_RAD;
        const pitchOff = evalFloat(init.m_flPitch as ParticleFloatInput, p, ctx, 0) * DEG_TO_RAD;
        const cx = Math.cos(angle + yawOff) * r;
        const cy = Math.sin(angle + yawOff) * r * Math.cos(pitchOff);
        const cz = Math.sin(angle + yawOff) * r * Math.sin(pitchOff);
        p.px = cp.x + cx;
        p.py = cp.y + cy;
        p.pz = cp.z + cz;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;

        const spdMin = evalFloat(init.m_flInitialSpeedMin as ParticleFloatInput, p, ctx, 0);
        const spdMax = evalFloat(init.m_flInitialSpeedMax as ParticleFloatInput, p, ctx, 0);
        const spd = spdMin + (spdMax - spdMin) * this.rng();
        const len = Math.hypot(cx, cy, cz) || 1;
        p.vx += (cx / len) * spd;
        p.vy += (cy / len) * spd;
        p.vz += init.m_bXYVelocityOnly ? 0 : (cz / len) * spd;
        break;
      }
      case 'C_INIT_PositionOffset': {
        evalVec(init.m_OffsetMin as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
        evalVec(init.m_OffsetMax as ParticleVecInput, p, ctx, VEC_BUF2, VEC_BUF);
        let ox = VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * this.rng();
        let oy = VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * this.rng();
        let oz = VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * this.rng();
        if (init.m_bProportional) {
          ox *= p.radius;
          oy *= p.radius;
          oz *= p.radius;
        }
        p.px += ox;
        p.py += oy;
        p.pz += oz;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;
        break;
      }
      case 'C_INIT_PositionPlaceOnGround': {
        const cp0 = getCp(this.cps, 0);
        const groundZ = cp0.z;
        const off = evalFloat(init.m_flOffset as ParticleFloatInput, p, ctx, 2);
        p.pz = groundZ + off;
        p.prevZ = p.pz;
        if (init.m_bSetNormal) {
          p.nx = 0;
          p.ny = 0;
          p.nz = 1;
        }
        break;
      }
      case 'C_INIT_InitialVelocityNoise': {
        evalVec(init.m_vecOutputMin as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
        evalVec(init.m_vecOutputMax as ParticleVecInput, p, ctx, VEC_BUF2, [0, 0, 0]);
        const nScale = evalFloat(init.m_flNoiseScale as ParticleFloatInput, p, ctx, 1);
        const s0 = seededHash(p.id * 7.1 + p.px * 0.02 * nScale);
        const s1 = seededHash(p.id * 13.7 + p.py * 0.02 * nScale);
        const s2 = seededHash(p.id * 23.3 + p.pz * 0.02 * nScale);
        p.vx += VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * s0;
        p.vy += VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * s1;
        p.vz += VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * s2;
        break;
      }
      case 'C_INIT_VelocityRandom': {
        evalVec(init.m_LocalCoordinateSystemSpeedMin as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
        evalVec(init.m_LocalCoordinateSystemSpeedMax as ParticleVecInput, p, ctx, VEC_BUF2, VEC_BUF);
        p.vx += VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * this.rng();
        p.vy += VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * this.rng();
        p.vz += VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * this.rng();
        const fMin = evalFloat(init.m_fSpeedMin as ParticleFloatInput, p, ctx, 0);
        const fMax = evalFloat(init.m_fSpeedMax as ParticleFloatInput, p, ctx, 0);
        if (fMin !== 0 || fMax !== 0) {
          const s = fMin + (fMax - fMin) * this.rng();
          const a = this.rng() * Math.PI * 2;
          const z = 2 * this.rng() - 1;
          const h = Math.sqrt(Math.max(0, 1 - z * z));
          p.vx += Math.cos(a) * h * s;
          p.vy += Math.sin(a) * h * s;
          p.vz += z * s;
        }
        break;
      }
      case 'C_INIT_CreateSequentialPath': {
        const params = (init.m_PathParams ?? {}) as {
          m_nStartControlPointNumber?: number;
          m_nEndControlPointNumber?: number;
          m_flBulge?: number;
        };
        const sCp = getCp(this.cps, params.m_nStartControlPointNumber ?? 0);
        const eCp = getCp(this.cps, params.m_nEndControlPointNumber ?? 1);
        const count = Math.max(2, evalFloat(init.m_flNumToAssign as ParticleFloatInput, p, ctx, this.def.maxP || 16));
        const frac = Math.min(1, (p.id % count) / Math.max(1, count - 1));
        const bulge = (params.m_flBulge ?? 0) * Math.sin(frac * Math.PI);
        p.px = sCp.x + (eCp.x - sCp.x) * frac;
        p.py = sCp.y + (eCp.y - sCp.y) * frac;
        p.pz = sCp.z + (eCp.z - sCp.z) * frac + bulge;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;
        break;
      }
      case 'C_INIT_CreateFromParentParticles':
      case 'C_INIT_InheritFromParentParticles': {
        const src = parentParticle ?? this.parentSim?.particles[p.id % Math.max(1, this.parentSim.particles.length)];
        if (src) {
          if (init._class === 'C_INIT_CreateFromParentParticles') {
            p.px = src.px;
            p.py = src.py;
            p.pz = src.pz;
            const vs = Number(init.m_flVelocityScale ?? 0);
            p.vx = src.vx * vs;
            p.vy = src.vy * vs;
            p.vz = src.vz * vs;
          } else {
            const fld = Number(init.m_nFieldOutput ?? 0);
            if (fld === 0 || fld === 2) setVecAttr(p, fld, src.px, src.py, src.pz);
            else if (fld === 6) {
              p.r = src.r;
              p.g = src.g;
              p.b = src.b;
            } else if (fld === 7) p.alpha = src.alpha;
            else if (fld === 3) p.radius = src.radius;
          }
        }
        break;
      }
      case 'C_INIT_Orient2DRelToCP': {
        const cp = getCp(this.cps, Number(init.m_nCP ?? 0));
        const ang = Math.atan2(cp.y - p.py, cp.x - p.px) + Number(init.m_flRotOffset ?? 0) * DEG_TO_RAD;
        setScalarAttr(p, Number(init.m_nFieldOutput ?? 4), ang);
        break;
      }
      case 'C_INIT_RandomNamedModelSequence': {
        const names = init.m_names as string[] | undefined;
        if (names && names.length > 0) {
          p.seq = Math.floor(this.rng() * names.length);
        }
        break;
      }
      case 'C_INIT_RemapCPOrientationToRotations': {
        const cp = getCp(this.cps, Number(init.m_nCP ?? 0));
        const rot = (init.m_vecRotation as number[]) ?? [0, 0, 0];
        p.roll = ((rot[2] ?? 0)) * DEG_TO_RAD;
        p.pitch = ((cp.pitchDeg ?? 0) + (rot[0] ?? 0)) * DEG_TO_RAD;
        p.yaw = ((cp.yawDeg ?? 0) + (rot[1] ?? 0)) * DEG_TO_RAD;
        break;
      }
      case 'C_INIT_VelocityFromCP': {
        if (init.m_velocityInput) {
          evalVec(init.m_velocityInput as ParticleVecInput, p, ctx, VEC_BUF);
        } else {
          const cp = getCp(this.cps, Number(init.m_nControlPoint ?? 1));
          VEC_BUF[0] = cp.x;
          VEC_BUF[1] = cp.y;
          VEC_BUF[2] = cp.z;
        }
        const vScale = Number(init.m_flVelocityScale ?? 1);
        if (init.m_bDirectionOnly) {
          const len = Math.hypot(VEC_BUF[0], VEC_BUF[1], VEC_BUF[2]) || 1;
          p.vx += (VEC_BUF[0] / len) * vScale;
          p.vy += (VEC_BUF[1] / len) * vScale;
          p.vz += (VEC_BUF[2] / len) * vScale;
        } else {
          p.vx += VEC_BUF[0] * vScale;
          p.vy += VEC_BUF[1] * vScale;
          p.vz += VEC_BUF[2] * vScale;
        }
        break;
      }
      case 'C_INIT_CreateInEpitrochoid': {
        const cp = getCp(this.cps, getCpIndex(init, 0));
        const r1 = evalFloat(init.m_flRadius1 as ParticleFloatInput, p, ctx, 62);
        const r2 = evalFloat(init.m_flRadius2 as ParticleFloatInput, p, ctx, -41);
        const off = evalFloat(init.m_flOffset as ParticleFloatInput, p, ctx, 92);
        const dens = evalFloat(init.m_flParticleDensity as ParticleFloatInput, p, ctx, 8);
        const theta = (p.id * 0.45 + this.collectionAge * 4) * Math.max(0.25, dens * 0.125);
        const sumR = r1 + r2;
        const ratio = Math.abs(r2) > 1e-3 ? sumR / r2 : 1;
        const ex = sumR * Math.cos(theta) - off * Math.cos(ratio * theta);
        const ey = sumR * Math.sin(theta) - off * Math.sin(ratio * theta);
        const rad = Math.hypot(ex, ey);
        const clamp = rad > 110 ? 110 / rad : 1;
        p.px = cp.x + ex * clamp;
        p.py = cp.y + ey * clamp;
        p.pz = cp.z + 20 + this.rng() * 55;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;
        break;
      }
      case 'C_INIT_InheritVelocity': {
        const scale = evalFloat(init.m_flVelocityScale as ParticleFloatInput, p, ctx, 0.2);
        const src = parentParticle ?? this.parentSim?.particles[0];
        if (src) {
          p.vx += src.vx * scale;
          p.vy += src.vy * scale;
          p.vz += src.vz * scale;
        }
        break;
      }
      case 'C_INIT_RemapTransformToVector': {
        const cp = getCp(this.cps, getCpIndex(init, 0));
        const inMin = (init.m_vInputMin as number[]) ?? [0, 0, 0];
        const inMax = (init.m_vInputMax as number[]) ?? [1, 1, 1];
        const outMin = (init.m_vOutputMin as number[]) ?? [0, 0, 0];
        const outMax = (init.m_vOutputMax as number[]) ?? [1, 1, 1];
        const remap = (v: number, i0: number, i1: number, o0: number, o1: number): number => {
          const span = i1 - i0;
          const frac = Math.abs(span) > 1e-6 ? Math.max(0, Math.min(1, (v - i0) / span)) : 0;
          return o0 + (o1 - o0) * frac;
        };
        const rx = remap(cp.x, inMin[0] ?? 0, inMax[0] ?? 1, outMin[0] ?? 0, outMax[0] ?? 1);
        const ry = remap(cp.y, inMin[1] ?? 0, inMax[1] ?? 1, outMin[1] ?? 0, outMax[1] ?? 1);
        const rz = remap(cp.z, inMin[2] ?? 0, inMax[2] ?? 1, outMin[2] ?? 0, outMax[2] ?? 1);
        const outFld = Number(init.m_nFieldOutput ?? 6);
        applyVecMethod(p, outFld, rx, ry, rz, init.m_nSetMethod as string | undefined);
        break;
      }
      case 'C_INIT_SetVectorAttributeToVectorExpression': {
        this.applyVectorExprNode(init, p, ctx, 0);
        break;
      }
      case 'C_INIT_SetAttributeToScalarExpression': {
        this.applyScalarExprNode(init, p, ctx);
        break;
      }
      case 'C_INIT_SetFloatAttributeToVectorExpression': {
        this.applyVecFloatExprNode(init, p, ctx);
        break;
      }
      case 'C_INIT_PositionWarp': {
        const cp = getCp(this.cps, getCpIndex(init, 0));
        const wStart = evalFloat(init.m_flWarpStartTime as ParticleFloatInput, p, ctx, 0);
        const wTime = Math.max(0.01, evalFloat(init.m_flWarpTime as ParticleFloatInput, p, ctx, 1));
        const frac = Math.max(0, Math.min(1, (this.collectionAge - wStart) / wTime));
        evalVec(init.m_vecWarpMin as ParticleVecInput, p, ctx, VEC_BUF, [1, 1, 1]);
        evalVec(init.m_vecWarpMax as ParticleVecInput, p, ctx, VEC_BUF2, [1, 1, 1]);
        const sx = VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * frac;
        const sy = VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * frac;
        const sz = VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * frac;
        p.px = cp.x + (p.px - cp.x) * sx;
        p.py = cp.y + (p.py - cp.y) * sy;
        p.pz = cp.z + (p.pz - cp.z) * sz;
        p.prevX = p.px;
        p.prevY = p.py;
        p.prevZ = p.pz;
        break;
      }
      case 'C_INIT_RandomSecondSequence': {
        const sMin = Number(init.m_nSequenceMin ?? 0);
        const sMax = Number(init.m_nSequenceMax ?? sMin);
        p.seq1 = sMin + Math.floor(this.rng() * Math.max(1, sMax - sMin + 1));
        break;
      }
    }
  }

  step(dt: number, onSpawnChild?: (ref: string, delay: number, endCap: boolean, cps: ControlPoint[], parent: VpcfSystemSim) => void): void {
    if (this.spawnDelay > 0) {
      this.spawnDelay = Math.max(0, this.spawnDelay - dt);
      if (this.spawnDelay > 0) return;
      if ((this.def.initP ?? 0) > 0) {
        const cnt = Math.min(this.def.maxP || 100, this.def.initP ?? 0);
        for (let i = 0; i < cnt; i++) this.spawnOne();
      }
    }

    this.collectionAge += dt;
    if (this.inEndCap) this.endCapAge += dt;

    // Run PreEmissionOperators BEFORE spawning children so children see updated CPs (e.g. teleport CP3 = CP1)
    this.runPreEmissionOperators();

    // Trigger non-endcap or endcap children when ready
    if (onSpawnChild) {
      for (const cfg of this.childConfigs) {
        if (cfg.spawned) continue;
        if (cfg.endCap) {
          if (this.inEndCap) {
            cfg.spawned = true;
            onSpawnChild(cfg.ref, cfg.delay, true, this.cps, this);
          }
        } else {
          cfg.spawned = true;
          onSpawnChild(cfg.ref, cfg.delay, false, this.cps, this);
        }
      }
    }

    // Compute CP deltas since previous step (for PositionLock)
    const cpDeltas = this.cps.map((cp, idx) => {
      const prev = this.prevCpPos[idx] ?? { x: cp.x, y: cp.y, z: cp.z };
      const d = { dx: cp.x - prev.x, dy: cp.y - prev.y, dz: cp.z - prev.z };
      this.prevCpPos[idx] = { x: cp.x, y: cp.y, z: cp.z };
      return d;
    });

    // 1. Emitters
    const ctx = this.getEvalCtx();
    const emitters = this.def.emitters ?? [];
    for (let i = 0; i < emitters.length; i++) {
      const em = emitters[i];
      if (this.stopped || this.inEndCap) continue;
      if (operatorEnabled(em, this.collectionAge, this.inEndCap) <= 0) continue;

      const start = evalFloat(em.m_flStartTime as ParticleFloatInput, null, ctx, 0);
      if (this.collectionAge < start) continue;

      if (em._class === 'C_OP_InstantaneousEmitter') {
        if (!this.instantEmitted[i]) {
          this.instantEmitted[i] = true;
          const cnt = Math.round(evalFloat(em.m_nParticlesToEmit as ParticleFloatInput, null, ctx, 1));
          const maxSpawn = Math.min(this.def.maxP || 100, cnt);
          for (let k = 0; k < maxSpawn; k++) {
            const pSrc =
              this.parentSim && this.parentSim.particles.length > 0
                ? this.parentSim.particles[k % this.parentSim.particles.length]
                : undefined;
            this.spawnOne(pSrc);
          }
        }
      } else if (em._class === 'C_OP_ContinuousEmitter' || em._class === 'C_OP_NoiseEmitter') {
        const dur = evalFloat(em.m_flEmissionDuration as ParticleFloatInput, null, ctx, 0);
        if (dur > 0 && this.collectionAge > start + dur) continue;
        const rate =
          em._class === 'C_OP_NoiseEmitter'
            ? (Number(em.m_flOutputMin ?? 10) + Number(em.m_flOutputMax ?? 20)) * 0.5
            : evalFloat(em.m_flEmitRate as ParticleFloatInput, null, ctx, 10);
        this.emitAccum[i] += Math.max(0, rate) * dt;
        while (this.emitAccum[i] >= 1 && this.particles.length < (this.def.maxP || 100)) {
          this.emitAccum[i] -= 1;
          const pSrc =
            this.parentSim && this.parentSim.particles.length > 0
              ? this.parentSim.particles[this.nextParticleId % this.parentSim.particles.length]
              : undefined;
          this.spawnOne(pSrc);
        }
      }
    }

    // 2. Age particles and run Operators + Forces + Constraints
    const ops = this.def.ops ?? [];
    if (this.rigidAttached) {
      for (const p of this.particles) {
        p.px -= this.rigidX;
        p.py -= this.rigidY;
        p.pz -= this.rigidZ;
      }
    }
    for (const p of this.particles) {
      p.age += dt;
      p.prevX = p.px;
      p.prevY = p.py;
      p.prevZ = p.pz;
    }

    for (const op of ops) {
      const w = operatorEnabled(op, this.collectionAge, this.inEndCap);
      if (w <= 0) continue;
      this.applyOperator(op, dt, w, cpDeltas);
    }

    // Compact dead particles (keep EndCap-only status particles alive until EndCap triggers)
    const enforceAgeCap = this.hasNormalDecay || this.inEndCap;
    let write = 0;
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.dead && (!enforceAgeCap || p.age < Math.max(0.1, p.life + 4))) {
        this.particles[write++] = p;
      }
    }
    this.particles.length = write;
  }

  private applyOperator(
    op: VpcfNode,
    dt: number,
    weight: number,
    cpDeltas: Array<{ dx: number; dy: number; dz: number }>,
  ): void {
    const ctx = this.getEvalCtx();
    const strength = weight * evalFloat(op.m_flOpStrength as ParticleFloatInput, null, ctx, 1);
    if (strength <= 0 && op._class !== 'C_OP_Decay' && op._class !== 'C_OP_EndCapTimedDecay' && op._class !== 'C_OP_AlphaDecay') return;

    switch (op._class) {
      case 'C_OP_Decay': {
        for (const p of this.particles) {
          if (p.age >= p.life) p.dead = true;
        }
        break;
      }
      case 'C_OP_AlphaDecay': {
        const minAlpha = Number(op.m_flMinAlpha ?? 0.01);
        for (const p of this.particles) {
          if (p.alpha * p.alpha2 <= minAlpha) p.dead = true;
        }
        break;
      }
      case 'C_OP_EndCapTimedDecay': {
        const decayTime = evalFloat(op.m_flDecayTime as ParticleFloatInput, null, ctx, 0.25);
        if (this.inEndCap && this.endCapAge >= decayTime) {
          for (const p of this.particles) p.dead = true;
        }
        break;
      }
      case 'C_OP_BasicMovement': {
        evalVec(op.m_Gravity as ParticleVecInput, null, ctx, VEC_BUF, [0, 0, 0]);
        const drag = evalFloat(op.m_fDrag as ParticleFloatInput, null, ctx, 0);
        const damp = Math.max(0, 1 - drag * dt * 10);
        const gx = VEC_BUF[0] * dt;
        const gy = VEC_BUF[1] * dt;
        const gz = VEC_BUF[2] * dt;
        for (const p of this.particles) {
          p.vx = p.vx * damp + gx;
          p.vy = p.vy * damp + gy;
          p.vz = p.vz * damp + gz;
          p.px += p.vx * dt;
          p.py += p.vy * dt;
          p.pz += p.vz * dt;
        }
        break;
      }
      case 'C_OP_InterpolateRadius': {
        const radScale = evalFloat(op.m_flRadiusScale as ParticleFloatInput, null, ctx, 1);
        const s0 = evalFloat(op.m_flStartScale as ParticleFloatInput, null, ctx, 1);
        const s1 = evalFloat(op.m_flEndScale as ParticleFloatInput, null, ctx, 1);
        const st = evalFloat(op.m_flStartTime as ParticleFloatInput, null, ctx, 0);
        const et = Math.max(st + 1e-4, evalFloat(op.m_flEndTime as ParticleFloatInput, null, ctx, 1));
        const bias = evalFloat(op.m_flBias as ParticleFloatInput, null, ctx, 0.5);
        const ease = Boolean(op.m_bEaseInAndOut);
        void radScale;
        for (const p of this.particles) {
          const frac = Math.min(1, p.age / Math.max(0.02, p.life));
          if (frac < st || frac > et) continue;
          let u = (frac - st) / (et - st);
          if (bias !== 0.5 && bias > 0 && bias < 1) {
            u = Math.pow(u, Math.log(bias) / Math.log(0.5));
          }
          if (ease) u = u * u * (3 - 2 * u);
          p.radius = p.initRadius * (s0 + (s1 - s0) * u);
        }
        break;
      }
      case 'C_OP_FadeInSimple': {
        const ft = Math.max(0.01, Number(op.m_flFadeInTime ?? 0.25));
        const fld = Number(op.m_nFieldOutput ?? 7);
        for (const p of this.particles) {
          const life = Math.max(0.02, p.life);
          const frac = Math.min(1, p.age / life);
          const prevFrac = Math.max(0, (p.age - dt) / life);
          const initVal = fld === 16 ? p.initAlpha2 : p.initAlpha;
          if (frac <= ft) {
            setScalarAttr(p, fld, initVal * (frac / ft));
          } else if (prevFrac <= ft) {
            setScalarAttr(p, fld, initVal);
          }
        }
        break;
      }
      case 'C_OP_FadeOutSimple':
      case 'C_OP_FadeOut': {
        const ft = Math.max(
          0.01,
          Number(op.m_flFadeOutTime ?? op.m_flFadeOutTimeMax ?? 0.25),
        );
        const fld = Number(op.m_nFieldOutput ?? 7);
        for (const p of this.particles) {
          const frac = Math.min(1, p.age / Math.max(0.02, p.life));
          if (frac >= 1 - ft) {
            const k = Math.max(0, 1 - (frac - (1 - ft)) / ft);
            const initVal = fld === 16 ? p.initAlpha2 : p.initAlpha;
            setScalarAttr(p, fld, initVal * k);
          }
        }
        break;
      }
      case 'C_OP_FadeAndKill': {
        const sIn = Number(op.m_flStartFadeInTime ?? 0);
        const eIn = Number(op.m_flEndFadeInTime ?? 0.5);
        const sOut = Number(op.m_flStartFadeOutTime ?? 0.5);
        const eOut = Number(op.m_flEndFadeOutTime ?? 1);
        for (const p of this.particles) {
          const frac = p.age / Math.max(0.02, p.life);
          if (frac >= 1) {
            p.dead = true;
            continue;
          }
          let a = 1;
          if (frac < eIn && eIn > sIn) {
            a = Math.max(0, (frac - sIn) / (eIn - sIn));
          }
          if (frac > sOut && eOut > sOut) {
            a = Math.min(a, Math.max(0, 1 - (frac - sOut) / (eOut - sOut)));
          }
          p.alpha = p.initAlpha * a;
        }
        break;
      }
      case 'C_OP_ColorInterpolate': {
        const fade = (op.m_ColorFade as number[]) ?? [255, 255, 255, 255];
        const tr = fade[0] / 255;
        const tg = fade[1] / 255;
        const tb = fade[2] / 255;
        const st = Number(op.m_flFadeStartTime ?? 0);
        const et = Math.max(st + 1e-4, Number(op.m_flFadeEndTime ?? 1));
        for (const p of this.particles) {
          const frac = Math.min(1, p.age / Math.max(0.02, p.life));
          const u = frac <= st ? 0 : frac >= et ? 1 : (frac - st) / (et - st);
          p.r = p.initR + (tr - p.initR) * u;
          p.g = p.initG + (tg - p.initG) * u;
          p.b = p.initB + (tb - p.initB) * u;
        }
        break;
      }
      case 'C_OP_SetFloat': {
        const fld = Number(op.m_nOutputField ?? 3);
        const lerp = evalFloat(op.m_Lerp as ParticleFloatInput, null, ctx, 1);
        for (const p of this.particles) {
          const val = evalFloat(op.m_InputValue as ParticleFloatInput, p, ctx, getScalarAttr(p, fld));
          if (lerp < 1 && !op.m_nSetMethod) {
            const cur = getScalarAttr(p, fld);
            setScalarAttr(p, fld, cur + (val - cur) * Math.min(1, lerp * dt * 10));
          } else {
            applyScalarMethod(p, fld, val, op.m_nSetMethod as string | undefined);
          }
        }
        break;
      }
      case 'C_OP_SetVec': {
        const fld = Number(op.m_nOutputField ?? 6);
        const method = op.m_nSetMethod as string | undefined;
        for (const p of this.particles) {
          evalVec(op.m_InputValue as ParticleVecInput, p, ctx, VEC_BUF);
          applyVecMethod(p, fld, VEC_BUF[0], VEC_BUF[1], VEC_BUF[2], method);
        }
        break;
      }
      case 'C_OP_SetVectorAttributeToVectorExpression': {
        for (const p of this.particles) {
          this.applyVectorExprNode(op, p, ctx, dt);
        }
        break;
      }
      case 'C_OP_SetAttributeToScalarExpression': {
        for (const p of this.particles) {
          this.applyScalarExprNode(op, p, ctx);
        }
        break;
      }
      case 'C_OP_SetFloatAttributeToVectorExpression': {
        for (const p of this.particles) {
          this.applyVecFloatExprNode(op, p, ctx);
        }
        break;
      }
      case 'C_OP_RampScalarLinear':
      case 'C_OP_RampScalarLinearSimple':
      case 'C_OP_RampScalarSplineSimple': {
        const fld = Number(op.m_nField ?? 4);
        const rMin = Number(op.m_Rate ?? op.m_RateMin ?? 0);
        const rMax = Number(op.m_Rate ?? op.m_RateMax ?? rMin);
        const st = Number(op.m_flStartTime ?? op.m_flStartTime_min ?? 0);
        const et = Number(op.m_flEndTime ?? op.m_flEndTime_max ?? 1);
        for (const p of this.particles) {
          const frac = p.age / Math.max(0.02, p.life);
          if (frac < st || frac > et) continue;
          const rate = rMin + (rMax - rMin) * p.randSeed;
          setScalarAttr(p, fld, getScalarAttr(p, fld) + rate * strength * dt);
        }
        break;
      }
      case 'C_OP_Spin': {
        const degMin = Number(op.m_nSpinRateMinDegrees ?? op.m_nSpinRateDegrees ?? 0);
        const degMax = Number(op.m_nSpinRateDegrees ?? degMin);
        const stopT = Number(op.m_fSpinRateStopTime ?? 0);
        for (const p of this.particles) {
          if (stopT > 0 && p.age / Math.max(0.02, p.life) > stopT) continue;
          const radSec = (degMin + (degMax - degMin) * p.randSeed) * DEG_TO_RAD * strength;
          p.roll += radSec * dt;
        }
        break;
      }
      case 'C_OP_SpinUpdate': {
        for (const p of this.particles) {
          p.roll += p.rollSpeed * dt;
        }
        break;
      }
      case 'C_OP_PositionLock': {
        const cpIdx = getCpIndex(op, 0);
        const delta = cpDeltas[cpIdx];
        if (delta && (delta.dx !== 0 || delta.dy !== 0 || delta.dz !== 0)) {
          const stMin = evalFloat(op.m_flStartTime_min as ParticleFloatInput, null, ctx, 1);
          const stMax = evalFloat(op.m_flStartTime_max as ParticleFloatInput, null, ctx, stMin);
          const etMin = evalFloat(op.m_flEndTime_min as ParticleFloatInput, null, ctx, 1);
          const etMax = evalFloat(op.m_flEndTime_max as ParticleFloatInput, null, ctx, etMin);
          const range = evalFloat(op.m_flRange as ParticleFloatInput, null, ctx, 0);
          const cp = getCp(this.cps, cpIdx);
          for (const p of this.particles) {
            const frac = p.age / Math.max(0.02, p.life);
            const st = stMin + (stMax - stMin) * p.randSeed;
            const et = etMin + (etMax - etMin) * p.randSeed;
            let lock = 1;
            if (et < 1 && frac >= et) lock = 0;
            else if (frac > st && et > st) lock = Math.max(0, 1 - (frac - st) / (et - st));
            if (lock > 0 && range > 0) {
              const dist = Math.hypot(p.px - cp.x, p.py - cp.y, p.pz - cp.z);
              if (dist >= range) lock = 0;
              else lock *= 1 - dist / range;
            }
            if (lock > 0) {
              p.px += delta.dx * lock;
              p.py += delta.dy * lock;
              p.pz += delta.dz * lock;
              p.prevX += delta.dx * lock;
              p.prevY += delta.dy * lock;
              p.prevZ += delta.dz * lock;
            }
          }
        }
        break;
      }
      case 'C_OP_SetToCP': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        evalVec(op.m_vecOffset as ParticleVecInput, null, ctx, VEC_BUF, [0, 0, 0]);
        for (const p of this.particles) {
          p.px = cp.x + VEC_BUF[0];
          p.py = cp.y + VEC_BUF[1];
          p.pz = cp.z + VEC_BUF[2];
        }
        break;
      }
      case 'C_OP_PinParticleToCP': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        for (const p of this.particles) {
          evalVec(op.m_vecOffset as ParticleVecInput, p, ctx, VEC_BUF, [0, 0, 0]);
          p.px = cp.x + VEC_BUF[0];
          p.py = cp.y + VEC_BUF[1];
          p.pz = cp.z + VEC_BUF[2];
        }
        break;
      }
      case 'C_OP_MaintainSequentialPath': {
        const params = (op.m_PathParams ?? {}) as {
          m_nStartControlPointNumber?: number;
          m_nEndControlPointNumber?: number;
          m_flBulge?: number;
        };
        const sCp = getCp(this.cps, params.m_nStartControlPointNumber ?? 0);
        const eCp = getCp(this.cps, params.m_nEndControlPointNumber ?? 1);
        const count = Math.max(
          2,
          op.m_bUseParticleCount
            ? this.particles.length
            : evalFloat(op.m_flNumToAssign as ParticleFloatInput, null, ctx, this.particles.length || 16),
        );
        const bulge = params.m_flBulge ?? 0;
        for (let i = 0; i < this.particles.length; i++) {
          const p = this.particles[i];
          const frac = Math.min(1, i / Math.max(1, count - 1));
          const arc = bulge * Math.sin(frac * Math.PI);
          p.px = sCp.x + (eCp.x - sCp.x) * frac;
          p.py = sCp.y + (eCp.y - sCp.y) * frac;
          p.pz = sCp.z + (eCp.z - sCp.z) * frac + arc;
        }
        break;
      }
      case 'C_OP_AttractToControlPoint': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        const falloff = Number(op.m_fFalloffPower ?? 0);
        const comp = Array.isArray(op.m_vecComponentScale) ? (op.m_vecComponentScale as number[]) : [1, 1, 1];
        const sx = comp[0] ?? 1;
        const sy = comp[1] ?? 1;
        const sz = comp[2] ?? 1;
        for (const p of this.particles) {
          const force = evalFloat(op.m_fForceAmount as ParticleFloatInput, p, ctx, 100) * strength;
          const dx = (cp.x - p.px) * sx;
          const dy = (cp.y - p.py) * sy;
          const dz = (cp.z - p.pz) * sz;
          const d = Math.hypot(dx, dy, dz) || 1;
          const mag = falloff > 0 ? (force / Math.pow(Math.max(16, d), falloff)) * dt : force * dt;
          p.vx += (dx / d) * mag;
          p.vy += (dy / d) * mag;
          p.vz += (dz / d) * mag;
        }
        break;
      }
      case 'C_OP_MovementRotateParticleAroundAxis': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        for (const p of this.particles) {
          const rotRate = evalFloat(op.m_flRotRate as ParticleFloatInput, p, ctx, 90) * DEG_TO_RAD * dt * strength;
          const cosA = Math.cos(rotRate);
          const sinA = Math.sin(rotRate);
          const rx = p.px - cp.x;
          const ry = p.py - cp.y;
          p.px = cp.x + rx * cosA - ry * sinA;
          p.py = cp.y + rx * sinA + ry * cosA;
        }
        break;
      }
      case 'C_OP_TwistAroundAxis': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        const amt = evalFloat(op.m_fForceAmount as ParticleFloatInput, null, ctx, 200) * dt * strength;
        for (const p of this.particles) {
          const rx = p.px - cp.x;
          const ry = p.py - cp.y;
          const len = Math.hypot(rx, ry) || 1;
          p.vx += (-ry / len) * amt;
          p.vy += (rx / len) * amt;
        }
        break;
      }
      case 'C_OP_SpinYaw': {
        const degMin = Number(op.m_nSpinRateMinDegrees ?? op.m_nSpinRateDegrees ?? 0);
        const degMax = Number(op.m_nSpinRateDegrees ?? degMin);
        for (const p of this.particles) {
          const radSec = (degMin + (degMax - degMin) * p.randSeed) * DEG_TO_RAD * strength;
          p.yaw += radSec * dt;
        }
        break;
      }
      case 'C_OP_PlanarConstraint': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        const pt = Array.isArray(op.m_PointOnPlane) ? (op.m_PointOnPlane as number[]) : [0, 0, 0];
        const minZ = cp.z + (pt[2] ?? 0);
        for (const p of this.particles) {
          if (p.pz < minZ) {
            p.pz = minZ;
            if (p.vz < 0) p.vz = 0;
          }
        }
        break;
      }
      case 'C_OP_OscillateScalar': {
        const fld = Number(op.m_nField ?? 3);
        const rMin = Number(op.m_RateMin ?? 0);
        const rMax = Number(op.m_RateMax ?? rMin);
        const fMin = Number(op.m_FrequencyMin ?? 1);
        const fMax = Number(op.m_FrequencyMax ?? fMin);
        const oscMult = Number(op.m_flOscMult ?? 2);
        const st = Number(op.m_flStartTime_min ?? 0);
        const et = Number(op.m_flEndTime_max ?? 1);
        for (const p of this.particles) {
          const frac = p.age / Math.max(0.02, p.life);
          if (frac < st || frac > et) continue;
          const rate = rMin + (rMax - rMin) * p.randSeed;
          const freq = fMin + (fMax - fMin) * seededHash(p.id * 7.3);
          const delta = Math.sin(p.age * freq * oscMult + p.id) * rate * dt * strength;
          setScalarAttr(p, fld, getScalarAttr(p, fld) + delta);
        }
        break;
      }
      case 'C_OP_Noise': {
        const fld = Number(op.m_nFieldOutput ?? 7);
        const oMin = Number(op.m_flOutputMin ?? 0);
        const oMax = Number(op.m_flOutputMax ?? 1);
        const nScale = Number(op.m_fl4NoiseScale ?? 0.1);
        const tScale = Number(op.m_flNoiseAnimationTimeScale ?? 1);
        for (const p of this.particles) {
          const n = 0.5 + 0.5 * Math.sin(p.px * nScale + p.py * nScale * 1.3 + this.collectionAge * tScale * 4 + p.id);
          setScalarAttr(p, fld, oMin + (oMax - oMin) * n);
        }
        break;
      }
      case 'C_OP_OscillateVector': {
        const fld = Number(op.m_nField ?? 0);
        evalVec(op.m_RateMin as ParticleVecInput, null, ctx, VEC_BUF, [0, 0, 0]);
        evalVec(op.m_RateMax as ParticleVecInput, null, ctx, VEC_BUF2, VEC_BUF);
        const fMin = Array.isArray(op.m_FrequencyMin) ? (op.m_FrequencyMin as number[]) : [1, 1, 1];
        const fMax = Array.isArray(op.m_FrequencyMax) ? (op.m_FrequencyMax as number[]) : fMin;
        for (const p of this.particles) {
          const scale = evalFloat(op.m_flRateScale as ParticleFloatInput, p, ctx, 1) * dt;
          const cur: [number, number, number] = [0, 0, 0];
          getVecAttr(p, fld, cur);
          for (let c = 0; c < 3; c++) {
            const rate = VEC_BUF[c] + (VEC_BUF2[c] - VEC_BUF[c]) * p.randSeed;
            const freq = (fMin[c] ?? 1) + ((fMax[c] ?? 1) - (fMin[c] ?? 1)) * seededHash(p.id * 3 + c);
            cur[c] += Math.sin(p.age * freq * Math.PI * 2 + p.id) * rate * scale;
          }
          setVecAttr(p, fld, cur[0], cur[1], cur[2]);
        }
        break;
      }
      case 'C_OP_VectorNoise': {
        const fld = Number(op.m_nFieldOutput ?? 0);
        evalVec(op.m_vecOutputMin as ParticleVecInput, null, ctx, VEC_BUF, [-10, -10, -10]);
        evalVec(op.m_vecOutputMax as ParticleVecInput, null, ctx, VEC_BUF2, [10, 10, 10]);
        for (const p of this.particles) {
          const cur: [number, number, number] = [0, 0, 0];
          getVecAttr(p, fld, cur);
          const n0 = 0.5 + 0.5 * Math.sin(p.id * 11.1 + this.collectionAge * 7);
          const n1 = 0.5 + 0.5 * Math.cos(p.id * 17.3 + this.collectionAge * 6);
          const n2 = 0.5 + 0.5 * Math.sin(p.id * 23.9 + this.collectionAge * 8);
          setVecAttr(
            p,
            fld,
            cur[0] + (VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * n0) * dt,
            cur[1] + (VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * n1) * dt,
            cur[2] + (VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * n2) * dt,
          );
        }
        break;
      }
      case 'C_OP_RandomForce':
      case 'C_OP_CurlNoiseForce': {
        evalVec(op.m_MinForce as ParticleVecInput, null, ctx, VEC_BUF, [-50, -50, -50]);
        evalVec(op.m_MaxForce as ParticleVecInput, null, ctx, VEC_BUF2, [50, 50, 50]);
        for (const p of this.particles) {
          p.vx += (VEC_BUF[0] + (VEC_BUF2[0] - VEC_BUF[0]) * this.rng()) * dt;
          p.vy += (VEC_BUF[1] + (VEC_BUF2[1] - VEC_BUF[1]) * this.rng()) * dt;
          p.vz += (VEC_BUF[2] + (VEC_BUF2[2] - VEC_BUF[2]) * this.rng()) * dt;
        }
        break;
      }
      case 'C_OP_Orient2DRelToCP': {
        const cp = this.rigidAttached ? { x: 0, y: 0, z: 0 } : getCp(this.cps, Number(op.m_nCP ?? 0));
        const fld = Number(op.m_nFieldOutput ?? 12);
        const off = Number(op.m_flRotOffset ?? 0) * DEG_TO_RAD;
        for (const p of this.particles) {
          setScalarAttr(p, fld, Math.atan2(cp.y - p.py, cp.x - p.px) + off);
        }
        break;
      }
      case 'C_OP_MovementRigidAttachToCP': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        for (const p of this.particles) {
          p.px += cp.x;
          p.py += cp.y;
          p.pz += cp.z;
        }
        this.rigidAttached = true;
        this.rigidX = cp.x;
        this.rigidY = cp.y;
        this.rigidZ = cp.z;
        break;
      }
      case 'C_OP_OscillateScalarSimple': {
        const fld = Number(op.m_nField ?? 4);
        const rate = evalFloat(op.m_Rate as ParticleFloatInput, null, ctx, 0);
        const freq = evalFloat(op.m_Frequency as ParticleFloatInput, null, ctx, 1);
        for (const p of this.particles) {
          const delta = Math.sin(p.age * freq * Math.PI * 2 + p.id) * rate * dt;
          setScalarAttr(p, fld, getScalarAttr(p, fld) + delta);
        }
        break;
      }
      case 'C_OP_DampenToCP': {
        const cp = getCp(this.cps, getCpIndex(op, 0));
        const rng = Number(op.m_flRange ?? 64);
        for (const p of this.particles) {
          const d = Math.hypot(p.px - cp.x, p.py - cp.y, p.pz - cp.z);
          if (d < rng && rng > 0) {
            const k = Math.max(0.05, d / rng);
            p.vx *= k;
            p.vy *= k;
            p.vz *= k;
          }
        }
        break;
      }
      case 'C_OP_LerpScalar': {
        const fld = Number(op.m_nFieldOutput ?? 4);
        const out = Number(op.m_flOutput ?? 0);
        const val = ROTATION_FIELDS.has(fld) ? out * DEG_TO_RAD : out;
        const st = Number(op.m_flStartTime ?? 0);
        const et = Math.max(st + 1e-4, Number(op.m_flEndTime ?? 1));
        for (const p of this.particles) {
          const frac = Math.min(1, p.age / Math.max(0.02, p.life));
          if (frac >= st) {
            const u = Math.min(1, (frac - st) / (et - st));
            const cur = getInitialScalarAttr(p, fld);
            setScalarAttr(p, fld, cur + (val - cur) * u);
          }
        }
        break;
      }
      case 'C_OP_LerpEndCapScalar': {
        if (!this.inEndCap) break;
        const fld = Number(op.m_nFieldOutput ?? 7);
        const out = Number(op.m_flOutput ?? 0);
        const lt = Math.max(0.05, Number(op.m_flLerpTime ?? 0.25));
        const u = Math.min(1, this.endCapAge / lt);
        for (const p of this.particles) {
          const cur = getInitialScalarAttr(p, fld);
          setScalarAttr(p, fld, cur + (out - cur) * u);
        }
        break;
      }
      case 'C_OP_RemapNamedModelSequenceOnceTimed': {
        const remTime = Number(op.m_flRemapTime ?? 1.5);
        const inNames = op.m_inNames as string[] | undefined;
        if (inNames) {
          for (const p of this.particles) {
            if (p.age >= remTime && p.seq < inNames.length) {
              p.seq = inNames.length + p.seq;
            }
          }
        }
        break;
      }
      case 'C_OP_RemapDirectionToCPToVector': {
        const cp = getCp(this.cps, Number(op.m_nCP ?? 1));
        const fld = Number(op.m_nFieldOutput ?? 21);
        for (const p of this.particles) {
          const dx = cp.x - p.px;
          const dy = cp.y - p.py;
          const dz = cp.z - p.pz;
          const d = Math.hypot(dx, dy, dz) || 1;
          setVecAttr(p, fld, dx / d, dy / d, dz / d);
        }
        break;
      }
      case 'C_OP_InheritFromParentParticlesV2': {
        if (!this.parentSim || this.parentSim.particles.length === 0) break;
        const fld = Number(op.m_nFieldOutput ?? 0);
        for (const p of this.particles) {
          const src = this.parentSim.particles[p.id % this.parentSim.particles.length];
          if (fld === 0 || fld === 2) setVecAttr(p, fld, src.px, src.py, src.pz);
          else if (fld === 6) {
            p.r = src.r;
            p.g = src.g;
            p.b = src.b;
          }
        }
        break;
      }
      case 'C_OP_SetChildControlPoints':
      case 'C_OP_SetControlPointsToParticle': {
        const firstCp = Number(op.m_nFirstControlPoint ?? 0);
        const firstSrc = Number(op.m_nFirstSourcePoint ?? 0);
        const numCp = Math.min(8, Number(op.m_nNumControlPoints ?? 1));
        for (let k = 0; k < numCp; k++) {
          const src = this.particles[firstSrc + k];
          if (!src) break;
          setCp(this.cps, firstCp + k, src.px, src.py, src.pz);
          if (op.m_bSetOrientation) {
            const cp = this.cps[firstCp + k];
            const spd = Math.hypot(src.vx, src.vy, src.vz);
            if (spd > 1e-2) {
              cp.yawDeg = (Math.atan2(src.vy, src.vx) * 180) / Math.PI;
              cp.pitchDeg = (Math.atan2(-src.vz, Math.hypot(src.vx, src.vy)) * 180) / Math.PI;
            }
          }
        }
        break;
      }
      case 'C_OP_LockToSavedSequentialPath': {
        const params = (op.m_PathParams ?? {}) as {
          m_nStartControlPointNumber?: number;
          m_nEndControlPointNumber?: number;
          m_flBulge?: number;
          m_flMidPoint?: number;
        };
        const sCp = getCp(this.cps, params.m_nStartControlPointNumber ?? 0);
        const eCp = getCp(this.cps, params.m_nEndControlPointNumber ?? 1);
        const bulge = params.m_flBulge ?? 0;
        const n = Math.max(2, this.particles.length);
        const dx = eCp.x - sCp.x;
        const dy = eCp.y - sCp.y;
        const dz = eCp.z - sCp.z;
        const segLen = Math.hypot(dx, dy, dz);
        for (let i = 0; i < this.particles.length; i++) {
          const p = this.particles[i];
          const frac = i / (n - 1);
          const bx = sCp.x + dx * frac;
          const by = sCp.y + dy * frac;
          const bz = sCp.z + dz * frac + segLen * bulge * Math.sin(frac * Math.PI);
          // Preserve small lateral oscillation relative to initial pos
          const jx = (seededHash(p.id * 11.3) - 0.5) * segLen * 0.04;
          const jy = (seededHash(p.id * 23.7) - 0.5) * segLen * 0.04;
          p.px = bx + (i === 0 || i === n - 1 ? 0 : jx);
          p.py = by + (i === 0 || i === n - 1 ? 0 : jy);
          p.pz = bz;
        }
        break;
      }
      case 'C_OP_RemapVelocityToVector': {
        const fld = Number(op.m_nFieldOutput ?? 21);
        for (const p of this.particles) {
          const s = Math.hypot(p.vx, p.vy, p.vz);
          if (s > 1e-2) {
            setVecAttr(p, fld, p.vx / s, p.vy / s, p.vz / s);
          }
        }
        break;
      }
      case 'C_OP_MaxVelocity': {
        let maxV = evalFloat(op.m_flMaxVelocity as ParticleFloatInput, null, ctx, 1800);
        if (typeof op.m_nOverrideCP === 'number') {
          const ov = getCp(this.cps, op.m_nOverrideCP);
          if (ov.x > 10) maxV = ov.x;
        }
        for (const p of this.particles) {
          const s = Math.hypot(p.vx, p.vy, p.vz);
          if (s > maxV && maxV > 0) {
            const k = maxV / s;
            p.vx *= k;
            p.vy *= k;
            p.vz *= k;
          }
        }
        break;
      }
      case 'C_OP_MovementPlaceOnGround': {
        const groundZ = getCp(this.cps, 0).z;
        const off = evalFloat(op.m_flOffset as ParticleFloatInput, null, ctx, 2);
        for (const p of this.particles) {
          p.pz = groundZ + off;
        }
        break;
      }
    }
  }
}

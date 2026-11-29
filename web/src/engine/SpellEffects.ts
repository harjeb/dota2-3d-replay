import * as THREE from 'three';
import type { EntityFrame, InterpolatedProjectile, MapTransformConfig, ParticleEvent, PingEvent } from './types';
import { VpcfAssetCache, VpcfInstance } from './vfx/VpcfRuntime';
import type { ControlPoint } from './vfx/VpcfTypes';

/** Source 2 ParticleAttachment_t values whose particle follows its owner entity. */
const FOLLOW_ATTACH = new Set([1, 3, 4, 5, 6, 7, 9, 10]);
// Every VPK particle system is available now, so a late-game teamfight can drive
// several hundred concurrent effects. Ability-labelled and entity-owned systems are
// served first; creep/building ambience fills whatever budget is left.
const MAX_ACTIVE_FX = 512;
const MAX_ACTIVE_PROJECTILES = 96;

/**
 * Client-side modifier status effects that Dota spawns locally (not networked in replays),
 * played with their real VPK `.vpcf` systems. Bit = EntityFrame.st status bitmask.
 */
const STATUS_FX: Array<{ bit: number; vpcf: string; overhead: boolean }> = [
  { bit: 1, vpcf: 'particles/generic_gameplay/generic_stunned.vpcf', overhead: true },
  { bit: 2, vpcf: 'particles/generic_gameplay/generic_silenced.vpcf', overhead: true },
  { bit: 4, vpcf: 'particles/items_fx/black_king_bar_avatar.vpcf', overhead: false },
];
const STATUS_UNIT_KINDS = new Set(['H', 'I', 'C', 'N', 'S']);

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** "pudge_meat_hook" -> "Meat Hook", "item_blink" -> "Blink". */
export function prettyAbilityName(raw: string, heroKey?: string): string {
  let s = raw;
  if (s.startsWith('item_')) s = s.slice(5);
  else if (heroKey && s.startsWith(`${heroKey}_`)) s = s.slice(heroKey.length + 1);
  else {
    const parts = s.split('_');
    if (parts.length > 2) s = parts.slice(1).join('_');
  }
  return s
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

interface FxRecord {
  root: THREE.Group;
  vpcf: VpcfInstance;
  cps: ControlPoint[];
  seen: boolean;
}

export interface SpellFxContext {
  t: number;
  dt?: number;
  transform: MapTransformConfig;
  entityMap: Map<number, EntityFrame>;
  strings: string[];
  heroKeyById: Map<number, string>;
  isEntityVisible: (id: number) => boolean;
}

function makeCps(x: number, y: number, z: number, yawDeg?: number): ControlPoint[] {
  return Array.from({ length: 64 }, () => ({ x, y, z, yawDeg }));
}

/**
 * Renders every replay visual effect with authentic extracted Source 2 `.vpcf` particle
 * systems (textures, sprite-sheet atlases, `.vmat` decals, animated `.glb` models):
 * networked ParticleManager effects, real projectile particles, and modifier status effects.
 */
export class SpellEffectsSystem {
  readonly group = new THREE.Group();
  private assets = new VpcfAssetCache();
  private records = new Map<string, FxRecord>();
  private projRecords = new Map<string, FxRecord>();
  private statusRecords = new Map<string, FxRecord>();
  private pingRecords = new Map<string, FxRecord>();
  private lastT = -1;
  private frameDt = 0.016;
  private rankPriority: ParticleEvent[] = [];
  private rankRest: ParticleEvent[] = [];
  private missingFx: string[] = [];

  constructor() {
    void this.assets.loadManifest();
  }

  /**
   * Orders networked effects so the render budget reaches gameplay first: ability casts
   * (`ab`) and entity-owned systems, then ambient creep/building/ward systems. Replays the
   * input untouched while everything still fits in the budget.
   */
  private rankEffects(particles: ParticleEvent[]): ParticleEvent[] {
    if (particles.length <= MAX_ACTIVE_FX) return particles;
    const priority = this.rankPriority;
    const rest = this.rankRest;
    priority.length = 0;
    rest.length = 0;
    for (const p of particles) {
      if (p.ab >= 0 || p.own) priority.push(p);
      else rest.push(p);
    }
    return priority.concat(rest);
  }

  /** Networked ParticleManager effects (spells, items, procs). */
  update(particles: ParticleEvent[], ctx: SpellFxContext) {
    // Detect replay timeline seek / jump and reset particle simulations cleanly
    if (this.lastT >= 0 && (ctx.t < this.lastT - 0.5 || ctx.t - this.lastT > 3.0)) {
      this.clear();
    }
    this.frameDt =
      ctx.dt !== undefined
        ? Math.max(0, Math.min(0.1, ctx.dt))
        : this.lastT >= 0 && ctx.t >= this.lastT && ctx.t - this.lastT <= 0.6
          ? ctx.t - this.lastT
          : 0.016;
    this.lastT = ctx.t;
    const dt = this.frameDt;

    if (!this.assets.manifest) return;

    for (const rec of this.records.values()) rec.seen = false;
    let budget = MAX_ACTIVE_FX;

    const missing = this.missingFx;
    missing.length = 0;

    for (const p of this.rankEffects(particles)) {
      if (budget <= 0) break;
      if (p.own && !ctx.isEntityVisible(p.own)) continue;
      const vpcfPath = ctx.strings[p.h] ?? '';
      if (!vpcfPath) continue;
      const def = this.assets.getSystemDef(vpcfPath);
      if (!def) {
        // Sharded library: this system arrives on a later frame once its shard lands.
        missing.push(vpcfPath);
        continue;
      }

      const key = `${p.idx}:${p.t0}:${p.h}`;
      budget--;

      let rec = this.records.get(key);
      if (!rec) {
        const cps = this.buildControlPoints(p, ctx);
        rec = this.createRecord(key, vpcfPath, cps, Math.max(0, ctx.t - p.t0), ctx.transform);
        if (!rec) continue;
        this.records.set(key, rec);
      } else {
        this.syncControlPoints(rec.cps, p, ctx);
      }
      rec.seen = true;

      if (ctx.t >= p.t1 - 0.12) rec.vpcf.triggerEndCap();
      rec.vpcf.step(dt, ctx.transform);
    }

    if (missing.length) this.assets.ensureSystems(missing);
    this.retireUnseen(this.records, dt, ctx.transform);
  }

  /** Real projectile particle systems (attacks, tower shots, linear/tracking spells). */
  updateProjectiles(projectiles: InterpolatedProjectile[], ctx: SpellFxContext) {
    if (!this.assets.manifest) return;
    const dt = this.frameDt;
    for (const rec of this.projRecords.values()) rec.seen = false;

    let budget = MAX_ACTIVE_PROJECTILES;
    for (const pr of projectiles) {
      if (!pr.vpcf || budget <= 0) continue;
      budget--;
      let rec = this.projRecords.get(pr.key);
      if (!rec) {
        // Seed CP0/CP3 at live flight position when entering mid-flight (e.g. timeline seek) so glows stay on the bolt
        const initX = pr.progress > 0.08 ? pr.x : pr.sx;
        const initY = pr.progress > 0.08 ? pr.y : pr.sy;
        const initZ = pr.progress > 0.08 ? pr.z : pr.sz;
        const cps = makeCps(initX, initY, initZ);
        this.syncProjectileCps(cps, pr);
        cps[3].x = pr.x;
        cps[3].y = pr.y;
        cps[3].z = pr.z;
        rec = this.createRecord(pr.key, pr.vpcf, cps, 0, ctx.transform);
        if (!rec) continue;
        this.projRecords.set(pr.key, rec);
      } else {
        this.syncProjectileCps(rec.cps, pr);
      }
      rec.seen = true;

      // Pin the projectile's root particle to the replay-authoritative flight position
      const dx = pr.tx - pr.x;
      const dy = pr.ty - pr.y;
      const dz = pr.tz - pr.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      const spd = pr.type === 'linear' ? (pr.speed ?? 0) : (pr.speed ?? 900);
      const vx = pr.type === 'linear' ? (pr.vx ?? 0) : (dx / len) * spd;
      const vy = pr.type === 'linear' ? (pr.vy ?? 0) : (dy / len) * spd;
      const vz = pr.type === 'linear' ? 0 : (dz / len) * spd;
      rec.vpcf.step(dt, ctx.transform, { x: pr.x, y: pr.y, z: pr.z, vx, vy, vz });
    }

    this.retireUnseen(this.projRecords, dt, ctx.transform);
  }

  /** Locally-spawned modifier status effects (stun, silence, spell immunity). */
  updateStatus(entities: Iterable<EntityFrame>, ctx: SpellFxContext) {
    if (!this.assets.manifest) return;
    const dt = this.frameDt;
    for (const rec of this.statusRecords.values()) rec.seen = false;

    for (const e of entities) {
      const st = e.st ?? 0;
      if (!st || e.al === 0 || !STATUS_UNIT_KINDS.has(e.k)) continue;
      if (!ctx.isEntityVisible(e.id)) continue;
      for (const fx of STATUS_FX) {
        if (!(st & fx.bit)) continue;
        if (fx.bit === 2 && st & 1) continue; // Dota hides the silence marker while stunned
        const key = `st:${e.id}:${fx.bit}`;
        const offZ = fx.overhead ? (e.k === 'H' || e.k === 'I' ? 190 : 130) : 0;
        let rec = this.statusRecords.get(key);
        if (!rec) {
          const cps = makeCps(e.x, e.y, e.z + offZ, e.yaw);
          cps[0].entityId = e.id;
          cps[0].offZ = offZ;
          rec = this.createRecord(key, fx.vpcf, cps, 0, ctx.transform);
          if (!rec) continue;
          this.statusRecords.set(key, rec);
        }
        rec.seen = true;
        for (const cp of rec.cps) {
          if (cp.entityId === e.id || cp === rec.cps[0]) {
            cp.x = e.x;
            cp.y = e.y;
            cp.z = e.z + (cp.offZ ?? offZ);
            cp.yawDeg = e.yaw;
          }
        }
        rec.vpcf.step(dt, ctx.transform);
      }
    }

    this.retireUnseen(this.statusRecords, dt, ctx.transform);
  }

  /** Real VPK world map pings (`ping_world.vpcf` / `ping_danger_x.vpcf`). */
  updatePings(pings: Array<PingEvent & { age: number }>, ctx: SpellFxContext) {
    if (!this.assets.manifest) return;
    const dt = this.frameDt;
    for (const rec of this.pingRecords.values()) rec.seen = false;

    for (const pg of pings) {
      const key = `pg:${pg.t}:${pg.x}:${pg.y}:${pg.pingType}`;
      let rec = this.pingRecords.get(key);
      if (!rec) {
        const isDanger = pg.pingType === 1;
        const vpcf = isDanger
          ? 'particles/ui_mouseactions/ping_danger_x.vpcf'
          : 'particles/ui_mouseactions/ping_world.vpcf';
        const cps = makeCps(pg.x, pg.y, pg.z);
        cps[1].x = pg.x;
        cps[1].y = pg.y;
        cps[1].z = pg.z;
        // CP 2 = [scale, duration, 0]; CP 3 = [0, 0, 0]; CP 7 = RGB color (0..1); CP 10 = ping world pos
        cps[2].x = 1.0;
        cps[2].y = 3.2;
        cps[2].z = 0;
        cps[3].x = 0;
        cps[3].y = 0;
        cps[3].z = 0;
        cps[7].x = isDanger ? 1.0 : 0.95;
        cps[7].y = isDanger ? 0.25 : 0.85;
        cps[7].z = isDanger ? 0.22 : 0.4;
        cps[10].x = pg.x;
        cps[10].y = pg.y;
        cps[10].z = pg.z;
        rec = this.createRecord(key, vpcf, cps, pg.age, ctx.transform);
        if (!rec) continue;
        this.pingRecords.set(key, rec);
      }
      rec.seen = true;
      if (pg.age >= 2.8) rec.vpcf.triggerEndCap();
      rec.vpcf.step(dt, ctx.transform);
    }

    this.retireUnseen(this.pingRecords, dt, ctx.transform);
  }

  clear() {
    for (const map of [this.records, this.projRecords, this.statusRecords, this.pingRecords]) {
      for (const [key, rec] of map) this.removeRecord(map, key, rec);
    }
  }

  dispose() {
    this.clear();
    this.assets.dispose();
  }

  private createRecord(
    key: string,
    vpcfPath: string,
    cps: ControlPoint[],
    elapsed: number,
    transform: MapTransformConfig,
  ): FxRecord | undefined {
    const def = this.assets.getSystemDef(vpcfPath);
    if (!def) return undefined;
    const vpcf = new VpcfInstance(vpcfPath.toLowerCase(), def, cps, hashString(key), this.assets);
    const root = new THREE.Group();
    root.add(vpcf.group);
    if (elapsed > 0.04) vpcf.fastForward(elapsed, transform);
    this.group.add(root);
    return { root, vpcf, cps, seen: true };
  }

  private retireUnseen(map: Map<string, FxRecord>, dt: number, transform: MapTransformConfig) {
    for (const [key, rec] of map) {
      if (rec.seen) continue;
      rec.vpcf.triggerEndCap();
      rec.vpcf.step(dt, transform);
      if (rec.vpcf.isFinished()) this.removeRecord(map, key, rec);
    }
  }

  private syncProjectileCps(cps: ControlPoint[], pr: InterpolatedProjectile) {
    // Dota projectile particle convention: CP0 launch, CP1 target (tracking) / velocity (linear),
    // CP2 = (speed, 0, 0), CP3+ driven by Set(Child)ControlPoints from the projectile particle.
    cps[0].x = pr.sx;
    cps[0].y = pr.sy;
    cps[0].z = pr.sz;
    if (pr.type === 'linear') {
      cps[1].x = pr.vx ?? 0;
      cps[1].y = pr.vy ?? 0;
      cps[1].z = 0;
    } else {
      cps[1].x = pr.tx;
      cps[1].y = pr.ty;
      cps[1].z = pr.tz;
    }
    cps[2].x = pr.speed ?? 900;
    cps[2].y = 0;
    cps[2].z = 0;
  }

  private buildControlPoints(p: ParticleEvent, ctx: SpellFxContext): ControlPoint[] {
    const owner = p.own ? ctx.entityMap.get(p.own) : undefined;
    const ox = p.ox ?? owner?.x ?? 0;
    const oy = p.oy ?? owner?.y ?? 0;
    const oz = p.oz ?? owner?.z ?? 0;

    // Seed all CPs to origin by default so unset beam/attract endpoints never collapse to world (0,0,0)
    const cps = makeCps(ox, oy, oz, owner?.yaw);

    const hasExplicitCp0 = Boolean(p.cp?.some((c) => c[0] === 0));
    if (FOLLOW_ATTACH.has(p.at) && p.own && !hasExplicitCp0) {
      cps[0].entityId = p.own;
      cps[0].offZ = p.oz != null && owner ? Math.max(0, Math.min(115, p.oz - owner.z)) : p.at === 3 || p.at === 7 ? 65 : 44;
    }

    this.syncControlPoints(cps, p, ctx);
    return cps;
  }

  private syncControlPoints(cps: ControlPoint[], p: ParticleEvent, ctx: SpellFxContext): void {
    const owner = p.own ? ctx.entityMap.get(p.own) : undefined;

    for (const c of p.cp ?? []) {
      const idx = c[0];
      if (idx >= 0 && idx < cps.length) {
        cps[idx].x = c[1];
        cps[idx].y = c[2];
        cps[idx].z = c[3];
        cps[idx].entityId = undefined;
      }
    }

    for (const ce of p.ce ?? []) {
      const idx = ce[0];
      const entId = ce[1];
      if (idx < 0 || idx >= cps.length) continue;
      const ent = ctx.entityMap.get(entId);
      const offZ =
        idx === 0
          ? p.oz != null && ent
            ? Math.max(0, Math.min(115, p.oz - ent.z))
            : p.at === 3 || p.at === 7
              ? 65
              : 44
          : 52;
      cps[idx].entityId = entId;
      cps[idx].offZ = offZ;
      if (ent) {
        cps[idx].x = ent.x;
        cps[idx].y = ent.y;
        cps[idx].z = ent.z + offZ;
        cps[idx].yawDeg = ent.yaw;
      }
    }

    // Track any CPs bound to live entities
    for (let i = 0; i < cps.length; i++) {
      const cp = cps[i];
      if (cp.entityId !== undefined) {
        const ent = ctx.entityMap.get(cp.entityId);
        if (ent) {
          cp.x = ent.x;
          cp.y = ent.y;
          cp.z = ent.z + (cp.offZ ?? 0);
          cp.yawDeg = ent.yaw;
        }
      }
    }

    if (cps[0].yawDeg === undefined && owner) {
      cps[0].yawDeg = owner.yaw;
    }
  }

  private removeRecord(map: Map<string, FxRecord>, key: string, rec: FxRecord) {
    this.group.remove(rec.root);
    rec.vpcf.dispose();
    map.delete(key);
  }
}

import type {
  EntityFrame,
  InterpolatedProjectile,
  InterpolatedState,
  ParticleEvent,
  PingEvent,
  ProjectileEvent,
  ReplayChunk,
  ReplayFrame,
  ReplayManifest,
  SpatialEvent,
  TreeEvent,
} from './types';

const TELEPORT_SNAP_DIST = 650; // Dota units in one frame step -> Blink / TP snap instead of sliding
const EVENT_VFX_TTL = 1.6;
const PING_VFX_TTL = 3.2;

function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

function lerpAngleDeg(a: number, b: number, f: number): number {
  const sa = Number.isFinite(a) ? a : 0;
  const sb = Number.isFinite(b) ? b : sa;
  let diff = ((sb - sa + 540) % 360) - 180;
  if (diff < -180) diff += 360;
  return (sa + diff * f + 360) % 360;
}

function findBracketingFrames(
  frames: ReplayFrame[],
  t: number,
): { a: ReplayFrame; b: ReplayFrame; alpha: number } | null {
  if (!frames.length) return null;
  if (t <= frames[0].t) return { a: frames[0], b: frames[0], alpha: 0 };
  const last = frames[frames.length - 1];
  if (t >= last.t) return { a: last, b: last, alpha: 0 };

  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = frames[lo];
  const b = frames[hi];
  const span = b.t - a.t;
  const alpha = span > 1e-4 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 0;
  return { a, b, alpha };
}

/**
 * Computes smoothly interpolated 3D world state at exact timestamp `t` (60 FPS)
 * from 5 Hz (or any Hz) streamed replay chunks, including blink snapping,
 * active linear/tracking projectile kinematics, combat event ripples, pings, and tree cuts.
 */
export function interpolateReplayState(
  t: number,
  manifest: ReplayManifest,
  current: ReplayChunk | null,
  prev: ReplayChunk | null,
  next: ReplayChunk | null,
  allLoadedChunks: ReplayChunk[],
): InterpolatedState | null {
  if (!current || !current.frames.length) return null;

  // Combine frames across boundary when `t` sits between two chunks
  let bracket = findBracketingFrames(current.frames, t);
  if (!bracket) return null;

  if (t > current.frames[current.frames.length - 1].t && next && next.frames.length > 0) {
    const a = current.frames[current.frames.length - 1];
    const b = next.frames[0];
    const span = b.t - a.t;
    bracket = { a, b, alpha: span > 1e-4 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 0 };
  } else if (t < current.frames[0].t && prev && prev.frames.length > 0) {
    const a = prev.frames[prev.frames.length - 1];
    const b = current.frames[0];
    const span = b.t - a.t;
    bracket = { a, b, alpha: span > 1e-4 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 0 };
  }

  const { a, b, alpha } = bracket;
  const mapB = new Map<number, EntityFrame>();
  for (const eb of b.entities) mapB.set(eb.id, eb);

  const entities: EntityFrame[] = [];
  const entityMap = new Map<number, EntityFrame>();

  for (const ea of a.entities) {
    const eb = mapB.get(ea.id);
    if (!eb || alpha <= 0.001) {
      entities.push(ea);
      entityMap.set(ea.id, ea);
      continue;
    }
    const dist = Math.hypot(eb.x - ea.x, eb.y - ea.y);
    const snap = dist > TELEPORT_SNAP_DIST || ea.al !== eb.al;
    const x = snap ? (alpha > 0.5 ? eb.x : ea.x) : lerp(ea.x, eb.x, alpha);
    const y = snap ? (alpha > 0.5 ? eb.y : ea.y) : lerp(ea.y, eb.y, alpha);
    const z = snap ? (alpha > 0.5 ? eb.z : ea.z) : lerp(ea.z, eb.z, alpha);
    const yaw = snap ? (alpha > 0.5 ? eb.yaw : ea.yaw) : lerpAngleDeg(ea.yaw, eb.yaw, alpha);

    const interp: EntityFrame = {
      ...(alpha > 0.5 ? eb : ea),
      x,
      y,
      z,
      yaw,
      hp: Math.round(lerp(ea.hp, eb.hp, alpha)),
      mp: ea.mp != null && eb.mp != null ? Math.round(lerp(ea.mp, eb.mp, alpha)) : ea.mp,
    };
    entities.push(interp);
    entityMap.set(interp.id, interp);
  }

  // Include entities newly spawned in frame `b` once past midpoint
  if (alpha > 0.5) {
    for (const eb of b.entities) {
      if (!entityMap.has(eb.id)) {
        entities.push(eb);
        entityMap.set(eb.id, eb);
      }
    }
  }

  // Gather active projectiles, events, and pings from prev/current/next chunks
  const windowChunks = [prev, current, next].filter((c): c is ReplayChunk => c != null);
  const projectiles: InterpolatedProjectile[] = [];
  const seenProj = new Set<string>();

  for (const c of windowChunks) {
    for (const p of c.projectiles ?? []) {
      if (t < p.tStart || t > p.tEnd) continue;
      const key = `${p.type}:${p.handle}:${p.tStart}`;
      if (seenProj.has(key)) continue;
      seenProj.add(key);
      const proj = evaluateProjectile(p, t, entityMap, manifest.stringTable);
      if (proj) projectiles.push(proj);
    }
  }

  const activeEvents: Array<SpatialEvent & { age: number }> = [];
  for (const c of windowChunks) {
    for (const ev of c.events ?? []) {
      const age = t - ev.t;
      if (age >= 0 && age <= EVENT_VFX_TTL) {
        activeEvents.push({ ...ev, age });
      }
    }
  }

  // Spell / item particle effects alive at `t`
  const activeParticles: ParticleEvent[] = [];
  const seenParticles = new Set<string>();
  for (const c of windowChunks) {
    for (const pe of c.particles ?? []) {
      if (t < pe.t0 || t > pe.t1) continue;
      const key = `${pe.idx}:${pe.t0}`;
      if (seenParticles.has(key)) continue;
      seenParticles.add(key);
      activeParticles.push(pe);
    }
  }

  const activePings: Array<PingEvent & { age: number }> = [];
  for (const c of windowChunks) {
    for (const pg of c.pings ?? []) {
      const age = t - pg.t;
      if (age >= 0 && age <= PING_VFX_TTL) {
        activePings.push({ ...pg, age });
      }
    }
  }

  // Cumulative cut trees active at timestamp `t` (trees regrow in Dota 2 after 300s)
  const cutTrees: TreeEvent[] = [];
  for (const c of allLoadedChunks) {
    for (const tr of c.trees ?? []) {
      if (tr.action === 'cut' && tr.t <= t && t - tr.t < 300) {
        cutTrees.push(tr);
      }
    }
  }

  return {
    t,
    day: alpha > 0.5 ? b.day : a.day,
    tod: lerp(a.tod, b.tod, alpha),
    rScore: alpha > 0.5 ? b.rScore : a.rScore,
    dScore: alpha > 0.5 ? b.dScore : a.dScore,
    entities,
    entityMap,
    projectiles,
    activeParticles,
    activeEvents,
    activePings,
    cutTrees,
  };
}

function evaluateProjectile(
  p: ProjectileEvent,
  t: number,
  entityMap: Map<number, EntityFrame>,
  strings: string[],
): InterpolatedProjectile | null {
  const dur = Math.max(0.05, p.tEnd - p.tStart);
  const dt = t - p.tStart;
  const progress = Math.max(0, Math.min(1, dt / dur));
  const name = p.nameIdx != null && p.nameIdx >= 0 ? strings[p.nameIdx] ?? '' : '';
  const vpcf = p.vpcf != null && p.vpcf > 0 ? strings[p.vpcf] : undefined;
  const srcEnt = p.srcId ? entityMap.get(p.srcId) : undefined;
  const srcName = srcEnt && srcEnt.n >= 0 ? strings[srcEnt.n] ?? '' : '';

  if (p.type === 'linear') {
    const vx = p.vx ?? 0;
    const vy = p.vy ?? 0;
    const x = p.sx + vx * dt;
    const y = p.sy + vy * dt;
    const z = p.sz + 40;
    const yaw = (((Math.atan2(vy, vx) * 180) / Math.PI) % 360 + 360) % 360;
    const dist = p.distance || Math.hypot(vx, vy) * dur;
    const spd = Math.hypot(vx, vy) || 1;
    return {
      key: `lin:${p.handle}:${p.tStart}`,
      type: 'linear',
      x,
      y,
      z,
      yaw,
      radius: p.radius || 95,
      isAttack: false,
      team: p.team ?? 0,
      progress,
      name,
      srcName,
      vpcf,
      srcId: p.srcId,
      sx: p.sx,
      sy: p.sy,
      sz: p.sz,
      tx: p.sx + (vx / spd) * dist,
      ty: p.sy + (vy / spd) * dist,
      tz: p.sz,
      vx,
      vy,
      speed: spd,
      tStart: p.tStart,
    };
  }

  // Tracking projectile homes straight in on the live target entity (towers fire from their top crystal/brazier)
  const tgt = p.tgtId ? entityMap.get(p.tgtId) : undefined;
  const tx = tgt ? tgt.x : (p.tx ?? p.sx);
  const ty = tgt ? tgt.y : (p.ty ?? p.sy);
  const tz = tgt ? tgt.z : (p.tz ?? p.sz);
  const launchOffZ = vpcf?.includes('ranged_tower_')
    ? 315
    : vpcf?.includes('fountain_attack')
      ? 340
      : srcName.includes('tower')
        ? 315
        : 90;
  const x = lerp(p.sx, tx, progress);
  const y = lerp(p.sy, ty, progress);
  const z = lerp(p.sz + launchOffZ, tz + 60, progress);
  const yaw = (((Math.atan2(ty - p.sy, tx - p.sx) * 180) / Math.PI) % 360 + 360) % 360;

  return {
    key: `trk:${p.handle}:${p.tStart}`,
    type: 'tracking',
    x,
    y,
    z,
    yaw,
    radius: p.isAttack ? 35 : 70,
    isAttack: Boolean(p.isAttack),
    team: p.team ?? 0,
    progress,
    name,
    srcName,
    vpcf,
    srcId: p.srcId,
    tgtId: p.tgtId,
    sx: p.sx,
    sy: p.sy,
    sz: p.sz + launchOffZ,
    tx,
    ty,
    tz: tz + 60,
    speed: p.speed,
    tStart: p.tStart,
  };
}

import * as THREE from 'three';
import type { MapTransformConfig } from './types';

export const DOTA_WORLD_HALF = 8200;

export const DEFAULT_TRANSFORM: MapTransformConfig = {
  scale: 0.01,
  heightScale: 0.01,
  modelScale: 1.0,
  offsetX: 0,
  offsetY: 0,
  offsetZ: 0,
  rotYDeg: 0,
  flipZ: true,
  useReplayZ: true,
};

/**
 * Fallback Dota 2 terrain elevation heightfield (in Dota world units: 0..384)
 * used by the procedural terrain mesh and whenever a trace lacks true Z samples.
 */
export function sampleProceduralDotaZ(x: number, y: number): number {
  const smoothstep = (e0: number, e1: number, v: number) => {
    const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  // Start at standard jungle/lane elevation 256
  let z = 256;

  // River diagonal along x + y = 0 -> drops smoothly to 0
  const riverDist = Math.abs(x + y) / Math.SQRT2;
  const riverCut = 1 - smoothstep(420, 1280, riverDist);
  z = z * (1 - riverCut);

  // Roshan pit depression (bottom-right river side)
  const roshDist = Math.hypot(x - 2400, y + 1500);
  if (roshDist < 950) {
    const pit = 1 - smoothstep(420, 950, roshDist);
    z = Math.min(z, 256 * (1 - pit) + 56 * pit);
  }

  // Radiant base highground (bottom-left)
  const radBase = Math.max(
    smoothstep(-3800, -4700, x) * smoothstep(-3500, -4400, y),
    1 - smoothstep(2000, 3200, Math.hypot(x + 6100, y + 5700)),
  );
  z = Math.max(z, 256 + radBase * 128);

  // Dire base highground (top-right)
  const direBase = Math.max(
    smoothstep(3600, 4500, x) * smoothstep(3400, 4300, y),
    1 - smoothstep(2000, 3200, Math.hypot(x - 5800, y - 5400)),
  );
  z = Math.max(z, 256 + direBase * 128);

  // Iconic ward/jungle cliffs
  const cliffs: Array<[number, number, number]> = [
    [-2500, 1400, 480],
    [2500, -1400, 480],
    [-4600, 2600, 460],
    [4600, -2600, 460],
    [-1200, -3400, 440],
    [1200, 3400, 440],
  ];
  for (const [cx, cy, rad] of cliffs) {
    const d = Math.hypot(x - cx, y - cy);
    if (d < rad * 1.4) {
      const lift = 1 - smoothstep(rad * 0.65, rad * 1.35, d);
      z = Math.max(z, 256 + lift * 128);
    }
  }

  // Smooth ramps leading into Radiant & Dire mid/top/bot bases
  const ramps: Array<[number, number, number]> = [
    [-4400, -3900, 520],
    [4100, 3650, 520],
    [-6400, -3550, 480],
    [-3800, -6100, 480],
    [3500, 5800, 480],
    [6250, 2900, 480],
  ];
  for (const [rx, ry, rr] of ramps) {
    const d = Math.hypot(x - rx, y - ry);
    if (d < rr) {
      const f = 1 - d / rr;
      z = z * (1 - f * 0.45) + 310 * (f * 0.45);
    }
  }

  return z;
}

/**
 * Converts Dota 2 Source 2 world coordinates `(x, y, z)` to Three.js world space.
 * Source 2: +X East, +Y North, +Z Up
 * Three.js: +X East, +Y Up, -Z North (when `flipZ = true`)
 */
export function dotaToScene(
  dx: number,
  dy: number,
  dz: number,
  transform: MapTransformConfig,
  out = new THREE.Vector3(),
): THREE.Vector3 {
  const zVal = transform.useReplayZ ? dz : sampleProceduralDotaZ(dx, dy);
  const sx = dx * transform.scale;
  const sy = zVal * transform.heightScale;
  const sz = (transform.flipZ ? -dy : dy) * transform.scale;

  if (transform.rotYDeg) {
    const rad = (transform.rotYDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    out.set(
      sx * cos + sz * sin + transform.offsetX,
      sy + transform.offsetY,
      -sx * sin + sz * cos + transform.offsetZ,
    );
  } else {
    out.set(sx + transform.offsetX, sy + transform.offsetY, sz + transform.offsetZ);
  }
  return out;
}

/**
 * Inverse transform: Three.js ground point `(sx, sz)` back into Dota 2 `(x, y)` coordinates.
 */
export function sceneToDota(
  sx: number,
  sz: number,
  transform: MapTransformConfig,
): { x: number; y: number } {
  let rx = sx - transform.offsetX;
  let rz = sz - transform.offsetZ;
  if (transform.rotYDeg) {
    const rad = (-transform.rotYDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const nx = rx * cos + rz * sin;
    const nz = -rx * sin + rz * cos;
    rx = nx;
    rz = nz;
  }
  const s = transform.scale || 0.01;
  return {
    x: rx / s,
    y: (transform.flipZ ? -rz : rz) / s,
  };
}

/**
 * Converts Source 2 yaw in degrees (0 = +X East, 90 = +Y North) to Three.js Y-rotation in radians
 * (where a Three.js mesh facing +Z rotates counter-clockwise around +Y).
 */
export function dotaYawToSceneRotY(yawDeg: number, transform: MapTransformConfig, extraOffsetDeg = 0): number {
  const safeYaw = Number.isFinite(yawDeg) ? yawDeg : 0;
  const yawRad = ((safeYaw + extraOffsetDeg) * Math.PI) / 180;
  // In Three.js with flipZ=true: +X is East (yaw=0), -Z is North (yaw=90).
  // A model facing +Z needs rotY = yawRad + PI/2 to face +X when yaw=0 and -Z when yaw=90.
  const base = transform.flipZ ? yawRad + Math.PI / 2 : -yawRad + Math.PI / 2;
  return base + (transform.rotYDeg * Math.PI) / 180;
}

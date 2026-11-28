import * as THREE from 'three';
import { DOTA_WORLD_HALF } from './CoordinateSystem';
import type { EntityFrame, MapTransformConfig, VisionMode } from './types';

const TEX_SIZE = 256;

/**
 * Dynamic Fog-of-War overlay & unit visibility evaluator.
 * Projects a softly feathered vision mask over the 3D map when viewing Radiant or Dire perspective,
 * combining real Day/Night unit vision radii with the replay's native `m_iTaggedAsVisibleByTeam` bitmask.
 */
export class FogOfWarSystem {
  public readonly mesh: THREE.Mesh;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private texture: THREE.CanvasTexture;
  private mode: VisionMode = 'all';

  constructor(transform: MapTransformConfig) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = TEX_SIZE;
    this.canvas.height = TEX_SIZE;
    this.ctx = this.canvas.getContext('2d')!;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;

    const geom = new THREE.PlaneGeometry(DOTA_WORLD_HALF * 2, DOTA_WORLD_HALF * 2);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this.texture,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });
    this.mesh = new THREE.Mesh(geom, mat);
    this.mesh.position.y = 420; // Floats cleanly above terrain highground
    this.mesh.renderOrder = 20;
    this.mesh.visible = false;
    this.applyTransform(transform);
  }

  applyTransform(t: MapTransformConfig) {
    this.mesh.scale.set(t.scale, t.heightScale, t.scale);
    this.mesh.position.set(t.offsetX, t.offsetY + 420 * t.heightScale, t.offsetZ);
    this.mesh.rotation.y = (t.rotYDeg * Math.PI) / 180;
  }

  setMode(mode: VisionMode) {
    this.mode = mode;
    this.mesh.visible = mode !== 'all';
  }

  getMode(): VisionMode {
    return this.mode;
  }

  private visionRadiusFor(e: EntityFrame, day: boolean, strings: string[]): number {
    if (e.al === 0) return 0;
    switch (e.k) {
      case 'H':
      case 'I':
        return day ? 1800 : 800;
      case 'W': {
        const name = (strings[e.n] ?? '').toLowerCase();
        return name.includes('observer') ? 1600 : 200;
      }
      case 'B':
        return day ? 1900 : 850;
      case 'C':
      case 'S':
        return 850;
      case 'K':
        return 400;
      default:
        return 0;
    }
  }

  update(entities: EntityFrame[], day: boolean, strings: string[]) {
    if (this.mode === 'all') return;
    const teamWant = this.mode === 'radiant' ? 2 : 3;
    const ctx = this.ctx;

    // Fill entire map with dark fog
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
    ctx.fillStyle = 'rgba(4, 7, 12, 0.94)';
    ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);

    // Punch vision holes with radial falloff
    ctx.globalCompositeOperation = 'destination-out';
    const worldSpan = DOTA_WORLD_HALF * 2;

    for (const e of entities) {
      if (e.tm !== teamWant || e.al === 0) continue;
      const radius = this.visionRadiusFor(e, day, strings);
      if (radius <= 0) continue;

      const u = ((e.x + DOTA_WORLD_HALF) / worldSpan) * TEX_SIZE;
      const v = (1 - (e.y + DOTA_WORLD_HALF) / worldSpan) * TEX_SIZE;
      const rPx = (radius / worldSpan) * TEX_SIZE;

      const grad = ctx.createRadialGradient(u, v, rPx * 0.68, u, v, rPx);
      grad.addColorStop(0, 'rgba(0,0,0,1)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(u, v, rPx, 0, Math.PI * 2);
      ctx.fill();
    }

    this.texture.needsUpdate = true;
  }

  /**
   * Determines whether an entity should be visible under the current `VisionMode`.
   * Uses the replay's native `m_iTaggedAsVisibleByTeam` bitmask when available,
   * falling back to allied vision circle checks otherwise.
   */
  isEntityVisible(
    entity: EntityFrame,
    allEntities: EntityFrame[],
    day: boolean,
    strings: string[],
    hasVisionMask: boolean,
  ): boolean {
    if (this.mode === 'all') return true;
    const teamWant = this.mode === 'radiant' ? 2 : 3;
    if (entity.tm === teamWant) return true;
    if (entity.k === 'B') return true; // Structures remain visible in fog

    if (hasVisionMask && entity.vis != null && entity.vis > 0) {
      const bit = teamWant === 2 ? 1 << 2 : 1 << 3;
      return (entity.vis & bit) !== 0;
    }

    // Geometric vision check fallback
    for (const ally of allEntities) {
      if (ally.tm !== teamWant || ally.al === 0) continue;
      const rad = this.visionRadiusFor(ally, day, strings);
      if (rad > 0 && Math.hypot(ally.x - entity.x, ally.y - entity.y) <= rad) {
        return true;
      }
    }
    return false;
  }
}

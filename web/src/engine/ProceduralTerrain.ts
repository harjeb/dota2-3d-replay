import * as THREE from 'three';
import { DOTA_WORLD_HALF, dotaToScene, sampleProceduralDotaZ } from './CoordinateSystem';
import type { MapTransformConfig, TreeEvent } from './types';

interface TreePlacement {
  x: number;
  y: number;
  z: number;
  scale: number;
  isDire: boolean;
}

/**
 * High-craft procedural 3D Dota 2 terrain fallback used before the user supplies `assets/map/map.glb`.
 * Features authentic Source 2 elevation tiers (River 0, Low 128, Jungle/Lanes 256, Highground 384),
 * smooth ramps, Roshan pit, radiant/dire biome vertex colors, animated translucent river water,
 * lane paths, tactical grid overlay, and instanced 3D trees that dynamically fall when cut!
 */
export class ProceduralTerrain {
  public readonly group = new THREE.Group();
  private terrainMesh: THREE.Mesh;
  private waterMesh: THREE.Mesh;
  private gridHelper: THREE.GridHelper;
  private trunkInst: THREE.InstancedMesh;
  private crownInst: THREE.InstancedMesh;
  private treePlacements: TreePlacement[] = [];
  private treeCutState: boolean[] = [];
  private transform: MapTransformConfig;

  constructor(transform: MapTransformConfig) {
    this.transform = { ...transform };
    this.group.name = 'procedural_dota_terrain';

    this.terrainMesh = this.buildTerrainMesh();
    this.group.add(this.terrainMesh);

    this.waterMesh = this.buildRiverWater();
    this.group.add(this.waterMesh);

    this.gridHelper = this.buildTacticalGrid();
    this.group.add(this.gridHelper);

    const { trunks, crowns } = this.buildInstancedTrees();
    this.trunkInst = trunks;
    this.crownInst = crowns;
    this.group.add(this.trunkInst);
    this.group.add(this.crownInst);

    this.applyTransform(this.transform);
  }

  private buildTerrainMesh(): THREE.Mesh {
    const segs = 128;
    const worldSpan = DOTA_WORLD_HALF * 2;
    const geom = new THREE.PlaneGeometry(worldSpan, worldSpan, segs, segs);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const color = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const dx = pos.getX(i);
      // PlaneGeometry after rotateX(-PI/2): local -Z maps to Dota +Y (North)
      const dy = -pos.getZ(i);
      const dz = sampleProceduralDotaZ(dx, dy);
      pos.setY(i, dz);

      const riverDist = Math.abs(dx + dy) / Math.SQRT2;
      const isRadiantSide = dx + dy < 0;
      const isLane =
        Math.abs(dx - dy) < 520 || // mid lane
        (dx < -5400 && dy < 5400) ||
        (dy > 5300 && dx < 4800) || // top lane
        (dy < -5400 && dx > -4800) ||
        (dx > 5500 && dy > -5400); // bot lane

      if (riverDist < 620) {
        // River bed dark silt
        color.setRGB(0.08, 0.14, 0.19);
      } else if (dz > 345) {
        // Highground bases / cliffs
        if (isRadiantSide) color.setRGB(0.24, 0.28, 0.23);
        else color.setRGB(0.21, 0.18, 0.19);
      } else if (isLane) {
        // Lane stone/dirt paths
        if (isRadiantSide) color.setRGB(0.26, 0.27, 0.21);
        else color.setRGB(0.22, 0.19, 0.18);
      } else if (isRadiantSide) {
        // Radiant mossy forest floor
        const n = 0.025 * Math.sin(dx * 0.002) * Math.cos(dy * 0.002);
        color.setRGB(0.14 + n, 0.24 + n, 0.15 + n);
      } else {
        // Dire volcanic ash/pine floor
        const n = 0.02 * Math.sin(dx * 0.0025 + 1) * Math.cos(dy * 0.002);
        color.setRGB(0.16 + n, 0.14 + n, 0.15 + n);
      }

      // Subtle elevation contour highlight
      const elevBoost = (dz / 384) * 0.07;
      colors[i * 3] = Math.min(1, color.r + elevBoost);
      colors[i * 3 + 1] = Math.min(1, color.g + elevBoost);
      colors[i * 3 + 2] = Math.min(1, color.b + elevBoost);
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.04,
      flatShading: false,
    });

    const mesh = new THREE.Mesh(geom, mat);
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildRiverWater(): THREE.Mesh {
    const worldSpan = DOTA_WORLD_HALF * 2;
    const geom = new THREE.PlaneGeometry(worldSpan * 0.96, worldSpan * 0.96);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x1a4866,
      roughness: 0.22,
      metalness: 0.35,
      transparent: true,
      opacity: 0.78,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.y = 42; // Just above z=0 river bed
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildTacticalGrid(): THREE.GridHelper {
    const grid = new THREE.GridHelper(DOTA_WORLD_HALF * 2, 32, 0x3b4859, 0x1c2430);
    grid.position.y = 262;
    const mat = grid.material as THREE.Material;
    mat.transparent = true;
    mat.opacity = 0.22;
    grid.visible = false;
    return grid;
  }

  private buildInstancedTrees(): { trunks: THREE.InstancedMesh; crowns: THREE.InstancedMesh } {
    // Deterministic pseudo-random jungle tree placement avoiding lanes, river, bases & Roshan pit
    let seed = 133742;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const placements: TreePlacement[] = [];
    for (let i = 0; i < 650; i++) {
      const dx = (rand() * 2 - 1) * 7400;
      const dy = (rand() * 2 - 1) * 7400;
      const riverDist = Math.abs(dx + dy) / Math.SQRT2;
      if (riverDist < 950) continue; // Keep river clear
      if (Math.abs(dx - dy) < 760) continue; // Keep mid lane clear
      if (dx < -4100 && dy < -3800) continue; // Keep Radiant base clear
      if (dx > 3900 && dy > 3600) continue; // Keep Dire base clear
      if (dx < -5500 || dx > 5500 || dy < -5500 || dy > 5500) {
        if (Math.abs(dx) < 6700 && Math.abs(dy) < 6700) continue; // Keep side lanes clear
      }
      if (Math.hypot(dx - 2400, dy + 1500) < 1100) continue; // Keep Roshan pit clear
      const dz = sampleProceduralDotaZ(dx, dy);
      placements.push({
        x: dx,
        y: dy,
        z: dz,
        scale: 0.78 + rand() * 0.48,
        isDire: dx + dy > 0,
      });
    }
    this.treePlacements = placements;
    this.treeCutState = new Array(placements.length).fill(false);

    const trunkGeo = new THREE.CylinderGeometry(18, 28, 120, 6);
    trunkGeo.translate(0, 60, 0);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x3b2c20, roughness: 0.95 });

    const crownGeo = new THREE.ConeGeometry(92, 240, 7);
    crownGeo.translate(0, 210, 0);
    const crownMat = new THREE.MeshStandardMaterial({ roughness: 0.85, flatShading: true });

    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, placements.length);
    const crowns = new THREE.InstancedMesh(crownGeo, crownMat, placements.length);
    trunks.castShadow = true;
    crowns.castShadow = true;
    crowns.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    placements.forEach((t, idx) => {
      dummy.position.set(t.x, t.z, -t.y);
      dummy.rotation.set(0, idx * 1.1, 0);
      dummy.scale.setScalar(t.scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(idx, dummy.matrix);
      crowns.setMatrixAt(idx, dummy.matrix);
      if (t.isDire) {
        col.setHSL(0.08 + (idx % 5) * 0.01, 0.2, 0.16 + (idx % 4) * 0.02);
      } else {
        col.setHSL(0.32 + (idx % 5) * 0.015, 0.36, 0.18 + (idx % 4) * 0.025);
      }
      crowns.setColorAt(idx, col);
    });
    trunks.instanceMatrix.needsUpdate = true;
    crowns.instanceMatrix.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;

    return { trunks, crowns };
  }

  applyTransform(t: MapTransformConfig) {
    this.transform = { ...t };
    this.group.scale.set(t.scale, t.heightScale, t.scale);
    this.group.position.set(t.offsetX, t.offsetY, t.offsetZ);
    this.group.rotation.y = (t.rotYDeg * Math.PI) / 180;
  }

  setGridVisible(visible: boolean) {
    this.gridHelper.visible = visible;
  }

  setTreesVisible(visible: boolean) {
    this.trunkInst.visible = visible;
    this.crownInst.visible = visible;
  }

  /** Visually removes/stumps trees near recorded `DOTA_COMBATLOG_TREE_CUT` events. */
  syncCutTrees(cutTrees: TreeEvent[]) {
    let dirty = false;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < this.treePlacements.length; i++) {
      const tp = this.treePlacements[i];
      const isCut = cutTrees.some((ct) => Math.hypot(ct.x - tp.x, ct.y - tp.y) < 340);
      if (isCut !== this.treeCutState[i]) {
        this.treeCutState[i] = isCut;
        dirty = true;
        dummy.position.set(tp.x, tp.z, -tp.y);
        dummy.rotation.set(0, i * 1.1, 0);
        if (isCut) {
          dummy.scale.set(tp.scale, tp.scale * 0.15, tp.scale);
          dummy.updateMatrix();
          this.trunkInst.setMatrixAt(i, dummy.matrix);
          dummy.scale.set(0.001, 0.001, 0.001);
          dummy.updateMatrix();
          this.crownInst.setMatrixAt(i, dummy.matrix);
        } else {
          dummy.scale.setScalar(tp.scale);
          dummy.updateMatrix();
          this.trunkInst.setMatrixAt(i, dummy.matrix);
          this.crownInst.setMatrixAt(i, dummy.matrix);
        }
      }
    }
    if (dirty) {
      this.trunkInst.instanceMatrix.needsUpdate = true;
      this.crownInst.instanceMatrix.needsUpdate = true;
    }
  }

  /** Updates river shimmer smoothly on each animation tick. */
  animate(elapsedSec: number) {
    this.waterMesh.position.y = 42 + Math.sin(elapsedSec * 1.4) * 3.5;
  }

  static projectToGround(dx: number, dy: number, transform: MapTransformConfig): THREE.Vector3 {
    return dotaToScene(dx, dy, sampleProceduralDotaZ(dx, dy), transform);
  }
}

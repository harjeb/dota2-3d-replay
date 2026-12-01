import * as THREE from 'three';
import { DOTA_WORLD_HALF, dotaToScene, sceneToDota } from './CoordinateSystem';
import type { CameraPreset, MapTransformConfig } from './types';

/**
 * Dota 2 RTS 3D Camera Controller:
 *  - Right-drag / Middle-drag / WASD / Arrow keys: Pan across the battlefield
 *  - Mouse Wheel: Smooth damped zoom (close combat to full tactical map)
 *  - Alt+Left-drag or Q/E: Orbit yaw & adjust pitch angle
 *  - Presets: Classic Dota 60°, Cinematic 38°, Tactical Top-Down 86°
 *  - Follow target lock & Minimap click-to-jump + live frustum ground footprint
 */
export class CameraController {
  public readonly camera: THREE.PerspectiveCamera;
  private dom: HTMLElement;
  private transform: MapTransformConfig;

  private target = new THREE.Vector3(0, 2.5, 0);
  private desiredTarget = new THREE.Vector3(0, 2.5, 0);

  private distance = 58;
  private desiredDistance = 58;
  private pitchDeg = 60; // Classic Dota 2 camera angle (~60 deg down)
  private desiredPitchDeg = 60;
  private yawDeg = 0; // 0 = looking North (-Z)
  private desiredYawDeg = 0;

  private keys = new Set<string>();
  private dragMode: 'none' | 'pan' | 'orbit' = 'none';
  private lastPointer = { x: 0, y: 0 };
  private didDrag = false;

  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -2.5);
  private raycaster = new THREE.Raycaster();

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, transform: MapTransformConfig) {
    this.camera = camera;
    this.dom = dom;
    this.transform = { ...transform };
    this.bindEvents();
    this.applyCameraImmediate();
  }

  setTransform(transform: MapTransformConfig) {
    this.transform = { ...transform };
  }

  wasDraggedRecently(): boolean {
    return this.didDrag;
  }

  /** Jump camera target smoothly (or immediately) to a Dota 2 world position `(dx, dy, dz)`. */
  focusDotaPos(dx: number, dy: number, dz = 256, immediate = false) {
    const p = dotaToScene(dx, dy, dz, this.transform);
    this.desiredTarget.copy(p);
    if (immediate) {
      this.target.copy(p);
      this.applyCameraImmediate();
    }
  }

  /** Apply one of the built-in camera presets. */
  setPreset(preset: CameraPreset) {
    if (preset === 'dota') {
      this.desiredPitchDeg = 60;
      this.desiredYawDeg = 0;
      this.desiredDistance = 54;
    } else if (preset === 'cinematic') {
      this.desiredPitchDeg = 34;
      this.desiredYawDeg = -22;
      this.desiredDistance = 30;
    } else {
      this.desiredPitchDeg = 86;
      this.desiredYawDeg = 0;
      this.desiredDistance = 148;
      this.desiredTarget.set(0, 2.5, 0);
    }
  }

  private bindEvents() {
    this.dom.addEventListener('contextmenu', this.onContextMenu);
    this.dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.dom.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  dispose() {
    this.dom.removeEventListener('contextmenu', this.onContextMenu);
    this.dom.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.dom.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
  }

  private onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  private onPointerDown = (e: PointerEvent) => {
    this.didDrag = false;
    this.lastPointer = { x: e.clientX, y: e.clientY };
    if (e.button === 1 || e.button === 2 || (e.button === 0 && !e.altKey)) {
      this.dragMode = e.altKey ? 'orbit' : 'pan';
    } else if (e.button === 0 && e.altKey) {
      this.dragMode = 'orbit';
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.dragMode === 'none') return;
    const dx = e.clientX - this.lastPointer.x;
    const dy = e.clientY - this.lastPointer.y;
    if (Math.hypot(dx, dy) > 3) this.didDrag = true;
    this.lastPointer = { x: e.clientX, y: e.clientY };

    if (this.dragMode === 'pan') {
      const panSpeed = this.distance * 0.0018;
      const yawRad = (this.yawDeg * Math.PI) / 180;
      const rightX = Math.cos(yawRad);
      const rightZ = -Math.sin(yawRad);
      const fwdX = -Math.sin(yawRad);
      const fwdZ = -Math.cos(yawRad);

      this.desiredTarget.x -= (dx * rightX - dy * fwdX) * panSpeed;
      this.desiredTarget.z -= (dx * rightZ - dy * fwdZ) * panSpeed;
      this.clampTarget();
    } else if (this.dragMode === 'orbit') {
      this.desiredYawDeg = (this.desiredYawDeg - dx * 0.35) % 360;
      this.desiredPitchDeg = Math.max(18, Math.min(88, this.desiredPitchDeg + dy * 0.3));
    }
  };

  private onPointerUp = () => {
    this.dragMode = 'none';
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.12 : 0.89;
    this.desiredDistance = Math.max(12, Math.min(220, this.desiredDistance * factor));
  };

  private onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    this.keys.add(e.code);
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
  };

  private clampTarget() {
    const maxSpan = DOTA_WORLD_HALF * (this.transform.scale || 0.01) * 1.05;
    this.desiredTarget.x = Math.max(-maxSpan + this.transform.offsetX, Math.min(maxSpan + this.transform.offsetX, this.desiredTarget.x));
    this.desiredTarget.z = Math.max(-maxSpan + this.transform.offsetZ, Math.min(maxSpan + this.transform.offsetZ, this.desiredTarget.z));
  }

  /** Advance smooth camera damping + keyboard pan/orbit every frame. Returns true if user manually panned. */
  update(dt: number): boolean {
    let manualPan = this.dragMode === 'pan' && this.didDrag;
    const keyPanSpeed = this.distance * 0.95 * dt;
    const yawRad = (this.yawDeg * Math.PI) / 180;
    const rightX = Math.cos(yawRad);
    const rightZ = -Math.sin(yawRad);
    const fwdX = -Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);

    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) {
      this.desiredTarget.x += fwdX * keyPanSpeed;
      this.desiredTarget.z += fwdZ * keyPanSpeed;
      manualPan = true;
    }
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) {
      this.desiredTarget.x -= fwdX * keyPanSpeed;
      this.desiredTarget.z -= fwdZ * keyPanSpeed;
      manualPan = true;
    }
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) {
      this.desiredTarget.x -= rightX * keyPanSpeed;
      this.desiredTarget.z -= rightZ * keyPanSpeed;
      manualPan = true;
    }
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) {
      this.desiredTarget.x += rightX * keyPanSpeed;
      this.desiredTarget.z += rightZ * keyPanSpeed;
      manualPan = true;
    }
    if (this.keys.has('KeyQ')) {
      this.desiredYawDeg += 75 * dt;
    }
    if (this.keys.has('KeyE')) {
      this.desiredYawDeg -= 75 * dt;
    }

    this.clampTarget();

    const k = 1 - Math.exp(-12 * dt);
    this.target.lerp(this.desiredTarget, k);
    this.distance += (this.desiredDistance - this.distance) * k;
    this.pitchDeg += (this.desiredPitchDeg - this.pitchDeg) * k;
    this.yawDeg += (this.desiredYawDeg - this.yawDeg) * k;

    this.applyCameraImmediate();
    return manualPan;
  }

  private applyCameraImmediate() {
    const pitchRad = (this.pitchDeg * Math.PI) / 180;
    const yawRad = (this.yawDeg * Math.PI) / 180;
    const horiz = Math.cos(pitchRad) * this.distance;
    const height = Math.sin(pitchRad) * this.distance;

    this.camera.position.set(
      this.target.x + Math.sin(yawRad) * horiz,
      this.target.y + height,
      this.target.z + Math.cos(yawRad) * horiz,
    );
    this.camera.lookAt(this.target);
    this.camera.updateMatrixWorld();
  }

  /**
   * Ground-anchored audio listener pose for RTS 3D sound.
   * Keeps the listener slightly above the viewport focus point rather than high in the sky at
   * `camera.position`, and aligns horizontal forward with camera yaw for accurate stereo panning.
   */
  getAudioListenerPose(): {
    x: number;
    y: number;
    z: number;
    fx: number;
    fy: number;
    fz: number;
    cameraDistance: number;
  } {
    const yawRad = (this.yawDeg * Math.PI) / 180;
    const height = Math.min(18, Math.max(4, this.distance * 0.14));
    return {
      x: this.target.x,
      y: this.target.y + height,
      z: this.target.z,
      fx: -Math.sin(yawRad),
      fy: 0,
      fz: -Math.cos(yawRad),
      cameraDistance: this.distance,
    };
  }

  /**
   * Computes the 4 ground-plane corner intersections of the current 3D camera frustum
   * in Dota 2 `(x, y)` coordinates, used to draw the live viewport trapezoid on the minimap.
   */
  getGroundFrustumDotaCorners(): Array<{ x: number; y: number }> {
    const ndcCorners: Array<[number, number]> = [
      [-1, 1],
      [1, 1],
      [1, -1],
      [-1, -1],
    ];
    const hit = new THREE.Vector3();
    const out: Array<{ x: number; y: number }> = [];
    this.groundPlane.constant = -(this.target.y || 2.5);

    for (const [nx, ny] of ndcCorners) {
      this.raycaster.setFromCamera(new THREE.Vector2(nx, ny), this.camera);
      if (this.raycaster.ray.intersectPlane(this.groundPlane, hit)) {
        out.push(sceneToDota(hit.x, hit.z, this.transform));
      } else {
        out.push(sceneToDota(this.target.x, this.target.z, this.transform));
      }
    }
    return out;
  }
}

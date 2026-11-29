import * as THREE from 'three';

const TEAM_COLORS = {
  radiant: 0x42b874,
  dire: 0xda5245,
  neutral: 0xc79a4b,
  gold: 0xcca356,
};

function teamHex(team: number): number {
  if (team === 2) return TEAM_COLORS.radiant;
  if (team === 3) return TEAM_COLORS.dire;
  return TEAM_COLORS.neutral;
}

/** Deterministic accent color per hero key so all 10 heroes are instantly distinguishable. */
function heroAccentHex(key: string, team: number): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  const h = team === 2 ? 0.34 + ((Math.abs(hash) % 100) / 100) * 0.24 : 0.94 + ((Math.abs(hash) % 100) / 100) * 0.14;
  return new THREE.Color().setHSL(h % 1, 0.58, 0.54).getHex();
}

export interface ProceduralEntityRig {
  root: THREE.Group;
  body: THREE.Group;
  selectionRing: THREE.Mesh;
  bkbDome?: THREE.Mesh;
  stunHalo?: THREE.Mesh;
  visionRing?: THREE.Mesh;
  isDeadVisual: boolean;
}

/**
 * Builds crisp, sculptural fallback 3D entities when the user has not yet dropped in
 * a custom `.glb` model for that hero/building/unit/ward.
 */
export function createProceduralEntity(kind: string, name: string, team: number): ProceduralEntityRig {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);

  const tColor = teamHex(team);

  // Selection ring under every entity (visible only when selected)
  const selGeo = new THREE.RingGeometry(0.95, 1.22, 32);
  selGeo.rotateX(-Math.PI / 2);
  const selMat = new THREE.MeshBasicMaterial({
    color: TEAM_COLORS.gold,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.92,
  });
  const selectionRing = new THREE.Mesh(selGeo, selMat);
  selectionRing.position.y = 0.08;
  selectionRing.visible = false;
  root.add(selectionRing);

  let bkbDome: THREE.Mesh | undefined;
  let stunHalo: THREE.Mesh | undefined;
  let visionRing: THREE.Mesh | undefined;

  if (kind === 'H' || kind === 'I') {
    const isIllusion = kind === 'I';
    const accent = heroAccentHex(name, team);

    // Base pedestal ring + forward facing chevron (+Z is forward before rotY)
    const baseGeo = new THREE.CylinderGeometry(0.88, 0.98, 0.16, 24);
    const baseMat = new THREE.MeshStandardMaterial({
      color: tColor,
      roughness: 0.45,
      metalness: 0.35,
      transparent: isIllusion,
      opacity: isIllusion ? 0.58 : 1,
    });
    const base = new THREE.Mesh(baseGeo, baseMat);
    base.position.y = 0.08;
    base.castShadow = true;
    body.add(base);

    // Directional facing pointer (+Z)
    const arrowGeo = new THREE.ConeGeometry(0.28, 0.65, 3);
    arrowGeo.rotateX(Math.PI / 2);
    const arrowMat = new THREE.MeshStandardMaterial({
      color: 0xffe4a0,
      emissive: 0x6b5018,
      roughness: 0.3,
    });
    const arrow = new THREE.Mesh(arrowGeo, arrowMat);
    arrow.position.set(0, 0.18, 1.12);
    body.add(arrow);

    // Sculpted armored hero torso + shoulders + head
    const torsoGeo = new THREE.CylinderGeometry(0.38, 0.56, 1.35, 12);
    const torsoMat = new THREE.MeshStandardMaterial({
      color: accent,
      roughness: 0.42,
      metalness: 0.32,
      transparent: isIllusion,
      opacity: isIllusion ? 0.55 : 1,
    });
    const torso = new THREE.Mesh(torsoGeo, torsoMat);
    torso.position.y = 0.85;
    torso.castShadow = true;
    body.add(torso);

    const shoulderGeo = new THREE.BoxGeometry(1.15, 0.28, 0.44);
    const shoulderMat = new THREE.MeshStandardMaterial({
      color: tColor,
      roughness: 0.35,
      metalness: 0.55,
      transparent: isIllusion,
      opacity: isIllusion ? 0.55 : 1,
    });
    const shoulder = new THREE.Mesh(shoulderGeo, shoulderMat);
    shoulder.position.y = 1.42;
    shoulder.castShadow = true;
    body.add(shoulder);

    const headGeo = new THREE.IcosahedronGeometry(0.34, 1);
    const headMat = new THREE.MeshStandardMaterial({
      color: 0xe6edf5,
      roughness: 0.4,
      metalness: 0.2,
      transparent: isIllusion,
      opacity: isIllusion ? 0.55 : 1,
    });
    const head = new THREE.Mesh(headGeo, headMat);
    head.position.y = 1.85;
    head.castShadow = true;
    body.add(head);

    // BKB / Debuff Immune golden dome
    const domeGeo = new THREE.SphereGeometry(1.35, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.65);
    const domeMat = new THREE.MeshBasicMaterial({
      color: 0xf6c945,
      transparent: true,
      opacity: 0.28,
      wireframe: false,
      side: THREE.DoubleSide,
    });
    bkbDome = new THREE.Mesh(domeGeo, domeMat);
    bkbDome.position.y = 0.3;
    bkbDome.visible = false;
    root.add(bkbDome);

    // Stunned halo above head
    const stunGeo = new THREE.TorusGeometry(0.55, 0.08, 8, 20);
    stunGeo.rotateX(Math.PI / 2);
    const stunMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    stunHalo = new THREE.Mesh(stunGeo, stunMat);
    stunHalo.position.y = 2.45;
    stunHalo.visible = false;
    root.add(stunHalo);
  } else if (kind === 'B') {
    const lower = name.toLowerCase();
    const isAncient = lower.includes('fort') || lower.includes('ancient');
    const isFountain = lower.includes('fountain');
    const isBarracks = lower.includes('rax') || lower.includes('barracks');

    if (isAncient) {
      const plinth = new THREE.Mesh(
        new THREE.CylinderGeometry(2.6, 3.1, 0.7, 8),
        new THREE.MeshStandardMaterial({ color: 0x262c36, roughness: 0.75 }),
      );
      plinth.position.y = 0.35;
      body.add(plinth);
      const crystal = new THREE.Mesh(
        new THREE.OctahedronGeometry(1.85, 0),
        new THREE.MeshStandardMaterial({
          color: tColor,
          emissive: tColor,
          emissiveIntensity: 0.35,
          roughness: 0.2,
          metalness: 0.4,
        }),
      );
      crystal.position.y = 2.6;
      crystal.castShadow = true;
      body.add(crystal);
      selectionRing.scale.setScalar(2.8);
    } else if (isFountain) {
      const basin = new THREE.Mesh(
        new THREE.CylinderGeometry(2.2, 2.5, 0.55, 16),
        new THREE.MeshStandardMaterial({ color: tColor, emissive: tColor, emissiveIntensity: 0.2, roughness: 0.4 }),
      );
      basin.position.y = 0.28;
      body.add(basin);
      selectionRing.scale.setScalar(2.2);
    } else if (isBarracks) {
      const hall = new THREE.Mesh(
        new THREE.BoxGeometry(2.2, 1.45, 2.2),
        new THREE.MeshStandardMaterial({ color: 0x2c3340, roughness: 0.7 }),
      );
      hall.position.y = 0.72;
      hall.castShadow = true;
      body.add(hall);
      const roof = new THREE.Mesh(
        new THREE.ConeGeometry(1.75, 1.1, 4),
        new THREE.MeshStandardMaterial({ color: tColor, roughness: 0.5 }),
      );
      roof.rotation.y = Math.PI / 4;
      roof.position.y = 1.98;
      roof.castShadow = true;
      body.add(roof);
      selectionRing.scale.setScalar(1.9);
    } else {
      // Defense Tower obelisk
      const base = new THREE.Mesh(
        new THREE.CylinderGeometry(1.05, 1.35, 0.65, 8),
        new THREE.MeshStandardMaterial({ color: 0x2a313d, roughness: 0.8 }),
      );
      base.position.y = 0.32;
      body.add(base);
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(0.62, 0.92, 2.8, 8),
        new THREE.MeshStandardMaterial({ color: 0x3b4454, roughness: 0.65 }),
      );
      shaft.position.y = 1.95;
      shaft.castShadow = true;
      body.add(shaft);
      const crown = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.68, 0),
        new THREE.MeshStandardMaterial({ color: tColor, emissive: tColor, emissiveIntensity: 0.45, roughness: 0.25 }),
      );
      crown.position.y = 3.7;
      body.add(crown);
      selectionRing.scale.setScalar(1.55);
    }
  } else if (kind === 'C' || kind === 'S') {
    const isRanged = name.toLowerCase().includes('ranged');
    const mesh = new THREE.Mesh(
      isRanged ? new THREE.ConeGeometry(0.42, 1.05, 6) : new THREE.CylinderGeometry(0.36, 0.44, 0.85, 8),
      new THREE.MeshStandardMaterial({ color: tColor, roughness: 0.6, metalness: 0.2 }),
    );
    mesh.position.y = 0.48;
    mesh.castShadow = true;
    body.add(mesh);
    selectionRing.scale.setScalar(0.65);
  } else if (kind === 'N') {
    const isRoshan = name.toLowerCase().includes('roshan');
    const isTormentor = name.toLowerCase().includes('miniboss') || name.toLowerCase().includes('tormentor');
    if (isRoshan) {
      const torso = new THREE.Mesh(
        new THREE.DodecahedronGeometry(1.35, 0),
        new THREE.MeshStandardMaterial({ color: 0x8b4a2b, emissive: 0x3a1208, roughness: 0.7 }),
      );
      torso.position.y = 1.45;
      torso.castShadow = true;
      body.add(torso);
      const horns = new THREE.Mesh(
        new THREE.TorusGeometry(0.8, 0.16, 6, 12, Math.PI),
        new THREE.MeshStandardMaterial({ color: 0xd9c29c, roughness: 0.5 }),
      );
      horns.position.set(0, 2.35, 0.35);
      horns.rotation.z = Math.PI;
      body.add(horns);
      selectionRing.scale.setScalar(1.8);
    } else if (isTormentor) {
      const shard = new THREE.Mesh(
        new THREE.OctahedronGeometry(1.05, 0),
        new THREE.MeshStandardMaterial({ color: 0x3bc2d4, emissive: 0x165e6b, roughness: 0.2, metalness: 0.6 }),
      );
      shard.position.y = 1.5;
      body.add(shard);
      selectionRing.scale.setScalar(1.3);
    } else {
      const neutral = new THREE.Mesh(
        new THREE.CylinderGeometry(0.42, 0.52, 0.95, 7),
        new THREE.MeshStandardMaterial({ color: TEAM_COLORS.neutral, roughness: 0.75 }),
      );
      neutral.position.y = 0.48;
      body.add(neutral);
      selectionRing.scale.setScalar(0.75);
    }
  } else if (kind === 'W') {
    const isObs = name.toLowerCase().includes('observer');
    const wCol = isObs ? 0xe8be4a : 0x4ca3e8;
    const stalk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.14, 0.24, 1.15, 8),
      new THREE.MeshStandardMaterial({ color: 0x262c36, roughness: 0.7 }),
    );
    stalk.position.y = 0.58;
    body.add(stalk);
    const eye = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 12, 10),
      new THREE.MeshStandardMaterial({ color: wCol, emissive: wCol, emissiveIntensity: 0.65 }),
    );
    eye.position.y = 1.25;
    body.add(eye);

    // Optional vision / true sight radius ring (1600 for observer, 1000 for sentry -> scaled by 0.01 = 16 / 10)
    const r = isObs ? 16 : 10;
    const vGeo = new THREE.RingGeometry(r - 0.18, r, 48);
    vGeo.rotateX(-Math.PI / 2);
    const vMat = new THREE.MeshBasicMaterial({
      color: wCol,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
    });
    visionRing = new THREE.Mesh(vGeo, vMat);
    visionRing.position.y = 0.14;
    root.add(visionRing);
    selectionRing.scale.setScalar(0.7);
  } else if (kind === 'K') {
    // Flying / ground courier
    const pack = new THREE.Mesh(
      new THREE.BoxGeometry(0.68, 0.52, 0.85),
      new THREE.MeshStandardMaterial({ color: tColor, roughness: 0.4, metalness: 0.25 }),
    );
    pack.position.y = 0.5;
    body.add(pack);
    selectionRing.scale.setScalar(0.75);
  } else if (kind === 'R') {
    // Glowing floating rune
    const rune = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.52, 0),
      new THREE.MeshStandardMaterial({ color: 0x3fa8ff, emissive: 0x1b6ed6, emissiveIntensity: 0.75, roughness: 0.2 }),
    );
    rune.position.y = 0.9;
    body.add(rune);
    selectionRing.scale.setScalar(0.75);
  }

  return {
    root,
    body,
    selectionRing,
    bkbDome,
    stunHalo,
    visionRing,
    isDeadVisual: false,
  };
}

/** Creates a 3D projectile mesh (signature linear spell or glowing bolt for tracking attack/spell). */
export function createProjectileMesh(
  type: 'linear' | 'tracking',
  isAttack: boolean,
  team: number,
  srcName = '',
): THREE.Group {
  const g = new THREE.Group();
  const color = team === 2 ? 0x62f2a0 : team === 3 ? 0xff7061 : 0xf4cf6b;
  if (type === 'linear') {
    const low = srcName.toLowerCase();
    if (low.includes('spectre')) {
      // Shadowy Spectral Dagger blade + dark violet wake
      const blade = new THREE.Mesh(
        new THREE.ConeGeometry(0.36, 1.9, 4),
        new THREE.MeshBasicMaterial({ color: 0xa77bff }),
      );
      blade.rotation.x = Math.PI / 2;
      blade.scale.set(1.3, 1, 0.45);
      g.add(blade);
      const wake = new THREE.Mesh(
        new THREE.BoxGeometry(0.95, 0.08, 3.2),
        new THREE.MeshBasicMaterial({ color: 0x3b1f6e, transparent: true, opacity: 0.72, depthWrite: false }),
      );
      wake.position.z = -1.6;
      g.add(wake);
    } else if (low.includes('venomancer')) {
      // Toxic green Venomous Gale poison wave
      const head = new THREE.Mesh(
        new THREE.SphereGeometry(0.45, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xa6ea4c }),
      );
      head.scale.set(1.2, 0.7, 1.8);
      g.add(head);
      const mist = new THREE.Mesh(
        new THREE.CylinderGeometry(0.2, 0.75, 2.4, 8),
        new THREE.MeshBasicMaterial({ color: 0x6fd62c, transparent: true, opacity: 0.5, depthWrite: false }),
      );
      mist.rotation.x = Math.PI / 2;
      mist.position.z = -1.2;
      g.add(mist);
    } else if (low.includes('lion')) {
      // Fiery crimson shockwave dart matching Lion's 3D Impale spikes
      const dart = new THREE.Mesh(
        new THREE.ConeGeometry(0.32, 1.75, 6),
        new THREE.MeshBasicMaterial({ color: 0xff5b3a }),
      );
      dart.rotation.x = Math.PI / 2;
      g.add(dart);
    } else {
      const core = new THREE.Mesh(
        new THREE.ConeGeometry(0.32, 1.85, 8),
        new THREE.MeshBasicMaterial({ color }),
      );
      core.rotation.x = Math.PI / 2;
      g.add(core);
      const trail = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.26, 2.2, 8),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.45 }),
      );
      trail.rotation.x = Math.PI / 2;
      trail.position.z = -1.3;
      g.add(trail);
    }
  } else {
    const boltColor = isAttack ? (team === 2 ? 0x8ef5b8 : team === 3 ? 0xff8a65 : 0xf7c96b) : color;
    const core = new THREE.Mesh(
      new THREE.SphereGeometry(isAttack ? 0.09 : 0.16, 8, 6),
      new THREE.MeshBasicMaterial({ color: boltColor }),
    );
    core.scale.set(1, 1, isAttack ? 2.8 : 2.0);
    g.add(core);

    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(isAttack ? 0.16 : 0.28, 8, 6),
      new THREE.MeshBasicMaterial({
        color: boltColor,
        transparent: true,
        opacity: isAttack ? 0.32 : 0.35,
        depthWrite: false,
      }),
    );
    halo.scale.set(1, 1, isAttack ? 2.2 : 1.8);
    g.add(halo);
  }
  return g;
}

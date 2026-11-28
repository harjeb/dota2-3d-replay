/**
 * Dynamic 3D Asset Manifest & Folder Scanner.
 * Allows the user to drop their own 3D map (.glb/.gltf/heightmap/minimap) and
 * hero / building / unit / ward models into `assets/` at any time.
 * The engine merges `assets/manifest.json` with auto-discovered files in `assets/*`.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const MODEL_EXTS = new Set(['.glb', '.gltf']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export const DEFAULT_ASSET_MANIFEST = {
  schema: 'dota2-3d-assets/v1',
  description:
    'Drop your custom Dota 2 3D map (.glb/.gltf) into assets/map/ and hero/unit/building/ward models into assets/heroes/, assets/buildings/, assets/units/, assets/wards/. Files are auto-discovered by filename, or you can override paths, scales, and animation clips below.',
  map: {
    model: null, // e.g. "/assets/map/dota_map.glb"
    minimapTexture: null, // e.g. "/assets/map/minimap.png"
    heightmap: null, // e.g. "/assets/map/heightmap.png"
    transform: {
      // Converts Dota 2 Source 2 world units (typically [-8200..8200]) into Three.js scene units
      scale: 0.01, // 100 Dota units = 1 Three.js unit (16400 -> 164m map)
      heightScale: 0.01,
      modelScale: 1.0, // extra scale multiplier applied specifically to the custom map.glb
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      rotYDeg: 0,
      flipZ: true, // Dota +Y is North; Three.js -Z is North
      useReplayZ: true, // When true, places entities at exact replay Source 2 Z elevation
    },
  },
  heroes: {
    // Example override:
    // "axe": {
    //   "model": "/assets/heroes/axe.glb",
    //   "scale": 1.0,
    //   "yawOffsetDeg": 0,
    //   "yOffset": 0,
    //   "clips": { "idle": "idle", "move": "run", "attack": "attack", "cast": "cast", "death": "death" }
    // }
  },
  buildings: {
    // Keys: tower_radiant, tower_dire, barracks_radiant, barracks_dire, ancient_radiant, ancient_dire, fountain, outpost
  },
  units: {
    // Keys: creep_melee_radiant, creep_ranged_radiant, creep_melee_dire, creep_ranged_dire, roshan, tormentor, courier, neutral
  },
  wards: {
    // Keys: observer, sentry
  },
};

async function scanModels(dirPath, urlPrefix) {
  const found = {};
  if (!existsSync(dirPath)) return found;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = extname(ent.name).toLowerCase();
    if (!MODEL_EXTS.has(ext)) continue;
    const base = ent.name.slice(0, -ext.length).toLowerCase().replace(/^npc_dota_hero_/, '');
    found[base] = {
      model: `${urlPrefix}/${encodeURIComponent(ent.name)}`,
      autoDiscovered: true,
    };
  }
  return found;
}

async function scanMapDir(dirPath) {
  const out = {
    model: null,
    minimapTexture: null,
    heightmap: null,
    treesModel: null,
    treesData: null,
    files: [],
  };
  if (!existsSync(dirPath)) return out;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = extname(ent.name).toLowerCase();
    const lower = ent.name.toLowerCase();
    const url = `/assets/map/${encodeURIComponent(ent.name)}`;
    if (MODEL_EXTS.has(ext)) {
      out.files.push(url);
      if (lower.includes('tree')) {
        out.treesModel = url;
      } else if (!out.model || lower === 'map.glb' || lower === 'map.gltf') {
        out.model = url;
      }
    } else if (IMAGE_EXTS.has(ext)) {
      out.files.push(url);
      if (lower.includes('height')) out.heightmap = url;
      else if (lower.includes('minimap') || lower.includes('map')) out.minimapTexture = url;
    } else if (ext === '.json' && lower.includes('tree')) {
      out.files.push(url);
      out.treesData = url;
    }
  }
  return out;
}

export async function ensureAssetSkeleton(assetsDir) {
  const dirs = ['map', 'heroes', 'buildings', 'units', 'wards'];
  for (const d of dirs) {
    await mkdir(join(assetsDir, d), { recursive: true });
  }
  const manifestPath = join(assetsDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    await writeFile(manifestPath, JSON.stringify(DEFAULT_ASSET_MANIFEST, null, 2) + '\n', 'utf8');
  }
  const readmePath = join(assetsDir, 'README.md');
  if (!existsSync(readmePath)) {
    await writeFile(
      readmePath,
      `# Custom 3D Assets Directory

Place your own 3D map and models here — the replay engine auto-discovers \`.glb\` / \`.gltf\` files on load or when clicking **Reload Assets** in the UI.

## Folder Structure
- \`assets/map/\`: Place your 3D Dota map (\`map.glb\` / \`*.glb\`), optional \`minimap.png\`, and optional \`heightmap.png\`.
- \`assets/heroes/\`: Place hero models named by hero key, e.g. \`axe.glb\`, \`juggernaut.glb\`, \`lina.glb\`, \`pudge.glb\`, \`mirana.glb\`.
- \`assets/buildings/\`: \`tower_radiant.glb\`, \`tower_dire.glb\`, \`barracks_radiant.glb\`, \`barracks_dire.glb\`, \`ancient_radiant.glb\`, \`ancient_dire.glb\`, \`fountain.glb\`, \`outpost.glb\`.
- \`assets/units/\`: \`creep_melee_radiant.glb\`, \`creep_ranged_radiant.glb\`, \`creep_melee_dire.glb\`, \`creep_ranged_dire.glb\`, \`roshan.glb\`, \`tormentor.glb\`, \`courier.glb\`, \`neutral.glb\`.
- \`assets/wards/\`: \`observer.glb\`, \`sentry.glb\`.

## Animation Clips
The engine automatically binds glTF animation clips matching \`idle\`, \`move\`/\`run\`/\`walk\`, \`attack\`, \`cast\`/\`spell\`, and \`death\`/\`die\`. You can override exact clip names, scale, and yaw offset in \`assets/manifest.json\`.

## Coordinate Alignment
Use the in-app **3D Assets & Map Calibration** drawer to adjust map scale, X/Y/Z offset, rotation, and height scale live, then save directly to \`assets/manifest.json\`.
`,
      'utf8',
    );
  }
}

export async function loadResolvedAssetManifest(assetsDir) {
  const root = resolve(assetsDir);
  await ensureAssetSkeleton(root);

  let custom = {};
  try {
    custom = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  } catch {
    custom = {};
  }

  const [mapScan, heroesScan, buildingsScan, unitsScan, wardsScan] = await Promise.all([
    scanMapDir(join(root, 'map')),
    scanModels(join(root, 'heroes'), '/assets/heroes'),
    scanModels(join(root, 'buildings'), '/assets/buildings'),
    scanModels(join(root, 'units'), '/assets/units'),
    scanModels(join(root, 'wards'), '/assets/wards'),
  ]);

  const mergedTransform = {
    ...DEFAULT_ASSET_MANIFEST.map.transform,
    ...(custom.map?.transform ?? {}),
  };

  return {
    schema: 'dota2-3d-assets/v1',
    assetsDir: root,
    map: {
      model: custom.map?.model || mapScan.model || null,
      minimapTexture: custom.map?.minimapTexture || mapScan.minimapTexture || null,
      heightmap: custom.map?.heightmap || mapScan.heightmap || null,
      treesModel: custom.map?.treesModel || mapScan.treesModel || null,
      treesData: custom.map?.treesData || mapScan.treesData || null,
      discoveredFiles: mapScan.files,
      transform: mergedTransform,
    },
    heroes: { ...heroesScan, ...(custom.heroes ?? {}) },
    buildings: { ...buildingsScan, ...(custom.buildings ?? {}) },
    units: { ...unitsScan, ...(custom.units ?? {}) },
    wards: { ...wardsScan, ...(custom.wards ?? {}) },
  };
}

export async function saveMapTransform(assetsDir, transformPatch) {
  const root = resolve(assetsDir);
  await ensureAssetSkeleton(root);
  const manifestPath = join(root, 'manifest.json');
  let current = structuredClone(DEFAULT_ASSET_MANIFEST);
  try {
    current = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    // use default
  }
  current.map = current.map ?? {};
  current.map.transform = {
    ...DEFAULT_ASSET_MANIFEST.map.transform,
    ...(current.map.transform ?? {}),
    ...transformPatch,
  };
  await writeFile(manifestPath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return loadResolvedAssetManifest(root);
}

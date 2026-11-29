# Custom 3D Assets Directory

Place your own 3D map and models here — the replay engine auto-discovers `.glb` / `.gltf` files on load or when clicking **Reload Assets** in the UI.

## Folder Structure
- `assets/map/`: Place your 3D Dota map (`map.glb` / `*.glb`), optional `minimap.png`, and optional `heightmap.png`.
- `assets/heroes/`: Place hero models named by hero key, e.g. `axe.glb`, `juggernaut.glb`, `lina.glb`, `pudge.glb`, `mirana.glb`.
- `assets/buildings/`: `tower_radiant.glb`, `tower_dire.glb`, `barracks_radiant.glb`, `barracks_dire.glb`, `ancient_radiant.glb`, `ancient_dire.glb`, `fountain.glb`, `outpost.glb`.
- `assets/units/`: `creep_melee_radiant.glb`, `creep_ranged_radiant.glb`, `creep_melee_dire.glb`, `creep_ranged_dire.glb`, `roshan.glb`, `tormentor.glb`, `courier.glb`, `neutral.glb`.
- `assets/wards/`: `observer.glb`, `sentry.glb`.

## Animation Clips
The engine automatically binds glTF animation clips matching `idle`, `move`/`run`/`walk`, `attack`, `cast`/`spell`, and `death`/`die`. You can override exact clip names, scale, and yaw offset in `assets/manifest.json`.

## Coordinate Alignment
Use the in-app **3D Assets & Map Calibration** drawer to adjust map scale, X/Y/Z offset, rotation, and height scale live, then save directly to `assets/manifest.json`.

## Extracting Official Assets from Local PC Dota 2 VPK
If you have Dota 2 installed locally via Steam (and `Source2Viewer-CLI`), you can extract the latest official 3D map, cuttable trees, minimap, real `.vpcf` particle VFX textures/models, and Simplified Chinese/English UI metadata & icons directly from Valve's VPK archives (`python3`, `Pillow`, `numpy`):

```bash
# 1. Latest 3D map (map.glb with 4-layer multiblend + GPU-instanced props), trees.json, minimap.png
python3 scripts/extract_vpk_map.py

# 2. Official VPK particle definitions, sprite sheets, and spell models for a replay
python3 scripts/extract_vpk_particles.py --replay <match_id>

# 3. Official Simplified Chinese / English localization and Panorama hero/ability/item icons
python3 scripts/extract_vpk_ui.py
```


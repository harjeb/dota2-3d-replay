/**
 * Built-in 3D Replay Seeders:
 * 1) `ensureDemoReplay(replaysDir)`: Generates a full-featured 3D spatial demo match
 *    (`demo-battle-3d`, 3 minutes at 5 Hz = 900 frames, 6 chunks) showcasing EVERY 3D feature:
 *    true Z elevation tiers (river 0, low 128, jungle/lanes 256, highground bases 384),
 *    10 heroes with yaw/items/abilities/cooldowns/KDA/networth, buildings with HP changes,
 *    marching lane creep waves, neutrals, Roshan pit clash, couriers, observer/sentry wards,
 *    linear & tracking projectiles, map pings, tree cuts, vision bitmasks, and Day/Night transition!
 * 2) `importDota2AiTrace(traceGzPath, replaysDir)`: Optional converter that turns an existing
 *    `dota2.ai/match-trace@1` `.json.gz` into `dota2-3d-replay/v1` chunks with terrain elevation Z
 *    so real match paths (like fixture 9100904020) can also be inspected in 3D immediately.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Approximate Dota 2 Source 2 terrain elevation Z (in Dota world units: 0, 128, 256, 384). */
export function dotaTerrainZ(x, y) {
  // Radiant Base Highground (bottom-left)
  if (x < -4300 && y < -4000) return 384;
  // Dire Base Highground (top-right)
  if (x > 4100 && y > 3800) return 384;
  // Roshan Pit depression
  const distRosh = Math.hypot(x - 2400, y - -1500);
  if (distRosh < 750) return 64;
  // River diagonal along x + y ≈ 0
  const riverDist = Math.abs(x + y) / Math.SQRT2;
  if (riverDist < 680) return 0;
  if (riverDist < 1200) return 128;
  // Highground cliffs in jungle
  const cliffs = [
    [-2500, 1400],
    [2500, -1400],
    [-4600, 2600],
    [4600, -2600],
    [-1200, -3400],
    [1200, 3400],
  ];
  for (const [cx, cy] of cliffs) {
    if (Math.hypot(x - cx, y - cy) < 520) return 384;
  }
  return 256;
}

const r1 = (n) => Math.round(n * 10) / 10;

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function samplePath(waypoints, t) {
  const angleOf = (a, b) => (((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI) % 360 + 360) % 360;
  if (t <= waypoints[0].t) {
    const yaw = waypoints.length > 1 ? angleOf(waypoints[0], waypoints[1]) : 0;
    return { x: waypoints[0].x, y: waypoints[0].y, yaw, moving: false };
  }
  const last = waypoints[waypoints.length - 1];
  if (t >= last.t) {
    const yaw = waypoints.length > 1 ? angleOf(waypoints[waypoints.length - 2], last) : 0;
    return { x: last.x, y: last.y, yaw, moving: false };
  }
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    if (t >= a.t && t <= b.t) {
      const f = (t - a.t) / Math.max(0.001, b.t - a.t);
      const x = lerp(a.x, b.x, f);
      const y = lerp(a.y, b.y, f);
      return { x, y, yaw: angleOf(a, b), moving: Math.hypot(b.x - a.x, b.y - a.y) > 40 };
    }
  }
  return { x: last.x, y: last.y, yaw: 0, moving: false };
}

/** Standard Dota 2 iconic building layout (Radiant & Dire towers, barracks, ancients, fountains). */
export function standardBuildings() {
  const defs = [
    // Radiant
    { id: 101, name: 'dota_goodguys_fort', kind: 'ancient', team: 2, x: -5850, y: -5350, maxHp: 4500 },
    { id: 102, name: 'dota_goodguys_fountain', kind: 'fountain', team: 2, x: -7100, y: -6600, maxHp: 9999 },
    { id: 103, name: 'dota_goodguys_tower1_top', kind: 'tower', team: 2, x: -6200, y: 1800, maxHp: 1800 },
    { id: 104, name: 'dota_goodguys_tower2_top', kind: 'tower', team: 2, x: -6200, y: -900, maxHp: 2500 },
    { id: 105, name: 'dota_goodguys_tower3_top', kind: 'tower', team: 2, x: -6550, y: -3400, maxHp: 2500 },
    { id: 106, name: 'dota_goodguys_tower1_mid', kind: 'tower', team: 2, x: -1650, y: -1500, maxHp: 1800 },
    { id: 107, name: 'dota_goodguys_tower2_mid', kind: 'tower', team: 2, x: -3550, y: -2900, maxHp: 2500 },
    { id: 108, name: 'dota_goodguys_tower3_mid', kind: 'tower', team: 2, x: -4650, y: -4150, maxHp: 2500 },
    { id: 109, name: 'dota_goodguys_tower1_bot', kind: 'tower', team: 2, x: 4850, y: -6100, maxHp: 1800 },
    { id: 110, name: 'dota_goodguys_tower2_bot', kind: 'tower', team: 2, x: -500, y: -6200, maxHp: 2500 },
    { id: 111, name: 'dota_goodguys_tower3_bot', kind: 'tower', team: 2, x: -3950, y: -6100, maxHp: 2500 },
    { id: 112, name: 'dota_goodguys_tower4_top', kind: 'tower', team: 2, x: -5700, y: -4850, maxHp: 2600 },
    { id: 113, name: 'dota_goodguys_tower4_bot', kind: 'tower', team: 2, x: -5350, y: -5200, maxHp: 2600 },
    { id: 114, name: 'dota_goodguys_melee_rax_mid', kind: 'barracks', team: 2, x: -4950, y: -4450, maxHp: 2200 },
    { id: 115, name: 'dota_goodguys_range_rax_mid', kind: 'barracks', team: 2, x: -5150, y: -4250, maxHp: 1300 },
    // Dire
    { id: 201, name: 'dota_badguys_fort', kind: 'ancient', team: 3, x: 5550, y: 5050, maxHp: 4500 },
    { id: 202, name: 'dota_badguys_fountain', kind: 'fountain', team: 3, x: 6900, y: 6350, maxHp: 9999 },
    { id: 203, name: 'dota_badguys_tower1_top', kind: 'tower', team: 3, x: -4650, y: 5950, maxHp: 1800 },
    { id: 204, name: 'dota_badguys_tower2_top', kind: 'tower', team: 3, x: 0, y: 6000, maxHp: 2500 },
    { id: 205, name: 'dota_badguys_tower3_top', kind: 'tower', team: 3, x: 3550, y: 5750, maxHp: 2500 },
    { id: 206, name: 'dota_badguys_tower1_mid', kind: 'tower', team: 3, x: 1000, y: 700, maxHp: 1800 },
    { id: 207, name: 'dota_badguys_tower2_mid', kind: 'tower', team: 3, x: 2500, y: 2100, maxHp: 2500 },
    { id: 208, name: 'dota_badguys_tower3_mid', kind: 'tower', team: 3, x: 4250, y: 3750, maxHp: 2500 },
    { id: 209, name: 'dota_badguys_tower1_bot', kind: 'tower', team: 3, x: 6200, y: -1700, maxHp: 1800 },
    { id: 210, name: 'dota_badguys_tower2_bot', kind: 'tower', team: 3, x: 6250, y: 400, maxHp: 2500 },
    { id: 211, name: 'dota_badguys_tower3_bot', kind: 'tower', team: 3, x: 6250, y: 3000, maxHp: 2500 },
    { id: 212, name: 'dota_badguys_tower4_top', kind: 'tower', team: 3, x: 4950, y: 4750, maxHp: 2600 },
    { id: 213, name: 'dota_badguys_tower4_bot', kind: 'tower', team: 3, x: 5250, y: 4450, maxHp: 2600 },
    { id: 214, name: 'dota_badguys_melee_rax_mid', kind: 'barracks', team: 3, x: 4550, y: 4050, maxHp: 2200 },
    { id: 215, name: 'dota_badguys_range_rax_mid', kind: 'barracks', team: 3, x: 4750, y: 3850, maxHp: 1300 },
  ];
  return defs.map((b) => ({
    entityId: b.id,
    name: b.name,
    kind: b.kind,
    team: b.team,
    x: b.x,
    y: b.y,
    z: dotaTerrainZ(b.x, b.y),
    yaw: b.team === 2 ? 45 : 225,
    maxHp: b.maxHp,
  }));
}

export async function ensureDemoReplay(replaysDir) {
  const demoId = 'demo-3d-showcase';
  const outDir = join(replaysDir, demoId);
  const manifestPath = join(outDir, 'manifest.json');
  if (existsSync(manifestPath)) return demoId;

  await mkdir(join(outDir, 'chunks'), { recursive: true });

  const strings = [];
  const strMap = new Map();
  const intern = (s) => {
    if (!s) return -1;
    if (strMap.has(s)) return strMap.get(s);
    const idx = strings.length;
    strings.push(s);
    strMap.set(s, idx);
    return idx;
  };

  const heroSpecs = [
    // Radiant (team 2)
    {
      id: 1, key: 'juggernaut', name: 'Yatoro-Demo', team: 2, slot: 0, heroId: 8, maxHp: 2150, maxMp: 820, lv: 18,
      items: ['item_phase_boots', 'item_bfury', 'item_manta', 'item_butterfly', 'item_black_king_bar', 'item_tpscroll'],
      abilities: ['juggernaut_blade_fury', 'juggernaut_healing_ward', 'juggernaut_blade_dance', 'juggernaut_omni_slash'],
      path: [
        { t: 0, x: -3200, y: -4600 }, { t: 25, x: -800, y: -1800 }, { t: 48, x: -200, y: -400 },
        { t: 62, x: 600, y: 150 }, { t: 85, x: 1850, y: -1200 }, { t: 112, x: 2350, y: -1450 },
        { t: 138, x: 3100, y: 2600 }, { t: 165, x: 4100, y: 3650 }, { t: 180, x: 4800, y: 4300 },
      ],
    },
    {
      id: 2, key: 'lina', name: 'Quinn-Demo', team: 2, slot: 1, heroId: 25, maxHp: 1780, maxMp: 1640, lv: 19,
      items: ['item_travel_boots', 'item_maelstrom', 'item_black_king_bar', 'item_silver_edge', 'item_satanic', 'item_tpscroll'],
      abilities: ['lina_dragon_slave', 'lina_light_strike_array', 'lina_fiery_soul', 'lina_laguna_blade'],
      path: [
        { t: 0, x: -1900, y: -1700 }, { t: 25, x: -600, y: -550 }, { t: 50, x: 100, y: 200 },
        { t: 75, x: 1600, y: -900 }, { t: 110, x: 2100, y: -1350 }, { t: 140, x: 3400, y: 2800 },
        { t: 180, x: 4450, y: 3950 },
      ],
    },
    {
      id: 3, key: 'axe', name: 'Collapse-Demo', team: 2, slot: 2, heroId: 2, maxHp: 2680, maxMp: 690, lv: 17,
      items: ['item_phase_boots', 'item_blade_mail', 'item_blink', 'item_black_king_bar', 'item_crimson_guard', 'item_tpscroll'],
      abilities: ['axe_berserkers_call', 'axe_battle_hunger', 'axe_counter_helix', 'axe_culling_blade'],
      path: [
        { t: 0, x: -5600, y: 1200 }, { t: 30, x: -1800, y: 400 }, { t: 52, x: 350, y: 350 },
        { t: 82, x: 2150, y: -1150 }, { t: 115, x: 2500, y: -1400 }, { t: 145, x: 3850, y: 3350 },
        { t: 180, x: 4650, y: 4100 },
      ],
    },
    {
      id: 4, key: 'mirana', name: 'Mira-Demo', team: 2, slot: 3, heroId: 9, maxHp: 1450, maxMp: 980, lv: 14,
      items: ['item_arcane_boots', 'item_solar_crest', 'item_force_staff', 'item_glimmer_cape', 'item_ward_observer', 'item_tpscroll'],
      abilities: ['mirana_starfall', 'mirana_arrow', 'mirana_leap', 'mirana_invis'],
      path: [
        { t: 0, x: -2900, y: -800 }, { t: 28, x: -950, y: 650 }, { t: 55, x: -300, y: 500 },
        { t: 88, x: 1450, y: -1550 }, { t: 118, x: 1850, y: -1100 }, { t: 150, x: 3250, y: 3100 },
        { t: 180, x: 4100, y: 3600 },
      ],
    },
    {
      id: 5, key: 'crystal_maiden', name: 'Miposhka-Demo', team: 2, slot: 4, heroId: 5, maxHp: 1320, maxMp: 1250, lv: 13,
      items: ['item_tranquil_boots', 'item_glimmer_cape', 'item_force_staff', 'item_aether_lens', 'item_ward_sentry', 'item_tpscroll'],
      abilities: ['crystal_maiden_crystal_nova', 'crystal_maiden_frostbite', 'crystal_maiden_brilliance_aura', 'crystal_maiden_freezing_field'],
      path: [
        { t: 0, x: -3600, y: -4200 }, { t: 30, x: -1350, y: -1300 }, { t: 56, x: -550, y: -300 },
        { t: 92, x: 1300, y: -1350 }, { t: 120, x: 1700, y: -800 }, { t: 152, x: 3000, y: 2500 },
        { t: 180, x: 3850, y: 3400 },
      ],
    },
    // Dire (team 3)
    {
      id: 6, key: 'sven', name: 'Dyrachyo-Demo', team: 3, slot: 5, heroId: 18, maxHp: 2540, maxMp: 740, lv: 18,
      items: ['item_power_treads', 'item_echo_sabre', 'item_black_king_bar', 'item_blink', 'item_daedalus', 'item_tpscroll'],
      abilities: ['sven_storm_bolt', 'sven_great_cleave', 'sven_warcry', 'sven_gods_strength'],
      path: [
        { t: 0, x: 3600, y: 4200 }, { t: 28, x: 1150, y: 1200 }, { t: 54, x: 450, y: 300 },
        { t: 88, x: 2650, y: -1200 }, { t: 112, x: 2450, y: -1350 }, { t: 142, x: 4300, y: 3850 },
        { t: 180, x: 5150, y: 4650 },
      ],
    },
    {
      id: 7, key: 'queenofpain', name: 'Nisha-Demo', team: 3, slot: 6, heroId: 39, maxHp: 1720, maxMp: 1560, lv: 19,
      items: ['item_power_treads', 'item_witch_blade', 'item_kaya_and_sange', 'item_black_king_bar', 'item_shivas_guard', 'item_tpscroll'],
      abilities: ['queenofpain_shadow_strike', 'queenofpain_blink', 'queenofpain_scream_of_pain', 'queenofpain_sonic_wave'],
      path: [
        { t: 0, x: 1350, y: 1100 }, { t: 26, x: 300, y: 350 }, { t: 52, x: 650, y: 100 },
        { t: 86, x: 2900, y: -900 }, { t: 115, x: 2700, y: -1100 }, { t: 145, x: 4500, y: 3900 },
        { t: 180, x: 5300, y: 4800 },
      ],
    },
    {
      id: 8, key: 'pudge', name: '33-Demo', team: 3, slot: 7, heroId: 14, maxHp: 3120, maxMp: 820, lv: 17,
      items: ['item_phase_boots', 'item_vanguard', 'item_ultimate_scepter', 'item_blink', 'item_eternal_shroud', 'item_tpscroll'],
      abilities: ['pudge_meat_hook', 'pudge_rot', 'pudge_flesh_heap', 'pudge_dismember'],
      path: [
        { t: 0, x: 5200, y: -1300 }, { t: 30, x: 1700, y: -300 }, { t: 54, x: 600, y: -200 },
        { t: 90, x: 2950, y: -1650 }, { t: 114, x: 2600, y: -1450 }, { t: 148, x: 4150, y: 3650 },
        { t: 180, x: 4950, y: 4550 },
      ],
    },
    {
      id: 9, key: 'earthshaker', name: 'Boxi-Demo', team: 3, slot: 8, heroId: 7, maxHp: 1960, maxMp: 1020, lv: 15,
      items: ['item_arcane_boots', 'item_blink', 'item_ultimate_scepter', 'item_force_staff', 'item_euls', 'item_tpscroll'],
      abilities: ['earthshaker_fissure', 'earthshaker_enchant_totem', 'earthshaker_aftershock', 'earthshaker_echo_slam'],
      path: [
        { t: 0, x: 2400, y: 2600 }, { t: 28, x: 950, y: 800 }, { t: 54, x: 750, y: 550 },
        { t: 90, x: 3100, y: -1150 }, { t: 114, x: 2750, y: -1350 }, { t: 148, x: 4450, y: 4050 },
        { t: 180, x: 5400, y: 4950 },
      ],
    },
    {
      id: 10, key: 'lion', name: 'Insania-Demo', team: 3, slot: 9, heroId: 26, maxHp: 1380, maxMp: 1310, lv: 14,
      items: ['item_tranquil_boots', 'item_blink', 'item_aether_lens', 'item_glimmer_cape', 'item_ward_observer', 'item_tpscroll'],
      abilities: ['lion_impale', 'lion_voodoo', 'lion_mana_drain', 'lion_finger_of_death'],
      path: [
        { t: 0, x: 3100, y: 3600 }, { t: 30, x: 1200, y: 1350 }, { t: 56, x: 900, y: 750 },
        { t: 94, x: 3350, y: -1350 }, { t: 116, x: 2900, y: -1500 }, { t: 150, x: 4700, y: 4100 },
        { t: 180, x: 5650, y: 5050 },
      ],
    },
  ];

  // Scripted deaths (for realistic combat swings & respawn timers)
  const scriptedDeaths = [
    { heroId: 10, t: 57.4, respawnAt: 80, killer: 'npc_dota_hero_lina', ability: 'lina_laguna_blade', team: 2 },
    { heroId: 5, t: 60.2, respawnAt: 84, killer: 'npc_dota_hero_queenofpain', ability: 'queenofpain_sonic_wave', team: 3 },
    { heroId: 8, t: 114.6, respawnAt: 142, killer: 'npc_dota_hero_juggernaut', ability: 'juggernaut_omni_slash', team: 2 },
    { heroId: 9, t: 116.8, respawnAt: 146, killer: 'npc_dota_hero_axe', ability: 'axe_culling_blade', team: 2 },
    { heroId: 6, t: 169.4, respawnAt: 195, killer: 'npc_dota_hero_lina', ability: 'lina_laguna_blade', team: 2 },
  ];

  const buildings = standardBuildings();
  const hz = 5;
  const duration = 180;
  const chunkSec = 30;
  const totalChunks = Math.ceil(duration / chunkSec);

  const chunks = Array.from({ length: totalChunks }, (_, idx) => ({
    index: idx,
    from: idx * chunkSec,
    to: Math.min(duration, (idx + 1) * chunkSec),
    frames: [],
    projectiles: [],
    events: [],
    pings: [],
    trees: [],
  }));

  const chunkOf = (t) => chunks[Math.max(0, Math.min(totalChunks - 1, Math.floor(t / chunkSec)))];

  // Scripted wards
  const wards = [
    { id: 801, kind: 'observer_ward', team: 2, x: -2450, y: 1400, from: 0, to: 180 },
    { id: 802, kind: 'observer_ward', team: 2, x: 1600, y: -1100, from: 35, to: 180 },
    { id: 803, kind: 'sentry_ward', team: 2, x: 2150, y: -1350, from: 70, to: 180 },
    { id: 804, kind: 'observer_ward', team: 3, x: 2480, y: -1400, from: 10, to: 120 },
    { id: 805, kind: 'observer_ward', team: 3, x: 1150, y: 3350, from: 0, to: 180 },
    { id: 806, kind: 'sentry_ward', team: 3, x: 3550, y: 3150, from: 125, to: 180 },
  ];

  // Scripted projectiles (Linear spells + Tracking spells + Ranged attacks)
  const projectiles = [
    { handle: 1, type: 'linear', tStart: 47.0, tEnd: 49.4, srcId: 4, sx: -450, sy: 550, sz: 256, vx: 650, vy: -220, speed: 857, radius: 115, distance: 2200, team: 2, nameIdx: intern('mirana_arrow') },
    { handle: 2, type: 'linear', tStart: 52.2, tEnd: 53.6, srcId: 8, sx: 600, sy: -200, sz: 128, vx: -820, vy: 280, speed: 1450, radius: 100, distance: 1300, team: 3, nameIdx: intern('pudge_meat_hook') },
    { handle: 3, type: 'linear', tStart: 54.0, tEnd: 55.1, srcId: 2, sx: 100, sy: 200, sz: 0, vx: 980, vy: 560, speed: 1200, radius: 275, distance: 1075, team: 2, nameIdx: intern('lina_dragon_slave') },
    { handle: 4, type: 'tracking', tStart: 55.2, tEnd: 56.1, srcId: 6, tgtId: 3, sx: 450, sy: 300, sz: 0, tx: 350, ty: 350, tz: 0, speed: 1000, team: 3, nameIdx: intern('sven_storm_bolt') },
    { handle: 5, type: 'linear', tStart: 58.6, tEnd: 59.8, srcId: 7, sx: 650, sy: 100, sz: 0, vx: -900, vy: -400, speed: 900, radius: 450, distance: 900, team: 3, nameIdx: intern('queenofpain_sonic_wave') },
    { handle: 6, type: 'linear', tStart: 108.0, tEnd: 110.2, srcId: 4, sx: 1650, sy: -1200, sz: 128, vx: 720, vy: -140, speed: 857, radius: 115, distance: 1900, team: 2, nameIdx: intern('mirana_arrow') },
    { handle: 7, type: 'linear', tStart: 111.5, tEnd: 112.7, srcId: 8, sx: 2650, sy: -1450, sz: 64, vx: -850, vy: 120, speed: 1450, radius: 100, distance: 1200, team: 3, nameIdx: intern('pudge_meat_hook') },
    { handle: 8, type: 'tracking', tStart: 113.0, tEnd: 113.8, srcId: 6, tgtId: 1, sx: 2450, sy: -1350, sz: 64, tx: 2350, ty: -1450, tz: 64, speed: 1000, team: 3, nameIdx: intern('sven_storm_bolt') },
    { handle: 9, type: 'linear', tStart: 163.0, tEnd: 164.1, srcId: 2, sx: 4100, sy: 3650, sz: 384, vx: 900, vy: 600, speed: 1200, radius: 275, distance: 1075, team: 2, nameIdx: intern('lina_dragon_slave') },
    { handle: 10, type: 'tracking', tStart: 166.5, tEnd: 167.3, srcId: 208, tgtId: 3, sx: 4250, sy: 3750, sz: 384, tx: 4100, ty: 3650, tz: 384, speed: 750, isAttack: true, team: 3, nameIdx: intern('attack_projectile') },
  ];
  for (const p of projectiles) chunkOf(p.tStart).projectiles.push(p);

  // Scripted pings & tree cuts
  const pings = [
    { t: 44.0, playerId: 2, team: 2, x: 250, y: 200, z: 0, pingType: 0, direct: false },
    { t: 84.0, playerId: 0, team: 2, x: 2400, y: -1500, z: 64, pingType: 1, direct: true },
    { t: 104.0, playerId: 5, team: 3, x: 2400, y: -1500, z: 64, pingType: 1, direct: false },
    { t: 152.0, playerId: 2, team: 2, x: 4250, y: 3750, z: 384, pingType: 0, direct: true },
  ];
  for (const pg of pings) chunkOf(pg.t).pings.push(pg);

  const treeCuts = [
    { t: 22.0, action: 'cut', x: -2100, y: -1200, z: 256 },
    { t: 53.0, action: 'cut', x: 750, y: 1200, z: 256 },
    { t: 109.0, action: 'cut', x: 1850, y: -2200, z: 256 },
    { t: 146.0, action: 'cut', x: 3150, y: 2450, z: 256 },
  ];
  for (const tc of treeCuts) chunkOf(tc.t).trees.push(tc);

  // Scripted timeline & combat events
  const timeline = [
    { t: 57.4, kind: 'first_blood', team: 2, label: 'Lina killed Lion (First Blood)', x: 800, y: 650, z: 128, actor: 'lina', target: 'lion' },
    { t: 60.2, kind: 'kill', team: 3, label: 'Queen of Pain killed Crystal Maiden', x: -450, y: -250, z: 0, actor: 'queenofpain', target: 'crystal_maiden' },
    { t: 106.0, kind: 'roshan', team: 2, label: 'Roshan slain by Juggernaut', x: 2400, y: -1500, z: 64, actor: 'juggernaut' },
    { t: 107.2, kind: 'aegis', team: 2, label: 'Juggernaut picked up Aegis', x: 2400, y: -1500, z: 64, actor: 'juggernaut' },
    { t: 114.6, kind: 'kill', team: 2, label: 'Juggernaut killed Pudge', x: 2600, y: -1450, z: 64, actor: 'juggernaut', target: 'pudge' },
    { t: 116.8, kind: 'kill', team: 2, label: 'Axe killed Earthshaker', x: 2750, y: -1350, z: 64, actor: 'axe', target: 'earthshaker' },
    { t: 132.0, kind: 'building', team: 2, label: 'Destroyed Dire Mid Tier 2 Tower', x: 2500, y: 2100, z: 256, target: 'dota_badguys_tower2_mid' },
    { t: 169.4, kind: 'kill', team: 2, label: 'Lina killed Sven', x: 4300, y: 3850, z: 384, actor: 'lina', target: 'sven' },
    { t: 175.0, kind: 'building', team: 2, label: 'Destroyed Dire Mid Tier 3 Tower', x: 4250, y: 3750, z: 384, target: 'dota_badguys_tower3_mid' },
  ];

  for (const m of timeline) {
    chunkOf(m.t).events.push({
      t: m.t,
      type: m.kind === 'first_blood' || m.kind === 'kill' ? 'death' : m.kind,
      actorIdx: intern(m.actor ? `npc_dota_hero_${m.actor}` : ''),
      targetIdx: intern(m.target || ''),
      abilityIdx: -1,
      x: m.x ?? 0,
      y: m.y ?? 0,
      z: m.z ?? 0,
      team: m.team ?? 0,
    });
  }

  // Generate 5 Hz frames (0.0 .. 180.0s)
  const step = 1 / hz;
  let totalFrames = 0;
  for (let fi = 0; fi <= duration * hz; fi++) {
    const t = r1(fi * step);
    const isDay = t < 95; // Day -> Night transition mid-demo at 1:35 so user sees dynamic lighting!
    const tod = r1(isDay ? 0.35 + (t / 95) * 0.38 : 0.78 + ((t - 95) / 85) * 0.18);
    const rScore = scriptedDeaths.filter((d) => d.team === 2 && d.t <= t).length + 14;
    const dScore = scriptedDeaths.filter((d) => d.team === 3 && d.t <= t).length + 11;

    const entities = [];

    // 1. Heroes
    for (const h of heroSpecs) {
      const death = scriptedDeaths.find((d) => d.heroId === h.id && t >= d.t && t < d.respawnAt);
      const alive = death ? 0 : 1;
      const pos = samplePath(h.path, t);
      const x = alive ? r1(pos.x) : h.team === 2 ? -7000 + h.slot * 90 : 6800 - (h.slot - 5) * 90;
      const y = alive ? r1(pos.y) : h.team === 2 ? -6500 : 6250;
      const z = dotaTerrainZ(x, y);

      // Simulate combat HP dips during river fight (48-62), Roshan clash (108-119), highground siege (162-176)
      const inFight = (t >= 48 && t <= 62) || (t >= 108 && t <= 119) || (t >= 162 && t <= 176);
      const hpRatio = !alive
        ? 0
        : inFight
          ? Math.max(0.22, 0.85 - 0.45 * Math.abs(Math.sin(t * 0.7 + h.id)))
          : Math.min(1, 0.88 + 0.12 * Math.sin(t * 0.2 + h.id));
      const mpRatio = !alive ? 0.3 : Math.max(0.25, 0.9 - 0.35 * Math.abs(Math.cos(t * 0.4 + h.id)));

      // Status flags (BKB during fights, stunned briefly on storm bolt)
      let st = 0;
      if (alive && h.key === 'juggernaut' && t >= 111 && t <= 117) st |= 4; // BKB
      if (alive && h.key === 'sven' && t >= 111 && t <= 116) st |= 4; // BKB
      if (alive && h.key === 'axe' && t >= 56 && t <= 58) st |= 1; // Stunned
      if (alive && h.key === 'mirana' && t >= 76 && t <= 84) st |= 8 | 64; // Invis / Smoke

      const act = !alive ? 4 : inFight && Math.sin(t * 3 + h.id) > 0.5 ? 3 : inFight ? 2 : pos.moving ? 1 : 0;

      // Visibility bitmask: bit 2 (4) Radiant, bit 3 (8) Dire
      let vis = h.team === 2 ? 4 : 8;
      if (inFight || Math.hypot(x, y) < 2600 || (t > 95 && t < 125)) vis = 12;

      const netWorth = Math.round((h.slot % 5 < 3 ? 14200 : 6800) + t * (h.team === 2 ? 12.5 : 8.8) + h.id * 180);
      entities.push({
        id: h.id,
        k: 'H',
        n: intern(`npc_dota_hero_${h.key}`),
        tm: h.team,
        x,
        y,
        z,
        yaw: r1(pos.yaw),
        hp: Math.round(h.maxHp * hpRatio),
        mhp: h.maxHp,
        mp: Math.round(h.maxMp * mpRatio),
        mmp: h.maxMp,
        lv: h.lv + (t > 120 ? 1 : 0),
        al: alive,
        vis,
        st,
        act,
        nw: netWorth,
        lh: Math.round((h.slot % 5 < 3 ? 180 : 42) + t * 0.4),
        dn: Math.round(8 + (h.id % 7)),
        kl: (h.id % 4) + (t > 116 && h.team === 2 ? 2 : 0),
        dt: death ? 4 : 2 + (h.id % 3),
        as: 6 + (h.id % 5),
        it: h.items.map((it) => intern(it)),
        ab: h.abilities.map((ab, ai) => [
          intern(ab),
          ai === 3 ? 3 : 4,
          inFight && ai === 3 ? Math.max(0, Math.round((90 - (t % 90)) * 10)) : 0,
        ]),
      });
    }

    // 2. Buildings (with live HP drop on Dire Mid T2 and T3)
    for (const b of buildings) {
      let hp = b.maxHp;
      let alive = 1;
      if (b.entityId === 206) {
        hp = 0;
        alive = 0; // Dire Mid T1 already down
      } else if (b.entityId === 207) {
        if (t >= 132) { hp = 0; alive = 0; }
        else if (t >= 120) { hp = Math.round(b.maxHp * (1 - (t - 120) / 12)); }
      } else if (b.entityId === 208) {
        if (t >= 175) { hp = 0; alive = 0; }
        else if (t >= 158) { hp = Math.round(b.maxHp * (1 - (t - 158) / 17)); }
      }
      entities.push({
        id: b.entityId,
        k: 'B',
        n: intern(b.name),
        tm: b.team,
        x: b.x,
        y: b.y,
        z: b.z,
        yaw: b.yaw,
        hp,
        mhp: b.maxHp,
        al: alive,
        vis: 12,
      });
    }

    // 3. Marching Lane Creeps along Mid, Top, Bot lanes
    const waveCycle = t % 30;
    const laneProgress = Math.min(1, waveCycle / 26);
    for (let c = 0; c < 4; c++) {
      // Mid Radiant wave
      const rmx = lerp(-4300, 1200 + t * 14, laneProgress) - c * 110;
      const rmy = lerp(-3900, 1000 + t * 12, laneProgress) - c * 110;
      entities.push({
        id: 400 + c, k: 'C', n: intern(c === 3 ? 'npc_dota_creep_goodguys_ranged' : 'npc_dota_creep_goodguys_melee'),
        tm: 2, x: r1(rmx), y: r1(rmy), z: dotaTerrainZ(rmx, rmy), yaw: 45,
        hp: c === 3 ? 300 : 550, mhp: c === 3 ? 300 : 550, al: 1, vis: 12, act: 1,
      });
      // Mid Dire wave
      const dmx = lerp(4100, 1450 + t * 14, laneProgress) + c * 110;
      const dmy = lerp(3600, 1250 + t * 12, laneProgress) + c * 110;
      entities.push({
        id: 420 + c, k: 'C', n: intern(c === 3 ? 'npc_dota_creep_badguys_ranged' : 'npc_dota_creep_badguys_melee'),
        tm: 3, x: r1(dmx), y: r1(dmy), z: dotaTerrainZ(dmx, dmy), yaw: 225,
        hp: c === 3 ? 300 : 550, mhp: c === 3 ? 300 : 550, al: 1, vis: 12, act: 1,
      });
    }

    // 4. Roshan (alive in pit until t=106)
    if (t < 106) {
      const rHp = t < 88 ? 8500 : Math.max(0, Math.round(8500 * (1 - (t - 88) / 18)));
      entities.push({
        id: 601, k: 'N', n: intern('npc_dota_roshan'), tm: 4,
        x: 2400, y: -1500, z: 64, yaw: 135, hp: rHp, mhp: 8500, al: 1, vis: t > 85 ? 12 : 4, act: t > 88 ? 2 : 0,
      });
    }

    // 5. Couriers flying supplies
    const cProg = (Math.sin(t * 0.08) + 1) / 2;
    const rcx = lerp(-6800, -1400, cProg);
    const rcy = lerp(-6200, -1200, cProg);
    entities.push({
      id: 701, k: 'K', n: intern('npc_dota_courier'), tm: 2,
      x: r1(rcx), y: r1(rcy), z: dotaTerrainZ(rcx, rcy) + 120, yaw: 45,
      hp: 150, mhp: 150, al: 1, vis: 4, st: 128, act: 1,
    });

    // 6. Active Wards
    for (const w of wards) {
      if (t >= w.from && t <= w.to) {
        entities.push({
          id: w.id, k: 'W', n: intern(w.kind), tm: w.team,
          x: w.x, y: w.y, z: dotaTerrainZ(w.x, w.y), yaw: 0,
          hp: 200, mhp: 200, al: 1, vis: w.team === 2 ? 4 : 8,
        });
      }
    }

    // 7. River Power Rune (Double Damage at top river until t=46)
    if (t < 46) {
      entities.push({
        id: 901, k: 'R', n: intern('rune_doubledamage'), tm: 4,
        x: -1650, y: 1150, z: 0, yaw: 0, hp: 1, mhp: 1, al: 1, vis: 12,
      });
    }

    chunkOf(t).frames.push({ t, day: isDay, tod, rScore, dScore, entities });
    totalFrames++;
  }

  const chunkEntries = [];
  for (const c of chunks) {
    const fileName = `chunks/chunk_${String(c.index).padStart(3, '0')}.json.gz`;
    await writeFile(join(outDir, fileName), gzipSync(JSON.stringify(c)));
    chunkEntries.push({
      index: c.index,
      from: c.frames[0]?.t ?? c.from,
      to: c.frames[c.frames.length - 1]?.t ?? c.to,
      frames: c.frames.length,
      file: fileName,
    });
  }

  const manifest = {
    schema: 'dota2-3d-replay/v1',
    matchId: 9900003001,
    mapName: 'dota (3D Showcase Demo)',
    gameMode: 22,
    gameWinner: 2,
    startTime: 0,
    endTime: duration,
    duration,
    gameStartRaw: 0,
    tickInterval: 1 / 30,
    sampleHz: hz,
    chunkDurationSec: chunkSec,
    hasFull3D: true,
    hasVisionMask: true,
    worldBounds: { minX: -7200, maxX: 7000, minY: -6700, maxY: 6400, minZ: 0, maxZ: 504 },
    heroes: heroSpecs.map((h) => ({
      entityId: h.id,
      key: h.key,
      npcName: `npc_dota_hero_${h.key}`,
      playerId: h.slot,
      playerSlot: h.slot,
      playerName: h.name,
      team: h.team,
      heroId: h.heroId,
    })),
    buildings,
    stringTable: strings,
    chunks: chunkEntries,
    timeline,
    goldGraph: [
      { minute: 0, radiant: 52500, dire: 51800, lead: 700 },
      { minute: 1, radiant: 56200, dire: 53900, lead: 2300 },
      { minute: 2, radiant: 63400, dire: 55100, lead: 8300 },
      { minute: 3, radiant: 71800, dire: 57200, lead: 14600 },
    ],
    stats: {
      totalFrames,
      totalEntitiesTracked: 54,
      projectileCount: projectiles.length,
      combatEventCount: timeline.length,
      pingCount: pings.length,
      treeEventCount: treeCuts.length,
      sourceFormat: 'demo_3d_synthetic',
      extractedAt: new Date().toISOString(),
    },
  };

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return demoId;
}

/**
 * Converts an existing `dota2.ai/match-trace@1` `.json.gz` file into a playable `dota2-3d-replay/v1` folder.
 * Useful for testing with real recorded Dota 2 match data (e.g. match 9100904020) when no raw .dem is on hand.
 */
export async function importDota2AiTrace(traceGzPath, replaysDir) {
  if (!existsSync(traceGzPath)) return null;
  const raw = JSON.parse(gunzipSync(await readFile(traceGzPath)).toString('utf8'));
  if (raw?.schema !== 'dota2.ai/match-trace@1' || !Array.isArray(raw.heroes)) return null;

  const replayId = `match-${raw.match_id}-trace`;
  const outDir = join(replaysDir, replayId);
  const manifestPath = join(outDir, 'manifest.json');
  if (existsSync(manifestPath)) return replayId;

  await mkdir(join(outDir, 'chunks'), { recursive: true });

  const strings = [];
  const strMap = new Map();
  const intern = (s) => {
    if (!s) return -1;
    if (strMap.has(s)) return strMap.get(s);
    const idx = strings.length;
    strings.push(s);
    strMap.set(s, idx);
    return idx;
  };

  const t0 = raw.t0 ?? 0;
  const n = raw.n ?? 0;
  const endT = t0 + Math.max(0, n - 1);
  const chunkSec = 30;
  const totalChunks = Math.max(1, Math.ceil((endT - t0 + 1) / chunkSec));

  const chunks = Array.from({ length: totalChunks }, (_, idx) => ({
    index: idx,
    from: t0 + idx * chunkSec,
    to: Math.min(endT, t0 + (idx + 1) * chunkSec),
    frames: [],
    projectiles: [],
    events: [],
    pings: [],
    trees: [],
  }));
  const chunkOf = (t) => chunks[Math.max(0, Math.min(totalChunks - 1, Math.floor((t - t0) / chunkSec)))];

  const buildings = standardBuildings();
  const heroes = raw.heroes.map((h, i) => ({
    entityId: i + 1,
    key: h.key,
    npcName: h.npc || `npc_dota_hero_${h.key}`,
    playerId: h.player_index ?? i,
    playerSlot: h.player_index ?? i,
    playerName: h.key.replace(/_/g, ' '),
    team: h.team,
    heroId: 0,
  }));

  // Map deaths and buildings to timeline
  const timeline = [];
  const nameAt = (i) => (i >= 0 ? raw.names?.[i] ?? '' : '');
  const deathsBySec = new Map();
  for (const d of raw.deaths ?? []) {
    const t = r1(d[0]);
    const victim = nameAt(d[1]);
    const killer = nameAt(d[2]);
    const vIdx = raw.heroes.findIndex((h) => h.npc === victim || `npc_dota_hero_${h.key.replace(/_/g, '')}` === victim.replace(/_/g, ''));
    const kIdx = raw.heroes.findIndex((h) => h.npc === killer || `npc_dota_hero_${h.key.replace(/_/g, '')}` === killer.replace(/_/g, ''));
    const team = kIdx >= 0 ? raw.heroes[kIdx].team : vIdx >= 0 ? (raw.heroes[vIdx].team === 2 ? 3 : 2) : 0;
    const secIdx = Math.max(0, Math.min(n - 1, Math.round(t) - t0));
    const vx = vIdx >= 0 ? raw.states[vIdx]?.x?.[secIdx] ?? 0 : 0;
    const vy = vIdx >= 0 ? raw.states[vIdx]?.y?.[secIdx] ?? 0 : 0;
    const vz = dotaTerrainZ(vx, vy);
    timeline.push({
      t,
      kind: 'kill',
      team,
      label: `${killer.replace(/^npc_dota_hero_/, '')} killed ${victim.replace(/^npc_dota_hero_/, '')}`,
      x: vx,
      y: vy,
      z: vz,
      actor: killer.replace(/^npc_dota_hero_/, ''),
      target: victim.replace(/^npc_dota_hero_/, ''),
    });
    chunkOf(t).events.push({
      t,
      type: 'death',
      actorIdx: intern(killer),
      targetIdx: intern(victim),
      abilityIdx: -1,
      x: vx,
      y: vy,
      z: vz,
      team,
    });
    const sec = Math.floor(t);
    deathsBySec.set(sec, [...(deathsBySec.get(sec) ?? []), team]);
  }

  for (const c of raw.casts ?? []) {
    const t = r1(c[0]);
    const actor = nameAt(c[1]);
    const ab = nameAt(c[2]);
    const tgt = nameAt(c[3]);
    const aIdx = raw.heroes.findIndex((h) => h.npc === actor || `npc_dota_hero_${h.key.replace(/_/g, '')}` === actor.replace(/_/g, ''));
    const secIdx = Math.max(0, Math.min(n - 1, Math.round(t) - t0));
    const ax = aIdx >= 0 ? raw.states[aIdx]?.x?.[secIdx] ?? 0 : 0;
    const ay = aIdx >= 0 ? raw.states[aIdx]?.y?.[secIdx] ?? 0 : 0;
    chunkOf(t).events.push({
      t,
      type: 'ability',
      actorIdx: intern(actor),
      targetIdx: intern(tgt),
      abilityIdx: intern(ab),
      x: ax,
      y: ay,
      z: dotaTerrainZ(ax, ay),
      team: aIdx >= 0 ? raw.heroes[aIdx].team : 0,
    });
  }

  let rScore = 0;
  let dScore = 0;
  const lastYaw = new Array(heroes.length).fill(0);

  for (let i = 0; i < n; i++) {
    const t = t0 + i;
    for (const tm of deathsBySec.get(t) ?? []) {
      if (tm === 2) rScore++;
      else if (tm === 3) dScore++;
    }
    const entities = [];
    for (let h = 0; h < heroes.length; h++) {
      const st = raw.states[h];
      const x = st?.x?.[i];
      const y = st?.y?.[i];
      if (x == null || y == null) continue;
      const prevX = i > 0 ? st.x[i - 1] : null;
      const prevY = i > 0 ? st.y[i - 1] : null;
      let moving = false;
      if (prevX != null && prevY != null && Math.hypot(x - prevX, y - prevY) > 18) {
        moving = true;
        lastYaw[h] = (((Math.atan2(y - prevY, x - prevX) * 180) / Math.PI) % 360 + 360) % 360;
      }
      const alive = st.alive?.[i] === 1 ? 1 : 0;
      const minIdx = Math.max(0, Math.floor(t / 60));
      const nw = raw.net_worth?.[h]?.[minIdx] ?? 0;

      // Held items at time t
      const heldItems = [];
      for (const [itemName, entry] of Object.entries(raw.items?.[h] ?? {})) {
        if ((entry.held ?? []).some(([a, b]) => a <= t && t < b)) {
          heldItems.push(intern(itemName));
          if (heldItems.length >= 6) break;
        }
      }
      // Abilities at time t
      const abList = [];
      for (const [abName, entry] of Object.entries(raw.abilities?.[h] ?? {})) {
        let lv = 0;
        for (const [at, l] of entry.levels ?? []) {
          if (at <= t) lv = l;
        }
        if (lv <= 0) continue;
        const cdIv = (entry.cd ?? []).find(([a, b]) => a <= t && t < b);
        const cdRem = cdIv ? Math.max(0, (typeof cdIv[2] === 'number' ? cdIv[2] - (t - cdIv[0]) : cdIv[1] - t)) : 0;
        abList.push([intern(abName), lv, Math.round(cdRem * 10)]);
        if (abList.length >= 6) break;
      }

      entities.push({
        id: heroes[h].entityId,
        k: 'H',
        n: intern(heroes[h].npcName),
        tm: heroes[h].team,
        x,
        y,
        z: dotaTerrainZ(x, y),
        yaw: r1(lastYaw[h]),
        hp: st.hp?.[i] ?? 0,
        mhp: st.max_hp?.[i] ?? 1000,
        mp: st.mana?.[i] ?? 0,
        mmp: Math.max(st.mana?.[i] ?? 0, 500),
        lv: st.level?.[i] ?? 1,
        al: alive,
        vis: 12,
        act: !alive ? 4 : moving ? 1 : 0,
        nw,
        it: heldItems,
        ab: abList,
      });
    }

    // Active wards from trace
    (raw.wards ?? []).forEach(([from, to, team, kind, wx, wy], wi) => {
      if ((from == null || from <= t) && (to == null || to > t)) {
        entities.push({
          id: 800 + wi,
          k: 'W',
          n: intern(kind === 'o' ? 'observer_ward' : 'sentry_ward'),
          tm: team,
          x: wx,
          y: wy,
          z: dotaTerrainZ(wx, wy),
          yaw: 0,
          hp: 200,
          mhp: 200,
          al: 1,
          vis: team === 2 ? 4 : 8,
        });
      }
    });

    // Buildings snapshot
    for (const b of buildings) {
      entities.push({
        id: b.entityId,
        k: 'B',
        n: intern(b.name),
        tm: b.team,
        x: b.x,
        y: b.y,
        z: b.z,
        yaw: b.yaw,
        hp: b.maxHp,
        mhp: b.maxHp,
        al: 1,
        vis: 12,
      });
    }

    const isDay = t < 0 ? true : Math.floor(t / 300) % 2 === 0;
    chunkOf(t).frames.push({ t, day: isDay, tod: isDay ? 0.5 : 0.9, rScore, dScore, entities });
  }

  const chunkEntries = [];
  for (const c of chunks) {
    if (!c.frames.length) continue;
    const fileName = `chunks/chunk_${String(c.index).padStart(3, '0')}.json.gz`;
    await writeFile(join(outDir, fileName), gzipSync(JSON.stringify(c)));
    chunkEntries.push({
      index: c.index,
      from: c.frames[0].t,
      to: c.frames[c.frames.length - 1].t,
      frames: c.frames.length,
      file: fileName,
    });
  }

  // Gold lead graph from trace.net_worth
  const goldGraph = [];
  if (Array.isArray(raw.net_worth)) {
    const maxMins = Math.max(...raw.net_worth.map((g) => (Array.isArray(g) ? g.length : 0)));
    for (let m = 0; m < maxMins; m++) {
      let rSum = 0;
      let dSum = 0;
      raw.heroes.forEach((h, hi) => {
        const v = raw.net_worth[hi]?.[m] ?? 0;
        if (h.team === 2) rSum += v;
        else dSum += v;
      });
      goldGraph.push({ minute: m, radiant: rSum, dire: dSum, lead: rSum - dSum });
    }
  }

  const manifest = {
    schema: 'dota2-3d-replay/v1',
    matchId: raw.match_id,
    mapName: 'dota (Imported Real Match Trace)',
    gameMode: 22,
    gameWinner: 0,
    startTime: t0,
    endTime: endT,
    duration: endT - t0,
    gameStartRaw: 0,
    tickInterval: 1 / 30,
    sampleHz: 1,
    chunkDurationSec: chunkSec,
    hasFull3D: false, // Z estimated from terrain heightfield until raw .dem is parsed
    hasVisionMask: false,
    worldBounds: { minX: -7200, maxX: 7000, minY: -6700, maxY: 6400, minZ: 0, maxZ: 384 },
    heroes,
    buildings,
    stringTable: strings,
    chunks: chunkEntries,
    timeline: timeline.sort((a, b) => a.t - b.t),
    goldGraph,
    stats: {
      totalFrames: n,
      totalEntitiesTracked: heroes.length + buildings.length,
      projectileCount: 0,
      combatEventCount: (raw.casts?.length ?? 0) + (raw.deaths?.length ?? 0),
      pingCount: 0,
      treeEventCount: 0,
      sourceFormat: 'dota2ai_trace_imported',
      extractedAt: new Date().toISOString(),
    },
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return replayId;
}

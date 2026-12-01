// Run from web/: node --experimental-strip-types --test tests/replay-audio.test.mjs
// Exercises replay-event -> sound-event matching, multi-shard isolation, and spatial culling.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';

// The constructor registers autoplay-unlock listeners on `document`.
globalThis.document ??= { addEventListener() {}, removeEventListener() {} };

let ReplayAudioSystem;

before(async () => {
  ({ ReplayAudioSystem } = await import('../src/engine/ReplayAudio.ts'));
});

/** Feed synthetic shards into the private index/resolve pair used by playback. */
function system(shards) {
  const audio = new ReplayAudioSystem('/assets/audio/');
  for (const [name, events] of Object.entries(shards)) {
    audio.indexShard(name, { schema: 'test', name, events });
  }
  return audio;
}

const LINA = {
  'Hero_Lina.attack': { clips: ['a.ogg'], volume: 1 },
  'Hero_Lina.PreAttack': { clips: ['p.ogg'], volume: 1 },
  'Hero_Lina.ProjectileImpact': { clips: ['pi.ogg'], volume: 1 },
  'Hero_Lina.DragonSlave': { clips: ['d.ogg'], volume: 1, distance_max: 2100 },
  'Hero_Lina.DragonSlave.Cast': { clips: ['clips/sounds/null.ogg'], volume: 0 },
  'Hero_Lina.DragonSlave.FireHair': { clips: ['fh.ogg'], volume: 1 },
  'Hero_Lina.Death': { clips: ['death.ogg'], volume: 0.6 },
};

const SVEN = {
  'Hero_Sven.Attack': { clips: ['sven_a.ogg'], volume: 1 },
  'Hero_Sven.GodsStrength.Attack': { clips: ['sven_gs_a.ogg'], volume: 1 },
  'Hero_Sven.Layer.GodsStrength': { clips: ['sven_gs.ogg'], volume: 1 },
};

const HUSKAR = {
  'Hero_Huskar.PreAttack': { clips: ['huskar_pre.ogg'], volume: 1 },
};

const BEASTMASTER = {
  'Beastmaster_Boar.Attack': { clips: ['boar.ogg'], volume: 1 },
  'Hero_Beastmaster.Attack': { clips: ['bm.ogg'], volume: 1 },
};

const PUDGE = {
  'Hero_Pudge.Attack': { clips: ['pudge_a.ogg'], volume: 1 },
  'Hero_Pudge.AttackHookExtend': { clips: ['hook.ogg'], volume: 1 },
  'Hero_Pudge.Dismember': { clips: ['dismember.ogg'], volume: 1 },
  'Hero_Pudge.Dismember.Cast.Arcana': { clips: ['dismember_arcana.ogg'], volume: 1 },
};

const JUGGERNAUT = {
  'Hero_Juggernaut.Attack': { clips: ['jug_a.ogg'], volume: 1 },
  'Hero_Juggernaut.BladeFuryStart': { clips: ['bf_start.ogg'], volume: 1 },
  'Hero_Juggernaut.BladeFury.Impact': { clips: ['bf_imp.ogg'], volume: 1 },
  'Hero_Juggernaut.BladeFuryStop': { clips: ['bf_stop.ogg'], volume: 1 },
};

const QOP = {
  'Hero_QueenOfPain.Attack': { clips: ['qop_a.ogg'], volume: 1 },
  'Hero_QueenOfPain.Blink_out': { clips: ['blink_out.ogg'], volume: 1 },
  'Hero_QueenOfPain.Blink_out.Arcana': { clips: ['blink_out_arc.ogg'], volume: 1 },
  'Hero_QueenOfPain.Blink_in': { clips: ['blink_in.ogg'], volume: 1 },
};

const MIRANA = {
  'Hero_Mirana.Attack': { clips: ['mirana_a.ogg'], volume: 1 },
  'Ability.MoonlightShadow': { clips: ['moonlight.ogg'], volume: 1 },
};

const EARTHSHAKER = {
  'Hero_EarthShaker.Attack': { clips: ['es_a.ogg'], volume: 1 },
  'Hero_EarthShaker.Totem': { clips: ['totem.ogg'], volume: 1 },
  'Hero_EarthShaker.Totem.Attack': { clips: ['totem_a.ogg'], volume: 1 },
};

const KUNKKA = {
  'Ability.Ghostship': { clips: ['ship.ogg'], volume: 1 },
  'Ability.Ghostship.Cannon.Fire': { clips: ['cannon.ogg'], volume: 1 },
  'Ability.XMarksTheSpot.Return': { clips: ['xret.ogg'], volume: 1 },
};

const GAMEPLAY = {
  'Ability.LagunaBlade': { clips: ['laguna.ogg'], volume: 1 },
  'Hero_DoomBringer.ScorchedEarthAura': { clips: ['earth.ogg'], volume: 1 },
  'Building_Generic.Destruction': { clips: ['tower.ogg'], volume: 1 },
  'Building_RadiantTower.Destruction': { clips: ['rad_tower.ogg'], volume: 1 },
  'Building_DireTower.Destruction': { clips: ['dire_tower.ogg'], volume: 1 },
  'Radiant.ancient.Destruction': { clips: ['rad_anc.ogg'], volume: 1 },
  'Roshan.Death': { clips: ['rosh.ogg'], volume: 1 },
  'Rune.Invis': { clips: ['rune_invis.ogg'], volume: 1 },
  'Rune.Haste': { clips: ['rune_haste.ogg'], volume: 1 },
  'General.RunePickUp': { clips: ['rune_pick.ogg'], volume: 1 },
  'Portal.Hero_Appear': { clips: ['tp_appear.ogg'], volume: 1 },
  'Portal.Loop_Appear': { clips: ['tp_loop.ogg'], volume: 0.5 },
};

const CREEPS = {
  'Miniboss.Tormenter.Death': { clips: ['tormentor.ogg'], volume: 1 },
};

const ITEMS = {
  'DOTA_Item.BlackKingBar.Activate': { clips: ['bkb.ogg'], volume: 1 },
  'DOTA_Item.BlinkDagger.Activate': { clips: ['blink.ogg'], volume: 1 },
  'DOTA_Item.BlinkDagger.NailedIt': { clips: ['blink_nailed.ogg'], volume: 1 },
  'DOTA_Item.HealingSalve.Activate': { clips: ['salve.ogg'], volume: 1 },
  'DOTA_Item.InvisibilitySword.Activate': { clips: ['sb.ogg'], volume: 1 },
  'DOTA_Item.SilverEdge.Target': { clips: ['se_hit.ogg'], volume: 1 },
  'DOTA_Item.Dagon.Activate': { clips: ['dagon.ogg'], volume: 1 },
  'DOTA_Item.Dagon5.Target': { clips: ['dagon5_hit.ogg'], volume: 1 },
  'DOTA_Item.BladeMail.Deactivate': { clips: ['clips/sounds/null.ogg'], volume: 0.75 },
  'DOTA_Item.SmokeOfDeceit.Activate': { clips: ['smoke.ogg'], volume: 1 },
  'Item.AbyssalBlade.Blink': { clips: ['abyssal_blink.ogg'], volume: 1 },
  'Item.LotusOrb.Target': { clips: ['lotus_cast.ogg'], volume: 1 },
  'Item.LotusOrb.Activate': { clips: ['lotus_act.ogg'], volume: 1 },
  'Item.Gleipnir.Cast': { clips: ['gleipnir.ogg'], volume: 1 },
  'item_outworld_staff': { clips: ['outworld_staff.ogg'], volume: 1 },
  'item_mana_draught.cast': { clips: ['mana_draught.ogg'], volume: 1 },
};

test('ability cast resolves inside the hero shard and skips volume-0 / null clips', () => {
  const audio = system({ lina: LINA });
  const entry = audio.resolve('dragonslave', ['Cast', 'cast'], 'lina');
  assert.equal(entry?.name, 'Hero_Lina.DragonSlave');
});

test('hero prefix is stripped before matching', () => {
  const audio = system({ lina: LINA });
  const token = 'linadragonslave'.slice('lina'.length);
  assert.equal(audio.resolve(token, ['Cast', 'cast'], 'lina')?.name, 'Hero_Lina.DragonSlave');
});

test('attack prefers Hero_X.attack over PreAttack, summons, and other heroes', () => {
  const audio = system({
    lina: LINA,
    sven: SVEN,
    huskar: HUSKAR,
    beastmaster: BEASTMASTER,
    earthshaker: EARTHSHAKER,
  });
  assert.equal(audio.resolve('attack', ['Attack'], 'lina')?.name, 'Hero_Lina.attack');
  assert.equal(audio.resolve('attack', ['Attack'], 'sven')?.name, 'Hero_Sven.Attack');
  assert.equal(audio.resolve('attack', ['Attack'], 'earthshaker')?.name, 'Hero_EarthShaker.Attack');
  assert.equal(audio.resolve('attack', ['Attack'], 'beastmaster')?.name, 'Hero_Beastmaster.Attack');
  assert.equal(audio.resolve('attack', ['Attack'], 'huskar')?.name, 'Hero_Huskar.PreAttack');
});

test('death resolves strictly to the dead hero shard and never falls back to Tormentor or Roshan', () => {
  const audio = system({ lina: LINA, sven: SVEN, gameplay: GAMEPLAY, creeps: CREEPS });
  assert.equal(audio.resolve('death', ['Death'], 'lina')?.name, 'Hero_Lina.Death');
  assert.equal(audio.resolve('death', ['Death'], 'sven'), null);
});

test('shared shards back up abilities the hero file does not define', () => {
  const audio = system({ lina: LINA, gameplay: GAMEPLAY });
  assert.equal(audio.resolve('lagunablade', ['Cast', 'cast'], 'lina')?.name, 'Ability.LagunaBlade');
});

test('hand-written spellings fall back to prefix matching', () => {
  const audio = system({ doombringer: {}, gameplay: GAMEPLAY });
  assert.equal(
    audio.resolve('scorchedearth', ['Cast', 'cast'], 'doombringer')?.name,
    'Hero_DoomBringer.ScorchedEarthAura',
  );
});

test('items match on the name without the item_ prefix, including 1-part and alias items', () => {
  const audio = system({ items: ITEMS, gameplay: GAMEPLAY });
  assert.equal(audio.resolve('blackkingbar', ['Activate', 'Cast'], '')?.name, 'DOTA_Item.BlackKingBar.Activate');
  assert.equal(audio.resolve('blink', ['Activate', 'Cast'], '')?.name, 'DOTA_Item.BlinkDagger.Activate');
  assert.equal(audio.resolve('lotusorb', ['Activate', 'Cast', 'Channel', 'Target'], '', 'item')?.name, 'Item.LotusOrb.Activate');
  assert.equal(audio.resolve('outworldstaff', ['Activate', 'Cast'], '', 'item')?.name, 'item_outworld_staff');
  assert.equal(audio.resolve('manadraught', ['Activate', 'Cast'], '', 'item')?.name, 'item_mana_draught.cast');
  // null.ogg with non-zero volume must be filtered out at index time.
  assert.equal(audio.resolve('blademail', ['Activate', 'Cast'], '', 'item'), null);

  const mkFrame = (strings) => ({
    stringOf: (i) => strings[i] ?? '',
    heroKeyOf: () => undefined,
    toScene: (x, y, z) => ({ x, y, z }),
    listener: { x: 0, y: 8, z: 0, fx: 0, fy: 0, fz: -1 },
  });
  for (const [item, want] of [
    ['item_flask', 'DOTA_Item.HealingSalve.Activate'],
    ['item_silver_edge', 'DOTA_Item.InvisibilitySword.Activate'],
    ['item_dagon_5', 'DOTA_Item.Dagon.Activate'],
    ['item_gungir', 'Item.Gleipnir.Cast'],
    ['item_tpscroll', 'Portal.Loop_Appear'],
  ]) {
    const match = audio.resolveSpatial(
      { t: 1, type: 'item', actorIdx: 0, targetIdx: -1, abilityIdx: 1, x: 0, y: 0, z: 0 },
      mkFrame(['npc_dota_hero_lina', item]),
    );
    assert.equal(match?.name, want);
  }
});

test('base spell sounds beat arcana, impact, stop, cannon, and shared-shard collisions', () => {
  const audio = system({
    pudge: PUDGE,
    juggernaut: JUGGERNAUT,
    queenofpain: QOP,
    mirana: MIRANA,
    earthshaker: EARTHSHAKER,
    kunkka: KUNKKA,
    lina: LINA,
    gameplay: GAMEPLAY,
    items: ITEMS,
    creeps: CREEPS,
  });

  const resolveAb = (actor, ability) =>
    audio.resolveSpatial(
      { t: 1, type: 'ability', actorIdx: 0, targetIdx: -1, abilityIdx: 1, x: 0, y: 0, z: 0 },
      {
        stringOf: (i) => (i === 0 ? actor : ability),
        // Intentionally return a colliding wrong hero for entityId=0 to prove actorIdx uses stringOf!
        heroKeyOf: () => 'sven',
        toScene: (x, y, z) => ({ x, y, z }),
        listener: { x: 0, y: 8, z: 0, fx: 0, fy: 0, fz: -1 },
      },
    );

  assert.equal(resolveAb('npc_dota_hero_pudge', 'pudge_dismember')?.name, 'Hero_Pudge.Dismember');
  assert.equal(resolveAb('npc_dota_hero_pudge', 'pudge_meat_hook')?.name, 'Hero_Pudge.AttackHookExtend');
  assert.equal(resolveAb('npc_dota_hero_juggernaut', 'juggernaut_blade_fury')?.name, 'Hero_Juggernaut.BladeFuryStart');
  assert.equal(resolveAb('npc_dota_hero_queenofpain', 'queenofpain_blink')?.name, 'Hero_QueenOfPain.Blink_out');
  assert.equal(resolveAb('npc_dota_hero_mirana', 'mirana_invis')?.name, 'Ability.MoonlightShadow');
  assert.equal(resolveAb('npc_dota_hero_earthshaker', 'earthshaker_enchant_totem')?.name, 'Hero_EarthShaker.Totem');
  assert.equal(resolveAb('npc_dota_hero_kunkka', 'kunkka_ghostship')?.name, 'Ability.Ghostship');
  assert.equal(resolveAb('npc_dota_hero_kunkka', 'kunkka_return')?.name, 'Ability.XMarksTheSpot.Return');
  // Stolen spell: Rubick casting Lina's Dragon Slave resolves inside Lina's shard.
  assert.equal(resolveAb('npc_dota_hero_rubick', 'lina_dragon_slave')?.name, 'Hero_Lina.DragonSlave');
});

test('spatial death, building, roshan, tormentor, rune, smoke, and teleport events resolve properly', () => {
  const audio = system({ lina: LINA, sven: SVEN, gameplay: GAMEPLAY, creeps: CREEPS, items: ITEMS });
  const resolveEv = (ev, strings) =>
    audio.resolveSpatial(ev, {
      stringOf: (i) => strings[i] ?? '',
      heroKeyOf: () => 'sven',
      toScene: (x, y, z) => ({ x, y, z }),
      listener: { x: 0, y: 8, z: 0, fx: 0, fy: 0, fz: -1 },
    });

  assert.equal(
    resolveEv(
      { t: 10, type: 'death', actorIdx: 0, targetIdx: 1, abilityIdx: -1, x: 0, y: 0, z: 0 },
      ['npc_dota_hero_sven', 'npc_dota_hero_lina'],
    )?.name,
    'Hero_Lina.Death',
  );
  assert.equal(
    resolveEv(
      { t: 10, type: 'building', actorIdx: -1, targetIdx: 0, abilityIdx: -1, x: 0, y: 0, z: 0 },
      ['npc_dota_goodguys_tower1_mid'],
    )?.name,
    'Building_RadiantTower.Destruction',
  );
  assert.equal(
    resolveEv(
      { t: 10, type: 'building', actorIdx: -1, targetIdx: 0, abilityIdx: -1, x: 0, y: 0, z: 0 },
      ['npc_dota_goodguys_fort'],
    )?.name,
    'Radiant.ancient.Destruction',
  );
  assert.equal(
    resolveEv({ t: 10, type: 'roshan', actorIdx: -1, targetIdx: -1, abilityIdx: -1, x: 0, y: 0, z: 0 }, [])?.name,
    'Roshan.Death',
  );
  assert.equal(
    resolveEv({ t: 10, type: 'tormentor', actorIdx: -1, targetIdx: -1, abilityIdx: -1, x: 0, y: 0, z: 0 }, [])?.name,
    'Miniboss.Tormenter.Death',
  );
  assert.equal(
    resolveEv({ t: 10, type: 'teleport', actorIdx: -1, targetIdx: -1, abilityIdx: -1, x: 0, y: 0, z: 0 }, [])?.name,
    'Portal.Hero_Appear',
  );
  assert.equal(
    resolveEv({ t: 10, type: 'rune', actorIdx: -1, targetIdx: -1, abilityIdx: -1, value: 1, x: 0, y: 0, z: 0 }, [])
      ?.name,
    'Rune.Haste',
  );
  assert.equal(
    resolveEv(
      { t: 10, type: 'smoke', actorIdx: 0, targetIdx: -1, abilityIdx: 1, x: 0, y: 0, z: 0 },
      ['npc_dota_hero_lina', 'item_smoke_of_deceit'],
    )?.name,
    'DOTA_Item.SmokeOfDeceit.Activate',
  );
});

test('off-screen distance culling happens before debounce and on-screen RTS events stay audible', () => {
  const audio = system({ lina: LINA });
  const loadedClips = [];
  audio.ctx = { state: 'running', listener: { setPosition() {}, setOrientation() {} } };
  audio.master = {};
  audio.enabled = true;
  audio.loadBuffer = async (clip) => {
    loadedClips.push(clip);
    return null;
  };
  audio.updateListener({ x: 0, y: 8, z: 0, fx: 0, fy: 0, fz: -1, cameraDistance: 58 });

  const def = LINA['Hero_Lina.DragonSlave'];
  // Far off-screen cast (120 scene units away) must be culled AND not block the on-screen cast.
  audio.playDef(def, { x: 120, y: 2, z: 0 }, 'Hero_Lina.DragonSlave');
  assert.equal(loadedClips.length, 0);

  // On-screen cast (15 scene units from ground focus point) must play immediately.
  audio.playDef(def, { x: 15, y: 2, z: 0 }, 'Hero_Lina.DragonSlave');
  assert.equal(loadedClips.length, 1);
});

test('unknown abilities stay silent instead of matching something random', () => {
  const audio = system({ lina: LINA, gameplay: GAMEPLAY, items: ITEMS });
  assert.equal(audio.resolve('arcaneboots', ['Activate', 'Cast'], ''), null);
  assert.equal(audio.resolve('zz', ['Cast'], 'lina'), null);
});

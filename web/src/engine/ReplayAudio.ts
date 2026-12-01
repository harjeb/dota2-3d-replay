/**
 * Replay audio: plays the game's own Source 2 sounds for the events in a replay.
 *
 * A `.dem` replay has **no audio track**, so nothing here is "decoded" from the replay.
 * Dota 2's client plays sounds locally, driven by gameplay events, and the same thing
 * happens here: `extractor/` already emits `SpatialEvent` rows (ability/item casts,
 * deaths, objectives, runes, teleports) and `ProjectileEvent` rows (ranged attacks)
 * with world positions, and this class maps those to `soundevents` entries and plays
 * the referenced clip through WebAudio.
 *
 * Asset side (see `scripts/extract_vpk_audio.py`):
 *   /assets/audio/audio_manifest.json      index: shard list, codec, counts
 *   /assets/audio/sfx/<shard>.json         `sound event name -> { clips, volume, ... }`
 *   /assets/audio/clips/sounds/**.ogg      Opus clips, VPK path preserved
 *
 * A shard is one `soundevents/*.vsndevts` file: one per hero (`lina`), plus the shared
 * `gameplay` / `items` / `creeps` / `dota` shards. Only the shards a match needs are
 * fetched, so a 10-hero replay pulls ~10 hero shards (~0.3 MB of JSON, ~15 MB of clips).
 */

import type { InterpolatedState, SpatialEvent } from './types';

const DEFAULT_BASE_URL = '/assets/audio/';
const SHARED_SHARDS = ['gameplay', 'items', 'creeps', 'dota'] as const;
const SHARED_SHARD_SET = new Set<string>(SHARED_SHARDS);
/** Simultaneous voices. A teamfight can fire ~80 events/s; past this it just turns to mush. */
const MAX_VOICES = 24;
/** Same sound event twice within this window is dropped (duplicate combat-log rows). */
const MIN_REPLAY_INTERVAL_MS = 45;
/** Scene units per Dota world unit (`MapTransformConfig.scale`). */
const SCENE_SCALE = 0.01;
/** Distance attenuation in scene units: ~1000 Dota units from screen center stays near full level. */
const REF_DISTANCE = 10;
/** Minimum seconds between melee swing sounds per hero entity. */
const MELEE_ATTACK_COOLDOWN_S = 0.5;

export interface AudioEventDef {
  clips: string[];
  volume?: number;
  volume_rand_min?: number;
  volume_rand_max?: number;
  pitch?: number;
  pitch_rand_min?: number;
  pitch_rand_max?: number;
  /** Source 2 dB class; the extraction step also derives `distance_max` from it. */
  soundlevel?: number;
  /** Audible radius in Dota world units. */
  distance_max?: number;
  /** `dota_src1_3d` (positional), `dota_src1_2d` / `dota_update_default` (screen-space). */
  type?: string;
}

interface AudioShard {
  schema: string;
  name: string;
  events: Record<string, AudioEventDef>;
}

interface ShardEntry {
  name: string;
  /** Normalized prefix (`parts[0]`, e.g. `herolina`, `ability`, `dotaitem`, `item`). */
  prefix: string;
  /** Primary normalized subject token (`dragonslave`, `blackkingbar`, `attack`, `death`). */
  subject: string;
  /** Trailing normalized action/variant tags (`parts.slice(2)`, or `parts.slice(1)` for `item_x.cast`). */
  tags: string[];
  /** True when event name carries cosmetic/override tags (Arcana, Immortal, TI*, Persona, etc.). */
  cosmetic: boolean;
  /** True when prefix starts with `Hero_` (as opposed to summons like `Beastmaster_Boar`). */
  isHeroPrefix: boolean;
  /** Number of dot-separated parts (2 = base event like `Hero_Lina.DragonSlave`). */
  partCount: number;
  def: AudioEventDef;
  shard: string;
}

interface AudioManifest {
  schema: string;
  codec: string;
  shardDir: string;
  clipDir: string;
  shards: Record<string, { events: number; clips: number; bytes: number }>;
}

export interface AudioFrameContext {
  /** Dota world -> Three.js scene position (same transform the meshes use). */
  toScene: (x: number, y: number, z: number) => { x: number; y: number; z: number };
  /** Hero key (`lina`) for an entity id, when it is a hero. */
  heroKeyOf: (entityId: number) => string | undefined;
  /** `manifest.stringTable[idx]`. */
  stringOf: (idx: number) => string;
  listener: {
    x: number;
    y: number;
    z: number;
    fx: number;
    fy: number;
    fz: number;
    /** Optional camera orbit distance in scene units used to scale RTS culling radius. */
    cameraDistance?: number;
  };
}

export type ResolveMode = 'auto' | 'ability' | 'item' | 'hero_attack' | 'hero_death';

const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Actions to prefer, in order, when several events share a subject token. */
const ACTION_ORDER: Record<'ability' | 'item' | 'death' | 'attack', string[]> = {
  ability: ['Cast', 'Start', 'Channel', 'Launch', 'Throw', 'Fire', 'Activate'],
  item: ['Activate', 'Cast', 'Channel', 'Target'],
  death: ['Death'],
  attack: ['Attack'],
};

/** Suffixes folded directly onto a subject token (`BladeFuryStart`, `Blink_out`, `ShackleshotCast`). */
const CAST_SUFFIXES = ['cast', 'start', 'activate', 'out', 'launch', 'throw', 'channel', 'extend', 'success'];
const HIT_SUFFIXES = ['impact', 'damage', 'hit', 'stun', 'slow', 'bind', 'proc', 'crit', 'tick', 'burn', 'bleed', 'loop'];
const END_SUFFIXES = ['stop', 'end', 'destroy', 'deactivate', 'deactive', 'fail', 'cancel', 'precast', 'post', 'layer', 'nailedit', 'secondary'];

const COSMETIC_TAG_RE = /^(arcana|immortal|persona|automaton|taunt|ti\d+.*|202\d|fp|local|distant|ti\d+layer)$/;
const COSMETIC_SUBSTR_RE = /(arcana|immortal|persona|automaton|taunt|^ti\d+|ti\d+layer)/;

/** Generic non-ability subjects that must not match via substring containment. */
const GENERIC_NON_ABILITY_SUBJECTS = new Set([
  'attack',
  'preattack',
  'projectileimpact',
  'death',
  'footsteps',
  'idle',
  'idleloop',
  'movement',
  'taunt',
  'layer',
  'whoosh',
  'armor',
  'ambient',
  'spawn',
  'grunt',
  'scream',
  'laugh',
]);

/** Well-known Dota internal item names that differ from their soundevent names. */
const ITEM_EVENT_OVERRIDES: Record<string, string[]> = {
  flask: ['DOTA_Item.HealingSalve.Activate'],
  clarity: ['DOTA_Item.ClarityPotion.Activate'],
  dust: ['DOTA_Item.DustOfAppearance.Activate'],
  enchantedmango: ['DOTA_Item.Mango.Activate'],
  faeriefire: ['DOTA_Item.FaerieSpark.Activate'],
  wardobserver: ['DOTA_Item.ObserverWard.Activate'],
  wardsentry: ['DOTA_Item.SentryWard.Activate'],
  warddispenser: ['Item.Wards.Activate', 'DOTA_Item.ObserverWard.Activate'],
  tpscroll: ['Portal.Loop_Appear'],
  travelboots: ['Portal.Loop_Appear'],
  travelboots2: ['Portal.Loop_Appear'],
  invissword: ['DOTA_Item.InvisibilitySword.Activate'],
  silveredge: ['DOTA_Item.InvisibilitySword.Activate'],
  windwaker: ['DOTA_Item.Cyclone.Activate'],
  cyclone: ['DOTA_Item.Cyclone.Activate'],
  ghost: ['DOTA_Item.GhostScepter.Activate'],
  sphere: ['DOTA_Item.LinkensSphere.Activate'],
  crimsonguard: ['DOTA_Item.Buckler.Activate'],
  gungir: ['Item.Gleipnir.Cast'],
  solarcrest: ['Item.StarEmblem.Friendly'],
  ancientjanggo: ['DOTA_Item.DoE.Activate'],
  bootsofbearing: ['DOTA_Item.DoE.Activate'],
  helmofthedominator: ['DOTA_Item.HotD.Activate'],
  helmoftheoverlord: ['DOTA_Item.HotD.Activate'],
  revenantsbrooch: ['Item.Brooch.Cast'],
  wraithpact: ['Item.WraithTotem.Cast'],
  tangosingle: ['DOTA_Item.Tango.Activate'],
  refreshershard: ['DOTA_Item.Refresher.Activate'],
  dagon: ['DOTA_Item.Dagon.Activate'],
  dagon2: ['DOTA_Item.Dagon.Activate'],
  dagon3: ['DOTA_Item.Dagon.Activate'],
  dagon4: ['DOTA_Item.Dagon.Activate'],
  dagon5: ['DOTA_Item.Dagon.Activate'],
  smokeofdeceit: ['DOTA_Item.SmokeOfDeceit.Activate'],
};

/** Well-known Dota internal ability names that differ from their soundevent names. */
const ABILITY_EVENT_OVERRIDES: Record<string, string[]> = {
  pudge_meat_hook: ['Hero_Pudge.AttackHookExtend'],
  mirana_invis: ['Ability.MoonlightShadow'],
  kunkka_return: ['Ability.XMarksTheSpot.Return'],
  sven_gods_strength: ['Hero_Sven.Layer.GodsStrength', 'Hero_Sven.GodsStrength.Attack'],
  earthshaker_enchant_totem: ['Hero_EarthShaker.Totem'],
  crystal_maiden_freezing_field: ['hero_Crystal.freezingField.explosion'],
  zuus_thundergods_wrath: ['Hero_Zuus.GodsWrath'],
  enigma_black_hole: ['Hero_Enigma.Black_Hole'],
  phantom_assassin_stifling_dagger: ['Hero_PhantomAssassin.Dagger.Cast'],
  phantom_assassin_phantom_strike: ['Hero_PhantomAssassin.Strike.Start'],
};

/** Maps `extractor/coords.go` runeType enums to gameplay sound events. */
const RUNE_EVENTS: Record<number, string> = {
  0: 'Rune.DD',
  1: 'Rune.Haste',
  2: 'Rune.Illusion',
  3: 'Rune.Invis',
  4: 'Rune.Regen',
  5: 'Rune.Bounty',
  6: 'Rune.Arcane',
  7: 'Rune.Water',
  8: 'Rune.XP',
  9: 'Rune.Shield',
};

export class ReplayAudioSystem {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private baseUrl: string;
  private enabled = false;
  private volume = 0.8;

  private manifest: AudioManifest | null = null;
  private manifestPromise: Promise<AudioManifest | null> | null = null;
  private shardRequests = new Map<string, Promise<AudioShard | null>>();
  private shards = new Map<string, ShardEntry[]>();
  private exactByShard = new Map<string, Map<string, ShardEntry[]>>();
  private byName = new Map<string, ShardEntry>();
  private rangedHeroShards = new Set<string>();
  private knownHeroShards: string[] = [];

  private buffers = new Map<string, AudioBuffer>();
  private bufferRequests = new Map<string, Promise<AudioBuffer | null>>();
  private voices = 0;
  private sources = new Set<AudioBufferSourceNode>();

  private fired = new Set<string>();
  private lastPlayed = new Map<string, number>();
  private prevAct = new Map<number, number>();
  private lastMeleeAttackAt = new Map<number, number>();
  private projectileShooters = new Set<number>();
  private lastT: number | null = null;
  private listenerPose = { x: 0, y: 8, z: 0, cameraDistance: 58 };

  constructor(baseUrl = DEFAULT_BASE_URL) {
    this.baseUrl = baseUrl;
    // Autoplay policy: an AudioContext may only start from a user gesture. One click
    // anywhere (including the play button) is enough, so there is no extra UI for it.
    document.addEventListener('pointerdown', this.unlock, { capture: true });
    document.addEventListener('keydown', this.unlock, { capture: true });
    document.addEventListener('click', this.unlock, { capture: true });
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (!on) {
      this.stopAll();
      return;
    }
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined);
    } else if (
      typeof navigator !== 'undefined' &&
      (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation?.hasBeenActive
    ) {
      this.unlock();
    }
  }

  setVolume(volume: number) {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.master) this.master.gain.value = this.volume;
  }

  /** Fetch the shared shards plus one per hero in the match. Safe to call repeatedly. */
  loadForHeroes(heroKeys: string[]) {
    this.projectileShooters.clear();
    this.prevAct.clear();
    this.lastMeleeAttackAt.clear();
    void this.ensureManifest().then((manifest) => {
      if (!manifest) return;
      // The index only lists shards that actually resolved clips, so a hero whose sounds
      // were never extracted (or a `dota` shard that only contained VO) is not requested.
      const available = new Set(Object.keys(manifest.shards ?? {}));
      for (const name of SHARED_SHARDS) if (available.has(name)) void this.loadShard(name);
      for (const key of heroKeys) {
        const name = norm(key);
        if (available.has(name)) void this.loadShard(name);
      }
    });
  }

  update(state: InterpolatedState, dt: number, frame: AudioFrameContext) {
    const ctx = this.ctx;
    if (!this.enabled || !ctx || ctx.state !== 'running' || !this.manifest) {
      this.lastT = state.t;
      return;
    }
    this.updateListener(frame.listener);

    // Scrubbing (or a chunk jump) must not dump the last second of events at once.
    const seek = this.lastT !== null && (state.t < this.lastT - 0.05 || state.t > this.lastT + 1.5);
    if (seek) {
      this.fired.clear();
      this.prevAct.clear();
      this.lastMeleeAttackAt.clear();
    }
    const fresh = seek ? 0 : Math.max(0.06, dt * 3);

    if (fresh > 0) {
      for (const event of state.activeEvents) {
        if (event.age > fresh) continue;
        const key = `e|${event.t.toFixed(3)}|${event.type}|${event.actorIdx}|${event.abilityIdx}|${event.targetIdx}`;
        if (this.fired.has(key)) continue;
        this.fired.add(key);
        this.fireSpatial(event, frame);
      }

      for (const projectile of state.projectiles) {
        if (!projectile.isAttack) continue;
        const age = state.t - projectile.tStart;
        if (age < 0 || age > fresh) continue;
        const key = `a|${projectile.key}|${projectile.tStart.toFixed(3)}`;
        if (this.fired.has(key)) continue;
        this.fired.add(key);
        if (projectile.srcId !== undefined) this.projectileShooters.add(projectile.srcId);
        const heroKey =
          (projectile.srcId !== undefined ? frame.heroKeyOf(projectile.srcId) : undefined) ??
          this.heroKeyFromNpc(projectile.srcName ?? '');
        if (!heroKey) continue;
        this.playHeroSound(heroKey, 'attack', frame.toScene(projectile.sx, projectile.sy, projectile.sz));
      }

      // Melee heroes do not spawn attack projectiles; drive their swings from activity transitions.
      for (const entity of state.entities) {
        if (entity.k !== 'H') continue;
        const act = entity.al === 0 ? 4 : (entity.act ?? 0);
        const prev = this.prevAct.get(entity.id);
        this.prevAct.set(entity.id, act);
        if (act !== 2 || prev === 2 || prev === undefined) continue;
        if (this.projectileShooters.has(entity.id)) continue;
        const heroKey = frame.heroKeyOf(entity.id) ?? this.heroKeyFromNpc(frame.stringOf(entity.n));
        if (!heroKey) continue;
        const shardName = norm(heroKey);
        if (this.rangedHeroShards.has(shardName)) continue;
        const lastAt = this.lastMeleeAttackAt.get(entity.id) ?? -99;
        if (state.t - lastAt < MELEE_ATTACK_COOLDOWN_S) continue;
        this.lastMeleeAttackAt.set(entity.id, state.t);
        this.playHeroSound(heroKey, 'attack', frame.toScene(entity.x, entity.y, entity.z));
      }
    }

    if (this.fired.size > 4000) this.fired.clear();
    this.lastT = state.t;
  }

  dispose() {
    document.removeEventListener('pointerdown', this.unlock, { capture: true });
    document.removeEventListener('keydown', this.unlock, { capture: true });
    document.removeEventListener('click', this.unlock, { capture: true });
    this.stopAll();
    void this.ctx?.close();
    this.ctx = null;
    this.master = null;
    this.buffers.clear();
    this.bufferRequests.clear();
    this.shards.clear();
    this.exactByShard.clear();
    this.byName.clear();
    this.rangedHeroShards.clear();
    this.knownHeroShards = [];
    this.prevAct.clear();
    this.lastMeleeAttackAt.clear();
    this.projectileShooters.clear();
  }

  // ------------------------------------------------------------------ replay -> sound event

  private resolveSpatial(event: SpatialEvent, frame: AudioFrameContext): ShardEntry | null {
    const ability = event.abilityIdx >= 0 ? frame.stringOf(event.abilityIdx) : '';
    const actorName = event.actorIdx >= 0 ? frame.stringOf(event.actorIdx) : '';
    const targetName = event.targetIdx >= 0 ? frame.stringOf(event.targetIdx) : '';

    switch (event.type) {
      case 'ability':
      case 'item':
      case 'smoke': {
        if (!ability) return null;
        const heroKey = this.heroKeyFromNpc(actorName);
        return this.resolveByAbility(ability, heroKey, event.type === 'ability' ? 'ability' : 'item');
      }
      case 'death': {
        const deadHero = this.heroKeyFromNpc(targetName);
        if (!deadHero) return null;
        return this.resolve('death', ACTION_ORDER.death, norm(deadHero), 'hero_death');
      }
      case 'building': {
        const lower = targetName.toLowerCase();
        if (lower.includes('fort') || lower.includes('ancient')) {
          return this.lookupNamed(
            lower.includes('goodguys') || lower.includes('radiant')
              ? ['Radiant.ancient.Destruction', 'Building_Generic.Destruction']
              : ['Dire.ancient.Destruction', 'Building_Generic.Destruction'],
          );
        }
        if (lower.includes('goodguys') || lower.includes('radiant')) {
          return this.lookupNamed(['Building_RadiantTower.Destruction', 'Building_Generic.Destruction']);
        }
        if (lower.includes('badguys') || lower.includes('dire')) {
          return this.lookupNamed(['Building_DireTower.Destruction', 'Building_Generic.Destruction']);
        }
        return this.lookupNamed(['Building_Generic.Destruction']);
      }
      case 'roshan':
        return this.lookupNamed(['Roshan.Death']);
      case 'tormentor':
        return this.lookupNamed(['Miniboss.Tormenter.Death']);
      case 'teleport':
        return this.lookupNamed(['Portal.Hero_Appear']);
      case 'rune': {
        const runeEv = event.value !== undefined ? RUNE_EVENTS[event.value] : undefined;
        return this.lookupNamed(runeEv ? [runeEv, 'General.RunePickUp'] : ['General.RunePickUp']);
      }
      default:
        return null;
    }
  }

  private fireSpatial(event: SpatialEvent, frame: AudioFrameContext) {
    const match = this.resolveSpatial(event, frame);
    if (!match) return;
    this.playDef(match.def, frame.toScene(event.x, event.y, event.z), match.name);
  }

  /** `lina_dragon_slave` -> `Hero_Lina.DragonSlave` in the hero shard, else `Ability.*`. */
  private resolveByAbility(ability: string, heroKey: string | undefined, kind: 'ability' | 'item'): ShardEntry | null {
    const rawLower = ability.toLowerCase();
    const compact = norm(ability);

    if (kind === 'item') {
      const itemToken = compact.startsWith('item') ? compact.slice(4) : compact;
      const override = ITEM_EVENT_OVERRIDES[itemToken];
      if (override) {
        const direct = this.lookupNamed(override);
        if (direct) return direct;
      }
      if (itemToken.length <= 2) return null;
      return this.resolve(itemToken, ACTION_ORDER.item, '', 'item');
    }

    const abOverride = ABILITY_EVENT_OVERRIDES[rawLower];
    if (abOverride) {
      const direct = this.lookupNamed(abOverride);
      if (direct) return direct;
    }

    const actorShard = heroKey ? norm(heroKey) : '';
    // Handle stolen/copied abilities (e.g. Rubick casting `lina_dragon_slave`): detect owner hero prefix.
    let ownerShard = actorShard;
    let token = actorShard && compact.startsWith(actorShard) ? compact.slice(actorShard.length) : compact;
    if (!actorShard || !compact.startsWith(actorShard)) {
      const matchedOwner = this.findOwnerHeroShard(compact);
      if (matchedOwner) {
        ownerShard = matchedOwner;
        token = compact.slice(matchedOwner.length);
      }
    }

    const candidates = [token, compact].filter((v, i, all) => v.length > 2 && all.indexOf(v) === i);
    for (const candidate of candidates) {
      const match = this.resolve(candidate, ACTION_ORDER.ability, ownerShard, 'ability', actorShard);
      if (match) return match;
    }
    return null;
  }

  /** `Hero_<hero>.Attack` / `Hero_<hero>.Death`, resolved strictly inside that hero's shard. */
  private playHeroSound(heroKey: string, kind: 'attack' | 'death', scenePos: { x: number; y: number; z: number }) {
    const mode: ResolveMode = kind === 'attack' ? 'hero_attack' : 'hero_death';
    const entry = this.resolve(kind, ACTION_ORDER[kind], norm(heroKey), mode);
    if (entry) this.playDef(entry.def, scenePos, entry.name);
  }

  private resolve(
    token: string,
    actions: string[],
    preferShard: string,
    mode: ResolveMode = 'auto',
    secondaryShard = '',
  ): ShardEntry | null {
    const cleanToken = norm(token);
    if (cleanToken.length <= 2) return null;

    const effectiveMode: Exclude<ResolveMode, 'auto'> =
      mode !== 'auto'
        ? mode
        : cleanToken === 'attack' && preferShard
          ? 'hero_attack'
          : cleanToken === 'death' && preferShard
            ? 'hero_death'
            : actions.includes('Activate') && !preferShard
              ? 'item'
              : 'ability';

    if (effectiveMode === 'hero_attack') {
      return this.resolveHeroBasic(preferShard, 'attack', true);
    }
    if (effectiveMode === 'hero_death') {
      return this.resolveHeroBasic(preferShard, 'death', false);
    }

    const shardOrder: string[] = [];
    const pushShard = (s: string) => {
      if (s && !shardOrder.includes(s)) shardOrder.push(s);
    };
    if (effectiveMode === 'item') {
      pushShard('items');
      pushShard('gameplay');
    } else {
      pushShard(preferShard);
      pushShard(secondaryShard);
      for (const s of SHARED_SHARDS) pushShard(s);
    }

    const preferredLower = actions.map((a) => a.toLowerCase());
    const collected: Array<{
      entry: ShardEntry;
      cosmetic: number;
      score: number;
      action: number;
      parts: number;
      lenDiff: number;
      order: number;
    }> = [];

    const consider = (entry: ShardEntry, shardIdx: number) => {
      const isShared = SHARED_SHARD_SET.has(entry.shard);
      if (effectiveMode === 'ability') {
        // Never match runes, soundboard lines, items, creeps, or buildings as hero abilities.
        if (isShared && entry.prefix !== 'ability' && !entry.prefix.startsWith('hero')) return;
        if (GENERIC_NON_ABILITY_SUBJECTS.has(entry.subject) && entry.subject !== cleanToken) return;
      } else if (effectiveMode === 'item') {
        // In gameplay fallback, never match runes/soundboard/buildings/creeps as active items.
        if (entry.shard === 'gameplay' && !entry.prefix.startsWith('portal') && !entry.prefix.startsWith('general')) {
          return;
        }
      }

      const match = scoreSubject(cleanToken, entry.subject, !isShared && effectiveMode === 'ability');
      if (!match) return;

      const aRank = computeActionRank(entry.tags, match.inferredTag, preferredLower);
      collected.push({
        entry,
        cosmetic: entry.cosmetic ? 1 : 0,
        score: match.score,
        action: aRank,
        parts: entry.partCount,
        lenDiff: Math.abs(entry.subject.length - cleanToken.length),
        order: shardIdx,
      });
    };

    for (let i = 0; i < shardOrder.length; i++) {
      const shard = shardOrder[i];
      const entries = this.shards.get(shard);
      if (!entries) continue;
      for (const entry of entries) consider(entry, i);
    }

    if (!collected.length) return null;
    collected.sort(
      (a, b) =>
        a.cosmetic - b.cosmetic ||
        a.score - b.score ||
        a.action - b.action ||
        a.parts - b.parts ||
        a.lenDiff - b.lenDiff ||
        a.order - b.order,
    );
    return collected[0].entry;
  }

  private resolveHeroBasic(heroShard: string, subject: 'attack' | 'death', allowPreAttack: boolean): ShardEntry | null {
    if (!heroShard) return null;
    const bySub = this.exactByShard.get(heroShard);
    if (!bySub) return null;

    const pickFrom = (sub: string): ShardEntry | null => {
      const list = (bySub.get(sub) ?? []).filter((e) => e.tags.length === 0);
      if (!list.length) return null;
      list.sort(
        (a, b) =>
          (a.isHeroPrefix ? 0 : 1) - (b.isHeroPrefix ? 0 : 1) ||
          (a.cosmetic ? 1 : 0) - (b.cosmetic ? 1 : 0) ||
          a.partCount - b.partCount,
      );
      // For death, require a hero prefix so summon deaths never stand in for the hero.
      if (subject === 'death' && !list[0].isHeroPrefix) return null;
      return list[0];
    };

    const direct = pickFrom(subject);
    if (direct) return direct;
    if (allowPreAttack) return pickFrom('preattack');
    return null;
  }

  private lookupNamed(names: string[]): ShardEntry | null {
    for (const name of names) {
      const hit = this.byName.get(name.toLowerCase());
      if (hit) return hit;
    }
    return null;
  }

  private heroKeyFromNpc(npcName: string): string | undefined {
    if (!npcName) return undefined;
    const lower = npcName.toLowerCase();
    if (lower.startsWith('npc_dota_hero_')) {
      return lower.slice('npc_dota_hero_'.length);
    }
    const compact = norm(lower);
    if (compact && !SHARED_SHARD_SET.has(compact) && this.shards.has(compact)) {
      return lower;
    }
    return undefined;
  }

  private findOwnerHeroShard(compactAbility: string): string {
    for (const shard of this.knownHeroShards) {
      if (compactAbility.length > shard.length + 2 && compactAbility.startsWith(shard)) {
        return shard;
      }
    }
    return '';
  }

  // ------------------------------------------------------------------ playback

  private playDef(def: AudioEventDef, scenePos: { x: number; y: number; z: number }, eventKey?: string) {
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    if (!def.clips.length || this.voices >= MAX_VOICES) return;

    const is2d = (def.type ?? '').includes('_2d') || (def.type ?? '').includes('gamestart');
    const rawMax = (def.distance_max ?? 2400) * SCENE_SCALE;
    const viewCutoff = Math.min(80, Math.max(28, this.listenerPose.cameraDistance * 0.65));
    const maxDist = Math.max(rawMax * 1.5, viewCutoff);
    const distance = Math.hypot(
      scenePos.x - this.listenerPose.x,
      scenePos.y - this.listenerPose.y,
      scenePos.z - this.listenerPose.z,
    );
    if (!is2d && distance > maxDist) return;

    // Debounce AFTER distance culling so an off-screen event never suppresses an on-screen one.
    const debounceKey = eventKey ?? def.clips[0];
    const now = performance.now();
    const last = this.lastPlayed.get(debounceKey) ?? 0;
    if (now - last < MIN_REPLAY_INTERVAL_MS) return;
    this.lastPlayed.set(debounceKey, now);

    const at = { x: scenePos.x, y: scenePos.y, z: scenePos.z };
    const clip = def.clips[Math.floor(Math.random() * def.clips.length)];
    void this.loadBuffer(clip).then((buffer) => {
      if (!buffer || !this.enabled || !this.ctx || !this.master || this.voices >= MAX_VOICES) return;
      const ctx2 = this.ctx;
      const source = ctx2.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = Math.max(
        0.25,
        (def.pitch ?? 1) + randRange(def.pitch_rand_min, def.pitch_rand_max),
      );

      const gain = ctx2.createGain();
      const volume = Math.max(0, Math.min(1, (def.volume ?? 1) + randRange(def.volume_rand_min, def.volume_rand_max)));
      gain.gain.value = volume;
      source.connect(gain);

      if (is2d) {
        gain.connect(this.master);
      } else {
        const panner = ctx2.createPanner();
        panner.panningModel = 'equalpower';
        panner.distanceModel = 'inverse';
        panner.refDistance = REF_DISTANCE;
        panner.rolloffFactor = 0.85;
        panner.maxDistance = Math.max(REF_DISTANCE * 2, maxDist);
        setPannerPosition(panner, at);
        gain.connect(panner).connect(this.master);
      }

      this.voices += 1;
      this.sources.add(source);
      source.onended = () => {
        this.voices = Math.max(0, this.voices - 1);
        this.sources.delete(source);
        source.disconnect();
        gain.disconnect();
      };
      source.start();
    });
  }

  private updateListener(pose: AudioFrameContext['listener']) {
    this.listenerPose.x = pose.x;
    this.listenerPose.y = pose.y;
    this.listenerPose.z = pose.z;
    if (pose.cameraDistance !== undefined) {
      this.listenerPose.cameraDistance = pose.cameraDistance;
    }
    const listener = this.ctx?.listener;
    if (!listener) return;
    const { positionX, positionY, positionZ, forwardX, forwardY, forwardZ } = listener;
    if (positionX) {
      positionX.value = pose.x;
      positionY.value = pose.y;
      positionZ.value = pose.z;
      forwardX.value = pose.fx;
      forwardY.value = pose.fy;
      forwardZ.value = pose.fz;
      listener.upX.value = 0;
      listener.upY.value = 1;
      listener.upZ.value = 0;
    } else if (typeof listener.setPosition === 'function') {
      // Safari < 14 has only the deprecated setters.
      listener.setPosition(pose.x, pose.y, pose.z);
      listener.setOrientation(pose.fx, pose.fy, pose.fz, 0, 1, 0);
    }
  }

  private stopAll() {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.sources.clear();
    this.voices = 0;
    this.fired.clear();
  }

  // ------------------------------------------------------------------ assets

  private unlock = () => {
    if (!this.enabled) return;
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  };

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
    } catch {
      return null;
    }
    this.master = this.ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(this.ctx.destination);
    return this.ctx;
  }

  private ensureManifest(): Promise<AudioManifest | null> {
    if (this.manifest) return Promise.resolve(this.manifest);
    if (this.manifestPromise) return this.manifestPromise;
    this.manifestPromise = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}audio_manifest.json`);
        if (!res.ok) return null;
        this.manifest = (await res.json()) as AudioManifest;
        return this.manifest;
      } catch {
        return null;
      } finally {
        if (!this.manifest) this.manifestPromise = null;
      }
    })();
    return this.manifestPromise;
  }

  private async loadShard(name: string): Promise<AudioShard | null> {
    if (this.shards.has(name)) return null;
    const existing = this.shardRequests.get(name);
    if (existing) return existing;
    const request = (async () => {
      const manifest = await this.ensureManifest();
      if (!manifest) return null;
      try {
        const res = await fetch(`${this.baseUrl}${manifest.shardDir}/${name}.json`);
        if (!res.ok) return null;
        const shard = (await res.json()) as AudioShard;
        this.indexShard(name, shard);
        return shard;
      } catch {
        return null;
      }
    })();
    this.shardRequests.set(name, request);
    return request;
  }

  private indexShard(shard: string, payload: AudioShard) {
    const entries: ShardEntry[] = [];
    const bySub = new Map<string, ShardEntry[]>();

    for (const [name, def] of Object.entries(payload.events ?? {})) {
      const clips = (def.clips ?? []).filter((c) => c && !c.endsWith('/null.ogg') && c !== 'null.ogg');
      if (!clips.length) continue;
      if ((def.volume ?? 1) <= 0.01) continue;
      const cleanDef = clips.length === def.clips.length ? def : { ...def, clips };

      const parts = name.split('.');
      let prefix: string;
      let subject: string;
      let tags: string[];
      if (parts.length === 1) {
        prefix = '';
        subject = norm(parts[0].replace(/^item_/i, ''));
        tags = [];
      } else if (/^item_/i.test(parts[0])) {
        prefix = 'item';
        subject = norm(parts[0].slice(5));
        tags = parts.slice(1).map(norm).filter(Boolean);
      } else {
        prefix = norm(parts[0]);
        subject = norm(parts[1]);
        tags = parts.slice(2).map(norm).filter(Boolean);
      }
      if (!subject) continue;

      const isHeroPrefix = /^hero_/i.test(parts[0]);
      const cosmetic =
        tags.some((t) => COSMETIC_TAG_RE.test(t) || COSMETIC_SUBSTR_RE.test(t)) ||
        COSMETIC_SUBSTR_RE.test(subject);

      const entry: ShardEntry = {
        name,
        prefix,
        subject,
        tags,
        cosmetic,
        isHeroPrefix,
        partCount: parts.length,
        def: cleanDef,
        shard,
      };
      entries.push(entry);
      this.byName.set(name.toLowerCase(), entry);

      const bucket = bySub.get(subject) ?? [];
      bucket.push(entry);
      bySub.set(subject, bucket);

      if (isHeroPrefix && subject === 'projectileimpact' && tags.length === 0) {
        this.rangedHeroShards.add(shard);
      }
    }

    this.shards.set(shard, entries);
    this.exactByShard.set(shard, bySub);
    if (!SHARED_SHARD_SET.has(shard) && !this.knownHeroShards.includes(shard)) {
      this.knownHeroShards.push(shard);
      // Match longest hero key first (`shadowshaman` before `shadow`).
      this.knownHeroShards.sort((a, b) => b.length - a.length);
    }
  }

  private async loadBuffer(clip: string): Promise<AudioBuffer | null> {
    const cached = this.buffers.get(clip);
    if (cached) return cached;
    const pending = this.bufferRequests.get(clip);
    if (pending) return pending;
    const ctx = this.ctx;
    if (!ctx) return null;
    const request = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}${clip}`);
        if (!res.ok) return null;
        const data = await res.arrayBuffer();
        const buffer = await ctx.decodeAudioData(data);
        this.buffers.set(clip, buffer);
        return buffer;
      } catch {
        return null;
      } finally {
        this.bufferRequests.delete(clip);
      }
    })();
    this.bufferRequests.set(clip, request);
    return request;
  }
}

function scoreSubject(
  token: string,
  subject: string,
  allowTokenContainsSubject: boolean,
): { score: number; inferredTag: string } | null {
  if (!subject) return null;
  if (subject === token) return { score: 0, inferredTag: '' };
  if (subject.startsWith(token)) {
    const rest = subject.slice(token.length);
    if (CAST_SUFFIXES.includes(rest)) return { score: 0, inferredTag: rest };
    if (HIT_SUFFIXES.includes(rest) || END_SUFFIXES.includes(rest)) return { score: 0, inferredTag: rest };
    if (rest === 'in') return { score: 0, inferredTag: 'in' };
    return { score: 1, inferredTag: '' };
  }
  if (subject.length >= 4 && token.startsWith(subject)) {
    return { score: 1, inferredTag: '' };
  }
  if (token.length >= 5 && subject.includes(token)) {
    return { score: 2, inferredTag: '' };
  }
  if (allowTokenContainsSubject && subject.length >= 5 && token.includes(subject)) {
    return { score: 2, inferredTag: '' };
  }
  return null;
}

function computeActionRank(tags: string[], inferredTag: string, preferredLower: string[]): number {
  const allTags = inferredTag ? [inferredTag, ...tags] : tags;
  if (!allTags.length) return preferredLower.length;
  // Penalize end/stop/fail/layer/deactivate tags strongly even if paired with other tags.
  if (allTags.some((t) => END_SUFFIXES.includes(t))) return preferredLower.length + 3;
  // Only a single primary tag (e.g. `Spell.Cast`, `Item.Activate`, `BladeFuryStart`) outranks
  // the bare 2-part event; multi-tag sub-events like `Ghostship.Cannon.Fire` stay below base.
  if (allTags.length === 1) {
    const primary = allTags[0];
    const prefIdx = preferredLower.indexOf(primary);
    if (prefIdx >= 0) return prefIdx;
    if (CAST_SUFFIXES.includes(primary)) return Math.max(0, preferredLower.length - 1);
  }
  if (allTags.some((t) => HIT_SUFFIXES.includes(t))) return preferredLower.length + 2;
  return preferredLower.length + 1;
}

function randRange(min: number | undefined, max: number | undefined): number {
  if (min === undefined || max === undefined) return 0;
  return min + Math.random() * (max - min);
}

function setPannerPosition(panner: PannerNode, pos: { x: number; y: number; z: number }) {
  if (panner.positionX) {
    panner.positionX.value = pos.x;
    panner.positionY.value = pos.y;
    panner.positionZ.value = pos.z;
  } else {
    panner.setPosition(pos.x, pos.y, pos.z);
  }
}

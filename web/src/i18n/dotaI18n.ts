import { useSyncExternalStore } from 'react';
import type { TimelineMarker } from '../engine/types';

export type HeroAttr = 'str' | 'agi' | 'int' | 'all';

export interface HeroMeta {
  zh: string;
  en: string;
  attr: HeroAttr;
}

export interface AbilityMeta {
  maxLv: number;
  type: 'basic' | 'ult' | 'innate' | 'shard' | 'scepter' | 'sub' | string;
  zh?: string;
  en?: string;
  icon?: string;
  mana?: number[];
  cd?: number[];
  passive?: boolean;
  hidden?: boolean;
  descZh?: string;
  descEn?: string;
}

export interface ItemMeta {
  zh?: string;
  en?: string;
  icon?: string;
  cost?: number;
  mana?: number[];
  cd?: number[];
  descZh?: string;
  descEn?: string;
}

export interface UnitMeta {
  zh: string;
  en: string;
}

export interface DotaUiI18n {
  schema: string;
  heroes: Record<string, HeroMeta>;
  abilities: Record<string, AbilityMeta>;
  items: Record<string, ItemMeta>;
  units: Record<string, UnitMeta>;
}

let cachedDb: DotaUiI18n | null = null;
let inflight: Promise<DotaUiI18n | null> | null = null;
const listeners = new Set<(db: DotaUiI18n | null) => void>();

export function loadDotaI18n(): Promise<DotaUiI18n | null> {
  if (cachedDb) return Promise.resolve(cachedDb);
  if (!inflight) {
    inflight = fetch('/assets/ui/i18n.json')
      .then((res) => (res.ok ? (res.json() as Promise<DotaUiI18n>) : null))
      .then((data) => {
        cachedDb = data;
        for (const fn of listeners) fn(data);
        return data;
      })
      .catch(() => null);
  }
  return inflight;
}

function subscribeI18n(onStoreChange: () => void): () => void {
  const handler = () => onStoreChange();
  listeners.add(handler);
  void loadDotaI18n();
  return () => {
    listeners.delete(handler);
  };
}

function getI18nSnapshot(): DotaUiI18n | null {
  return cachedDb;
}

export function useDotaI18n(): DotaUiI18n | null {
  return useSyncExternalStore(subscribeI18n, getI18nSnapshot, getI18nSnapshot);
}

export function normalizeHeroSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^npc_dota_hero_/, '')
    .replace(/^npc_dota_/, '');
}

function titleFallback(raw: string): string {
  return raw
    .replace(/^npc_dota_hero_/, '')
    .replace(/^npc_dota_/, '')
    .replace(/^item_/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function getHeroMeta(raw: string, db: DotaUiI18n | null): HeroMeta | undefined {
  if (!db || !raw) return undefined;
  return db.heroes[normalizeHeroSlug(raw)];
}

export function getHeroName(raw: string, lang: 'zh' | 'en', db: DotaUiI18n | null): string {
  if (!raw) return '';
  const meta = getHeroMeta(raw, db);
  if (meta) return lang === 'zh' ? meta.zh : meta.en;
  return titleFallback(raw);
}

const LANE_ZH: Record<string, string> = { top: '上路', mid: '中路', bot: '下路' };
const LANE_EN: Record<string, string> = { top: 'Top', mid: 'Mid', bot: 'Bot' };
const TIER_ZH: Record<string, string> = { '1': '一塔', '2': '二塔', '3': '高地塔', '4': '门牙塔' };

export function getUnitName(raw: string, lang: 'zh' | 'en', db: DotaUiI18n | null): string {
  if (!raw) return '';
  const low = raw.trim().toLowerCase();

  // 1. Hero lookup first
  const heroSlug = low.replace(/^npc_dota_hero_/, '');
  const hero = db?.heroes[heroSlug];
  if (hero) return lang === 'zh' ? hero.zh : hero.en;

  // 2. Direct unit dictionary lookup (with or without dota_ / npc_dota_ prefix)
  const unitCand =
    db?.units[low] ??
    db?.units[`dota_${low}`] ??
    db?.units[`npc_dota_${low}`] ??
    db?.units[low.replace(/^npc_dota_/, 'dota_')];
  if (unitCand) return lang === 'zh' ? unitCand.zh : unitCand.en;

  // 3. Dynamic Dota 2 building patterns (e.g. goodguys_tower1_top, goodguys_melee_rax_mid, goodguys_fillers)
  const towerM = low.match(/(goodguys|badguys)_tower(\d)(?:_(top|mid|bot))?/);
  if (towerM) {
    const isGood = towerM[1] === 'goodguys';
    const tier = towerM[2];
    const lane = towerM[3];
    if (lang === 'zh') {
      const side = isGood ? '天辉' : '夜魇';
      const laneZh = lane ? (LANE_ZH[lane] ?? '') : '';
      return `${side}${laneZh}${TIER_ZH[tier] ?? `${tier}塔`}`;
    }
    const side = isGood ? 'Radiant' : 'Dire';
    const laneEn = lane ? ` ${LANE_EN[lane] ?? lane}` : '';
    return `${side}${laneEn} T${tier} Tower`;
  }

  const raxM = low.match(/(goodguys|badguys|good|bad)_(?:(melee|range)_rax|rax_(melee|range))_(top|mid|bot)/);
  if (raxM) {
    const isGood = raxM[1].startsWith('good');
    const kind = raxM[2] || raxM[3];
    const lane = raxM[4];
    if (lang === 'zh') {
      return `${isGood ? '天辉' : '夜魇'}${LANE_ZH[lane] ?? ''}${kind === 'melee' ? '近战' : '远程'}兵营`;
    }
    return `${isGood ? 'Radiant' : 'Dire'} ${LANE_EN[lane] ?? lane} ${kind === 'melee' ? 'Melee' : 'Ranged'} Rax`;
  }

  if (low.includes('goodguys_fort')) return lang === 'zh' ? '天辉遗迹' : 'Radiant Ancient';
  if (low.includes('badguys_fort')) return lang === 'zh' ? '夜魇遗迹' : 'Dire Ancient';
  if (low.includes('goodguys_fillers')) return lang === 'zh' ? '天辉基地建筑' : 'Radiant Base Structure';
  if (low.includes('badguys_fillers')) return lang === 'zh' ? '夜魇基地建筑' : 'Dire Base Structure';
  if (low.includes('fountain')) return lang === 'zh' ? '泉水' : 'Fountain';
  if (low.includes('roshan')) return lang === 'zh' ? '肉山' : 'Roshan';
  if (low.includes('miniboss') || low.includes('tormentor')) return lang === 'zh' ? '痛苦魔方' : 'Tormentor';
  if (low.includes('observer_ward')) return lang === 'zh' ? '侦查守卫' : 'Observer Ward';
  if (low.includes('sentry_ward')) return lang === 'zh' ? '岗哨守卫' : 'Sentry Ward';
  if (low.includes('courier')) return lang === 'zh' ? '信使' : 'Courier';
  if (low.includes('plague_ward')) return lang === 'zh' ? '瘟疫守卫' : 'Plague Ward';
  if (low.includes('watch_tower')) return lang === 'zh' ? '前哨' : 'Outpost';
  if (low.includes('lantern')) return lang === 'zh' ? '观察者' : 'Watcher';
  if (low.includes('healing_ward')) return lang === 'zh' ? '治疗守卫' : 'Healing Ward';
  if (low.includes('creep_goodguys')) {
    if (low.includes('ranged')) return lang === 'zh' ? '天辉远程小兵' : 'Radiant Ranged Creep';
    if (low.includes('flagbearer')) return lang === 'zh' ? '天辉旗手小兵' : 'Radiant Flagbearer';
    return lang === 'zh' ? '天辉近战小兵' : 'Radiant Melee Creep';
  }
  if (low.includes('creep_badguys')) {
    if (low.includes('ranged')) return lang === 'zh' ? '夜魇远程小兵' : 'Dire Ranged Creep';
    if (low.includes('flagbearer')) return lang === 'zh' ? '夜魇旗手小兵' : 'Dire Flagbearer';
    return lang === 'zh' ? '夜魇近战小兵' : 'Dire Melee Creep';
  }
  if (low.includes('goodguys_siege')) return lang === 'zh' ? '天辉攻城车' : 'Radiant Siege Creep';
  if (low.includes('badguys_siege')) return lang === 'zh' ? '夜魇攻城车' : 'Dire Siege Creep';
  if (low.includes('neutral_')) return lang === 'zh' ? '中立野怪' : titleFallback(low.replace(/^npc_dota_neutral_/, ''));

  return titleFallback(raw);
}

export function getAbilityMeta(rawKey: string, db: DotaUiI18n | null): AbilityMeta | undefined {
  if (!db || !rawKey) return undefined;
  return db.abilities[rawKey.trim().toLowerCase()];
}

export function getAbilityName(rawKey: string, lang: 'zh' | 'en', db: DotaUiI18n | null): string {
  if (!rawKey) return '';
  const meta = getAbilityMeta(rawKey, db);
  if (meta) {
    const picked = lang === 'zh' ? meta.zh || meta.en : meta.en || meta.zh;
    if (picked) return picked;
  }
  return titleFallback(rawKey);
}

export function getAbilityDesc(meta: AbilityMeta | undefined, lang: 'zh' | 'en'): string | undefined {
  if (!meta) return undefined;
  const raw = lang === 'zh' ? meta.descZh || meta.descEn : meta.descEn || meta.descZh;
  return raw ? raw.replace(/%%/g, '%') : undefined;
}

export function getAbilityTypeLabel(type: string, lang: 'zh' | 'en'): string {
  if (lang === 'zh') {
    switch (type) {
      case 'ult':
        return '终极技能';
      case 'innate':
        return '先天技能';
      case 'shard':
        return '阿哈利姆魔晶';
      case 'scepter':
        return '阿哈利姆神杖';
      case 'sub':
        return '衍生技能';
      default:
        return '基础技能';
    }
  }
  switch (type) {
    case 'ult':
      return 'Ultimate';
    case 'innate':
      return 'Innate';
    case 'shard':
      return 'Shard';
    case 'scepter':
      return 'Scepter';
    case 'sub':
      return 'Sub-Ability';
    default:
      return 'Basic';
  }
}

export function getItemMeta(rawKey: string, db: DotaUiI18n | null): ItemMeta | undefined {
  if (!db || !rawKey) return undefined;
  const low = rawKey.trim().toLowerCase();
  return db.items[low] ?? db.items[`item_${low}`];
}

export function getItemName(rawKey: string, lang: 'zh' | 'en', db: DotaUiI18n | null): string {
  if (!rawKey) return '';
  const meta = getItemMeta(rawKey, db);
  if (meta) {
    const picked = lang === 'zh' ? meta.zh || meta.en : meta.en || meta.zh;
    if (picked) return picked;
  }
  return titleFallback(rawKey);
}

export function getItemDesc(meta: ItemMeta | undefined, lang: 'zh' | 'en'): string | undefined {
  if (!meta) return undefined;
  const raw = lang === 'zh' ? meta.descZh || meta.descEn : meta.descEn || meta.descZh;
  return raw ? raw.replace(/%%/g, '%') : undefined;
}

export function getAttrLabel(attr: HeroAttr | undefined, lang: 'zh' | 'en'): string {
  if (lang === 'zh') {
    if (attr === 'str') return '力量';
    if (attr === 'agi') return '敏捷';
    if (attr === 'int') return '智力';
    return '全才';
  }
  if (attr === 'str') return 'Strength';
  if (attr === 'agi') return 'Agility';
  if (attr === 'int') return 'Intelligence';
  return 'Universal';
}

export function getStatusLabel(kind: 'bkb' | 'stun' | 'invis' | 'silence' | 'root', lang: 'zh' | 'en'): string {
  if (lang === 'zh') {
    switch (kind) {
      case 'bkb':
        return '魔免';
      case 'stun':
        return '眩晕';
      case 'invis':
        return '隐身';
      case 'silence':
        return '沉默';
      case 'root':
        return '缠绕';
    }
  }
  switch (kind) {
    case 'bkb':
      return 'BKB';
    case 'stun':
      return 'STUN';
    case 'invis':
      return 'INVIS';
    case 'silence':
      return 'SILENCE';
    case 'root':
      return 'ROOT';
  }
}

export function formatTimelineMarker(marker: TimelineMarker, lang: 'zh' | 'en', db: DotaUiI18n | null): string {
  const actor = marker.actor ? getUnitName(marker.actor, lang, db) : '';
  const target = marker.target ? getUnitName(marker.target, lang, db) : '';

  if (marker.kind === 'kill' || marker.kind === 'first_blood') {
    let a = actor;
    let t = target;
    if (!a || !t) {
      const m = marker.label.match(/^(.+?)\s+killed\s+(.+)$/i);
      if (m) {
        a = a || getUnitName(m[1], lang, db);
        t = t || getUnitName(m[2], lang, db);
      }
    }
    if (a && t) {
      if (lang === 'zh') {
        const prefix = marker.kind === 'first_blood' ? '一血 · ' : '';
        return `${prefix}${a} 击杀了 ${t}`;
      }
      const prefix = marker.kind === 'first_blood' ? 'First Blood · ' : '';
      return `${prefix}${a} killed ${t}`;
    }
  }

  if (marker.kind === 'building') {
    let tgt = target;
    if (!tgt) {
      const m = marker.label.match(/^Destroyed\s+(.+)$/i);
      if (m) tgt = getUnitName(m[1], lang, db);
    }
    if (tgt) {
      return lang === 'zh' ? `摧毁 ${tgt}` : `Destroyed ${tgt}`;
    }
  }

  if (marker.kind === 'roshan') {
    if (lang === 'zh') return actor ? `${actor} 击杀肉山` : '击杀肉山';
    return actor ? `${actor} killed Roshan` : 'Roshan Slain';
  }

  if (marker.kind === 'aegis') {
    if (lang === 'zh') return actor ? `${actor} 拾取不朽之守护` : '拾取不朽之守护';
    return actor ? `${actor} picked up Aegis` : 'Aegis Claimed';
  }

  if (marker.kind === 'buyback') {
    if (lang === 'zh') return actor ? `${actor} 买活` : '英雄买活';
    return actor ? `${actor} bought back` : 'Buyback';
  }

  if (marker.kind === 'tormentor') {
    if (lang === 'zh') return actor ? `${actor} 击杀痛苦魔方` : '击杀痛苦魔方';
    return actor ? `${actor} killed Tormentor` : 'Tormentor Slain';
  }

  return marker.label;
}

/** Local VPK-extracted Panorama icon URLs served by Express at /assets/ui/icons/. */
export function localHeroIconUrl(heroKey: string): string {
  const slug = normalizeHeroSlug(heroKey);
  return `/assets/ui/icons/heroes/${slug}.png`;
}

export function localSpellIconUrl(abilityKey: string, meta?: AbilityMeta): string {
  if (meta?.icon === '__innate__') {
    return '/assets/ui/icons/misc/innate.png';
  }
  const slug = (meta?.icon || abilityKey).trim().toLowerCase();
  return `/assets/ui/icons/spells/${slug}.png`;
}

export function localItemIconUrl(itemKey: string, meta?: ItemMeta): string {
  const low = itemKey.trim().toLowerCase();
  if (low.startsWith('item_recipe_')) {
    return '/assets/ui/icons/items/recipe.png';
  }
  const slug = (meta?.icon || low.replace(/^item_/, '')).trim().toLowerCase();
  return `/assets/ui/icons/items/${slug}.png`;
}

export function localAttrIconUrl(attr: HeroAttr): string {
  return `/assets/ui/icons/misc/${attr}.png`;
}

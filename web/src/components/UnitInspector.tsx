import { Crosshair, X } from 'lucide-react';
import React, { useMemo, useState } from 'react';
import { heroPortraitCdnUrl } from '../api/client';
import type { EntityFrame, HeroDescriptor, ItemCooldown } from '../engine/types';
import {
  type AbilityMeta,
  type DotaUiI18n,
  type ItemMeta,
  getAbilityDesc,
  getAbilityMeta,
  getAbilityName,
  getAbilityTypeLabel,
  getAttrLabel,
  getHeroMeta,
  getItemDesc,
  getItemMeta,
  getItemName,
  getStatusLabel,
  getUnitName,
  localAttrIconUrl,
  localHeroIconUrl,
  localItemIconUrl,
  localSpellIconUrl,
  useDotaI18n,
} from '../i18n/dotaI18n';

interface Props {
  lang: 'zh' | 'en';
  entity: EntityFrame;
  heroDesc?: HeroDescriptor;
  strings: string[];
  following: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
}

interface PreparedAbility {
  key: string;
  lv: number;
  cdTenths: number;
  cdTotalTenths: number;
  meta: AbilityMeta | undefined;
  maxLv: number;
  hotkey: string;
  isUlt: boolean;
  isShard: boolean;
  isScepter: boolean;
}

/** Cooldown sweep in degrees: full ring when the ability was just cast, empty when ready. */
function sweepDegrees(remainingTenths: number, totalTenths: number): number {
  if (remainingTenths <= 0) return 0;
  if (totalTenths <= 0) return 360;
  return Math.round(Math.min(1, remainingTenths / totalTenths) * 360);
}

function formatCooldown(remainingTenths: number): string {
  const seconds = remainingTenths / 10;
  return seconds >= 10 ? String(Math.round(seconds)) : seconds.toFixed(1);
}

function pickAtLevel<T>(arr: T[] | undefined, lv: number): T | undefined {
  if (!arr || arr.length === 0) return undefined;
  if (lv <= 0) return arr[0];
  return arr[Math.min(arr.length - 1, lv - 1)];
}

function formatNumSeries(arr: number[] | undefined, suffix = ''): string {
  if (!arr || arr.length === 0) return '';
  return arr.map((v) => `${v}${suffix}`).join(' / ');
}

function prepareHeroAbilities(
  rawAbs: Array<[number, number, number, number]>,
  strings: string[],
  db: DotaUiI18n | null,
): { innate: PreparedAbility | null; main: PreparedAbility[] } {
  const entries = rawAbs
    .filter(([idx]) => idx >= 0 && Boolean(strings[idx]))
    .map(([idx, lv, cdTenths, cdTotalTenths]) => {
      const key = strings[idx];
      const meta = getAbilityMeta(key, db);
      const type = meta?.type ?? 'basic';
      const maxLv = Math.max(meta?.maxLv ?? (type === 'ult' ? 3 : type === 'innate' ? 1 : 4), lv);
      return { key, lv, cdTenths, cdTotalTenths, meta, type, maxLv };
    });

  // Pick single primary Innate slot (prefer non-hidden innate, then first innate)
  const innates = entries.filter((e) => e.type === 'innate');
  const primaryInnate = innates.find((e) => !e.meta?.hidden) ?? innates[0] ?? null;

  // Main ability strip: exclude innates and hidden paired sub-abilities
  const visible = entries.filter((e) => {
    if (e.type === 'innate') return false;
    if (e.type === 'sub' && e.meta?.hidden) return false;
    if ((e.type === 'shard' || e.type === 'scepter') && e.meta?.hidden && e.lv === 0) return false;
    return true;
  });

  // Order like Dota 2: basic (Q/W/E) -> extra/shard/scepter/sub (D/F) -> ultimate (R)
  const basics = visible.filter((e) => e.type === 'basic');
  const extras = visible.filter((e) => e.type !== 'basic' && e.type !== 'ult');
  const ults = visible.filter((e) => e.type === 'ult');
  const ordered = [...basics, ...extras, ...ults].slice(0, 6);

  const count = ordered.length;
  const hotkeys =
    count <= 4
      ? ['Q', 'W', 'E', 'R']
      : count === 5
        ? ['Q', 'W', 'E', 'D', 'R']
        : ['Q', 'W', 'E', 'D', 'F', 'R'];

  const main: PreparedAbility[] = ordered.map((e, i) => ({
    key: e.key,
    lv: e.lv,
    cdTenths: e.cdTenths,
    cdTotalTenths: e.cdTotalTenths,
    meta: e.meta,
    maxLv: e.maxLv,
    hotkey: e.type === 'ult' ? 'R' : (hotkeys[i] ?? ''),
    isUlt: e.type === 'ult',
    isShard: e.type === 'shard',
    isScepter: e.type === 'scepter',
  }));

  const innate: PreparedAbility | null = primaryInnate
    ? {
        key: primaryInnate.key,
        lv: Math.max(1, primaryInnate.lv),
        cdTenths: primaryInnate.cdTenths,
        cdTotalTenths: primaryInnate.cdTotalTenths,
        meta: primaryInnate.meta,
        maxLv: primaryInnate.maxLv,
        hotkey: '',
        isUlt: false,
        isShard: false,
        isScepter: false,
      }
    : null;

  return { innate, main };
}

const PortraitImg: React.FC<{ heroKey: string; alt: string }> = ({ heroKey, alt }) => {
  const [fallbackStep, setFallbackStep] = useState<0 | 1 | 2>(0);
  const src = fallbackStep === 0 ? localHeroIconUrl(heroKey) : heroPortraitCdnUrl(heroKey);

  if (fallbackStep >= 2) {
    return <span className="mono dota-portrait-fallback">{alt.slice(0, 2)}</span>;
  }
  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFallbackStep((s) => (s === 0 ? 1 : 2))}
    />
  );
};

const AbilitySlot: React.FC<{
  ab: PreparedAbility;
  lang: 'zh' | 'en';
  db: DotaUiI18n | null;
}> = ({ ab, lang, db }) => {
  const [iconErr, setIconErr] = useState(false);
  const name = getAbilityName(ab.key, lang, db);
  const altName = lang === 'zh' ? ab.meta?.en : ab.meta?.zh;
  const desc = getAbilityDesc(ab.meta, lang);
  const manaVal = pickAtLevel(ab.meta?.mana, ab.lv);
  const cdActive = ab.cdTenths > 0;
  const isLearned = ab.lv > 0;
  const pipCount = Math.min(Math.max(ab.maxLv, 1), 7);
  const src = localSpellIconUrl(ab.key, ab.meta);

  return (
    <div
      className={`dota-ab-slot ${ab.isUlt ? 'is-ult' : ''} ${ab.isShard ? 'is-shard' : ''} ${!isLearned ? 'is-unlearned' : ''} ${cdActive ? 'is-on-cd' : ''}`}
    >
      <div className="dota-ab-icon-box">
        {!iconErr ? (
          <img src={src} alt={name} className="dota-ab-img" onError={() => setIconErr(true)} />
        ) : (
          <span className="dota-ab-fallback">{name.slice(0, 2)}</span>
        )}
        {ab.hotkey && <span className="dota-ab-hotkey">{ab.hotkey}</span>}
        {ab.meta?.passive && !manaVal && (
          <span className="dota-ab-passive-dot" title={lang === 'zh' ? '被动技能' : 'Passive'} />
        )}
        {isLearned && manaVal != null && manaVal > 0 && (
          <span className="dota-ab-mana">{manaVal}</span>
        )}
        {cdActive && (
          <>
            {/* Dota 2 sweeps the dark overlay clockwise as the cooldown burns down. */}
            <div
              className="dota-cd-sweep"
              style={{ '--cd-sweep': `${sweepDegrees(ab.cdTenths, ab.cdTotalTenths)}deg` } as React.CSSProperties}
            />
            <div className="dota-ab-cd-mask">
              <span>{formatCooldown(ab.cdTenths)}</span>
            </div>
          </>
        )}
      </div>

      {/* Authentic Dota 2 Golden Level Pips */}
      <div
        className={`dota-ab-pips ${ab.isUlt ? 'is-ult' : ''}`}
        aria-label={`${name} Lv.${ab.lv}/${ab.maxLv}`}
      >
        {Array.from({ length: pipCount }).map((_, idx) => (
          <span key={idx} className={`dota-ab-pip ${idx < ab.lv ? 'is-lit' : ''}`} />
        ))}
      </div>

      <div className="dota-ab-name">{name}</div>

      {/* Rich Floating Tooltip */}
      <div className="dota-tooltip" role="tooltip">
        <div className="dota-tt-head">
          <div>
            <div className="dota-tt-title">{name}</div>
            {altName && altName !== name && <div className="dota-tt-sub">{altName}</div>}
          </div>
          <span className={`dota-tt-badge ${ab.isUlt ? 'is-ult' : ''}`}>
            {getAbilityTypeLabel(ab.meta?.type ?? 'basic', lang)}
          </span>
        </div>
        <div className="dota-tt-stats">
          <span className="dota-tt-lv">
            {lang === 'zh' ? `等级 ${ab.lv} / ${ab.maxLv}` : `Level ${ab.lv} / ${ab.maxLv}`}
          </span>
          {ab.meta?.mana && ab.meta.mana.length > 0 && (
            <span className="dota-tt-mana">
              {lang === 'zh' ? '蓝耗' : 'Mana'} {formatNumSeries(ab.meta.mana)}
            </span>
          )}
          {ab.meta?.cd && ab.meta.cd.length > 0 && (
            <span className="dota-tt-cd">
              {lang === 'zh' ? '冷却' : 'CD'} {formatNumSeries(ab.meta.cd, 's')}
            </span>
          )}
        </div>
        {desc && <p className="dota-tt-desc">{desc}</p>}
      </div>
    </div>
  );
};

const InnateSlot: React.FC<{
  ab: PreparedAbility;
  lang: 'zh' | 'en';
  db: DotaUiI18n | null;
}> = ({ ab, lang, db }) => {
  const [iconErr, setIconErr] = useState(false);
  const name = getAbilityName(ab.key, lang, db);
  const altName = lang === 'zh' ? ab.meta?.en : ab.meta?.zh;
  const desc = getAbilityDesc(ab.meta, lang);
  const src = localSpellIconUrl(ab.key, ab.meta);

  return (
    <div className="dota-innate-slot">
      <div className="dota-innate-ring">
        {!iconErr ? (
          <img src={src} alt={name} className="dota-innate-img" onError={() => setIconErr(true)} />
        ) : (
          <span className="dota-ab-fallback">{name.slice(0, 1)}</span>
        )}
      </div>
      <div className="dota-innate-label">{lang === 'zh' ? '先天' : 'Innate'}</div>

      <div className="dota-tooltip" role="tooltip">
        <div className="dota-tt-head">
          <div>
            <div className="dota-tt-title">{name}</div>
            {altName && altName !== name && <div className="dota-tt-sub">{altName}</div>}
          </div>
          <span className="dota-tt-badge is-innate">
            {lang === 'zh' ? '先天技能' : 'Innate'}
          </span>
        </div>
        {desc && <p className="dota-tt-desc">{desc}</p>}
      </div>
    </div>
  );
};

const ItemSlot: React.FC<{
  itemKey: string | null;
  lang: 'zh' | 'en';
  db: DotaUiI18n | null;
  variant: 'main' | 'backpack' | 'tp' | 'neutral';
  cd?: ItemCooldown;
}> = ({ itemKey, lang, db, variant, cd }) => {
  const [iconErr, setIconErr] = useState(false);
  const meta: ItemMeta | undefined = itemKey ? getItemMeta(itemKey, db) : undefined;
  const name = itemKey ? getItemName(itemKey, lang, db) : '';
  const altName = itemKey ? (lang === 'zh' ? meta?.en : meta?.zh) : '';
  const desc = getItemDesc(meta, lang);
  const cdActive = Boolean(cd && cd[1] > 0);

  const emptyPlaceholder =
    variant === 'tp'
      ? 'TP'
      : variant === 'neutral'
        ? lang === 'zh'
          ? '中立'
          : 'NEU'
        : '';

  return (
    <div className={`dota-item-slot is-${variant} ${itemKey ? 'has-item' : 'is-empty'} ${cdActive ? 'is-on-cd' : ''}`}>
      {itemKey ? (
        <>
          {!iconErr ? (
            <img
              src={localItemIconUrl(itemKey, meta)}
              alt={name}
              className="dota-item-img"
              onError={() => setIconErr(true)}
            />
          ) : (
            <span className="dota-item-fallback">{name.slice(0, 2)}</span>
          )}
          {cdActive && cd && (
            <>
              <div
                className="dota-cd-sweep"
                style={{ '--cd-sweep': `${sweepDegrees(cd[1], cd[2])}deg` } as React.CSSProperties}
              />
              <span className="dota-item-cd-text">{formatCooldown(cd[1])}</span>
            </>
          )}
          <div className="dota-tooltip dota-tooltip-right" role="tooltip">
            <div className="dota-tt-head">
              <div>
                <div className="dota-tt-title">{name}</div>
                {altName && altName !== name && <div className="dota-tt-sub">{altName}</div>}
              </div>
              {meta?.cost ? <span className="dota-tt-gold">{meta.cost}g</span> : null}
            </div>
            {(meta?.mana?.length || meta?.cd?.length) && (
              <div className="dota-tt-stats">
                {meta.mana && meta.mana.length > 0 && (
                  <span className="dota-tt-mana">
                    {lang === 'zh' ? '蓝耗' : 'Mana'} {formatNumSeries(meta.mana)}
                  </span>
                )}
                {meta.cd && meta.cd.length > 0 && (
                  <span className="dota-tt-cd">
                    {lang === 'zh' ? '冷却' : 'CD'} {formatNumSeries(meta.cd, 's')}
                  </span>
                )}
              </div>
            )}
            {desc && <p className="dota-tt-desc">{desc}</p>}
          </div>
        </>
      ) : (
        emptyPlaceholder && <span className="dota-item-empty-lbl">{emptyPlaceholder}</span>
      )}
    </div>
  );
};

function getUnitKindLabel(k: string, lang: 'zh' | 'en'): string {
  if (lang === 'zh') {
    switch (k) {
      case 'B':
        return '防御建筑';
      case 'C':
        return '线上小兵';
      case 'N':
        return '中立生物';
      case 'W':
        return '守卫';
      case 'K':
        return '信使';
      case 'S':
        return '召唤单位';
      case 'I':
        return '英雄幻象';
      default:
        return '单位';
    }
  }
  switch (k) {
    case 'B':
      return 'Building';
    case 'C':
      return 'Lane Creep';
    case 'N':
      return 'Neutral';
    case 'W':
      return 'Ward';
    case 'K':
      return 'Courier';
    case 'S':
      return 'Summon';
    case 'I':
      return 'Illusion';
    default:
      return 'Unit';
  }
}

export const UnitInspector: React.FC<Props> = ({
  lang,
  entity,
  heroDesc,
  strings,
  following,
  onToggleFollow,
  onClose,
}) => {
  const db = useDotaI18n();
  const rawName = strings[entity.n] ?? heroDesc?.npcName ?? `unit_${entity.id}`;
  const isHero = entity.k === 'H';
  const heroKey = heroDesc?.key || rawName;
  const heroMeta = isHero ? getHeroMeta(heroKey, db) : undefined;
  const displayName = getUnitName(heroKey, lang, db);
  const sideCls = entity.tm === 2 ? 'radiant' : entity.tm === 3 ? 'dire' : 'neutral';
  const sideLabel =
    entity.tm === 2
      ? lang === 'zh'
        ? '天辉'
        : 'Radiant'
      : entity.tm === 3
        ? lang === 'zh'
          ? '夜魇'
          : 'Dire'
        : lang === 'zh'
          ? '中立'
          : 'Neutral';

  const hpPct = entity.mhp > 0 ? Math.max(0, Math.min(100, (entity.hp / entity.mhp) * 100)) : 0;
  const hasMana = Boolean(entity.mmp && entity.mmp > 0);
  const mpPct = hasMana ? Math.max(0, Math.min(100, ((entity.mp ?? 0) / entity.mmp!) * 100)) : 0;

  const { innate, main: mainAbilities } = useMemo(
    () => prepareHeroAbilities(entity.ab ?? [], strings, db),
    [entity.ab, strings, db],
  );

  // Extract fixed 11-slot Dota 2 inventory (0..5 main, 6..8 backpack, 9 TP, 10 neutral)
  const rawIt = entity.it ?? [];
  const slotKey = (idx: number): string | null => {
    const strIdx = rawIt[idx];
    return strIdx != null && strIdx >= 0 && strings[strIdx] ? strings[strIdx] : null;
  };
  const mainItems = [0, 1, 2, 3, 4, 5].map(slotKey);
  const backpackItems = [6, 7, 8].map(slotKey);
  const tpItem = slotKey(9);
  const neutralItem = slotKey(10);

  // The extractor sends only slots that are actually cooling down, so index them by slot.
  const itemCooldowns = useMemo(() => {
    const map = new Map<number, ItemCooldown>();
    for (const cd of entity.icd ?? []) map.set(cd[0], cd);
    return map;
  }, [entity.icd]);

  const st = entity.st ?? 0;
  const hasBkb = Boolean(st & 4);
  const hasStun = Boolean(st & 1);
  const hasSilence = Boolean(st & 2);
  const hasInvis = Boolean(st & 8);
  const hasRoot = Boolean(st & 16);

  // Non-hero compact inspector
  if (!isHero) {
    return (
      <section className="unit-inspector unit-inspector-compact hud-panel" aria-label="Selected unit telemetry">
        <div className="dota-compact-head">
          <div>
            <div className="dota-hero-name-row">
              <span className="dota-hero-name">{displayName}</span>
              <span className={`dota-side-pill ${sideCls}`}>{sideLabel}</span>
              <span className="dota-unit-kind">{getUnitKindLabel(entity.k, lang)}</span>
            </div>
            <div className="dota-compact-meta mono">
              X:{Math.round(entity.x)} Y:{Math.round(entity.y)} Z:{Math.round(entity.z)} · {Math.round(entity.yaw)}°
            </div>
          </div>
          <div className="dota-hud-actions">
            <button
              type="button"
              className={`layer-pill ${following ? 'is-on' : ''}`}
              onClick={onToggleFollow}
              title={lang === 'zh' ? '镜头锁定跟随 (F)' : 'Lock camera follow (F)'}
            >
              <Crosshair size={10} style={{ marginRight: 3, verticalAlign: 'middle' }} />
              {following ? (lang === 'zh' ? '跟随中' : 'Following') : lang === 'zh' ? '跟随' : 'Follow'}
            </button>
            <button type="button" className="layer-pill" onClick={onClose} title={lang === 'zh' ? '关闭' : 'Close'}>
              <X size={11} />
            </button>
          </div>
        </div>
        <div className="dota-bars-stack">
          <div className="dota-bar dota-bar-hp">
            <div className="dota-bar-fill is-hp" style={{ width: `${hpPct}%` }} />
            <span className="dota-bar-text">
              {entity.hp} / {entity.mhp}
            </span>
          </div>
          {hasMana && (
            <div className="dota-bar dota-bar-mp">
              <div className="dota-bar-fill is-mp" style={{ width: `${mpPct}%` }} />
              <span className="dota-bar-text">
                {entity.mp ?? 0} / {entity.mmp}
              </span>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className={`unit-inspector dota-hud hud-panel is-${sideCls}`}
      aria-label="Dota 2 hero HUD"
    >
      {/* 1. Left Hero Portrait & Combat Telemetry */}
      <div className="dota-portrait-col">
        <div className="dota-portrait-top">
          <div className={`dota-portrait-frame ${sideCls} ${entity.al === 0 ? 'is-dead' : ''}`}>
            <PortraitImg key={heroKey} heroKey={heroKey} alt={displayName} />
            {heroMeta?.attr && (
              <img
                src={localAttrIconUrl(heroMeta.attr)}
                alt={getAttrLabel(heroMeta.attr, lang)}
                title={getAttrLabel(heroMeta.attr, lang)}
                className="dota-attr-badge"
              />
            )}
            <span className="dota-lv-badge" title={lang === 'zh' ? '英雄等级' : 'Hero Level'}>
              {entity.lv ?? 1}
            </span>
          </div>

          <div className="dota-hero-id">
            <div className="dota-hero-name-row">
              <span className="dota-hero-name" title={displayName}>
                {displayName}
              </span>
              <span className={`dota-side-pill ${sideCls}`}>{sideLabel}</span>
            </div>
            {heroDesc?.playerName && (
              <div className="dota-player-name" title={heroDesc.playerName}>
                {heroDesc.playerName}
              </div>
            )}
            <div className="dota-hud-actions">
              <button
                type="button"
                className={`layer-pill ${following ? 'is-on' : ''}`}
                onClick={onToggleFollow}
                title={lang === 'zh' ? '镜头锁定跟随 (F)' : 'Lock camera follow (F)'}
              >
                <Crosshair size={10} style={{ marginRight: 3, verticalAlign: 'middle' }} />
                {following ? (lang === 'zh' ? '跟随中' : 'Follow') : lang === 'zh' ? '跟随' : 'Follow'}
              </button>
              <button
                type="button"
                className="layer-pill dota-close-btn"
                onClick={onClose}
                title={lang === 'zh' ? '收起英雄栏' : 'Close HUD'}
              >
                <X size={10} />
              </button>
            </div>
          </div>
        </div>

        <div className="dota-telemetry-row mono">
          <span title={lang === 'zh' ? '击杀 / 阵亡 / 助攻' : 'Kills / Deaths / Assists'}>
            <strong>{entity.kl ?? 0}</strong>/{entity.dt ?? 0}/{entity.as ?? 0}
          </span>
          {entity.lh != null && (
            <span title={lang === 'zh' ? '正补 / 反补' : 'Last Hits / Denies'}>
              {lang === 'zh' ? '补' : 'CS'} {entity.lh}/{entity.dn ?? 0}
            </span>
          )}
          {entity.nw != null && entity.nw > 0 && (
            <span className="dota-nw-val" title={lang === 'zh' ? '财产总和' : 'Net Worth'}>
              {entity.nw >= 1000 ? `${(entity.nw / 1000).toFixed(1)}k` : entity.nw}g
            </span>
          )}
        </div>

        {(hasBkb || hasStun || hasSilence || hasInvis || hasRoot || entity.al === 0) && (
          <div className="dota-status-row">
            {entity.al === 0 && (
              <span className="status-tag dead">{lang === 'zh' ? '已阵亡' : 'DEAD'}</span>
            )}
            {hasBkb && <span className="status-tag bkb">{getStatusLabel('bkb', lang)}</span>}
            {hasStun && <span className="status-tag stun">{getStatusLabel('stun', lang)}</span>}
            {hasSilence && <span className="status-tag silence">{getStatusLabel('silence', lang)}</span>}
            {hasRoot && <span className="status-tag root">{getStatusLabel('root', lang)}</span>}
            {hasInvis && <span className="status-tag invis">{getStatusLabel('invis', lang)}</span>}
          </div>
        )}
      </div>

      {/* 2. Center Dota 2 Ability Strip + Stacked HP/MP Bars */}
      <div className="dota-center-col">
        <div className="dota-abilities-strip" aria-label={lang === 'zh' ? '英雄技能栏' : 'Hero Abilities'}>
          {innate && <InnateSlot key={innate.key} ab={innate} lang={lang} db={db} />}
          {mainAbilities.map((ab) => (
            <AbilitySlot key={ab.key} ab={ab} lang={lang} db={db} />
          ))}
        </div>

        <div className="dota-bars-stack">
          <div className="dota-bar dota-bar-hp">
            <div className="dota-bar-fill is-hp" style={{ width: `${hpPct}%` }} />
            <span className="dota-bar-text">
              {entity.hp} / {entity.mhp}
            </span>
          </div>
          <div className="dota-bar dota-bar-mp">
            <div className="dota-bar-fill is-mp" style={{ width: `${mpPct}%` }} />
            <span className="dota-bar-text">
              {hasMana ? `${entity.mp ?? 0} / ${entity.mmp}` : '—'}
            </span>
          </div>
        </div>
      </div>

      {/* 3. Right Dota 2 Inventory (3x2 Main + 3 Backpack + TP / Neutral) */}
      <div className="dota-items-col" aria-label={lang === 'zh' ? '英雄物品栏' : 'Hero Inventory'}>
        <div className="dota-inv-main">
          <div className="dota-inv-grid">
            {mainItems.map((it, idx) => (
              <ItemSlot
                key={`m-${idx}-${it ?? 'empty'}`}
                itemKey={it}
                lang={lang}
                db={db}
                variant="main"
                cd={itemCooldowns.get(idx)}
              />
            ))}
          </div>
          <div className="dota-backpack-row" title={lang === 'zh' ? '背包' : 'Backpack'}>
            {backpackItems.map((it, idx) => (
              <ItemSlot
                key={`b-${idx}-${it ?? 'empty'}`}
                itemKey={it}
                lang={lang}
                db={db}
                variant="backpack"
                cd={itemCooldowns.get(idx + 6)}
              />
            ))}
          </div>
        </div>
        <div className="dota-inv-side">
          <ItemSlot
            key={`tp-${tpItem ?? 'empty'}`}
            itemKey={tpItem}
            lang={lang}
            db={db}
            variant="tp"
            cd={itemCooldowns.get(9)}
          />
          <ItemSlot
            key={`neu-${neutralItem ?? 'empty'}`}
            itemKey={neutralItem}
            lang={lang}
            db={db}
            variant="neutral"
            cd={itemCooldowns.get(10)}
          />
        </div>
      </div>
    </section>
  );
};

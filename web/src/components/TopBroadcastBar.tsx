import { Box, Download, Moon, Sun } from 'lucide-react';
import React, { useState } from 'react';
import { formatClock, heroPortraitCdnUrl } from '../api/client';
import type { EntityFrame, HeroDescriptor, ReplayManifest } from '../engine/types';
import { type DotaUiI18n, getHeroName, localHeroIconUrl, useDotaI18n } from '../i18n/dotaI18n';

interface Props {
  lang: 'zh' | 'en';
  onToggleLang: () => void;
  manifest: ReplayManifest | null;
  currentTime: number;
  isDay: boolean;
  rScore: number;
  dScore: number;
  entityMap: Map<number, EntityFrame>;
  selectedEntityId: number | null;
  onSelectHero: (hero: HeroDescriptor) => void;
  onOpenLibrary: () => void;
  onOpenAssets: () => void;
  customAssetCount: number;
}

const HeroSlot: React.FC<{
  hero: HeroDescriptor;
  entity: EntityFrame | undefined;
  selected: boolean;
  lang: 'zh' | 'en';
  db: DotaUiI18n | null;
  onClick: () => void;
}> = ({ hero, entity, selected, lang, db, onClick }) => {
  const [fallbackStep, setFallbackStep] = useState<0 | 1 | 2>(0);
  const hpPct = entity && entity.mhp > 0 ? Math.max(0, Math.min(100, (entity.hp / entity.mhp) * 100)) : 100;
  const mpPct = entity && entity.mmp && entity.mmp > 0 ? Math.max(0, Math.min(100, ((entity.mp ?? 0) / entity.mmp) * 100)) : 0;
  const isDead = entity ? entity.al === 0 : false;
  const side = hero.team === 2 ? 'radiant' : 'dire';
  const heroName = getHeroName(hero.key, lang, db);
  const imgSrc = fallbackStep === 0 ? localHeroIconUrl(hero.key) : heroPortraitCdnUrl(hero.key);

  return (
    <button
      type="button"
      className={`hero-slot-btn ${selected ? 'is-selected' : ''} ${isDead ? 'is-dead' : ''}`}
      onClick={onClick}
      title={`${heroName}${hero.playerName ? ` (${hero.playerName})` : ''}`}
    >
      <div className="hero-slot-img-wrap">
        {fallbackStep < 2 ? (
          <img
            src={imgSrc}
            alt={heroName}
            onError={() => setFallbackStep((s) => (s === 0 ? 1 : 2))}
          />
        ) : (
          <span className="hero-slot-fallback">{heroName.slice(0, 3)}</span>
        )}
        {entity?.lv ? <span className="hero-slot-lv">{entity.lv}</span> : null}
      </div>
      <div className="hero-slot-name">{heroName}</div>
      <div className={`hero-slot-hp ${side}`}>
        <span style={{ width: `${hpPct}%` }} />
      </div>
      <div className="hero-slot-mp">
        <span style={{ width: `${mpPct}%` }} />
      </div>
    </button>
  );
};

export const TopBroadcastBar: React.FC<Props> = ({
  lang,
  onToggleLang,
  manifest,
  currentTime,
  isDay,
  rScore,
  dScore,
  entityMap,
  selectedEntityId,
  onSelectHero,
  onOpenLibrary,
  onOpenAssets,
  customAssetCount,
}) => {
  const db = useDotaI18n();
  const radiant = (manifest?.heroes ?? []).filter((h) => h.team === 2).slice(0, 5);
  const dire = (manifest?.heroes ?? []).filter((h) => h.team === 3).slice(0, 5);

  // Live gold advantage from entities or minute graph
  let rNW = 0;
  let dNW = 0;
  for (const h of radiant) rNW += entityMap.get(h.entityId)?.nw ?? 0;
  for (const h of dire) dNW += entityMap.get(h.entityId)?.nw ?? 0;
  let goldLead = rNW - dNW;
  if (rNW === 0 && dNW === 0 && manifest?.goldGraph?.length) {
    const min = Math.max(0, Math.floor(currentTime / 60));
    const gp = manifest.goldGraph.find((g) => g.minute === min) ?? manifest.goldGraph[manifest.goldGraph.length - 1];
    if (gp) goldLead = gp.lead;
  }

  const fmtLead = (v: number) => {
    const k = Math.abs(v) / 1000;
    return `${v >= 0 ? '+' : '-'}${k >= 1 ? `${k.toFixed(1)}k` : Math.abs(v)}`;
  };

  return (
    <header className="top-bar">
      <div className="top-left-tools">
        <div className="brand-mark">
          <span className="brand-dot" aria-hidden="true" />
          <h1>{lang === 'zh' ? 'Dota 2 · 3D 录像' : 'Dota 2 · 3D Replay'}</h1>
        </div>
        <button id="btn-open-library" type="button" className="hud-btn is-primary" onClick={onOpenLibrary}>
          <Download size={14} />
          <span>{lang === 'zh' ? '录像库 / 下载' : 'Replays / Download'}</span>
        </button>
      </div>

      {manifest && (
        <div className="broadcast-strip" aria-label="Match scoreboard">
          <div className="team-strip">
            {radiant.map((h) => (
              <HeroSlot
                key={h.entityId}
                hero={h}
                entity={entityMap.get(h.entityId)}
                selected={selectedEntityId === h.entityId}
                lang={lang}
                db={db}
                onClick={() => onSelectHero(h)}
              />
            ))}
          </div>

          <div className="clock-box">
            <span className="score-num radiant">{rScore}</span>
            <div className="clock-center">
              <span className="clock-time">{formatClock(currentTime)}</span>
              <div className="clock-meta">
                {isDay ? <Sun size={11} color="#e5c378" /> : <Moon size={11} color="#7ca7db" />}
                <span className={`gold-lead-pill ${goldLead >= 0 ? 'radiant' : 'dire'}`}>
                  {goldLead === 0 ? '0' : fmtLead(goldLead)}
                </span>
              </div>
            </div>
            <span className="score-num dire">{dScore}</span>
          </div>

          <div className="team-strip">
            {dire.map((h) => (
              <HeroSlot
                key={h.entityId}
                hero={h}
                entity={entityMap.get(h.entityId)}
                selected={selectedEntityId === h.entityId}
                lang={lang}
                db={db}
                onClick={() => onSelectHero(h)}
              />
            ))}
          </div>
        </div>
      )}

      <div className="top-right-tools">
        <button id="btn-open-assets" type="button" className="hud-btn" onClick={onOpenAssets}>
          <Box size={14} />
          <span>
            {lang === 'zh' ? '3D 模型 / 地图' : '3D Assets'}
            {customAssetCount > 0 ? ` (${customAssetCount})` : ''}
          </span>
        </button>
        <button id="btn-toggle-lang" type="button" className="hud-btn mono" onClick={onToggleLang}>
          {lang === 'zh' ? 'EN' : '中文'}
        </button>
      </div>
    </header>
  );
};

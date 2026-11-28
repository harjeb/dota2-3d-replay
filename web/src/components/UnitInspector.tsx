import { Crosshair, X } from 'lucide-react';
import React, { useState } from 'react';
import { formatAbilityName, formatHeroName, formatItemName, heroPortraitUrl } from '../api/client';
import type { EntityFrame, HeroDescriptor } from '../engine/types';

interface Props {
  lang: 'zh' | 'en';
  entity: EntityFrame;
  heroDesc?: HeroDescriptor;
  strings: string[];
  following: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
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
  const [imgErr, setImgErr] = useState(false);
  const rawName = strings[entity.n] ?? heroDesc?.npcName ?? `unit_${entity.id}`;
  const displayName = formatHeroName(rawName);
  const isHero = entity.k === 'H';
  const sideCls = entity.tm === 2 ? 'radiant' : entity.tm === 3 ? 'dire' : '';

  const hpPct = entity.mhp > 0 ? Math.max(0, Math.min(100, (entity.hp / entity.mhp) * 100)) : 0;
  const mpPct = entity.mmp && entity.mmp > 0 ? Math.max(0, Math.min(100, ((entity.mp ?? 0) / entity.mmp) * 100)) : 0;

  const items = (entity.it ?? []).filter((idx) => idx >= 0 && strings[idx]).map((idx) => strings[idx]);
  const abilities = (entity.ab ?? []).filter(([idx]) => idx >= 0 && strings[idx]);

  return (
    <section className="unit-inspector hud-panel" aria-label="Selected unit telemetry">
      <div className="unit-id-col">
        <div className={`unit-avatar ${sideCls}`}>
          {isHero && !imgErr ? (
            <img src={heroPortraitUrl(heroDesc?.key || rawName)} alt={displayName} onError={() => setImgErr(true)} />
          ) : (
            <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
              {entity.k}
            </span>
          )}
        </div>
        <div>
          <div className="unit-name">{displayName}</div>
          <div className="unit-sub">
            {heroDesc?.playerName ? `${heroDesc.playerName} · ` : ''}
            {entity.lv ? `Lv.${entity.lv} · ` : ''}
            {entity.tm === 2
              ? lang === 'zh'
                ? '天辉'
                : 'Radiant'
              : entity.tm === 3
                ? lang === 'zh'
                  ? '夜魇'
                  : 'Dire'
                : lang === 'zh'
                  ? '中立'
                  : 'Neutral'}
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button
              type="button"
              className={`layer-pill ${following ? 'is-on' : ''}`}
              onClick={onToggleFollow}
              title={lang === 'zh' ? '镜头锁定跟随 (F)' : 'Lock camera follow (F)'}
            >
              <Crosshair size={10} style={{ marginRight: 3, verticalAlign: 'middle' }} />
              {following ? (lang === 'zh' ? '跟随中' : 'Following') : lang === 'zh' ? '跟随' : 'Follow'}
            </button>
            <button type="button" className="layer-pill" onClick={onClose} title="Close">
              <X size={10} />
            </button>
          </div>
        </div>
      </div>

      <div className="unit-mid-col">
        <div className="unit-vitals">
          <div className="vital-bar">
            <div className={`vital-bar-fill ${entity.tm === 3 ? 'hp-dire' : 'hp'}`} style={{ width: `${hpPct}%` }} />
            <span className="vital-bar-text">
              HP {entity.hp} / {entity.mhp}
            </span>
          </div>
          {entity.mmp && entity.mmp > 0 ? (
            <div className="vital-bar">
              <div className="vital-bar-fill mp" style={{ width: `${mpPct}%` }} />
              <span className="vital-bar-text">
                MP {entity.mp ?? 0} / {entity.mmp}
              </span>
            </div>
          ) : (
            <div className="vital-bar">
              <span className="vital-bar-text" style={{ color: '#9aa7b8' }}>
                {entity.al ? (lang === 'zh' ? '存活' : 'Alive') : lang === 'zh' ? '已阵亡' : 'Dead'}
              </span>
            </div>
          )}
        </div>

        <div className="unit-meta-row">
          <span className="coord-chip" title="Raw Source 2 3D world coordinates & facing yaw">
            X:{Math.round(entity.x)} Y:{Math.round(entity.y)} Z:{Math.round(entity.z)} · {Math.round(entity.yaw)}°
          </span>
          {isHero && (
            <>
              <span className="mono">
                KDA {entity.kl ?? 0}/{entity.dt ?? 0}/{entity.as ?? 0}
              </span>
              {entity.nw ? <span className="mono">NW {entity.nw.toLocaleString()}g</span> : null}
              {entity.lh != null ? (
                <span className="mono">
                  CS {entity.lh}/{entity.dn ?? 0}
                </span>
              ) : null}
            </>
          )}
          {Boolean((entity.st ?? 0) & 4) && <span className="status-tag bkb">BKB</span>}
          {Boolean((entity.st ?? 0) & 1) && <span className="status-tag stun">STUN</span>}
          {Boolean((entity.st ?? 0) & 8) && <span className="status-tag invis">INVIS</span>}
        </div>

        {abilities.length > 0 && (
          <div className="unit-abilities">
            {abilities.map(([abIdx, lv, cdTenths], i) => (
              <span key={`${abIdx}-${i}`} className={`mini-chip ${cdTenths > 0 ? 'on-cd' : ''}`}>
                {formatAbilityName(strings[abIdx]).split(' ').slice(-2).join(' ')} L{lv}
                {cdTenths > 0 ? ` (${(cdTenths / 10).toFixed(0)}s)` : ''}
              </span>
            ))}
          </div>
        )}

        {items.length > 0 && (
          <div className="unit-items">
            {items.slice(0, 7).map((it, i) => (
              <span key={`${it}-${i}`} className="mini-chip">
                {formatItemName(it)}
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

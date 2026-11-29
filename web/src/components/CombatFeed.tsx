import { ChevronRight, Flame } from 'lucide-react';
import React from 'react';
import { formatClock } from '../api/client';
import type { TimelineMarker } from '../engine/types';
import { formatTimelineMarker, useDotaI18n } from '../i18n/dotaI18n';

interface Props {
  lang: 'zh' | 'en';
  timeline: TimelineMarker[];
  currentTime: number;
  open: boolean;
  onToggleOpen: () => void;
  onJumpToMarker: (marker: TimelineMarker) => void;
}

export const CombatFeed: React.FC<Props> = ({
  lang,
  timeline,
  currentTime,
  open,
  onToggleOpen,
  onJumpToMarker,
}) => {
  const db = useDotaI18n();
  if (!open) {
    return (
      <button
        type="button"
        className="hud-btn"
        style={{ position: 'absolute', right: 14, top: 66, zIndex: 18 }}
        onClick={onToggleOpen}
      >
        <Flame size={13} />
        <span>{lang === 'zh' ? '关键事件' : 'Events'}</span>
      </button>
    );
  }

  return (
    <aside className="event-feed hud-panel" aria-label="Match combat and objective timeline">
      <div className="event-feed-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Flame size={13} color="#cca356" />
          {lang === 'zh' ? `关键事件 (${timeline.length})` : `Key Events (${timeline.length})`}
        </span>
        <button
          type="button"
          className="icon-btn"
          style={{ width: 24, height: 24 }}
          onClick={onToggleOpen}
          title={lang === 'zh' ? '收起' : 'Collapse'}
        >
          <ChevronRight size={13} />
        </button>
      </div>

      <div className="event-feed-list">
        {timeline.length === 0 ? (
          <p className="hint-text" style={{ padding: 10 }}>
            {lang === 'zh' ? '当前录像暂无关键时间轴事件。' : 'No timeline markers in this replay.'}
          </p>
        ) : (
          timeline.map((m, idx) => {
            const isNow = Math.abs(currentTime - m.t) <= 2.5;
            const isPast = m.t < currentTime - 2.5;
            return (
              <button
                key={`${m.t}-${idx}`}
                type="button"
                className={`event-row ${isNow ? 'is-now' : isPast ? 'is-past' : ''}`}
                onClick={() => onJumpToMarker(m)}
              >
                <span className="event-time">{formatClock(m.t)}</span>
                <span className="event-label">{formatTimelineMarker(m, lang, db)}</span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
};

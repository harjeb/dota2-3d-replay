import { Eye, Pause, Play, RotateCcw, SkipBack, SkipForward, Video } from 'lucide-react';
import React, { useEffect, useRef } from 'react';
import { formatClock } from '../api/client';
import type { CameraPreset, ReplayManifest, SceneLayers, VisionMode } from '../engine/types';
import { formatTimelineMarker, useDotaI18n } from '../i18n/dotaI18n';

interface Props {
  lang: 'zh' | 'en';
  manifest: ReplayManifest | null;
  currentTime: number;
  playing: boolean;
  speed: number;
  visionMode: VisionMode;
  layers: SceneLayers;
  loadingChunk: boolean;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  onStep: (deltaSec: number) => void;
  onSpeedChange: (speed: number) => void;
  onVisionChange: (mode: VisionMode) => void;
  onCameraPreset: (preset: CameraPreset) => void;
  onToggleLayer: (key: keyof SceneLayers) => void;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];

export const TransportBar: React.FC<Props> = ({
  lang,
  manifest,
  currentTime,
  playing,
  speed,
  visionMode,
  layers,
  loadingChunk,
  onTogglePlay,
  onSeek,
  onStep,
  onSpeedChange,
  onVisionChange,
  onCameraPreset,
  onToggleLayer,
}) => {
  const db = useDotaI18n();
  const barRef = useRef<HTMLElement>(null);
  const start = manifest?.startTime ?? 0;
  const end = manifest?.endTime ?? 180;
  const span = Math.max(1, end - start);

  // Dynamically sync --transport-h on .replay-shell so minimap/HUD/feed never overlap even if controls wrap
  useEffect(() => {
    const el = barRef.current;
    if (!el) return undefined;
    const shell = el.closest('.replay-shell') as HTMLElement | null;
    if (!shell) return undefined;
    const sync = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) shell.style.setProperty('--transport-h', `${h}px`);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const layerItems: Array<{ key: keyof SceneLayers; zh: string; en: string }> = [
    { key: 'creeps', zh: '兵线', en: 'Creeps' },
    { key: 'wards', zh: '眼位', en: 'Wards' },
    { key: 'visionRings', zh: '视野圈', en: 'Rings' },
    { key: 'projectiles', zh: '弹道', en: 'Proj' },
    { key: 'spells', zh: '特效', en: 'Spells' },
    { key: 'trails', zh: '轨迹', en: 'Trails' },
    { key: 'nameplates', zh: '血条', en: 'Bars' },
    { key: 'trees', zh: '树木', en: 'Trees' },
    { key: 'grid', zh: '网格', en: 'Grid' },
    { key: 'audio', zh: '音效', en: 'Sound' },
  ];

  return (
    <section ref={barRef} className="transport-bar hud-panel" aria-label="Playback timeline and controls">
      <div className="scrubber-wrap">
        <div className="scrubber-markers">
          {(manifest?.timeline ?? []).map((m, idx) => {
            const pct = ((m.t - start) / span) * 100;
            if (pct < 0 || pct > 100) return null;
            const cls =
              m.kind === 'roshan' || m.kind === 'building' || m.kind === 'aegis'
                ? 'objective'
                : m.team === 2
                  ? 'kill-radiant'
                  : 'kill-dire';
            return (
              <span
                key={`${m.t}-${idx}`}
                className={`scrubber-pin ${cls}`}
                style={{ left: `${pct}%` }}
                title={`${formatClock(m.t)} · ${formatTimelineMarker(m, lang, db)}`}
              />
            );
          })}
        </div>
        <input
          id="timeline-scrubber"
          type="range"
          className="timeline-range"
          min={start}
          max={end}
          step={0.1}
          value={Math.max(start, Math.min(end, currentTime))}
          onChange={(e) => onSeek(Number(e.target.value))}
          aria-label={lang === 'zh' ? '回放进度条' : 'Replay timeline'}
        />
      </div>

      <div className="transport-controls">
        <div className="control-group">
          <button
            id="btn-step-back"
            type="button"
            className="icon-btn"
            onClick={() => onStep(-5)}
            title={lang === 'zh' ? '后退 5 秒' : 'Back 5s'}
          >
            <SkipBack size={14} />
          </button>
          <button
            id="btn-play-pause"
            type="button"
            className="icon-btn is-primary"
            onClick={onTogglePlay}
            title={playing ? (lang === 'zh' ? '暂停 (Space)' : 'Pause (Space)') : lang === 'zh' ? '播放 (Space)' : 'Play (Space)'}
          >
            {playing ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <button
            id="btn-step-fwd"
            type="button"
            className="icon-btn"
            onClick={() => onStep(5)}
            title={lang === 'zh' ? '前进 5 秒' : 'Forward 5s'}
          >
            <SkipForward size={14} />
          </button>

          <span className="mono" style={{ fontSize: 12, marginLeft: 4, minWidth: 96 }}>
            {formatClock(currentTime)} / {formatClock(end)}
          </span>
          {loadingChunk && (
            <span className="badge is-gold">{lang === 'zh' ? '加载分片…' : 'Loading chunk…'}</span>
          )}

          <div className="segmented" aria-label="Playback speed">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                className={speed === s ? 'is-active' : ''}
                onClick={() => onSpeedChange(s)}
              >
                {s}x
              </button>
            ))}
          </div>
        </div>

        <div className="control-group">
          <Eye size={13} color="#9aa7b8" />
          <div className="segmented" aria-label="Fog of war vision perspective">
            <button
              type="button"
              className={visionMode === 'all' ? 'is-active' : ''}
              onClick={() => onVisionChange('all')}
              title={lang === 'zh' ? '全图视野' : 'All Vision'}
            >
              {lang === 'zh' ? '全图' : 'All'}
            </button>
            <button
              type="button"
              className={visionMode === 'radiant' ? 'is-active radiant' : ''}
              onClick={() => onVisionChange('radiant')}
              title={lang === 'zh' ? '天辉视野迷雾' : 'Radiant Fog of War'}
            >
              {lang === 'zh' ? '天辉' : 'Radiant'}
            </button>
            <button
              type="button"
              className={visionMode === 'dire' ? 'is-active dire' : ''}
              onClick={() => onVisionChange('dire')}
              title={lang === 'zh' ? '夜魇视野迷雾' : 'Dire Fog of War'}
            >
              {lang === 'zh' ? '夜魇' : 'Dire'}
            </button>
          </div>

          <Video size={13} color="#9aa7b8" style={{ marginLeft: 2 }} />
          <div className="segmented" aria-label="Camera presets">
            <button type="button" onClick={() => onCameraPreset('dota')}>
              {lang === 'zh' ? '经典' : 'Dota'}
            </button>
            <button type="button" onClick={() => onCameraPreset('cinematic')}>
              {lang === 'zh' ? '特写' : 'Cinematic'}
            </button>
            <button type="button" onClick={() => onCameraPreset('topdown')}>
              {lang === 'zh' ? '俯视' : 'Top'}
            </button>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onCameraPreset('dota')}
            title={lang === 'zh' ? '重置视角 (C)' : 'Reset Camera (C)'}
          >
            <RotateCcw size={13} />
          </button>
        </div>

        <div className="control-group">
          {layerItems.map((it) => (
            <button
              key={it.key}
              type="button"
              className={`layer-pill ${layers[it.key] ? 'is-on' : ''}`}
              onClick={() => onToggleLayer(it.key)}
            >
              {lang === 'zh' ? it.zh : it.en}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
};

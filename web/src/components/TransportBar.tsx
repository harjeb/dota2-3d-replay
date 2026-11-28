import { Eye, Pause, Play, RotateCcw, SkipBack, SkipForward, Video } from 'lucide-react';
import React from 'react';
import { formatClock } from '../api/client';
import type { CameraPreset, ReplayManifest, SceneLayers, VisionMode } from '../engine/types';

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
  const start = manifest?.startTime ?? 0;
  const end = manifest?.endTime ?? 180;
  const span = Math.max(1, end - start);

  const layerItems: Array<{ key: keyof SceneLayers; zh: string; en: string }> = [
    { key: 'creeps', zh: '兵线/野怪', en: 'Creeps' },
    { key: 'wards', zh: '眼位', en: 'Wards' },
    { key: 'visionRings', zh: '视野圈', en: 'Rings' },
    { key: 'projectiles', zh: '弹道', en: 'Proj' },
    { key: 'trails', zh: '轨迹', en: 'Trails' },
    { key: 'nameplates', zh: '血条', en: 'Bars' },
    { key: 'trees', zh: '树木', en: 'Trees' },
    { key: 'grid', zh: '网格', en: 'Grid' },
  ];

  return (
    <section className="transport-bar hud-panel" aria-label="Playback timeline and controls">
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
                title={`${formatClock(m.t)} · ${m.label}`}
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
            >
              {lang === 'zh' ? '全图视野' : 'All Vision'}
            </button>
            <button
              type="button"
              className={visionMode === 'radiant' ? 'is-active radiant' : ''}
              onClick={() => onVisionChange('radiant')}
            >
              {lang === 'zh' ? '天辉迷雾' : 'Radiant'}
            </button>
            <button
              type="button"
              className={visionMode === 'dire' ? 'is-active dire' : ''}
              onClick={() => onVisionChange('dire')}
            >
              {lang === 'zh' ? '夜魇迷雾' : 'Dire'}
            </button>
          </div>

          <Video size={13} color="#9aa7b8" style={{ marginLeft: 4 }} />
          <div className="segmented" aria-label="Camera presets">
            <button type="button" onClick={() => onCameraPreset('dota')}>
              {lang === 'zh' ? '经典视角' : 'Dota'}
            </button>
            <button type="button" onClick={() => onCameraPreset('cinematic')}>
              {lang === 'zh' ? '低空特写' : 'Cinematic'}
            </button>
            <button type="button" onClick={() => onCameraPreset('topdown')}>
              {lang === 'zh' ? '全图俯视' : 'Top'}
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

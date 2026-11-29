import { Check, RefreshCw, Save, X } from 'lucide-react';
import React, { useState } from 'react';
import type { AssetLoadReport } from '../engine/AssetManager';
import type { AssetManifest, HeroDescriptor, MapTransformConfig } from '../engine/types';
import { getHeroName, useDotaI18n } from '../i18n/dotaI18n';

interface Props {
  lang: 'zh' | 'en';
  assetManifest: AssetManifest | null;
  assetReport: AssetLoadReport | null;
  heroes: HeroDescriptor[];
  transform: MapTransformConfig;
  onTransformChange: (next: MapTransformConfig) => void;
  onSaveTransform: (next: MapTransformConfig) => Promise<void>;
  onReloadAssets: () => Promise<void>;
  onClose: () => void;
}

export const AssetsDrawer: React.FC<Props> = ({
  lang,
  assetManifest,
  assetReport,
  heroes,
  transform,
  onTransformChange,
  onSaveTransform,
  onReloadAssets,
  onClose,
}) => {
  const db = useDotaI18n();
  const [reloading, setReloading] = useState(false);
  const [saved, setSaved] = useState(false);

  const patch = (p: Partial<MapTransformConfig>) => {
    setSaved(false);
    onTransformChange({ ...transform, ...p });
  };

  const handleReload = async () => {
    setReloading(true);
    try {
      await onReloadAssets();
    } finally {
      setReloading(false);
    }
  };

  const handleSave = async () => {
    await onSaveTransform(transform);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const loadedSet = new Set(assetReport?.loadedModels ?? []);

  return (
    <aside className="drawer-card" aria-label="Custom 3D Map and Model Assets">
      <div className="modal-head">
        <h2>{lang === 'zh' ? '3D 模型与地图接入 / 校准' : '3D Map & Model Assets'}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <X size={15} />
        </button>
      </div>

      <div className="modal-body">
        <div className="section-block">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3>{lang === 'zh' ? '如何接入你的模型与地图' : 'Drop-in Custom glTF / GLB Assets'}</h3>
            <button type="button" className="hud-btn" onClick={handleReload} disabled={reloading}>
              <RefreshCw size={12} />
              <span>{lang === 'zh' ? '重新扫描' : 'Reload'}</span>
            </button>
          </div>
          <p className="hint-text">
            {lang === 'zh'
              ? '把 .glb / .gltf 文件放入以下目录后点「重新扫描」即可自动替换内置程序化模型，支持骨骼动画（自动匹配 idle / run / attack / cast / death）：'
              : 'Drop .glb / .gltf files into the folders below and click Reload. Rigged skeletal animations (idle / run / attack / cast / death) bind automatically:'}
          </p>
          <div className="asset-table mono">
            <div className="asset-row">
              <span>assets/map/map.glb</span>
              <span className={`badge ${assetReport?.customMapLoaded ? 'is-good' : ''}`}>
                {assetReport?.customMapLoaded ? 'Custom GLB' : 'Procedural 3D'}
              </span>
            </div>
            <div className="asset-row">
              <span>assets/map/minimap.png</span>
              <span className={`badge ${assetReport?.minimapTextureUrl ? 'is-good' : ''}`}>
                {assetReport?.minimapTextureUrl ? 'Loaded' : 'Schematic'}
              </span>
            </div>
            <div className="asset-row">
              <span>assets/heroes/&lt;hero_key&gt;.glb</span>
              <span className="badge">
                {Object.keys(assetManifest?.heroes ?? {}).length} {lang === 'zh' ? '个自定义' : 'custom'}
              </span>
            </div>
            <div className="asset-row">
              <span>assets/buildings/*.glb</span>
              <span className="badge">
                {Object.keys(assetManifest?.buildings ?? {}).length} {lang === 'zh' ? '个自定义' : 'custom'}
              </span>
            </div>
            <div className="asset-row">
              <span>assets/units/*.glb &amp; wards/*.glb</span>
              <span className="badge">
                {Object.keys(assetManifest?.units ?? {}).length + Object.keys(assetManifest?.wards ?? {}).length}{' '}
                {lang === 'zh' ? '个自定义' : 'custom'}
              </span>
            </div>
          </div>
          {assetManifest?.assetsDir && (
            <p className="hint-text mono" style={{ fontSize: 10, wordBreak: 'break-all' }}>
              DIR: {assetManifest.assetsDir}
            </p>
          )}
        </div>

        {/* Live Map Coordinate Alignment Calibration */}
        <div className="section-block">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3>{lang === 'zh' ? '地图坐标实时校准（Source 2 → 3D 场景）' : 'Map Coordinate Calibration'}</h3>
            <button type="button" className="hud-btn is-primary" style={{ height: 26 }} onClick={handleSave}>
              {saved ? <Check size={12} /> : <Save size={12} />}
              <span>{saved ? (lang === 'zh' ? '已保存' : 'Saved') : lang === 'zh' ? '保存配置' : 'Save'}</span>
            </button>
          </div>

          <div className="slider-grid">
            <label className="slider-field">
              <span>
                World Scale <strong className="mono">{transform.scale.toFixed(4)}</strong>
              </span>
              <input
                type="range"
                min={0.002}
                max={0.03}
                step={0.0005}
                value={transform.scale}
                onChange={(e) => patch({ scale: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Height (Z) Scale <strong className="mono">{transform.heightScale.toFixed(4)}</strong>
              </span>
              <input
                type="range"
                min={0.002}
                max={0.03}
                step={0.0005}
                value={transform.heightScale}
                onChange={(e) => patch({ heightScale: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Map GLB Scale <strong className="mono">{transform.modelScale.toFixed(2)}</strong>
              </span>
              <input
                type="range"
                min={0.1}
                max={5}
                step={0.05}
                value={transform.modelScale}
                onChange={(e) => patch({ modelScale: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Rotate Y <strong className="mono">{transform.rotYDeg}°</strong>
              </span>
              <input
                type="range"
                min={-180}
                max={180}
                step={1}
                value={transform.rotYDeg}
                onChange={(e) => patch({ rotYDeg: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Offset X <strong className="mono">{transform.offsetX.toFixed(1)}</strong>
              </span>
              <input
                type="range"
                min={-50}
                max={50}
                step={0.5}
                value={transform.offsetX}
                onChange={(e) => patch({ offsetX: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Offset Y (Elev) <strong className="mono">{transform.offsetY.toFixed(1)}</strong>
              </span>
              <input
                type="range"
                min={-20}
                max={20}
                step={0.2}
                value={transform.offsetY}
                onChange={(e) => patch({ offsetY: Number(e.target.value) })}
              />
            </label>
            <label className="slider-field">
              <span>
                Offset Z <strong className="mono">{transform.offsetZ.toFixed(1)}</strong>
              </span>
              <input
                type="range"
                min={-50}
                max={50}
                step={0.5}
                value={transform.offsetZ}
                onChange={(e) => patch({ offsetZ: Number(e.target.value) })}
              />
            </label>
          </div>

          <div style={{ display: 'flex', gap: 14, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={transform.flipZ}
                onChange={(e) => patch({ flipZ: e.target.checked })}
              />
              <span>{lang === 'zh' ? '翻转 Z 轴 (+Y 为北)' : 'Flip Z (+Y = North)'}</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={transform.useReplayZ}
                onChange={(e) => patch({ useReplayZ: e.target.checked })}
              />
              <span>{lang === 'zh' ? '使用录像原始 Z 高度' : 'Use Replay Z Elevation'}</span>
            </label>
          </div>
        </div>

        {/* Hero Model Slot Status for Current Match */}
        <div className="section-block">
          <h3>{lang === 'zh' ? '本场 10 个英雄模型绑定状态' : 'Current Match Hero Model Slots'}</h3>
          <div className="asset-table mono">
            {heroes.map((h) => {
              const isCustom = loadedSet.has(`hero:${h.key.toLowerCase()}`);
              const heroName = getHeroName(h.key, lang, db);
              return (
                <div key={h.entityId} className="asset-row">
                  <span>
                    {heroName} <span style={{ color: 'var(--text-muted)' }}>({h.key}.glb)</span>
                  </span>
                  <span className={`badge ${isCustom ? 'is-good' : ''}`}>
                    {isCustom ? 'Custom GLB' : 'Fallback Mesh'}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {(assetReport?.failedModels?.length ?? 0) > 0 && (
          <div className="progress-box is-error">
            <strong>{lang === 'zh' ? '部分模型加载失败' : 'Asset Load Errors'}</strong>
            {assetReport!.failedModels.map((f) => (
              <span key={f.key} className="mono" style={{ fontSize: 10 }}>
                {f.key} ({f.url}): {f.error}
              </span>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
};

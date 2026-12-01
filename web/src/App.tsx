import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAssetManifest,
  saveMapTransformConfig,
} from './api/client';
import { createReplaySource } from './api/replaySource';
import { AssetsDrawer } from './components/AssetsDrawer';
import { CombatFeed } from './components/CombatFeed';
import { MinimapPanel } from './components/MinimapPanel';
import { ReplayLibraryModal } from './components/ReplayLibraryModal';
import { TopBroadcastBar } from './components/TopBroadcastBar';
import { TransportBar } from './components/TransportBar';
import { UnitInspector } from './components/UnitInspector';
import type { AssetLoadReport } from './engine/AssetManager';
import { ChunkStreamer } from './engine/ChunkStreamer';
import { DEFAULT_TRANSFORM } from './engine/CoordinateSystem';
import { interpolateReplayState } from './engine/Interpolator';
import { ReplayScene } from './engine/ReplayScene';
import type {
  AssetManifest,
  CameraPreset,
  EntityFrame,
  HeroDescriptor,
  MapTransformConfig,
  PingEvent,
  ProjectedPlate,
  ReplayManifest,
  SceneLayers,
  TimelineMarker,
  VisionMode,
} from './engine/types';
import { getStatusLabel, getUnitName, useDotaI18n } from './i18n/dotaI18n';

export function App() {
  const viewportRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<ReplayScene | null>(null);
  const streamerRef = useRef<ChunkStreamer | null>(null);
  const manifestRef = useRef<ReplayManifest | null>(null);
  const replaySourceRef = useRef(createReplaySource());
  const dotaI18n = useDotaI18n();

  const [lang, setLang] = useState<'zh' | 'en'>('zh');
  const [replayId, setReplayId] = useState<string | null>(null);
  const [manifest, setManifest] = useState<ReplayManifest | null>(null);
  const [assetManifest, setAssetManifest] = useState<AssetManifest | null>(null);
  const [assetReport, setAssetReport] = useState<AssetLoadReport | null>(null);
  const [transform, setTransform] = useState<MapTransformConfig>({ ...DEFAULT_TRANSFORM });

  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [isDay, setIsDay] = useState(true);
  const [rScore, setRScore] = useState(0);
  const [dScore, setDScore] = useState(0);
  const [loadingChunk, setLoadingChunk] = useState(false);

  const [visionMode, setVisionMode] = useState<VisionMode>('all');
  const [layers, setLayers] = useState<SceneLayers>({
    creeps: true,
    wards: true,
    visionRings: true,
    projectiles: true,
    spells: true,
    trails: true,
    nameplates: true,
    grid: false,
    trees: true,
    audio: true,
  });

  const [entities, setEntities] = useState<EntityFrame[]>([]);
  const [entityMap, setEntityMap] = useState<Map<number, EntityFrame>>(new Map());
  const [pings, setPings] = useState<PingEvent[]>([]);
  const [plates, setPlates] = useState<ProjectedPlate[]>([]);
  const [selectedEntityId, setSelectedEntityId] = useState<number | null>(null);
  const [followEntityId, setFollowEntityId] = useState<number | null>(null);

  const [feedOpen, setFeedOpen] = useState(true);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);

  // Refs synced for the 60 FPS playback timer loop
  const timeRef = useRef(0);
  const playingRef = useRef(true);
  const speedRef = useRef(1);
  const lastUiSyncRef = useRef(0);

  playingRef.current = playing;
  speedRef.current = speed;

  // 1. Mount Three.js WebGL ReplayScene once
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;

    const scene = new ReplayScene(el, {
      onSelectEntity: (id) => {
        setSelectedEntityId(id);
        if (id == null) setFollowEntityId(null);
      },
      onPlatesUpdate: (nextPlates) => setPlates(nextPlates),
      onAssetReport: (rep) => setAssetReport(rep),
    });
    sceneRef.current = scene;

    // Load asset manifest & initial replay list
    void (async () => {
      try {
        const am = await fetchAssetManifest();
        setAssetManifest(am);
        setTransform(am.map.transform);
        await scene.applyAssetManifest(am);
      } catch {
        // default procedural terrain
      }
      try {
        // Whatever is in the library: locally parsed replays come first, then server ones.
        const list = await replaySourceRef.current.listReplays();
        if (list.length > 0) {
          setReplayId(list[0].id);
        }
      } catch {
        // user can open library modal
      }
    })();

    return () => {
      scene.dispose();
      sceneRef.current = null;
    };
  }, []);

  // 2. Load Replay Manifest & initialize ChunkStreamer when replayId changes
  useEffect(() => {
    if (!replayId) return undefined;
    let alive = true;
    void (async () => {
      try {
        const m = await replaySourceRef.current.fetchManifest(replayId);
        if (!alive) return;
        manifestRef.current = m;
        setManifest(m);
        const defaultHeroId = m.heroes?.[0]?.entityId ?? null;
        setSelectedEntityId(defaultHeroId);
        setFollowEntityId(null);
        sceneRef.current?.setReplayManifest(m);
        sceneRef.current?.setSelectedEntity(defaultHeroId);
        sceneRef.current?.setFollowEntity(null);

        // Start playback at first exciting moment for demo (0s) or start of match
        const startT = m.startTime;
        timeRef.current = startT;
        setCurrentTime(startT);

        const streamer = new ChunkStreamer(replayId, m, replaySourceRef.current, 14);
        streamerRef.current?.clear();
        streamerRef.current = streamer;
        // Preload first 2 chunks immediately
        const firstIdx = streamer.chunkIndexForTime(startT);
        if (firstIdx >= 0) {
          void streamer.ensureChunk(firstIdx);
          void streamer.ensureChunk(firstIdx + 1);
        }
        setPlaying(true);
      } catch {
        // failed to load manifest
      }
    })();
    return () => {
      alive = false;
    };
  }, [replayId]);

  // 3. Dedicated 60 FPS playback & spatial interpolation loop
  useEffect(() => {
    let raf = 0;
    let lastPerf = performance.now();

    const step = (nowPerf: number) => {
      raf = requestAnimationFrame(step);
      const dt = Math.min(0.05, (nowPerf - lastPerf) / 1000);
      lastPerf = nowPerf;

      const m = manifestRef.current;
      const streamer = streamerRef.current;
      const scene = sceneRef.current;
      if (!m || !streamer || !scene) return;

      if (playingRef.current) {
        let nextT = timeRef.current + dt * speedRef.current;
        if (nextT >= m.endTime) {
          nextT = m.endTime;
          playingRef.current = false;
          setPlaying(false);
        }
        timeRef.current = nextT;
      }

      const win = streamer.sampleWindow(timeRef.current);
      if (!win.current) {
        if (nowPerf - lastUiSyncRef.current > 120) {
          lastUiSyncRef.current = nowPerf;
          setLoadingChunk(true);
          setCurrentTime(timeRef.current);
        }
        return;
      }

      const state = interpolateReplayState(
        timeRef.current,
        m,
        win.current,
        win.prev,
        win.next,
        streamer.getLoadedChunks(),
      );
      if (state) {
        scene.syncState(state, playingRef.current ? dt * speedRef.current : 0);

        // Sync React HUD state at ~15 Hz so 3D canvas stays rock-solid 60 FPS
        if (nowPerf - lastUiSyncRef.current >= 66) {
          lastUiSyncRef.current = nowPerf;
          setLoadingChunk(false);
          setCurrentTime(state.t);
          setIsDay(state.day);
          setRScore(state.rScore);
          setDScore(state.dScore);
          setEntities(state.entities);
          setEntityMap(state.entityMap);
          setPings(state.activePings);
        }
      }
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Handlers
  const seekTo = useCallback((t: number) => {
    const m = manifestRef.current;
    if (!m) return;
    const clamped = Math.max(m.startTime, Math.min(m.endTime, t));
    if (Math.abs(clamped - timeRef.current) > 2) {
      sceneRef.current?.clearTrails();
    }
    timeRef.current = clamped;
    setCurrentTime(clamped);
  }, []);

  const stepBy = useCallback(
    (delta: number) => {
      seekTo(timeRef.current + delta);
    },
    [seekTo],
  );

  const handleTogglePlay = useCallback(() => {
    setPlaying((p) => {
      const m = manifestRef.current;
      if (!p && m && timeRef.current >= m.endTime - 0.1) {
        timeRef.current = m.startTime;
        sceneRef.current?.clearTrails();
      }
      return !p;
    });
  }, []);

  const handleVisionChange = useCallback((mode: VisionMode) => {
    setVisionMode(mode);
    sceneRef.current?.setVisionMode(mode);
  }, []);

  const handleCameraPreset = useCallback((preset: CameraPreset) => {
    if (preset === 'topdown') setFollowEntityId(null);
    sceneRef.current?.setCameraPreset(preset);
  }, []);

  const handleToggleLayer = useCallback((key: keyof SceneLayers) => {
    setLayers((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      sceneRef.current?.setLayers(next);
      return next;
    });
  }, []);

  const handleSelectHero = useCallback(
    (hero: HeroDescriptor) => {
      setSelectedEntityId(hero.entityId);
      setFollowEntityId(hero.entityId);
      sceneRef.current?.setSelectedEntity(hero.entityId);
      sceneRef.current?.setFollowEntity(hero.entityId);
      const ent = entityMap.get(hero.entityId);
      if (ent) {
        sceneRef.current?.cameraCtrl.focusDotaPos(ent.x, ent.y, ent.z, false);
      }
    },
    [entityMap],
  );

  const handleJumpToMarker = useCallback(
    (marker: TimelineMarker) => {
      seekTo(Math.max(manifestRef.current?.startTime ?? 0, marker.t - 2));
      setFollowEntityId(null);
      sceneRef.current?.setFollowEntity(null);
      if (marker.x != null && marker.y != null && (marker.x !== 0 || marker.y !== 0)) {
        sceneRef.current?.focusDota(marker.x, marker.y, marker.z ?? 256, false);
      }
    },
    [seekTo],
  );

  const handleTransformChange = useCallback((next: MapTransformConfig) => {
    setTransform(next);
    sceneRef.current?.setMapTransform(next);
  }, []);

  const handleSaveTransform = useCallback(async (next: MapTransformConfig) => {
    const updated = await saveMapTransformConfig(next);
    setAssetManifest(updated);
  }, []);

  const handleReloadAssets = useCallback(async () => {
    const am = await fetchAssetManifest();
    setAssetManifest(am);
    setTransform(am.map.transform);
    if (sceneRef.current) {
      await sceneRef.current.applyAssetManifest(am);
    }
  }, []);

  const getFrustumCorners = useCallback(
    () => sceneRef.current?.cameraCtrl.getGroundFrustumDotaCorners() ?? [],
    [],
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.code === 'KeyC') {
        handleCameraPreset('dota');
      } else if (e.code === 'KeyF' && selectedEntityId != null) {
        setFollowEntityId((prev) => {
          const next = prev === selectedEntityId ? null : selectedEntityId;
          sceneRef.current?.setFollowEntity(next);
          return next;
        });
      } else if (e.code === 'KeyV') {
        const order: VisionMode[] = ['all', 'radiant', 'dire'];
        const next = order[(order.indexOf(visionMode) + 1) % order.length];
        handleVisionChange(next);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleTogglePlay, handleCameraPreset, handleVisionChange, selectedEntityId, visionMode]);

  const selectedEntity = selectedEntityId != null ? entityMap.get(selectedEntityId) ?? null : null;
  const selectedHeroDesc =
    selectedEntity && manifest
      ? manifest.heroes.find((h) => h.entityId === selectedEntity.id)
      : undefined;

  const customAssetCount =
    (assetReport?.customMapLoaded ? 1 : 0) + (assetReport?.loadedModels?.length ?? 0);

  return (
    <main className="replay-shell">
      {/* Full-bleed Three.js 3D WebGL Viewport */}
      <div ref={viewportRef} className="viewport-3d" id="viewport-3d" />

      {/* 3D->2D Projected Unit Health/Mana/Status Nameplates */}
      <div className="nameplate-layer" aria-hidden="true">
        {plates.map((p) => {
          const hpPct = Math.max(0, Math.min(100, (p.hp / p.mhp) * 100));
          const mpPct = p.mmp > 0 ? Math.max(0, Math.min(100, (p.mp / p.mmp) * 100)) : 0;
          const side = p.team === 2 ? 'radiant' : p.team === 3 ? 'dire' : 'neutral';
          const isSmall = p.k !== 'H';
          return (
            <div
              key={p.id}
              className={`unit-plate ${p.selected ? 'is-selected' : ''}`}
              style={{ left: p.screenX, top: p.screenY }}
            >
              {(p.st & (1 | 2 | 4 | 8 | 16)) !== 0 && (
                <div className="unit-plate-status">
                  {Boolean(p.st & 4) && <span className="status-tag bkb">{getStatusLabel('bkb', lang)}</span>}
                  {Boolean(p.st & 1) && <span className="status-tag stun">{getStatusLabel('stun', lang)}</span>}
                  {Boolean(p.st & 2) && <span className="status-tag silence">{getStatusLabel('silence', lang)}</span>}
                  {Boolean(p.st & 16) && <span className="status-tag root">{getStatusLabel('root', lang)}</span>}
                  {Boolean(p.st & 8) && <span className="status-tag invis">{getStatusLabel('invis', lang)}</span>}
                </div>
              )}
              {!isSmall && (
                <div className="unit-plate-head">
                  {p.lv > 0 && <span className="unit-plate-lv">{p.lv}</span>}
                  <span>{getUnitName(p.rawName || p.name, lang, dotaI18n)}</span>
                </div>
              )}
              <div className={`unit-plate-bars ${isSmall ? 'is-small' : ''}`}>
                <div className="bar-hp">
                  <div className={`bar-hp-fill ${side}`} style={{ width: `${hpPct}%` }} />
                </div>
                {p.mmp > 0 && !isSmall && (
                  <div className="bar-mp">
                    <div className="bar-mp-fill" style={{ width: `${mpPct}%` }} />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Camera controls hint */}
      <div className="camera-hint mono">
        {lang === 'zh'
          ? 'WASD/拖动 平移 · 滚轮缩放 · Alt+拖动 旋转 · Space 暂停'
          : 'Drag/WASD Pan · Wheel Zoom · Alt+Drag Orbit · Space Pause'}
      </div>

      {/* Top Broadcast Scoreboard & Toolbar */}
      <TopBroadcastBar
        lang={lang}
        onToggleLang={() => setLang((l) => (l === 'zh' ? 'en' : 'zh'))}
        manifest={manifest}
        currentTime={currentTime}
        isDay={isDay}
        rScore={rScore}
        dScore={dScore}
        entityMap={entityMap}
        selectedEntityId={selectedEntityId}
        onSelectHero={handleSelectHero}
        onOpenLibrary={() => setLibraryOpen(true)}
        onOpenAssets={() => setAssetsOpen(true)}
        customAssetCount={customAssetCount}
      />

      {/* Collapsible Combat & Objective Feed */}
      {manifest && (
        <CombatFeed
          lang={lang}
          timeline={manifest.timeline ?? []}
          currentTime={currentTime}
          open={feedOpen}
          onToggleOpen={() => setFeedOpen((v) => !v)}
          onJumpToMarker={handleJumpToMarker}
        />
      )}

      {/* Interactive Corner Minimap */}
      <MinimapPanel
        lang={lang}
        entities={entities}
        pings={pings}
        selectedEntityId={selectedEntityId}
        minimapImageUrl={assetManifest?.map?.minimapTexture ?? null}
        getFrustumCorners={getFrustumCorners}
        onJumpToDota={(x, y) => {
          setFollowEntityId(null);
          sceneRef.current?.focusDota(x, y, 256, false);
        }}
      />

      {/* Selected Unit Spectator Telemetry Inspector */}
      {selectedEntity && (
        <UnitInspector
          lang={lang}
          entity={selectedEntity}
          heroDesc={selectedHeroDesc}
          strings={manifest?.stringTable ?? []}
          following={followEntityId === selectedEntity.id}
          onToggleFollow={() => {
            setFollowEntityId((prev) => {
              const next = prev === selectedEntity.id ? null : selectedEntity.id;
              sceneRef.current?.setFollowEntity(next);
              return next;
            });
          }}
          onClose={() => {
            setSelectedEntityId(null);
            setFollowEntityId(null);
            sceneRef.current?.setSelectedEntity(null);
            sceneRef.current?.setFollowEntity(null);
          }}
        />
      )}

      {/* Bottom Transport & Timeline Bar */}
      <TransportBar
        lang={lang}
        manifest={manifest}
        currentTime={currentTime}
        playing={playing}
        speed={speed}
        visionMode={visionMode}
        layers={layers}
        loadingChunk={loadingChunk}
        onTogglePlay={handleTogglePlay}
        onSeek={seekTo}
        onStep={stepBy}
        onSpeedChange={setSpeed}
        onVisionChange={handleVisionChange}
        onCameraPreset={handleCameraPreset}
        onToggleLayer={handleToggleLayer}
      />

      {/* Replay Downloader & Library Modal */}
      {libraryOpen && (
        <ReplayLibraryModal
          lang={lang}
          currentReplayId={replayId}
          onSelectReplay={(id) => setReplayId(id)}
          onClose={() => setLibraryOpen(false)}
        />
      )}

      {/* Custom 3D Map & Models Drawer */}
      {assetsOpen && (
        <AssetsDrawer
          lang={lang}
          assetManifest={assetManifest}
          assetReport={assetReport}
          heroes={manifest?.heroes ?? []}
          transform={transform}
          onTransformChange={handleTransformChange}
          onSaveTransform={handleSaveTransform}
          onReloadAssets={handleReloadAssets}
          onClose={() => setAssetsOpen(false)}
        />
      )}
    </main>
  );
}

export default App;

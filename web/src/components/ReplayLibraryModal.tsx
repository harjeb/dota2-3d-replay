import { Download, FileArchive, Play, Upload, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import {
  formatClock,
  replayProxyUrl,
  resolveReplay,
  startDownloadReplay,
  subscribeJobEvents,
  uploadLocalReplay,
} from '../api/client';
import {
  isLocalExtractionSupported,
  LocalExtractor,
  type LocalExtractProgress,
} from '../api/localExtractor';
import { createReplaySource } from '../api/replaySource';
import type { ReplayJob, ReplayListItem } from '../engine/types';

interface Props {
  lang: 'zh' | 'en';
  currentReplayId: string | null;
  onSelectReplay: (id: string) => void;
  onClose: () => void;
}

export const ReplayLibraryModal: React.FC<Props> = ({
  lang,
  currentReplayId,
  onSelectReplay,
  onClose,
}) => {
  const [replays, setReplays] = useState<ReplayListItem[]>([]);
  const [matchId, setMatchId] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [hz, setHz] = useState(5);
  const [job, setJob] = useState<ReplayJob | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  // Parse on the server (default on older browsers) or in this tab via WebAssembly.
  const localSupported = isLocalExtractionSupported();
  const [parseMode, setParseMode] = useState<'browser' | 'server'>(localSupported ? 'browser' : 'server');
  const [localProgress, setLocalProgress] = useState<LocalExtractProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const replaySource = useRef(createReplaySource()).current;
  const extractorRef = useRef<LocalExtractor | null>(null);

  const getExtractor = () => (extractorRef.current ??= new LocalExtractor());

  useEffect(() => {
    // Start fetching and compiling the wasm module before the user picks a file.
    if (parseMode === 'browser') getExtractor().prewarm();
    return () => {
      extractorRef.current?.dispose();
      extractorRef.current = null;
    };
  }, [parseMode]);

  const loadList = async () => {
    try {
      setReplays(await replaySource.listReplays());
    } catch {
      // keep existing
    }
  };

  useEffect(() => {
    void loadList();
    return () => unsubRef.current?.();
  }, []);

  const attachJob = (started: ReplayJob) => {
    unsubRef.current?.();
    setJob(started);
    setErrMsg(null);
    unsubRef.current = subscribeJobEvents(started.jobId, (update) => {
      setJob(update);
      if (update.status === 'done') {
        void loadList();
      }
    });
  };

  /** Runs the in-browser extractor and selects the replay once it is stored locally. */
  const runLocalExtraction = async (source: File | Uint8Array, demName: string) => {
    setErrMsg(null);
    setJob(null);
    setBusy(true);
    try {
      const meta = await getExtractor().extract(source, { hz, demName, onProgress: setLocalProgress });
      await loadList();
      onSelectReplay(meta.id);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setLocalProgress(null);
    }
  };

  const handleDownload = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrMsg(null);
    if (parseMode === 'browser') {
      setBusy(true);
      setLocalProgress({ stage: 'reading', gameSeconds: 0, ratio: null, message: 'Resolving official replay URL...' });
      try {
        const found = await resolveReplay(matchId.trim(), directUrl.trim() || undefined);
        setLocalProgress({ stage: 'reading', gameSeconds: 0, ratio: null, message: 'Downloading replay...' });
        const res = await fetch(replayProxyUrl(found.url));
        if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        await runLocalExtraction(bytes, `${matchId.trim()}.dem`);
      } catch (err) {
        setErrMsg(err instanceof Error ? err.message : String(err));
        setBusy(false);
        setLocalProgress(null);
      }
      return;
    }
    try {
      const started = await startDownloadReplay(matchId.trim(), directUrl.trim() || undefined, hz);
      attachJob(started);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFile = async (file: File) => {
    if (parseMode === 'browser') {
      await runLocalExtraction(file, file.name);
      return;
    }
    setErrMsg(null);
    try {
      const started = await uploadLocalReplay(file, hz);
      attachJob(started);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const pct =
    job?.status === 'done'
      ? 100
      : job?.stage === 'extracting'
        ? 85
        : job?.totalBytes && job.totalBytes > 0
          ? Math.min(80, Math.round((job.bytes / job.totalBytes) * 80))
          : job?.status === 'running'
            ? 25
            : 0;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Replay downloader and library">
      <div className="modal-card">
        <div className="modal-head">
          <h2>{lang === 'zh' ? '录像下载器与本地 3D 录像库' : 'Replay Downloader & 3D Library'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {/* 0. Parse location: this browser (WebAssembly) or the server */}
          <div className="section-block" style={{ paddingBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <span className="hint-text" style={{ margin: 0 }}>
                {lang === 'zh' ? '解析位置' : 'Parse location'}
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className={`hud-btn ${parseMode === 'browser' ? 'is-primary' : ''}`}
                  disabled={!localSupported || busy}
                  onClick={() => setParseMode('browser')}
                >
                  <span>{lang === 'zh' ? '本地浏览器 (WASM)' : 'This browser (WASM)'}</span>
                </button>
                <button
                  type="button"
                  className={`hud-btn ${parseMode === 'server' ? 'is-primary' : ''}`}
                  disabled={busy}
                  onClick={() => setParseMode('server')}
                >
                  <span>{lang === 'zh' ? '服务器' : 'Server'}</span>
                </button>
              </div>
            </div>
            <p className="hint-text" style={{ margin: '6px 0 0' }}>
              {!localSupported
                ? lang === 'zh'
                  ? '当前浏览器不支持本地解析（需要 Worker / WebAssembly / IndexedDB / DecompressionStream），将使用服务器解析。'
                  : 'This browser cannot run the local extractor (needs Worker / WebAssembly / IndexedDB / DecompressionStream); using the server.'
                : parseMode === 'browser'
                  ? lang === 'zh'
                    ? '录像不会上传到服务器：字节流到本机后由 WebAssembly 解析，结果存入浏览器 IndexedDB，再次观看零流量。一场 35 分钟对局约需 40–60 秒。'
                    : 'The replay never leaves your machine: WebAssembly parses the bytes and the result is stored in IndexedDB. A 35 minute match takes 40–60 s.'
                  : lang === 'zh'
                    ? '服务器下载、解析并存储 3D 分片：更快，但占用服务器 CPU 与磁盘。'
                    : 'The server downloads, parses and stores the chunks. Faster, but uses server CPU and disk.'}
            </p>
          </div>

          {(busy || localProgress) && (
            <div className="progress-box">
              <strong>{localProgress?.message ?? (lang === 'zh' ? '处理中...' : 'Working...')}</strong>
              <div style={{ height: 4, background: 'rgba(255,255,255,0.12)', borderRadius: 2, overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${Math.round((localProgress?.ratio ?? (busy ? 0.05 : 0)) * 100)}%`,
                    background: '#cca356',
                    transition: 'width 0.3s ease',
                  }}
                />
              </div>
            </div>
          )}
          {/* 1. Download by Match ID (dota2.ai multi-edge CDN downloader) */}
          <form className="section-block" onSubmit={handleDownload}>
            <h3>
              {lang === 'zh'
                ? '1. 通过比赛 ID 从官方 CDN 下载（保留完整 .dem 与 3D 空间数据）'
                : '1. Download Official Replay by Match ID (Preserves Raw .dem & Full 3D Data)'}
            </h3>
            <p className="hint-text">
              {lang === 'zh'
                ? '参考 dota2.ai 多边缘节点竞速下载器（OpenDota / Steam GC 查址 + 多 DNS 3 路竞速 + Range 断点续传 + zstd/bz2 魔数识别），下载的原始 .dem 永久保留在 data/replays/<id>/，提取全量 3D (x, y, z, yaw, 兵线, 弹道, 眼位, 视野)。'
                : 'Uses multi-edge CDN racing (OpenDota / optional Steam GC lookup, multi-DNS public IPv4 racing, Range resume, magic-byte zstd/bz2/raw sniffing). Raw .dem is permanently preserved and extracted into 5–30 Hz 3D chunks.'}
            </p>
            <div className="field-row">
              <input
                id="input-match-id"
                type="text"
                className="text-input mono"
                placeholder={lang === 'zh' ? '输入 Dota 2 Match ID（如 9100904020）' : 'Dota 2 Match ID (e.g. 9100904020)'}
                value={matchId}
                onChange={(e) => setMatchId(e.target.value)}
                required
              />
              <select
                className="text-input mono"
                style={{ flex: '0 0 112px' }}
                value={hz}
                onChange={(e) => setHz(Number(e.target.value))}
                title="3D Spatial Sampling Rate"
              >
                <option value={2}>2 Hz</option>
                <option value={5}>5 Hz{lang === 'zh' ? ' 推荐' : ' rec.'}</option>
                <option value={10}>10 Hz</option>
                <option value={15}>15 Hz</option>
                <option value={30}>30 Hz</option>
              </select>
              <button
                id="btn-start-download"
                type="submit"
                className="hud-btn is-primary"
                disabled={job?.status === 'running' || busy}
              >
                <Download size={14} />
                <span>
                  {parseMode === 'browser'
                    ? lang === 'zh'
                      ? '下载并本地解析'
                      : 'Download & Parse Here'
                    : lang === 'zh'
                      ? '下载并提取 3D'
                      : 'Download & Parse'}
                </span>
              </button>
            </div>
            <input
              type="text"
              className="text-input mono"
              placeholder={
                lang === 'zh'
                  ? '可选：直接粘贴 Valve / 完美世界官方 replay_url（例如 http://replay154.valve.net/570/id_salt.dem.bz2）'
                  : 'Optional: paste direct Valve / Perfect World replay URL'
              }
              value={directUrl}
              onChange={(e) => setDirectUrl(e.target.value)}
            />
            {hz >= 15 && (
              <p className="hint-text" style={{ marginTop: 6 }}>
                {lang === 'zh'
                  ? '提示：Dota 2 录像的空间状态更新率通常只有 15 次/秒。实测一场 35 分钟的比赛：5 Hz 产出 10,435 帧，15 Hz 产出 31,305 帧，而 30 Hz 与 15 Hz 完全相同（录像本身没有更多快照）。manifest 记录的是实际达到的采样率。'
                  : 'Note: a Dota 2 replay typically steps its spatial state 15 times per second. Measured on a 35 minute match: 5 Hz produced 10,435 frames, 15 Hz produced 31,305, and 30 Hz matched 15 Hz exactly — the replay simply holds no more snapshots. The manifest records the rate actually achieved.'}
              </p>
            )}
          </form>

          {/* 2. Local .dem Upload / in-browser parse */}
          <div className="section-block">
            <h3>
              {parseMode === 'browser'
                ? lang === 'zh'
                  ? '2. 在本浏览器解析本地录像（不上传，结果存本地）'
                  : '2. Parse a Local Replay in This Browser (nothing is uploaded)'
                : lang === 'zh'
                  ? '2. 上传本地录像文件（支持 .dem / .dem.bz2 / .dem.zst）'
                  : '2. Import Local Replay File (.dem / .dem.bz2 / .dem.zst)'}
            </h3>
            <div
              className={`upload-zone ${dragOver ? 'is-drag' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const f = e.dataTransfer.files[0];
                if (f) void handleFile(f);
              }}
            >
              <Upload size={18} color="#cca356" style={{ marginBottom: 4 }} />
              <div style={{ fontSize: 12, fontWeight: 500 }}>
                {lang === 'zh'
                  ? '拖拽 Dota 2 录像文件到此处，或点击选择文件'
                  : 'Drag & drop a Dota 2 replay file here, or click to browse'}
              </div>
              <div className="hint-text" style={{ marginTop: 3 }}>
                {parseMode === 'browser'
                  ? lang === 'zh'
                    ? '文件留在这台机器上：浏览器读取客户端目录 dota 2 beta/game/dota/replays/*.dem，用 WebAssembly 解析并存入 IndexedDB'
                    : 'The file stays on this machine: parsed with WebAssembly and stored in IndexedDB'
                  : lang === 'zh'
                    ? '支持客户端目录 dota 2 beta/game/dota/replays/*.dem，自动识别压缩格式并保留原文件'
                    : 'Auto-detects raw PBDEMS2, zstd, and bzip2 via magic bytes and preserves the original file'}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept=".dem,.bz2,.zst"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
                }}
              />
            </div>
          </div>

          {/* Live Job Progress */}
          {errMsg && (
            <div className="progress-box is-error">
              <strong>{lang === 'zh' ? '请求失败' : 'Error'}</strong>
              <span>{errMsg}</span>
            </div>
          )}

          {job && (
            <div className={`progress-box ${job.status === 'failed' ? 'is-error' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>
                  {job.stage.toUpperCase()} · {job.replayId}
                </strong>
                {job.status === 'done' && (
                  <button
                    type="button"
                    className="hud-btn is-primary"
                    style={{ height: 26, padding: '0 10px' }}
                    onClick={() => {
                      onSelectReplay(job.replayId);
                      onClose();
                    }}
                  >
                    <Play size={12} />
                    <span>{lang === 'zh' ? '立即观看 3D 回放' : 'Open in 3D'}</span>
                  </button>
                )}
              </div>
              <span className="mono" style={{ fontSize: 11 }}>
                {job.message}
              </span>
              {job.status === 'running' && (
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>
              )}
            </div>
          )}

          {/* 3. Local Replay Library */}
          <div className="section-block">
            <h3>{lang === 'zh' ? `3. 本地已有 3D 录像 (${replays.length})` : `3. Local 3D Replays (${replays.length})`}</h3>
            <div className="replay-list">
              {replays.map((r) => (
                <div key={r.id} className={`replay-item ${r.id === currentReplayId ? 'is-current' : ''}`}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong className="mono">{r.id}</strong>
                      <span className="badge">{formatClock(r.duration)}</span>
                      <span className="badge">{r.sampleHz} Hz</span>
                      {r.hasFull3D && <span className="badge is-good">Full 3D Z</span>}
                      {r.hasVisionMask && <span className="badge is-gold">Vision Mask</span>}
                      {r.hasOriginalDem && <span className="badge is-good">.dem Retained</span>}
                    </div>
                    <div className="hint-text" style={{ marginTop: 4 }}>
                      {r.mapName || 'dota'} · {r.chunks} {lang === 'zh' ? '个分片' : 'chunks'} ·{' '}
                      {r.stats?.totalEntitiesTracked ?? 0} {lang === 'zh' ? '个实体' : 'entities'} ·{' '}
                      {r.stats?.projectileCount ?? 0} {lang === 'zh' ? '个弹道' : 'projectiles'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {r.hasOriginalDem && (
                      <a
                        className="hud-btn"
                        href={`/api/replays/${encodeURIComponent(r.id)}/dem`}
                        title={lang === 'zh' ? '下载保留的原始 .dem 文件' : 'Download preserved .dem file'}
                        style={{ textDecoration: 'none' }}
                      >
                        <FileArchive size={13} />
                        <span>.dem</span>
                      </a>
                    )}
                    <button
                      type="button"
                      className={`hud-btn ${r.id === currentReplayId ? 'is-active' : 'is-primary'}`}
                      onClick={() => {
                        onSelectReplay(r.id);
                        onClose();
                      }}
                    >
                      <Play size={13} />
                      <span>{r.id === currentReplayId ? (lang === 'zh' ? '当前播放' : 'Loaded') : lang === 'zh' ? '加载' : 'Load'}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

import type { AssetManifest, MapTransformConfig, ReplayJob, ReplayListItem, ReplayManifest } from '../engine/types';

export function formatClock(t: number): string {
  const neg = t < 0;
  const abs = Math.floor(Math.abs(t));
  const min = Math.floor(abs / 60);
  const sec = abs % 60;
  return `${neg ? '-' : ''}${min}:${String(sec).padStart(2, '0')}`;
}

export function formatHeroName(key: string): string {
  return key
    .replace(/^npc_dota_hero_/, '')
    .replace(/^npc_dota_/, '')
    .replace(/_/g, ' ');
}

export function formatItemName(name: string): string {
  return name.replace(/^item_/, '').replace(/_/g, ' ');
}

export function formatAbilityName(name: string): string {
  return name.replace(/_/g, ' ');
}

/** Local VPK-extracted hero portrait URL (with Steam CDN fallback available via heroPortraitCdnUrl). */
export function heroPortraitUrl(heroKey: string): string {
  const slug = heroKey.toLowerCase().replace(/^npc_dota_hero_/, '');
  return `/assets/ui/icons/heroes/${slug}.png`;
}

export function heroPortraitCdnUrl(heroKey: string): string {
  const slug = heroKey.toLowerCase().replace(/^npc_dota_hero_/, '');
  return `https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react/heroes/${slug}.png`;
}

export async function fetchReplays(): Promise<ReplayListItem[]> {
  const res = await fetch('/api/replays');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return data.replays ?? [];
}

export async function fetchReplayManifest(replayId: string): Promise<ReplayManifest> {
  const res = await fetch(`/api/replays/${encodeURIComponent(replayId)}/manifest`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function startDownloadReplay(matchId: string, replayUrl?: string, hz = 5): Promise<ReplayJob> {
  const res = await fetch('/api/replays/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ matchId, replayUrl: replayUrl || undefined, hz }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

export async function uploadLocalReplay(file: File, hz = 5): Promise<ReplayJob> {
  const res = await fetch('/api/replays/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': file.name,
      'X-Sample-Hz': String(hz),
    },
    body: file,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

export function subscribeJobEvents(jobId: string, onUpdate: (job: ReplayJob) => void): () => void {
  const es = new EventSource(`/api/replays/jobs/${encodeURIComponent(jobId)}/events`);
  es.onmessage = (ev) => {
    try {
      const parsed = JSON.parse(ev.data) as ReplayJob;
      onUpdate(parsed);
      if (parsed.status === 'done' || parsed.status === 'failed') {
        es.close();
      }
    } catch {
      // ignore malformed event
    }
  };
  es.onerror = () => {
    es.close();
  };
  return () => es.close();
}

export interface ReplayResolveResult {
  ok: boolean;
  matchId: string;
  url: string;
  source?: string;
}

/**
 * Resolves a match id to an official replay URL.
 *
 * Used by the client-side extractor: the browser cannot query OpenDota's replay host list or
 * download from Valve's edges on its own, so the server resolves the address and the browser
 * fetches the bytes through the proxy.
 */
export async function resolveReplay(matchId: string, directUrl?: string): Promise<ReplayResolveResult> {
  const params = new URLSearchParams({ matchId });
  if (directUrl) params.set('url', directUrl);
  const res = await fetch(`/api/replay/resolve?${params.toString()}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data as ReplayResolveResult;
}

/** Streams an official replay through the server, adding the CORS headers a browser needs. */
export function replayProxyUrl(target: string): string {
  return `/api/replay/proxy?url=${encodeURIComponent(target)}`;
}

export async function fetchAssetManifest(): Promise<AssetManifest> {
  const res = await fetch('/api/assets/manifest');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function saveMapTransformConfig(patch: Partial<MapTransformConfig>): Promise<AssetManifest> {
  const res = await fetch('/api/assets/transform', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Replay URL discovery & strict official host validation.
 * Modeled after dota2.ai's replay discovery & SSRF-safe URL rules:
 *  - Allows only official Valve / Perfect World replay hosts (no userinfo, no port, no host spoofing).
 *  - Tries OpenDota match metadata first, falls back to optional Steam GC retriever when configured.
 */

export const REPLAY_KEPT_DAYS = 14;
export const LONGEST_GAME_HOURS = 24;
const OPENDOTA_BASE = 'https://api.opendota.com/api';

/**
 * Validates that `value` is a clean Valve or Perfect World official replay CDN URL.
 */
export function isReplayUrl(value) {
  try {
    const u = new URL(value);
    const authority = value.match(/^https?:\/\/([^/?#]*)/i)?.[1];
    return (
      authority?.toLowerCase() === u.hostname &&
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username &&
      !u.password &&
      !u.port &&
      /^replay\d+\.(?:valve\.net|steamcontent\.com|dota2\.com\.cn)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Verifies that a replay URL belongs to the exact requested `matchId`.
 */
export function replayUrlIsFor(url, matchId) {
  return (
    typeof url === 'string' &&
    isReplayUrl(url) &&
    new RegExp(`/570/${Number(matchId)}_\\d{1,12}\\.dem(?:\\.bz2)?$`).test(new URL(url).pathname)
  );
}

/**
 * Builds an official replay URL from match record fields (`replay_url`, or `cluster` + `replay_salt` + `match_id`).
 */
export function buildReplayUrl(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.replay_url === 'string' && isReplayUrl(raw.replay_url)) {
    return raw.replay_url;
  }
  const cluster = Number(raw.cluster);
  const salt = Number(raw.replay_salt);
  const matchId = Number(raw.match_id);
  if ([cluster, salt, matchId].every((n) => Number.isSafeInteger(n) && n > 0)) {
    // Cluster 220-239 are Perfect World China servers; Valve CDN also serves them via replay<cluster>.valve.net
    return `http://replay${cluster}.valve.net/570/${matchId}_${salt}.dem.bz2`;
  }
  return null;
}

/**
 * Determines whether the match record's timestamps prove the replay is past Valve's ~14-day retention.
 */
export function replayPastKeeping(match, nowMs = Date.now()) {
  const start = Number(match?.start_time);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(nowMs)) return false;
  const dur = Number(match?.duration);
  const lasted = Number.isFinite(dur) && dur > 0 ? dur : LONGEST_GAME_HOURS * 3600;
  return nowMs - (start + lasted) * 1000 > REPLAY_KEPT_DAYS * 86_400_000;
}

/**
 * Fetches match metadata from OpenDota, falling back to optional Steam GC retriever if configured.
 * Returns `{ ok: true, matchId, replayUrl, source, match }` or `{ ok: false, reason, detail }`.
 */
export async function discoverReplay(matchId, opts = {}) {
  const id = Number(matchId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, reason: 'invalid_match_id', detail: 'Match ID must be a positive integer' };
  }

  // Allow caller-supplied official replay URL directly (still strictly validated)
  if (opts.directReplayUrl) {
    if (!replayUrlIsFor(opts.directReplayUrl, id)) {
      return {
        ok: false,
        reason: 'invalid_replay_url',
        detail: 'Replay URL must be an official Valve or Perfect World host matching this match ID',
      };
    }
    return {
      ok: true,
      matchId: id,
      replayUrl: opts.directReplayUrl,
      source: 'direct_url',
      match: { match_id: id, replay_url: opts.directReplayUrl },
    };
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const openDotaApiKey = (opts.openDotaApiKey ?? process.env.OPENDOTA_API_KEY ?? '').trim();
  const gcUrl = (opts.steamRetrieverUrl ?? process.env.STEAM_RETRIEVER_URL ?? '').trim().replace(/\/+$/, '');
  const gcSecret = (opts.steamRetrieverSecret ?? process.env.STEAM_RETRIEVER_SECRET ?? '').trim();
  const log = opts.log ?? (() => {});

  let match = null;
  let openDotaErr = null;

  // 1. Query OpenDota match endpoint
  try {
    const keyParam = openDotaApiKey ? `?api_key=${encodeURIComponent(openDotaApiKey)}` : '';
    const res = await fetchImpl(`${OPENDOTA_BASE}/matches/${id}${keyParam}`, {
      headers: { accept: 'application/json' },
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      match = await res.json();
      const url = buildReplayUrl(match);
      if (url && isReplayUrl(url)) {
        log(`discover match=${id} source=opendota url=${url}`);
        return { ok: true, matchId: id, replayUrl: url, source: 'opendota', match };
      }
    } else if (res.status === 404) {
      openDotaErr = 'match_not_found_opendota';
    } else {
      openDotaErr = `opendota_http_${res.status}`;
    }
  } catch (err) {
    openDotaErr = err?.name === 'TimeoutError' ? 'opendota_timeout' : 'opendota_network_error';
    log(`discover opendota failed match=${id}: ${openDotaErr}`);
  }

  // 2. Fallback: self-hosted Steam GC retriever (when configured)
  if (gcUrl && gcSecret) {
    try {
      const res = await fetchImpl(`${gcUrl}/match/${id}`, {
        headers: { authorization: `Bearer ${gcSecret}`, accept: 'application/json' },
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const body = await res.json();
        const rawGc = body?.match ?? body;
        const gcRecord = {
          match_id: id,
          cluster: Number(rawGc?.cluster),
          replay_salt: Number(rawGc?.replay_salt),
          start_time: Number(rawGc?.startTime ?? rawGc?.start_time ?? match?.start_time),
          duration: Number(rawGc?.duration ?? match?.duration),
        };
        const url = buildReplayUrl(gcRecord);
        if (url && isReplayUrl(url)) {
          log(`discover match=${id} source=steam_gc url=${url}`);
          return { ok: true, matchId: id, replayUrl: url, source: 'steam_gc', match: { ...match, ...gcRecord } };
        }
      }
    } catch (err) {
      log(`discover steam_gc failed match=${id}: ${err?.name ?? 'error'}`);
    }
  }

  // 3. No replay URL available
  if (match && replayPastKeeping(match)) {
    return {
      ok: false,
      reason: 'replay_gone',
      detail: 'Match ended more than 14 days ago and Valve no longer retains the replay',
    };
  }
  return {
    ok: false,
    reason: 'no_replay_url',
    detail: openDotaErr
      ? `Could not obtain replay address (${openDotaErr}); you can upload a local .dem file or provide cluster/salt URL`
      : 'OpenDota has no replay_url yet and Steam GC retriever is not configured. You can paste a Valve replay URL or upload a local .dem file.',
  };
}

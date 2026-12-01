# Changelog

Notable changes, newest first. Versions refer to the release tarballs in `dist-package/`.

## Unreleased

**Replay audio (new)**

- A replay carries no audio track, so sounds are re-created instead of decoded: `scripts/extract_vpk_audio.py`
  pulls the game's own `soundevents` scripts and `.vsnd` clips out of the VPK (4,935 clips, 54 MB of Opus
  after an ~18x PCM reduction) and the client plays them for replay events via WebAudio.
- `web/src/engine/ReplayAudio.ts` maps `SpatialEvent` rows (ability/item casts, deaths, buildings, Roshan,
  Tormentor, runes, teleports, smoke), ranged attack `ProjectileEvent`s, and melee hero swings to per-shard
  sound events (`lina_dragon_slave` -> `Hero_Lina.DragonSlave`), plays them positionally around the ground
  camera focus (`equalpower` panner, RTS view-scaled cut-off, 24-voice cap, 45 ms duplicate gate) and skips
  scrubbing bursts. Loads only the shards a match needs: the 10 heroes plus `gameplay` / `items` / `creeps`,
  ~14 MB on a first visit.
- New `音效 / Sound` toggle in the transport bar (`SceneLayers.audio`, enabled by default); volume defaults to 0.8.
- Voice-over, announcers, music packs and footsteps are deliberately not extracted. See `deploy/AUDIO.md`.

**Nameplates & illusions**

- Floating 3D health bars / nameplates are hidden for hero illusions (`e.k === 'I'`) to reduce visual clutter
  and keep real heroes easy to read; clicking an illusion still opens its unit inspector.

**3D asset loading UI**

- Once a replay is open, the loading overlay no longer blocks the battlefield view: it is
  replaced by a small earth-ochre spinner ring pinned at the top. Hovering the ring (or
  tapping it on touch devices) reveals the previous detail panel — per-group progress bars,
  speed / cache hits, and the skip button — as a tooltip.
- Before the first game is entered (initial map download), the full panel still shows as
  before; playback gating is unchanged.

**Top bar overlap / clipping fixes**

- Fixed mobile hero HUD (`.unit-inspector.dota-hud`) stacking behind the top bar: `mobile-ui.css`
  set `position: relative` on `.dota-hud` (which shares the same `<section>` as `.unit-inspector`),
  pulling it out of bottom absolute positioning up to the top of `.replay-shell` and causing its
  ability/item rows and collapse tab (`#m-hud-collapse-btn`) to overlap the top bar. Enforced
  `position: absolute` on `.unit-inspector`, added top-bar collision clamping and `.transport-bar`
  ResizeObserver tracking in `mobile-ui.js`, tightened mobile top-bar grid/truncation rules,
  moved `#m-gesture-toast` to the bottom above the transport bar, and shifted `#d3l-hud` below
  the minimap when open.
- Mobile portrait compact hero HUD (`m-hud-collapsed`, now default on portrait): uses a 2-row
  CSS grid showing miniature ability icons (with cooldown sweeps & tap tooltips) in the upper
  middle row and shortened HP/MP bars alongside 6 main items + TP/neutral slots on the lower row;
  tapping the `详情`/`Details` tab expands full KDA, net worth, backpack, and full-size icons.
- The spinner ring used to sit at top-center, right on top of the scoreboard (hero portraits
  + clock), and on desktop overlapped `.camera-hint`. It now sits at top-left below `.camera-hint`
  (`top: 82px`) on desktop and below the measured top-bar height on mobile.
- `hud-fix.css`: widened desktop compact tiers (`<=1380 / <=1240 / <=1040`) to eliminate
  narrow-band clipping gaps (1281–1380px, 1153–1240px, 961–1040px), anchored `.top-right-tools`
  to column 3 before a replay loads, and kept rules scoped to `html:not(.m-ui)`.

## 1.1.0

Replay parsing can now run entirely in the browser, and two long-standing extraction bugs
were fixed.

**Client-side extraction (new)**

- The Go extractor also builds to WebAssembly (`npm run build:wasm`, ~4.8 MB gzipped). It runs
  in a Web Worker, so a 35 minute replay's ~40 s of CPU does not freeze the tab.
- Results are stored in IndexedDB and rendered through the same pipeline as server-parsed
  replays; re-watching costs no network traffic.
- The server keeps only two jobs for this mode: `/api/replay/resolve` (match id → official
  URL) and `/api/replay/proxy` (streams the bytes with CORS headers). A browser cannot fetch
  Valve replays itself — the edges are HTTP-only and send no `Access-Control-Allow-Origin`.
- Extraction output moved behind an `outputStore` interface (`osStore` / `memStore`), so the
  CLI and the browser share one code path. A test asserts both produce byte-identical chunks.

**Cooldowns (fixed, new)**

- Ability cooldowns had never worked: `m_fCooldown` was read as an end timestamp, but it is
  the cooldown still to run. The comparison was always false, so every ability reported ready.
- Item cooldowns did not exist at all; they are now extracted per inventory slot.
- The HUD draws a clockwise sweep plus remaining seconds on both abilities and items.

**Sampling rate**

- 30 Hz is offered; 15 Hz is now the recommended and default rate (was 5 Hz).
- Sampling is paced by the match clock instead of manta's tick counter, which does not advance
  at 30/s — asking for 30 Hz used to produce 15.
- The manifest reports the rate actually achieved (`sampleHz`) and the request separately
  (`requestedHz`). A Dota 2 replay steps its spatial state 15 times per second, so 30 Hz
  yields exactly what 15 Hz yields.

**Particle effects**

- The effect library covers the whole VPK: 34,688 systems across 365 shards, up from 1,210
  (0.65% of the VPK). It ships sharded and loads on demand; the index is 3.2 MB.
- Extraction no longer drops gameplay effects: long ground fields and auras (cap 15 s → 60 s),
  creep/tower/Roshan/courier owners, one-frame impacts, and released systems truncated to 1.2 s.
- Concurrent effect budget 160 → 512, spent on ability casts and entity-owned systems first.

**Engine**

- Frames stream to a disk spool per 30 s window instead of accumulating for the whole match:
  peak memory on a 35 minute replay went from 807 MB to 115 MB, and is now independent of
  match length and sample rate.

## 1.0.0

Initial packaged release: multi-edge replay downloader, full 3D spatial extraction, and the
Three.js replay engine.

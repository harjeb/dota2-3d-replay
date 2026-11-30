# Changelog

Notable changes, newest first. Versions refer to the release tarballs in `dist-package/`.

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

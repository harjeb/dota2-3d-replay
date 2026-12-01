#!/usr/bin/env python3
"""
Extracts Dota 2 sound assets: the `soundevents/**.vsndevts_c` scripts and the audio
clips (`.vsnd_c`) those scripts reference, from a local PC Dota 2 VPK archive.

Why the replay engine needs a separate audio library at all:

  A `.dem` replay carries *no audio track*. Every sound you hear while spectating is
  played by the local game client in response to an entity/ability event, from the
  files inside the VPK. So "replay audio" means: keep the game's own sound library and
  re-create the client's trigger -> soundevent -> `.vsnd` mapping ourselves.

  The trigger side already exists: `extractor/` emits `SpatialEvent` rows
  (`ability` / `item` / `death` / `building` / `roshan` / ...) with actor + ability
  name + world position, plus `ProjectileEvent` rows for attacks. See
  `web/src/engine/ReplayAudio.ts` for the runtime mapping.

Two Source 2 file types are involved:

  `soundevents/*.vsndevts_c`  KV3 scripts. One entry per *sound event name*:
                             `Hero_Lina.DragonSlave.Cast = { vsnd_files = [...] volume = 1.0
                             pitch = 1.0 soundlevel = 81 distance_max = 1500 }`
                             ~106k entries across 946 files, 24 MB of text.
  `sounds/**.vsnd_c`          the clips. 105k files / 6.9 GB in Dota 2, stored as PCM,
                             so they decompile to plain 16-bit WAV.

Output layout (default `assets/audio/`, meant to be published on the CDN next to the
other 3D assets):

    audio_manifest.json            index: shards, codec, event/clip counts, byte sizes
    sfx/<shard>.json               one shard per soundevents file: event -> clip + mixing
    clips/sounds/**.ogg            Opus clips, VPK path preserved (so shards share clips)

The runtime loads `audio_manifest.json`, then the shards for the heroes in the match
plus the shared `gameplay` / `items` / `creeps` / `dota` shards, and plays a clip when a
replay event maps to an event name.

Usage:
  # default set: 128 hero shards + gameplay/items/creeps/dota  (~66 MB of Opus)
  python scripts/extract_vpk_audio.py

  # smoke test on two heroes only
  python scripts/extract_vpk_audio.py --heroes lina,axe --shards gameplay

  # what would be extracted, without writing anything
  python scripts/extract_vpk_audio.py --dry-run

  # music or voice lines (large; both off by default)
  python scripts/extract_vpk_audio.py --with-music --with-vo

Requires Source2Viewer-CLI (https://github.com/ValveResourceFormat/ValveResourceFormat,
`S2V_CLI` or PATH) and ffmpeg for Opus encoding.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DOTA_VPK = Path(
    r"C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota\pak01_dir.vpk"
)
DEFAULT_S2V_CLI = Path(os.environ.get("S2V_CLI") or shutil.which("Source2Viewer-CLI") or "Source2Viewer-CLI.exe")
DEFAULT_FFMPEG = Path(shutil.which("ffmpeg") or "ffmpeg")
DEFAULT_OUT_DIR = REPO_ROOT / "assets" / "audio"

MANIFEST_SCHEMA = "dota2-3d-audio/v1"
SHARD_SCHEMA = "dota2-3d-audio-shard/v1"
SHARD_DIR_NAME = "sfx"
CLIP_DIR_NAME = "clips"

# Soundevents files we ship, keyed by VPK path, valued by the shard the client asks for.
# Everything else in `soundevents/` is unrelated game modes (crownfall, match3, minigames,
# music packs, stickers, team fandom) that a replay never triggers.
FILE_SHARDS = {
    "game_sounds.vsndevts": "gameplay",
    "soundevents_dota.vsndevts": "dota",
    "game_sounds_items.vsndevts": "items",
    "game_sounds_creeps.vsndevts": "creeps",
    "game_sounds_ambient.vsndevts": "ambient",
    "game_sounds_ui_imported.vsndevts": "ui",
    "soundevents_dota_ui.vsndevts": "dota_ui",
}

# Shards extracted unless the caller narrows them down. `heroes` is handled separately
# because each hero gets its own shard, resolved from the replay's hero roster.
DEFAULT_SHARDS = ("items", "creeps", "gameplay", "dota")
OPTIONAL_SHARDS = ("ambient", "ui", "dota_ui")

# Mixing properties worth keeping: enough to reproduce volume/pitch/distance behaviour
# without shipping the whole 106k-event scripts (which include voice-graph plumbing).
KEPT_PROPS = (
    "volume",
    "volume_rand_min",
    "volume_rand_max",
    "pitch",
    "pitch_rand_min",
    "pitch_rand_max",
    "soundlevel",
    "distance_max",
    "spread_radius",
    "use_entity_position",
    "delay",
)

# Measured on `sounds/weapons/hero/lina`: 3.48 MB of PCM -> 192 KB of 64 kbps Opus.
OPUS_RATIO = 18.0

SCALAR_RE = re.compile(r"^(?P<key>[A-Za-z0-9_]+)\s*=\s*(?P<value>.+?)\s*$")
CLIP_RE = re.compile(r'"(sounds/[^"]+\.vsnd)"')
SHARD_KEY_RE = re.compile(r"[^a-z0-9]")


def norm(text: str) -> str:
    """Compact form used for every name comparison (`doom_bringer` == `DoomBringer`)."""
    return SHARD_KEY_RE.sub("", text.lower())


def run(cmd: list[str], quiet: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        sys.stderr.write(f"command failed ({proc.returncode}): {' '.join(cmd[:6])} ...\n{proc.stderr[-2000:]}\n")
        raise SystemExit(1)
    if not quiet and proc.stdout.strip():
        print(proc.stdout.strip())
    return proc


# --------------------------------------------------------------------------- soundevents


def decompile_soundevents(cli: Path, vpk: Path, cache_dir: Path, threads: int) -> list[Path]:
    """Dump the `soundevents/` scripts we care about as KV3 text into `cache_dir`."""
    filters = "soundevents/game_sounds,soundevents/soundevents_dota"
    run([
        str(cli), "-i", str(vpk), "-f", filters, "-o", str(cache_dir), "-d",
        "--threads", str(threads), "-q",
    ])
    # Source2Viewer mirrors the VPK path below the output folder, so the scripts land in
    # `<cache_dir>/soundevents/`.
    return sorted((cache_dir / "soundevents").rglob("*.vsndevts"))


def parse_soundevents(path: Path) -> dict[str, dict[str, Any]]:
    """Parse one decompiled `.vsndevts` KV3 file into `event name -> definition`.

    Source2Viewer prints one KV3 value per line, so indentation is all the structure
    needed: depth 1 is an event name, depth 2 a property, depth 3+ array members. Nested
    objects (voice graphs, sync points, layers) are skipped — they are not needed to play
    a sound and are the bulk of the file.
    """
    events: dict[str, dict[str, Any]] = {}
    current: dict[str, Any] | None = None
    array_key: str | None = None

    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("<!--") or line.startswith("//"):
            continue
        depth = len(raw) - len(raw.lstrip("\t"))
        if depth == 1 and line.endswith("="):
            name = line[:-1].strip().strip('"')
            current = {"clips": []}
            events[name] = current
            array_key = None
        elif current is None:
            continue
        elif depth == 2:
            if line == "[":
                # Array opener for a `vsnd_files =` seen on the previous line.
                continue
            match = SCALAR_RE.match(line)
            if not match:
                # `vsnd_files =` with the array on the following lines, or a nested block.
                array_key = "clips" if line.startswith("vsnd_files") else None
                continue
            key = match.group("key")
            value = match.group("value").strip().strip('"')
            if key == "type":
                current["type"] = value
                array_key = None
            elif key == "vsnd_files":
                current["clips"].extend(CLIP_RE.findall(line))
                array_key = "clips"
            else:
                array_key = None
                if key in KEPT_PROPS:
                    try:
                        current[key] = float(value)
                    except ValueError:
                        pass
        elif depth >= 3 and array_key == "clips":
            current["clips"].extend(CLIP_RE.findall(line))

    return events


def shard_name_for(path: Path, events_dir: Path) -> str:
    """`game_sounds_heroes/game_sounds_lina.vsndevts` -> `lina`; items -> `items`."""
    rel = path.relative_to(events_dir).as_posix()
    if rel in FILE_SHARDS:
        return FILE_SHARDS[rel]
    stem = path.name[: -len(".vsndevts")]
    for prefix in ("game_sounds_", "soundevents_"):
        if stem.startswith(prefix):
            stem = stem[len(prefix):]
            break
    return norm(stem)


def select_shards(
    files: list[Path],
    events_dir: Path,
    heroes: set[str] | None,
    groups: set[str],
    with_music: bool,
    with_vo: bool,
) -> dict[str, Path]:
    """Map shard name -> the soundevents file that defines it."""
    chosen: dict[str, Path] = {}
    for path in files:
        rel = path.relative_to(events_dir).as_posix()
        if rel.startswith("game_sounds_heroes/"):
            hero = norm(path.name[len("game_sounds_"): -len(".vsndevts")])
            if heroes is None or hero in heroes:
                chosen[hero] = path
            continue
        if rel in FILE_SHARDS:
            if FILE_SHARDS[rel] in groups:
                chosen[FILE_SHARDS[rel]] = path
            continue
        # Music packs and voice-over scripts are opt-in: 20+ packs of 20-40 MB each.
        if rel.startswith("music/") and with_music:
            chosen[norm(path.stem)] = path
        elif rel.startswith("voscripts/") and with_vo:
            chosen[norm(path.stem)] = path
    return chosen


# --------------------------------------------------------------------------- clips


def clip_filters(clips: set[str], with_music: bool, with_vo: bool) -> set[str]:
    kept = set()
    for clip in clips:
        if clip.startswith("sounds/vo/") and not with_vo:
            continue
        if clip.startswith("sounds/music/") and not with_music:
            continue
        kept.add(clip)
    return kept


def extract_wavs(cli: Path, vpk: Path, clips: set[str], out_dir: Path, threads: int) -> dict[str, Path]:
    """Decompile the requested `.vsnd_c` files to WAV. Returns `vsnd path -> wav path`.

    Source2Viewer takes path *prefixes*, and a full library is 7.8k clips, so the list is
    batched to stay well inside the Windows command-line limit.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    wavs: dict[str, Path] = {}
    stems = sorted(clip[: -len(".vsnd")] for clip in clips)
    batch: list[str] = []
    batch_len = 0

    def flush() -> None:
        nonlocal batch, batch_len
        if not batch:
            return
        run([
            str(cli), "-i", str(vpk), "-f", ",".join(batch), "-o", str(out_dir), "-d",
            "--threads", str(threads), "-q",
        ])
        batch = []
        batch_len = 0

    for stem in stems:
        batch.append(stem)
        batch_len += len(stem) + 1
        if len(batch) >= 120 or batch_len > 5000:
            flush()
    flush()

    for clip in clips:
        wav = out_dir / (clip[: -len(".vsnd")] + ".wav")
        if wav.exists():
            wavs[clip] = wav
    missing = len(clips) - len(wavs)
    if missing:
        print(f"  warning: {missing} clip(s) did not decompile (removed from the VPK?)")
    return wavs


def encode_clip(ffmpeg: Path, wav: Path, dest: Path, codec: str, bitrate: str) -> int:
    """Encode one WAV. Source 2 clips are PCM, so Opus at 64 kbps is ~18x smaller."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if codec == "wav":
        shutil.copyfile(wav, dest)
        return dest.stat().st_size
    args = [
        str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav),
        "-map_metadata", "-1", "-ar", "48000",
    ]
    if codec == "m4a":
        args += ["-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart"]
    else:
        args += ["-c:a", "libopus", "-b:a", bitrate, "-vbr", "on", "-compression_level", "10"]
    args.append(str(dest))
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        sys.stderr.write(f"ffmpeg failed on {wav.name}: {proc.stderr[-500:]}\n")
        raise SystemExit(1)
    return dest.stat().st_size


# --------------------------------------------------------------------------- manifest


def build_shard(events: dict[str, dict[str, Any]], clip_dir: str, codec: str) -> dict[str, Any]:
    """Keep only events that actually resolved to at least one encoded clip."""
    out: dict[str, Any] = {}
    ext = {"ogg": "ogg", "m4a": "m4a", "wav": "wav"}[codec]
    for name, event in events.items():
        clips = [f"{clip_dir}/{clip[: -len('.vsnd')]}.{ext}" for clip in event["clips"]]
        if not clips:
            continue
        entry: dict[str, Any] = {"clips": clips}
        if "type" in event:
            # `dota_src1_3d` is positional, `dota_src1_2d` / `dota_update_default` are not.
            entry["type"] = event["type"]
        for key in KEPT_PROPS:
            if key in event:
                entry[key] = round(event[key], 4)
        if "distance_max" not in entry and "soundlevel" in entry:
            # `soundlevel` is a Source 2 dB class; the client only needs a cut-off radius.
            entry["distance_max"] = round(soundlevel_radius(entry["soundlevel"]), 1)
        out[name] = entry
    return out


def soundlevel_radius(soundlevel: float) -> float:
    """Rough Source 2 SNDLVL -> audible radius in world units (1 unit = 1 inch)."""
    return max(400.0, 100.0 * max(1.0, soundlevel - 60.0))


def main() -> int:
    ap = argparse.ArgumentParser(description="Extract Dota 2 soundevents + clips from a VPK.")
    ap.add_argument("--vpk", type=Path, default=DEFAULT_DOTA_VPK)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR)
    ap.add_argument("--cli", type=Path, default=DEFAULT_S2V_CLI)
    ap.add_argument("--ffmpeg", type=Path, default=DEFAULT_FFMPEG)
    ap.add_argument("--heroes", default="all",
                    help="'all' or a comma-separated list of hero keys (lina,axe,crystal_maiden)")
    ap.add_argument("--shards", default=",".join(DEFAULT_SHARDS),
                    help=f"shared shards to extract: {','.join(DEFAULT_SHARDS + OPTIONAL_SHARDS)},music,vo")
    ap.add_argument("--codec", choices=("ogg", "m4a", "wav"), default="ogg")
    ap.add_argument("--bitrate", default="64k")
    ap.add_argument("--jobs", type=int, default=max(2, (os.cpu_count() or 4) // 2))
    ap.add_argument("--with-music", action="store_true", help="also ship the music packs")
    ap.add_argument("--with-vo", action="store_true", help="also ship voice-over (96k clips)")
    ap.add_argument("--keep-wav", action="store_true", help="keep the intermediate PCM")
    ap.add_argument("--force", action="store_true", help="re-encode clips that already exist")
    ap.add_argument("--dry-run", action="store_true", help="report the plan and exit")
    args = ap.parse_args()

    if not args.vpk.exists():
        print(f"VPK not found: {args.vpk}")
        return 2
    if not args.dry_run:
        if not Path(str(args.cli)).exists() and shutil.which(str(args.cli)) is None:
            print(f"Source2Viewer-CLI not found: {args.cli} (set S2V_CLI)")
            return 2
        if args.codec != "wav" and shutil.which(str(args.ffmpeg)) is None and not Path(str(args.ffmpeg)).exists():
            print(f"ffmpeg not found: {args.ffmpeg}")
            return 2

    start = time.time()
    out_dir = args.out.resolve()
    clip_root = out_dir / CLIP_DIR_NAME
    shard_root = out_dir / SHARD_DIR_NAME

    hero_set = None
    if args.heroes.strip().lower() not in ("all", "*"):
        hero_set = {norm(h) for h in args.heroes.split(",") if h.strip()}
    groups = {g.strip().lower() for g in args.shards.split(",") if g.strip()}

    with tempfile.TemporaryDirectory(prefix="dota2-audio-") as tmp:
        tmp_dir = Path(tmp)
        events_dir = tmp_dir / "soundevents"
        events_dir.mkdir(parents=True, exist_ok=True)
        print(f"decompiling soundevents scripts ...")
        script_files = decompile_soundevents(args.cli, args.vpk, events_dir, args.jobs)
        chosen = select_shards(
            script_files, events_dir / "soundevents", hero_set, groups, args.with_music, args.with_vo
        )
        print(f"  {len(chosen)} shard(s): {', '.join(sorted(chosen)[:12])}"
              f"{' ...' if len(chosen) > 12 else ''}")

        shards: dict[str, dict[str, dict[str, Any]]] = {}
        wanted_clips: set[str] = set()
        for name, path in sorted(chosen.items()):
            events = parse_soundevents(path)
            useful = {n: e for n, e in events.items() if e["clips"]}
            shards[name] = useful
            for event in useful.values():
                wanted_clips.update(event["clips"])

        clips = clip_filters(wanted_clips, args.with_music, args.with_vo)
        print(f"  {sum(len(v) for v in shards.values())} events -> {len(clips)} unique clips "
              f"({len(wanted_clips) - len(clips)} dropped as VO/music)")

        if args.dry_run:
            sizes = vpk_clip_sizes(args.cli, args.vpk)
            pcm = sum(sizes.get(c, 0) for c in clips)
            missing = sum(1 for c in clips if c not in sizes)
            print(f"dry run: nothing written.")
            for name in sorted(shards):
                print(f"  {name:16s} {len(shards[name]):5d} events")
            print(f"  {len(clips)} clips, {pcm / 1e6:.1f} MB of PCM in the VPK"
                  f"{' (' + str(missing) + ' unresolved)' if missing else ''}")
            print(f"  ~{pcm / OPUS_RATIO / 1e6:.1f} MB at {args.bitrate} {args.codec}"
                  f" (measured {OPUS_RATIO:.0f}x vs PCM)")
            return 0

        print("decompiling clips to WAV ...")
        wav_dir = tmp_dir / "wav"
        wavs = extract_wavs(args.cli, args.vpk, clips, wav_dir, args.jobs)

        # Drop events whose clips are all missing so the client never 404s.
        ext = {"ogg": "ogg", "m4a": "m4a", "wav": "wav"}[args.codec]
        pruned: dict[str, dict[str, dict[str, Any]]] = {}
        for name, events in shards.items():
            kept = {}
            for event_name, event in events.items():
                event["clips"] = [c for c in event["clips"] if c in wavs]
                if event["clips"]:
                    kept[event_name] = event
            if kept:
                pruned[name] = kept
        shards = pruned

        todo = []
        for clip, wav in sorted(wavs.items()):
            dest = clip_root / (clip[: -len(".vsnd")] + f".{ext}")
            if dest.exists() and not args.force:
                continue
            todo.append((wav, dest))
        print(f"encoding {len(todo)} clip(s) to {args.codec} {args.bitrate} with {args.jobs} job(s) ...")

        done = 0
        bytes_out = 0
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futures = {pool.submit(encode_clip, args.ffmpeg, wav, dest, args.codec, args.bitrate): dest
                       for wav, dest in todo}
            for future in as_completed(futures):
                bytes_out += future.result()
                done += 1
                if done % 250 == 0 or done == len(todo):
                    print(f"  {done}/{len(todo)} clips, {bytes_out / 1e6:.1f} MB written")

        if not args.keep_wav:
            shutil.rmtree(wav_dir, ignore_errors=True)

        shard_root.mkdir(parents=True, exist_ok=True)
        index: dict[str, Any] = {
            "schema": MANIFEST_SCHEMA,
            "codec": args.codec,
            "shardDir": SHARD_DIR_NAME,
            "clipDir": CLIP_DIR_NAME,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "source": "dota2 pak01",
            "shards": {},
        }
        total_clips = 0
        total_bytes = 0
        for name, events in sorted(shards.items()):
            shard = build_shard(events, CLIP_DIR_NAME, args.codec)
            if not shard:
                continue
            payload = {"schema": SHARD_SCHEMA, "name": name, "events": shard}
            text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
            (shard_root / f"{name}.json").write_text(text, encoding="utf-8")
            clips_in_shard = {c for e in shard.values() for c in e["clips"]}
            size = len(text.encode("utf-8"))
            index["shards"][name] = {"events": len(shard), "clips": len(clips_in_shard), "bytes": size}
            total_clips += len(clips_in_shard)
            total_bytes += size

        index["clipCount"] = total_clips
        index["shardBytes"] = total_bytes
        index["clipBytes"] = sum(p.stat().st_size for p in clip_root.rglob(f"*.{ext}")) if clip_root.exists() else 0
        (out_dir / "audio_manifest.json").write_text(
            json.dumps(index, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )

    print(f"done in {time.time() - start:.1f}s")
    print(f"  {out_dir}")
    print(f"  {len(index['shards'])} shards, {index['clipCount']} clips, "
          f"{index['clipBytes'] / 1e6:.1f} MB of {args.codec}, index {index['shardBytes'] / 1e3:.1f} KB")
    return 0


def vpk_clip_sizes(cli: Path, vpk: Path) -> dict[str, int]:
    """`vsnd path -> stored bytes`, parsed from `Source2Viewer-CLI --vpk_list`."""
    proc = run([str(cli), "-i", str(vpk), "--vpk_list", "-f", "sounds/"])
    sizes: dict[str, int] = {}
    for line in proc.stdout.splitlines():
        match = re.match(r"^(sounds/.+?)\.vsnd_c\b.*size:(\d+)", line)
        if match:
            sizes[match.group(1) + ".vsnd"] = int(match.group(2))
    return sizes


if __name__ == "__main__":
    raise SystemExit(main())

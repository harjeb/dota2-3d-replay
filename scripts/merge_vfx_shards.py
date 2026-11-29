"""Merge a sharded vfx library into another one.

Extraction runs are naturally incremental: a first pass covers the hero/item/neutral systems,
a later pass adds whatever prefixes were missed (event effects, base statics, creatures...).
This folds a staging drop into the published library instead of re-extracting 27k systems.

Usage:
    python scripts/merge_vfx_shards.py TEMP/vfx_extra assets/particles
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

SHARD_DIR_NAME = "vfx"
ASSET_SUBDIRS = ("tex", "vmat", "models")


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")


def merge_shards(src_root: Path, dst_root: Path) -> dict[str, int]:
    """Fold every shard under `src_root` into `dst_root`, returning per-shard added counts."""
    src_index = _read_json(src_root / "vfx_manifest.json")
    dst_index = _read_json(dst_root / "vfx_manifest.json")
    src_dir = src_root / src_index.get("shardDir", SHARD_DIR_NAME)
    dst_dir = dst_root / dst_index.get("shardDir", SHARD_DIR_NAME)
    dst_dir.mkdir(parents=True, exist_ok=True)

    added: dict[str, int] = {}
    for shard in sorted(src_dir.glob("*.json")):
        incoming = _read_json(shard)
        target = dst_dir / shard.name
        if target.exists():
            current = _read_json(target)
            before = len(current)
            current.update(incoming)
            _write_json(target, current)
            added[shard.stem] = len(current) - before
        else:
            _write_json(target, incoming)
            added[shard.stem] = len(incoming)

    counts = dict(dst_index.get("shards") or {})
    for name, delta in added.items():
        counts[name] = counts.get(name, 0) + delta
    dst_index["shards"] = dict(sorted(counts.items()))
    dst_index["systemCount"] = sum(dst_index["shards"].values())

    for key in ("roots",):
        merged = list(dict.fromkeys([*(dst_index.get(key) or []), *(src_index.get(key) or [])]))
        dst_index[key] = merged
    for key in ("textures", "sheets", "materials", "models"):
        merged_map = {**(dst_index.get(key) or {}), **(src_index.get(key) or {})}
        dst_index[key] = merged_map

    _write_json(dst_root / "vfx_manifest.json", dst_index)
    return added


def merge_assets(src_root: Path, dst_root: Path) -> dict[str, int]:
    """Copy textures/materials/models that the destination does not have yet."""
    copied: dict[str, int] = {}
    for sub in ASSET_SUBDIRS:
        src_sub = src_root / sub
        if not src_sub.exists():
            continue
        dst_sub = dst_root / sub
        dst_sub.mkdir(parents=True, exist_ok=True)
        n = 0
        for item in src_sub.rglob("*"):
            if not item.is_file():
                continue
            target = dst_sub / item.relative_to(src_sub)
            if target.exists():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, target)
            n += 1
        copied[sub] = n
    return copied


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("src", type=Path, help="Staging drop holding vfx_manifest.json + vfx/")
    parser.add_argument("dst", type=Path, help="Published library to merge into")
    args = parser.parse_args()

    added = merge_shards(args.src, args.dst)
    copied = merge_assets(args.src, args.dst)
    index = _read_json(args.dst / "vfx_manifest.json")

    new_systems = sum(added.values())
    print(f"shards touched: {sum(1 for v in added.values() if v)}  (+{new_systems} systems)")
    for name, delta in sorted(added.items(), key=lambda kv: -kv[1])[:10]:
        if delta:
            print(f"  +{delta:5d}  {name}")
    print(f"assets copied: {copied}")
    print(f"library now: {index['systemCount']} systems across {len(index['shards'])} shards")


if __name__ == "__main__":
    main()

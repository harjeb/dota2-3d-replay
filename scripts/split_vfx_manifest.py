"""Split a monolithic `vfx_manifest.json` into an index plus per-folder system shards.

A full VPK extraction covers ~27k particle systems (~57 MB of JSON). Shipping that as one
document forces every client to download and parse the whole library before the first
effect can render, so the systems are grouped by their VPK folder instead:

    assets/particles/vfx_manifest.json   index: roots, textures, sheets, materials, models
    assets/particles/vfx/<shard>.json    systems whose .vpcf lives in that folder

The client resolves a system's shard from its path (`shard_key`), fetches only the shards a
replay actually references, and caches them. Loading a monolithic manifest is still
supported, so older asset drops keep working.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

SHARD_DIR_NAME = "vfx"
SHARD_SCHEMA = "dota2-3d-vfx/v2"
SEPARATOR = "__"


def shard_key(rel_vpcf: str) -> str:
    """Folder-based shard name for one `.vpcf` path: `a/b/c/x.vpcf` -> `a__b__c`."""
    folder = rel_vpcf.rsplit("/", 1)[0] if "/" in rel_vpcf else ""
    return folder.replace("/", SEPARATOR) or "root"


def group_systems(systems: dict[str, Any]) -> dict[str, dict[str, Any]]:
    buckets: dict[str, dict[str, Any]] = {}
    for rel, definition in sorted(systems.items()):
        buckets.setdefault(shard_key(rel), {})[rel] = definition
    return buckets


def write_sharded_manifest(
    manifest: dict[str, Any],
    out_dir: Path,
    shard_dir: Path | None = None,
) -> tuple[Path, int]:
    """Write the index plus every shard. Returns the index path and the shard count."""
    systems = manifest.get("systems") or {}
    shards_dir = shard_dir or (out_dir / SHARD_DIR_NAME)
    shards_dir.mkdir(parents=True, exist_ok=True)

    buckets = group_systems(systems)
    for name, bucket in buckets.items():
        (shards_dir / f"{name}.json").write_text(
            json.dumps(bucket, separators=(",", ":")), encoding="utf-8"
        )

    index = {key: value for key, value in manifest.items() if key != "systems"}
    index["schema"] = SHARD_SCHEMA
    index["shardDir"] = SHARD_DIR_NAME
    index["systemCount"] = len(systems)
    index["shards"] = {name: len(bucket) for name, bucket in sorted(buckets.items())}

    index_path = out_dir / "vfx_manifest.json"
    index_path.write_text(json.dumps(index, separators=(",", ":")), encoding="utf-8")
    return index_path, len(buckets)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("assets_dir", type=Path, help="Folder holding vfx_manifest.json")
    parser.add_argument("--manifest", type=Path, default=None, help="Override the manifest path")
    parser.add_argument("--keep-monolith", action="store_true", help="Copy the input before rewriting it")
    args = parser.parse_args()

    manifest_path = args.manifest or (args.assets_dir / "vfx_manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    systems = manifest.get("systems")
    if not systems:
        raise SystemExit(f"{manifest_path} has no inline systems; it looks split already.")

    if args.keep_monolith:
        (manifest_path.parent / "vfx_manifest.mono.json").write_text(
            json.dumps(manifest, separators=(",", ":")), encoding="utf-8"
        )

    index_path, shard_count = write_sharded_manifest(manifest, manifest_path.parent)
    index_mb = index_path.stat().st_size / 1048576
    print(f"Wrote {index_path.name} ({index_mb:.2f} MB) + {shard_count} shards in {SHARD_DIR_NAME}/")

    sizes = sorted(
        ((p.stat().st_size, p.name) for p in (manifest_path.parent / SHARD_DIR_NAME).glob("*.json")),
        reverse=True,
    )
    print(f"Largest shard: {sizes[0][1]} ({sizes[0][0] / 1048576:.2f} MB)")
    print(f"Total shard bytes: {sum(s for s, _ in sizes) / 1048576:.1f} MB")


if __name__ == "__main__":
    main()

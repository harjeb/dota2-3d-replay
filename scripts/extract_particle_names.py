#!/usr/bin/env python3
"""
Extracts all compiled particle (.vpcf_c) asset paths from local PC Dota 2 VPK
archives (`game/dota/pak01_dir.vpk` and `game/core/pak01_dir.vpk`) and writes
a compact gzipped lookup list to `extractor/particle_names.txt.gz`.

Used by `dota3d-extract` to resolve Source 2 `CUserMsg_ParticleManager`
64-bit `particle_name_index` hashes (MurmurHash64B, seed 0xEDABCDEF) back into
human-readable `.vpcf` paths without shipping multi-gigabyte VPKs.
"""

import argparse
import gzip
import os
import struct
from pathlib import Path


def scan_vpk_vpcf_paths(dir_vpk: Path) -> set[str]:
    data = dir_vpk.read_bytes()
    sig, ver = struct.unpack_from('<II', data, 0)
    if sig != 0x55AA1234:
        raise ValueError(f'Not a valid VPK file: {dir_vpk}')
    if ver == 2:
        tree_size = struct.unpack_from('<I', data, 8)[0]
        off = 28
    else:
        tree_size = struct.unpack_from('<I', data, 8)[0]
        off = 12
    tree = data[off:off + tree_size]
    i = 0
    n = len(tree)
    out: set[str] = set()

    def read_cstr() -> str:
        nonlocal i
        j = tree.index(b'\x00', i)
        s = tree[i:j].decode('utf-8', 'replace')
        i = j + 1
        return s

    while i < n:
        ext = read_cstr()
        if ext == '':
            break
        ext_low = ext.lower()
        while True:
            path = read_cstr()
            if path == '':
                break
            while True:
                name = read_cstr()
                if name == '':
                    break
                _crc, preload, _arch, _off, _length, term = struct.unpack_from('<IHHIIH', tree, i)
                i += 18 + preload
                if term != 0xFFFF:
                    raise ValueError(f'Corrupt VPK entry terminator in {dir_vpk}')
                if ext_low == 'vpcf_c':
                    full = f'{path}/{name}'.lstrip('/').lower()
                    if full.endswith('.vpcf_c'):
                        full = full[:-7]
                    elif full.endswith('.vpcf'):
                        full = full[:-5]
                    if full:
                        out.add(full)
    return out


def default_dota_game_dir() -> Path:
    candidates = [
        Path(r'C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game'),
        Path(r'D:\SteamLibrary\steamapps\common\dota 2 beta\game'),
    ]
    for c in candidates:
        if (c / 'dota' / 'pak01_dir.vpk').is_file():
            return c
    return candidates[0]


def main():
    ap = argparse.ArgumentParser(description='Extract Dota 2 .vpcf path table for MurmurHash64B lookup')
    ap.add_argument('--dota-game-dir', default=str(default_dota_game_dir()), help='Path to dota 2 beta/game')
    ap.add_argument(
        '--out',
        default=str(Path(__file__).resolve().parent.parent / 'extractor' / 'particle_names.txt.gz'),
        help='Output gzipped path list',
    )
    args = ap.parse_args()

    game_dir = Path(args.dota_game_dir)
    all_paths: set[str] = set()
    for sub in ('dota', 'core'):
        vpk = game_dir / sub / 'pak01_dir.vpk'
        if not vpk.is_file():
            print(f'[skip] missing {vpk}')
            continue
        found = scan_vpk_vpcf_paths(vpk)
        print(f'[vpk] {vpk}: {len(found)} .vpcf paths')
        all_paths.update(found)

    if not all_paths:
        raise SystemExit('No .vpcf_c paths found; pass --dota-game-dir to dota 2 beta/game')

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = ('\n'.join(sorted(all_paths)) + '\n').encode('utf-8')
    with open(out_path, 'wb') as raw_f:
        with gzip.GzipFile(filename='', mode='wb', fileobj=raw_f, compresslevel=9, mtime=0) as gz:
            gz.write(payload)

    sz = os.path.getsize(out_path)
    print(f'[done] wrote {len(all_paths)} unique paths ({len(payload):,} B raw -> {sz:,} B gzipped) to {out_path}')


if __name__ == '__main__':
    main()

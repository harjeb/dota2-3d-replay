#!/usr/bin/env python3
"""
Extracts authentic Source 2 Dota 2 particle definitions (.vpcf_c), sprite textures
& sprite-sheet UV sequences (.vtex_c -> .png + VTEX_EXTRA_DATA_SHEET), projected/cable
materials (.vmat_c -> composed RGBA .png), and animated/static spell models
(.vmdl_c -> .glb) from local PC Dota 2 VPK archives into assets/particles/.

Produces:
  assets/particles/vfx_manifest.json
  assets/particles/tex/materials/.../*.png
  assets/particles/vmat/materials/.../*.png
  assets/particles/models/models/.../*.glb (+ companion textures)

Usage:
  python scripts/extract_vpk_particles.py --replay 9103756331
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from typing import Any

from PIL import Image, UnidentifiedImageError

sys.path.insert(0, str(Path(__file__).resolve().parent))
from split_vfx_manifest import write_sharded_manifest  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DOTA_VPK = Path(r"C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota\pak01_dir.vpk")
DEFAULT_CORE_VPK = Path(r"C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\core\pak01_dir.vpk")
DEFAULT_S2V_CLI = Path(os.environ.get("S2V_CLI") or shutil.which("Source2Viewer-CLI") or "Source2Viewer-CLI.exe")
DEFAULT_OUT_DIR = REPO_ROOT / "assets" / "particles"

IGNORE_PF_KEYS = {
    "m_nRandomSeed",
    "m_strSnapshotSubset",
    "m_flLOD0",
    "m_flLOD1",
    "m_flLOD2",
    "m_flLOD3",
    "m_bNoiseImgPreviewLive",
    "m_flNoiseImgPreviewScale",
    "m_flNoCameraFallback",
    "m_bUseBoundsCenter",
    "m_nNoiseInputVectorAttribute",
    "m_flNoiseOutputMin",
    "m_flNoiseOutputMax",
    "m_flNoiseScale",
    "m_vecNoiseOffsetRate",
    "m_flNoiseOffset",
    "m_nNoiseOctaves",
    "m_nNoiseTurbulence",
    "m_nNoiseType",
    "m_nNoiseModifier",
    "m_flNoiseTurbulenceScale",
    "m_flNoiseTurbulenceMix",
    "m_flNotchedRangeMin",
    "m_flNotchedRangeMax",
    "m_flNotchedOutputOutside",
    "m_flNotchedOutputInside",
    "m_flCompareValue",
    "m_tangents",
    "m_vDomainMins",
    "m_vDomainMaxs",
    "m_NamedValue",
    "m_bFollowNamedValue",
    "m_Notes",
    "m_nToolsState",
    "m_controlPointConfigurations",
}


class VpkIndex:
    """Minimal read-only VPK directory reader (v1 & v2) for binary lookups and VTEX SHEET parsing."""

    def __init__(self, dir_vpk: Path):
        self.dir_vpk = dir_vpk
        self.entries: dict[str, tuple[int, int, int, bytes]] = {}
        self._load()

    def _load(self) -> None:
        if not self.dir_vpk.exists():
            return
        data = self.dir_vpk.read_bytes()
        sig, ver = struct.unpack_from("<II", data, 0)
        if sig != 0x55AA1234:
            raise ValueError(f"Not a VPK archive: {self.dir_vpk}")
        if ver == 2:
            tree_size = struct.unpack_from("<I", data, 8)[0]
            off = 28
        else:
            tree_size = struct.unpack_from("<I", data, 8)[0]
            off = 12
        self.data_base = off + tree_size
        tree = data[off : off + tree_size]
        i = 0
        n = len(tree)

        def read_cstr() -> str:
            nonlocal i
            j = tree.index(b"\x00", i)
            s = tree[i:j].decode("utf-8", "replace")
            i = j + 1
            return s

        while i < n:
            ext = read_cstr()
            if not ext:
                break
            while True:
                path = read_cstr()
                if not path:
                    break
                while True:
                    name = read_cstr()
                    if not name:
                        break
                    _crc, preload_sz, arch, e_off, e_len, term = struct.unpack_from("<IHHIIH", tree, i)
                    i += 18
                    preload = tree[i : i + preload_sz]
                    i += preload_sz
                    if term != 0xFFFF:
                        raise ValueError(f"Corrupt VPK entry in {self.dir_vpk}")
                    full = f"{path}/{name}.{ext}".lstrip("/").lower()
                    self.entries[full] = (arch, e_off, e_len, preload)

    def read(self, rel_path: str) -> bytes | None:
        key = rel_path.replace("\\", "/").lstrip("/").lower()
        ent = self.entries.get(key)
        if ent is None:
            return None
        arch, e_off, e_len, preload = ent
        if e_len == 0:
            return preload
        if arch == 0x7FFF:
            f_path = self.dir_vpk
            read_off = self.data_base + e_off
        else:
            stem = self.dir_vpk.name
            idx = stem.rfind("_dir.")
            if idx == -1:
                return None
            arch_name = f"{stem[:idx]}_{arch:03d}.vpk"
            f_path = self.dir_vpk.parent / arch_name
            read_off = e_off
        with open(f_path, "rb") as f:
            f.seek(read_off)
            body = f.read(e_len)
        return preload + body


def parse_vtex_sheet(raw: bytes) -> tuple[int, int, list[dict[str, Any]]] | None:
    """
    Parse VTEX_EXTRA_DATA_SHEET (block DATA extra type 2, ver 8) into (w, h, sequences):
      [{ "clamp": bool, "totalTime": float, "frames": [[u0, v0, u1, v1, displayTime], ...] }, ...]
    Uses uvUncropped coordinates so sprite aspect/centering match Source 2 quads.
    """
    if len(raw) < 16:
        return None
    _fsize, _hver, _rver, boff, bcnt = struct.unpack_from("<IHHII", raw, 0)
    pos = 8 + boff
    for _ in range(bcnt):
        btype = raw[pos : pos + 4].decode("latin1")
        reloff, _bsz = struct.unpack_from("<II", raw, pos + 4)
        abs_off = pos + 4 + reloff
        pos += 12
        if btype != "DATA":
            continue
        w, h, _d, _fmt, _mips, _pic, eoff_rel, ecnt = struct.unpack_from("<HHHBBIiI", raw, abs_off + 20)
        if ecnt <= 0:
            return None
        ep = abs_off + 32 + eoff_rel
        for _ei in range(ecnt):
            etype, e_rel, _esz = struct.unpack_from("<III", raw, ep)
            eabs = ep + 4 + e_rel
            ep += 12
            if etype != 2:  # VTEX_EXTRA_DATA_SHEET
                continue
            ver, nseq = struct.unpack_from("<II", raw, eabs)
            if ver != 8 or nseq == 0 or nseq > 512:
                return None
            sequences: list[dict[str, Any]] = []
            off = eabs + 8
            for _si in range(nseq):
                _sid, clamp, foff_rel, fcnt, ttime, _fpoff, _fpcnt, _pad = struct.unpack_from("<IIIIfIII", raw, off)
                fabs = off + 8 + foff_rel
                frames: list[list[float]] = []
                for fi in range(fcnt):
                    dt, imoff_rel, imcnt = struct.unpack_from("<fII", raw, fabs + fi * 12)
                    if imcnt == 0:
                        continue
                    imabs = fabs + fi * 12 + 4 + imoff_rel
                    _u0c, _v0c, _u1c, _v1c, u0u, v0u, u1u, v1u = struct.unpack_from("<8f", raw, imabs)
                    frames.append([round(u0u, 6), round(v0u, 6), round(u1u, 6), round(v1u, 6), round(dt, 4)])
                sequences.append({"clamp": bool(clamp), "totalTime": round(ttime, 4), "frames": frames})
                off += 32
            return w, h, sequences
    return None


class KV3Parser:
    """Lightweight parser for Source2Viewer-CLI KV3 text output."""

    def __init__(self, text: str):
        self.text = text
        self.pos = 0
        self.n = len(text)

    def skip_ws(self) -> None:
        while self.pos < self.n:
            ch = self.text[self.pos]
            if ch in " \t\r\n,":
                self.pos += 1
            elif self.text.startswith("<!--", self.pos):
                end = self.text.find("-->", self.pos + 4)
                self.pos = self.n if end == -1 else end + 3
            elif self.text.startswith("//", self.pos):
                end = self.text.find("\n", self.pos + 2)
                self.pos = self.n if end == -1 else end + 1
            elif self.text.startswith("/*", self.pos):
                end = self.text.find("*/", self.pos + 2)
                self.pos = self.n if end == -1 else end + 2
            else:
                break

    def parse(self) -> Any:
        self.skip_ws()
        if self.pos >= self.n:
            return None
        return self.parse_value()

    def parse_string(self) -> str:
        quote = self.text[self.pos]
        if self.text.startswith('"""', self.pos):
            self.pos += 3
            end = self.text.find('"""', self.pos)
            if end == -1:
                s = self.text[self.pos :]
                self.pos = self.n
                return s
            s = self.text[self.pos : end]
            self.pos = end + 3
            return s
        self.pos += 1
        out: list[str] = []
        while self.pos < self.n:
            ch = self.text[self.pos]
            if ch == "\\":
                self.pos += 1
                if self.pos < self.n:
                    esc = self.text[self.pos]
                    out.append({ "n": "\n", "t": "\t", "r": "\r" }.get(esc, esc))
                    self.pos += 1
            elif ch == quote:
                self.pos += 1
                break
            else:
                out.append(ch)
                self.pos += 1
        return "".join(out)

    def parse_object(self) -> dict[str, Any]:
        self.pos += 1
        obj: dict[str, Any] = {}
        while True:
            self.skip_ws()
            if self.pos >= self.n or self.text[self.pos] == "}":
                self.pos += 1
                break
            if self.text[self.pos] == '"':
                key = self.parse_string()
            else:
                m = re.match(r"[A-Za-z0-9_.$:-]+", self.text[self.pos :])
                if not m:
                    raise ValueError(f"Expected key at {self.pos}: {self.text[self.pos:self.pos+40]!r}")
                key = m.group(0)
                self.pos += len(key)
            self.skip_ws()
            if self.pos < self.n and self.text[self.pos] == "=":
                self.pos += 1
            obj[key] = self.parse_value()
        return obj

    def parse_array(self) -> list[Any]:
        self.pos += 1
        arr: list[Any] = []
        while True:
            self.skip_ws()
            if self.pos >= self.n or self.text[self.pos] == "]":
                self.pos += 1
                break
            arr.append(self.parse_value())
        return arr

    def parse_value(self) -> Any:
        self.skip_ws()
        if self.pos >= self.n:
            return None
        ch = self.text[self.pos]
        if ch == "{":
            return self.parse_object()
        if ch == "[":
            return self.parse_array()
        if ch in ('"', "'"):
            return self.parse_string()
        if self.text.startswith("#[", self.pos):
            self.pos += 2
            end = self.text.find("]", self.pos)
            raw = self.text[self.pos : end].strip()
            self.pos = end + 1
            return {"__bytes__": raw}
        m_prefix = re.match(r"([A-Za-z_][A-Za-z0-9_]*)\s*:\s*", self.text[self.pos :])
        if m_prefix:
            tag = m_prefix.group(1)
            self.pos += m_prefix.end()
            val = self.parse_value()
            if isinstance(val, str):
                return val
            return {"__tag__": tag, "val": val}
        m_tok = re.match(r"[^\s,\]\}]+", self.text[self.pos :])
        tok = m_tok.group(0)
        self.pos += len(tok)
        if tok == "true":
            return True
        if tok == "false":
            return False
        if tok == "null":
            return None
        try:
            if "." in tok or "e" in tok or "E" in tok:
                return float(tok)
            return int(tok)
        except ValueError:
            return tok


def compact_value(v: Any) -> Any:
    """Strip bloated default fields from KV3 dicts/lists while retaining runtime semantics."""
    if isinstance(v, list):
        return [compact_value(x) for x in v]
    if isinstance(v, dict):
        # Compact CParticleFloatInput
        n_type = v.get("m_nType")
        if isinstance(n_type, str) and n_type.startswith("PF_"):
            out: dict[str, Any] = {"m_nType": n_type}
            map_type = v.get("m_nMapType", "PF_MAP_TYPE_DIRECT")
            if map_type and map_type != "PF_MAP_TYPE_DIRECT":
                out["m_nMapType"] = map_type
            for k, val in v.items():
                if k in IGNORE_PF_KEYS or k in ("m_nType", "m_nMapType"):
                    continue
                if val in (None, "", []):
                    continue
                if k == "m_bHasRandomSignFlip" and val is False:
                    continue
                if k == "m_bReverseOrder" and val is False:
                    continue
                if k == "m_nRandomMode" and val == "PF_RANDOM_MODE_CONSTANT":
                    continue
                if k == "m_nInputMode" and val == "PF_INPUT_MODE_CLAMPED":
                    continue
                if k == "m_nBiasType" and val == "PF_BIAS_TYPE_STANDARD":
                    continue
                if k == "m_nRoundType" and val == "PF_ROUND_TYPE_NEAREST":
                    continue
                if k == "m_flMultFactor" and val == 1.0:
                    continue
                if k == "m_Curve":
                    spline = val.get("m_spline") if isinstance(val, dict) else None
                    if not spline:
                        continue
                    out[k] = {"m_spline": [{"x": pt.get("x", 0.0), "y": pt.get("y", 0.0)} for pt in spline]}
                    continue
                if n_type == "PF_TYPE_LITERAL" and k in ("m_nControlPoint", "m_nScalarAttribute", "m_nVectorAttribute", "m_nVectorComponent", "m_flRandomMin", "m_flRandomMax", "m_flInput0", "m_flInput1", "m_flOutput0", "m_flOutput1", "m_flBiasParameter"):
                    continue
                out[k] = compact_value(val)
            return out

        # Compact CParticleVecInput
        if isinstance(n_type, str) and n_type.startswith("PVEC_"):
            out = {"m_nType": n_type}
            for k, val in v.items():
                if k in IGNORE_PF_KEYS or k == "m_nType":
                    continue
                if val in (None, "", []):
                    continue
                if k == "m_Gradient":
                    stops = val.get("m_Stops") if isinstance(val, dict) else None
                    if not stops:
                        continue
                    out[k] = {"m_Stops": stops}
                    continue
                if n_type == "PVEC_TYPE_LITERAL" and k != "m_vLiteralValue":
                    continue
                if n_type == "PVEC_TYPE_LITERAL_COLOR" and k != "m_LiteralColor":
                    continue
                out[k] = compact_value(val)
            return out

        res: dict[str, Any] = {}
        for k, val in v.items():
            if k in IGNORE_PF_KEYS:
                continue
            if val in (None, "", []):
                continue
            res[k] = compact_value(val)
        return res
    return v


def normalize_res(path: str) -> str:
    return path.split(":")[0].replace("\\", "/").lstrip("/").lower()


def collect_refs(obj: Any, refs: set[str], ext_filter: tuple[str, ...]) -> None:
    if isinstance(obj, str):
        norm = normalize_res(obj)
        if any(norm.endswith(ext) for ext in ext_filter):
            refs.add(norm)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if k == "m_controlPointConfigurations":
                continue
            collect_refs(v, refs, ext_filter)
    elif isinstance(obj, list):
        for v in obj:
            collect_refs(v, refs, ext_filter)


def resolve_vpk_entry(vpk_indexes: list[VpkIndex], asset_rel: str) -> tuple[VpkIndex, str] | None:
    cand = asset_rel.replace("\\", "/").lstrip("/").lower()
    if not cand.endswith("_c"):
        cand_c = cand + "_c"
    else:
        cand_c = cand
    for idx in vpk_indexes:
        if cand_c in idx.entries:
            return idx, cand_c
    return None


def run_s2v(cli: Path, vpk_path: Path, vpk_filepath: str, out_dir: Path, extra_args: list[str] | None = None) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    cmd = [str(cli), "-i", str(vpk_path), "--vpk_filepath", vpk_filepath, "-o", str(out_dir)]
    if extra_args:
        cmd.extend(extra_args)
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)


def bulk_stage_vpcfs(
    cli: Path,
    vpk_paths: list[Path],
    rel_vpcfs: list[str],
    stage_dir: Path,
    threads: int = 12,
    batch_size: int = 40,
) -> int:
    """Decompile every `.vpcf_c` sitting in the folders that hold `rel_vpcfs`.

    Source2Viewer takes path filters and reads them as directory prefixes, so a whole
    feature area can be staged by a handful of processes instead of one per file.
    Measured ~57x faster than the per-file path on 158 systems (0.7s vs 40s).
    """
    folders = sorted({r.rsplit("/", 1)[0] + "/" for r in rel_vpcfs if "/" in r})
    existing = [p for p in vpk_paths if p.exists()]
    if not folders or not existing:
        return 0
    stage_dir.mkdir(parents=True, exist_ok=True)
    launched = 0
    for start in range(0, len(folders), batch_size):
        filters = ",".join(folders[start : start + batch_size])
        for vpk in existing:
            subprocess.run(
                [
                    str(cli),
                    "-i",
                    str(vpk),
                    "--vpk_filepath",
                    filters,
                    "--vpk_extensions",
                    "vpcf_c",
                    "--vpk_decompile",
                    "-o",
                    str(stage_dir),
                    "--threads",
                    str(threads),
                    "--quiet",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            launched += 1
    return launched


def parse_kv1_vmat(text: str) -> dict[str, str]:
    params: dict[str, str] = {}
    for m in re.finditer(r'"([^"]+)"\s+"([^"]*)"', text):
        params[m.group(1)] = m.group(2)
    return params


KV1_NUMBER_RE = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def kv1_float(value: Any, default: float = 1.0) -> float:
    """Read one float out of a KV1 value.

    Valve materials mix literals with expressions such as `return $OVERBRIGHT;`, so a bare
    `float(value)` raises on perfectly valid files. Take the first number in the token and
    fall back to `default` when there is none.
    """
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str):
        return default
    hit = KV1_NUMBER_RE.search(value)
    if hit is None:
        return default
    try:
        return float(hit.group(0))
    except ValueError:
        return default


def open_rgba_image(path: Path) -> Image.Image | None:
    """Load a texture as RGBA, or None when PIL cannot read it.

    Valve ships side files next to textures that are not images at all (`.mks` channel
    data, raw `.dds`), and a single unreadable file must not abort a whole extraction.
    """
    try:
        with Image.open(path) as image:
            return image.convert("RGBA")
    except (UnidentifiedImageError, OSError, ValueError):
        return None


def parse_vec_float(s: str) -> list[float] | None:
    m = re.match(r"\[([^\]]+)\]", s.strip())
    if not m:
        return None
    parts: list[float] = []
    for token in m.group(1).split():
        hit = KV1_NUMBER_RE.search(token)
        if hit is None:
            continue
        try:
            parts.append(float(hit.group(0)))
        except ValueError:
            continue
    return parts or None


def build_vmat_texture(vmat_kv: dict[str, str], vmat_src_dir: Path, out_png: Path) -> dict[str, Any]:
    """Compose a single WebGL-ready RGBA PNG for projected/cable/override materials."""
    tex_color_val = vmat_kv.get("TextureColor") or vmat_kv.get("TextureDiffuse") or ""
    tex_trans_val = vmat_kv.get("TextureTranslucency") or ""
    additive = vmat_kv.get("F_ADDITIVE_BLENDING") == "1" or vmat_kv.get("F_ADDITIVE_BLEND") == "1"
    mod2x = vmat_kv.get("F_MOD_2X") == "1"
    tint_vec = parse_vec_float(vmat_kv.get("g_vColorTint", "")) or [1.0, 1.0, 1.0, 1.0]
    flow_vec = parse_vec_float(vmat_kv.get("g_vFlowColor", ""))
    overbright = kv1_float(vmat_kv.get("g_flOverbrightFactor"), 1.0)

    def open_tex(val: str) -> Image.Image | None:
        if not val or val.startswith("["):
            return None
        p = vmat_src_dir / normalize_res(val)
        if not p.exists():
            return None
        return open_rgba_image(p)

    img_col = open_tex(tex_color_val)
    img_tr = open_tex(tex_trans_val)
    flow_img = open_tex(vmat_kv.get("TextureFlowPhase", ""))
    col_vec = parse_vec_float(tex_color_val)

    meta: dict[str, Any] = {
        "additive": additive,
        "mod2x": mod2x,
        "overbright": round(overbright, 3),
    }
    if tint_vec and tint_vec[:3] != [1.0, 1.0, 1.0]:
        meta["color"] = [round(c, 4) for c in tint_vec[:3]]

    if img_col is None and img_tr is None:
        if flow_vec:
            meta["color"] = [round(c, 4) for c in flow_vec[:3]]
        elif col_vec:
            meta["color"] = [round(c, 4) for c in col_vec[:3]]
            if len(col_vec) >= 4:
                meta["alpha"] = round(col_vec[3], 4)
        return meta

    out_img: Image.Image
    if img_col is not None and img_tr is not None:
        if img_tr.size != img_col.size:
            img_tr = img_tr.resize(img_col.size, Image.Resampling.BILINEAR)
        r, g, b, a_col = img_col.split()
        tr_r, _tr_g, _tr_b, _tr_a = img_tr.split()
        # Use translucency red channel as alpha unless col already has richer alpha and tr is white
        out_img = Image.merge("RGBA", (r, g, b, tr_r))
    elif img_col is not None:
        out_img = img_col
    else:
        # Only TextureTranslucency present (e.g. primal_beast_impact_decal)
        assert img_tr is not None
        tr_r, _, _, _ = img_tr.split()
        base_rgb = [0, 0, 0]
        if flow_vec:
            base_rgb = [int(max(0.0, min(1.0, c * 1.8)) * 255) for c in flow_vec[:3]]
        elif col_vec:
            base_rgb = [int(max(0.0, min(1.0, c)) * 255) for c in col_vec[:3]]
        if flow_img is not None and flow_vec:
            if flow_img.size != img_tr.size:
                flow_img = flow_img.resize(img_tr.size, Image.Resampling.BILINEAR)
            fl_r, _, _, _ = flow_img.split()
            r_band = fl_r.point(lambda p: int(min(255, p * base_rgb[0] / 255.0)))
            g_band = fl_r.point(lambda p: int(min(255, p * base_rgb[1] / 255.0)))
            b_band = fl_r.point(lambda p: int(min(255, p * base_rgb[2] / 255.0)))
            out_img = Image.merge("RGBA", (r_band, g_band, b_band, tr_r))
        else:
            fill = Image.new("RGBA", img_tr.size, (*base_rgb, 255))
            r, g, b, _ = fill.split()
            out_img = Image.merge("RGBA", (r, g, b, tr_r))

    out_png.parent.mkdir(parents=True, exist_ok=True)
    out_img.save(out_png, "PNG")
    return meta


def compile_vpcf_system(doc: dict[str, Any]) -> dict[str, Any]:
    """Normalize a parsed KV3 CParticleSystemDefinition into runtime JSON."""
    def not_disabled(items: list[Any] | None) -> list[Any]:
        if not items:
            return []
        return [
            compact_value(it)
            for it in items
            if isinstance(it, dict)
            and not it.get("m_bDisableOperator", False)
            and it.get("m_nToolsState") != "PARTICLE_TOOLS_STATE_TOOLS_ONLY"
        ]

    children = []
    for ch in doc.get("m_Children") or []:
        if not isinstance(ch, dict):
            continue
        ref = normalize_res(str(ch.get("m_ChildRef", "")))
        if not ref:
            continue
        entry: dict[str, Any] = {"ref": ref}
        if ch.get("m_flDelay"):
            entry["delay"] = ch["m_flDelay"]
        if ch.get("m_bEndCap"):
            entry["endCap"] = True
        if ch.get("m_bDisableChild"):
            entry["disable"] = True
        children.append(entry)

    ops = not_disabled(doc.get("m_Operators"))
    ops.extend(not_disabled(doc.get("m_ForceGenerators")))
    ops.extend(not_disabled(doc.get("m_Constraints")))

    out: dict[str, Any] = {
        "maxP": int(doc.get("m_nMaxParticles", 100) or 100),
        "cRadius": float(doc.get("m_flConstantRadius", 5.0) if doc.get("m_flConstantRadius") is not None else 5.0),
    }
    if doc.get("m_nInitialParticles"):
        out["initP"] = int(doc["m_nInitialParticles"])
    if doc.get("m_ConstantColor"):
        out["cColor"] = doc["m_ConstantColor"]
    if doc.get("m_flConstantLifespan") is not None:
        out["cLife"] = float(doc["m_flConstantLifespan"])
    if doc.get("m_nConstantSequenceNumber"):
        out["cSeq"] = int(doc["m_nConstantSequenceNumber"])
    if doc.get("m_nConstantSequenceNumber1"):
        out["cSeq1"] = int(doc["m_nConstantSequenceNumber1"])
    if doc.get("m_flPreSimulationTime"):
        out["preSim"] = float(doc["m_flPreSimulationTime"])
    if children:
        out["children"] = children
    pre_ops = not_disabled(doc.get("m_PreEmissionOperators"))
    if pre_ops:
        out["preOps"] = pre_ops
    emitters = not_disabled(doc.get("m_Emitters"))
    if emitters:
        out["emitters"] = emitters
    inits = not_disabled(doc.get("m_Initializers"))
    if inits:
        out["inits"] = inits
    if ops:
        out["ops"] = ops
    renderers = not_disabled(doc.get("m_Renderers"))
    if renderers:
        out["renderers"] = renderers
    return out


def collect_root_vpcfs(replays: list[str], explicit_vpcfs: list[str]) -> list[str]:
    roots: set[str] = {normalize_res(p) for p in explicit_vpcfs}
    for rep in replays:
        manifest_path = Path(rep)
        if not manifest_path.exists():
            manifest_path = REPO_ROOT / "data" / "replays" / rep / "manifest.json"
        if not manifest_path.exists():
            raise FileNotFoundError(f"Replay manifest not found: {rep}")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for s in manifest.get("stringTable") or manifest.get("strings") or []:
            if isinstance(s, str) and s.lower().endswith(".vpcf"):
                roots.add(normalize_res(s))
    return sorted(roots)


def collect_prefix_vpcfs(vpk_paths: list[Path], prefixes: list[str]) -> list[str]:
    """Every `.vpcf_c` in the archives whose normalized path starts with one of `prefixes`.

    Prefixes let a single run cover whole feature areas (e.g. every hero ability) instead
    of only the systems some replay happened to touch.
    """
    wanted = [normalize_res(p) for p in prefixes if p]
    if not wanted:
        return []
    found: set[str] = set()
    for vpk in vpk_paths:
        index = VpkIndex(vpk)
        for key in index.entries:
            if not key.endswith(".vpcf_c"):
                continue
            rel = key[: -len("_c")]
            if any(rel.startswith(pref) for pref in wanted):
                found.add(rel)
    return sorted(found)


def extract_particles(
    root_vpcfs: list[str],
    vpk_paths: list[Path],
    cli: Path,
    out_dir: Path,
    cache_vpcf_dir: Path | None,
    workers: int = 8,
) -> None:
    if not cli.exists():
        raise FileNotFoundError(f"Source2Viewer-CLI not found: {cli}")
    vpk_indexes = [VpkIndex(p) for p in vpk_paths if p.exists()]
    if not vpk_indexes:
        raise FileNotFoundError("No valid pak01_dir.vpk archives found")

    out_dir.mkdir(parents=True, exist_ok=True)
    tex_out = out_dir / "tex"
    vmat_out = out_dir / "vmat"
    mdl_out = out_dir / "models"

    with tempfile.TemporaryDirectory(prefix="dota3d_vpcf_") as tmp_str:
        tmp_dir = Path(tmp_str)
        vpcf_stage = tmp_dir / "vpcf"
        vmat_stage = tmp_dir / "vmat"
        vpcf_stage.mkdir(parents=True, exist_ok=True)
        vmat_stage.mkdir(parents=True, exist_ok=True)

        # 1. Recursively discover & decompile all root + child .vpcf files
        parsed_vpcfs: dict[str, dict[str, Any]] = {}
        queue = list(root_vpcfs)
        seen: set[str] = set()

        def ensure_vpcf(rel_vpcf: str) -> str | None:
            # Prefer cache_vpcf_dir if provided and already decompiled there
            for base in ([cache_vpcf_dir, vpcf_stage] if cache_vpcf_dir else [vpcf_stage]):
                p = base / rel_vpcf
                if p.exists():
                    return p.read_text(encoding="utf-8", errors="replace")
            found = resolve_vpk_entry(vpk_indexes, rel_vpcf)
            if found is None:
                return None
            idx, vpk_key = found
            run_s2v(cli, idx.dir_vpk, vpk_key, vpcf_stage, ["-d"])
            p = vpcf_stage / rel_vpcf
            if p.exists():
                return p.read_text(encoding="utf-8", errors="replace")
            return None

        while queue:
            batch = [r for r in queue if r not in seen]
            queue.clear()
            if not batch:
                break
            for r in batch:
                seen.add(r)

            # Stage every .vpcf sharing a folder with this batch in one process per folder
            # batch, so the recursive child walk below almost never spawns a per-file call.
            bulk_stage_vpcfs(cli, vpk_paths, batch, vpcf_stage, threads=workers)

            with ThreadPoolExecutor(max_workers=workers) as ex:
                fut_map = {ex.submit(ensure_vpcf, r): r for r in batch}
                for fut in as_completed(fut_map):
                    rel = fut_map[fut]
                    txt = fut.result()
                    if not txt:
                        continue
                    doc = KV3Parser(txt).parse()
                    if not isinstance(doc, dict):
                        continue
                    parsed_vpcfs[rel] = doc
                    for ch in doc.get("m_Children") or []:
                        if isinstance(ch, dict) and ch.get("m_ChildRef"):
                            cref = normalize_res(str(ch["m_ChildRef"]))
                            if cref.endswith(".vpcf") and cref not in seen:
                                queue.append(cref)

        print(f"Decompiled/parsed {len(parsed_vpcfs)}/{len(seen)} .vpcf definitions from {len(root_vpcfs)} roots.")

        # 2. Collect referenced runtime .vtex, .vmat, .vmdl
        vtex_refs: set[str] = set()
        vmat_refs: set[str] = set()
        vmdl_refs: set[str] = set()
        for doc in parsed_vpcfs.values():
            collect_refs(doc, vtex_refs, (".vtex",))
            collect_refs(doc, vmat_refs, (".vmat",))
            collect_refs(doc, vmdl_refs, (".vmdl",))

        print(f"Runtime refs: {len(vtex_refs)} .vtex, {len(vmat_refs)} .vmat, {len(vmdl_refs)} .vmdl")

        # 3. Export .vtex -> .png AND parse VTEX_EXTRA_DATA_SHEET sprite sheets
        textures_map: dict[str, str] = {}
        sheets_map: dict[str, list[dict[str, Any]]] = {}

        def stitch_sheet_atlas(out_png: Path, w: int, h: int, sequences: list[dict[str, Any]]) -> bool:
            stem = out_png.stem
            parent = out_png.parent
            atlas = Image.new("RGBA", (max(1, w), max(1, h)), (0, 0, 0, 0))
            pasted = 0
            seq_files: list[Path] = []
            for si, seq in enumerate(sequences):
                frames = seq["frames"]
                for fi, (u0, v0, u1, v1, _dt) in enumerate(frames):
                    cands = [parent / f"{stem}_seq{si}_{fi}.png"]
                    if len(frames) == 1:
                        cands.append(parent / f"{stem}_seq{si}.png")
                    if si == 0 and len(frames) == 1:
                        cands.append(parent / f"{stem}_seq0.png")
                    f_path = next((c for c in cands if c.exists()), None)
                    if f_path is None:
                        continue
                    cell = open_rgba_image(f_path)
                    if cell is None:
                        continue
                    seq_files.append(f_path)
                    x0 = max(0, min(w - 1, int(round(u0 * w - 0.5))))
                    y0 = max(0, min(h - 1, int(round(v0 * h - 0.5))))
                    # Clip cell if Source2Viewer rounding puts 1px past edge
                    cw, ch = cell.size
                    tw = min(cw, w - x0)
                    th = min(ch, h - y0)
                    if tw > 0 and th > 0:
                        if tw != cw or th != ch:
                            cell = cell.crop((0, 0, tw, th))
                        atlas.paste(cell, (x0, y0))
                        pasted += 1
            if pasted == 0:
                return False
            out_png.parent.mkdir(parents=True, exist_ok=True)
            atlas.save(out_png, "PNG")
            for sf in seq_files:
                sf.unlink(missing_ok=True)
            # Clean any leftover _seq*.png for this stem
            for sf in parent.glob(f"{stem}_seq*.png"):
                sf.unlink(missing_ok=True)
            return True

        def process_vtex(rel_vtex: str) -> tuple[str, str | None, list[dict[str, Any]] | None]:
            try:
                found = resolve_vpk_entry(vpk_indexes, rel_vtex)
                if found is None:
                    return rel_vtex, None, None
                idx, vpk_key = found
                raw = idx.read(vpk_key)
                sheet_info = parse_vtex_sheet(raw) if raw else None
                sequences = sheet_info[2] if sheet_info else None
                rel_png = rel_vtex[:-5] + ".png"
                out_png = tex_out / rel_png
                if not out_png.exists():
                    if sheet_info is not None and stitch_sheet_atlas(out_png, *sheet_info):
                        return rel_vtex, f"tex/{rel_png}", sequences
                    run_s2v(cli, idx.dir_vpk, vpk_key, tex_out, ["-d"])
                    if not out_png.exists() and sheet_info is not None:
                        stitch_sheet_atlas(out_png, *sheet_info)
                if out_png.exists():
                    return rel_vtex, f"tex/{rel_png}", sequences
                return rel_vtex, None, sequences
            except Exception as exc:  # one unreadable texture must not abort the batch
                print(f"  ! vtex {rel_vtex}: {type(exc).__name__}: {exc}")
                return rel_vtex, None, None

        with ThreadPoolExecutor(max_workers=workers) as ex:
            for rel_vtex, png_url, sheet in ex.map(process_vtex, sorted(vtex_refs)):
                if png_url:
                    textures_map[rel_vtex] = png_url
                if sheet:
                    sheets_map[rel_vtex] = sheet

        # Prune any stray non-.png files or leftover sliced sheet frames under tex_out
        for p in list(tex_out.rglob("*")):
            if p.is_file() and (p.suffix.lower() != ".png" or re.search(r"_seq\d+", p.stem)):
                p.unlink(missing_ok=True)

        print(f"Exported {len(textures_map)}/{len(vtex_refs)} .png textures ({len(sheets_map)} sprite sheets).")

        # 4. Decompile .vmat and compose unified RGBA .pngs
        materials_map: dict[str, dict[str, Any]] = {}

        def process_vmat(rel_vmat: str) -> tuple[str, dict[str, Any] | None]:
            try:
                found = resolve_vpk_entry(vpk_indexes, rel_vmat)
                if found is None:
                    return rel_vmat, None
                idx, vpk_key = found
                run_s2v(cli, idx.dir_vpk, vpk_key, vmat_stage, ["-d"])
                vmat_file = vmat_stage / rel_vmat
                if not vmat_file.exists():
                    return rel_vmat, None
                kv = parse_kv1_vmat(vmat_file.read_text(encoding="utf-8", errors="replace"))
                rel_png = rel_vmat[:-5] + ".png"
                out_png = vmat_out / rel_png
                meta = build_vmat_texture(kv, vmat_stage, out_png)
                if out_png.exists():
                    meta["tex"] = f"vmat/{rel_png}"
                return rel_vmat, meta
            except Exception as exc:  # one bad material must not abort the batch
                print(f"  ! vmat {rel_vmat}: {type(exc).__name__}: {exc}")
                return rel_vmat, None

        # Run serially/thread-safe: some vmats share intermediate png paths in vmat_stage
        for rel_vmat in sorted(vmat_refs):
            rel, meta = process_vmat(rel_vmat)
            if meta is not None:
                materials_map[rel] = meta

        print(f"Processed {len(materials_map)}/{len(vmat_refs)} .vmat materials.")

        # 5. Export .vmdl -> .glb with animations & materials
        models_map: dict[str, str] = {}

        def process_vmdl(rel_vmdl: str) -> tuple[str, str | None]:
            try:
                found = resolve_vpk_entry(vpk_indexes, rel_vmdl)
                if found is None:
                    return rel_vmdl, None
                idx, vpk_key = found
                rel_glb = rel_vmdl[:-5] + ".glb"
                out_glb = mdl_out / rel_glb
                if not out_glb.exists():
                    run_s2v(
                        cli,
                        idx.dir_vpk,
                        vpk_key,
                        mdl_out,
                        ["--gltf_export_format", "glb", "--gltf_export_materials", "--gltf_export_animations"],
                    )
                if out_glb.exists():
                    return rel_vmdl, f"models/{rel_glb}"
                return rel_vmdl, None
            except Exception as exc:  # one bad model must not abort the batch
                print(f"  ! vmdl {rel_vmdl}: {type(exc).__name__}: {exc}")
                return rel_vmdl, None

        for rel_vmdl in sorted(vmdl_refs):
            rel, glb_url = process_vmdl(rel_vmdl)
            if glb_url:
                models_map[rel] = glb_url

        # Keep only .glb and .png inside mdl_out
        for p in list(mdl_out.rglob("*")):
            if p.is_file() and p.suffix.lower() not in (".glb", ".png"):
                p.unlink(missing_ok=True)

        print(f"Exported {len(models_map)}/{len(vmdl_refs)} .glb spell/particle models.")

        # 6. Write the sharded vfx library: a slim index plus one system shard per VPK folder
        systems = {rel: compile_vpcf_system(doc) for rel, doc in sorted(parsed_vpcfs.items())}
        manifest = {
            "schema": "dota2-3d-vfx/v2",
            "roots": root_vpcfs,
            "systems": systems,
            "textures": textures_map,
            "sheets": sheets_map,
            "materials": materials_map,
            "models": models_map,
        }
        index_path, shard_count = write_sharded_manifest(manifest, out_dir)
        sz_mb = index_path.stat().st_size / 1048576.0
        print(
            f"Wrote {index_path.name} ({sz_mb:.2f} MB) + {shard_count} shards "
            f"covering {len(systems)} systems."
        )


def main() -> None:
    ap = argparse.ArgumentParser(description="Extract Dota 2 VPK particles, textures, sheets, materials & models.")
    ap.add_argument("--replay", action="append", default=[], help="Replay ID under data/replays/<id>/manifest.json")
    ap.add_argument("--vpcf", action="append", default=[], help="Explicit .vpcf asset path")
    ap.add_argument(
        "--prefix",
        action="append",
        default=[],
        help="VPK path prefix whose every .vpcf is extracted, e.g. particles/units/heroes/hero_lina/",
    )
    ap.add_argument("--dota-vpk", type=Path, default=DEFAULT_DOTA_VPK)
    ap.add_argument("--core-vpk", type=Path, default=DEFAULT_CORE_VPK)
    ap.add_argument("--cli", type=Path, default=DEFAULT_S2V_CLI)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR)
    ap.add_argument("--cache-vpcf", type=Path, default=None, help="Optional dir of pre-decompiled .vpcf KV3 files")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    vpk_paths = [args.dota_vpk, args.core_vpk]
    roots = collect_root_vpcfs(args.replay, args.vpcf)
    if args.prefix:
        roots = sorted(set(roots) | set(collect_prefix_vpcfs(vpk_paths, args.prefix)))
    if not roots:
        ap.error("Provide at least one --replay <id>, --vpcf <path> or --prefix <vpk path prefix>")
    extract_particles(roots, vpk_paths, args.cli, args.out, args.cache_vpcf, args.workers)


if __name__ == "__main__":
    main()

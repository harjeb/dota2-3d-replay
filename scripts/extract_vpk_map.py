#!/usr/bin/env python3
"""
Extracts the official latest PC Dota 2 3D map, real 4-layer Source 2 multiblend terrain,
GPU-instanced static props, all cuttable trees (trees.json), official high-res minimap
(minimap.png), and heightmap directly from local PC Dota 2 VPK archives
(`maps/dota.vpk` + `pak01_dir.vpk`).

Produces:
  assets/map/map.glb       (batched Map_dota + GPU-instanced props, 4-layer dotaMultiblend)
  assets/map/trees.json    (exact ent_dota_tree placements matching trees_palette.glb)
  assets/map/minimap.png   (1024x1024 latest Dota 2 minimap cropped to DOTA_WORLD_HALF=8200)
  assets/map/heightmap.png (512x512 terrain elevation heightmap)

Usage:
  python scripts/extract_vpk_map.py
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import io
import json
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import time
from typing import Any

import numpy as np
from PIL import Image

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from extract_vpk_particles import (  # noqa: E402
    DEFAULT_DOTA_VPK,
    DEFAULT_S2V_CLI,
    REPO_ROOT,
    VpkIndex,
)

DEFAULT_MAP_VPK = Path(r"C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota\maps\dota.vpk")
DEFAULT_OUT_DIR = REPO_ROOT / "assets" / "map"

# Source2Viewer exports meters; Map_dota uses Source 2 Hammer units (1 Hammer unit = 0.0254 m)
METERS_TO_HAMMER = 1.0 / 0.0254  # 39.37007874015748
DOTA_WORLD_HALF = 8200.0

# Pure RotY(+90 deg): Source2Viewer glTF (x=+s2_y, y=+s2_z, z=+s2_x) -> Map_dota (x=+s2_x, y=+s2_z, z=-s2_y)
R_S2V_TO_MAP = np.array(
    [
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [-1.0, 0.0, 0.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ],
    dtype=np.float64,
)

M_S2V_TO_MAP = R_S2V_TO_MAP.copy()
M_S2V_TO_MAP[:3, :3] *= METERS_TO_HAMMER

SKIP_LAYER_TOKENS = ("_lr1_", "_lr3_")
SKIP_NAME_TOKENS = (
    "destruction",
    "fountain_dire_00",
    "fountain_radiant_00",
    "agg_merge_black",
    "tree_oak_leaves_blank",
)

SKIP_MAT_NAMES = {
    "black",
    "tree_oak_leaves_blank",
}

# Minimum repeated placements of the same prop geometry to emit as GPU-instanced mesh
INSTANCING_THRESHOLD = 4


def align4(n: int) -> int:
    return (n + 3) & ~3


class GlbWriter:
    """Compact glTF 2.0 binary (.glb) packager with deduplicated textures."""

    def __init__(self) -> None:
        self.bin = bytearray()
        self.buffer_views: list[dict[str, Any]] = []
        self.accessors: list[dict[str, Any]] = []
        self.images: list[dict[str, Any]] = []
        self.textures: list[dict[str, Any]] = []
        self.samplers: list[dict[str, Any]] = [
            {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
        ]
        self.materials: list[dict[str, Any]] = []
        self.meshes: list[dict[str, Any]] = []
        self.nodes: list[dict[str, Any]] = []
        self.scene_nodes: list[int] = []
        self._tex_cache: dict[tuple[Any, ...], int] = {}

    def add_buffer_view(self, raw: bytes, target: int | None = None) -> int:
        pad = align4(len(self.bin)) - len(self.bin)
        if pad:
            self.bin.extend(b"\x00" * pad)
        off = len(self.bin)
        self.bin.extend(raw)
        bv: dict[str, Any] = {"buffer": 0, "byteOffset": off, "byteLength": len(raw)}
        if target is not None:
            bv["target"] = target
        idx = len(self.buffer_views)
        self.buffer_views.append(bv)
        return idx

    def add_accessor(
        self,
        raw: bytes,
        comp_type: int,
        acc_type: str,
        count: int,
        target: int | None = None,
        vmin: list[float] | None = None,
        vmax: list[float] | None = None,
        normalized: bool = False,
    ) -> int:
        bvi = self.add_buffer_view(raw, target=target)
        acc: dict[str, Any] = {
            "bufferView": bvi,
            "componentType": comp_type,
            "count": count,
            "type": acc_type,
        }
        if normalized:
            acc["normalized"] = True
        if vmin is not None:
            acc["min"] = [float(x) for x in vmin]
        if vmax is not None:
            acc["max"] = [float(x) for x in vmax]
        idx = len(self.accessors)
        self.accessors.append(acc)
        return idx

    def add_image_texture(
        self,
        cache_key: tuple[Any, ...],
        im: Image.Image,
        need_alpha: bool = False,
        max_size: int = 512,
        jpeg_quality: int = 85,
        lossless: bool = False,
    ) -> int:
        if cache_key in self._tex_cache:
            return self._tex_cache[cache_key]

        w, h = im.size
        if max_size > 0 and max(w, h) > max_size:
            scale = max_size / max(w, h)
            nw = max(4, int(round(w * scale)))
            nh = max(4, int(round(h * scale)))
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)

        buf = io.BytesIO()
        if need_alpha or lossless:
            mode = "RGBA" if need_alpha else "RGB"
            im.convert(mode).save(buf, format="PNG", optimize=True)
            mime = "image/png"
        else:
            im.convert("RGB").save(buf, format="JPEG", quality=jpeg_quality, optimize=True)
            mime = "image/jpeg"

        bvi = self.add_buffer_view(buf.getvalue())
        img_idx = len(self.images)
        self.images.append({"bufferView": bvi, "mimeType": mime})
        tex_idx = len(self.textures)
        self.textures.append({"sampler": 0, "source": img_idx})
        self._tex_cache[cache_key] = tex_idx
        return tex_idx

    def to_glb_bytes(self) -> bytes:
        pad = align4(len(self.bin)) - len(self.bin)
        if pad:
            self.bin.extend(b"\x00" * pad)

        doc: dict[str, Any] = {
            "asset": {"version": "2.0", "generator": "dota2-3d-replay extract_vpk_map"},
            "scene": 0,
            "scenes": [{"nodes": self.scene_nodes}],
            "nodes": self.nodes,
            "meshes": self.meshes,
            "materials": self.materials,
            "textures": self.textures,
            "samplers": self.samplers,
            "images": self.images,
            "accessors": self.accessors,
            "bufferViews": self.buffer_views,
            "buffers": [{"byteLength": len(self.bin)}],
        }
        jbytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
        jpad = align4(len(jbytes)) - len(jbytes)
        if jpad:
            jbytes += b" " * jpad

        total_len = 12 + 8 + len(jbytes) + 8 + len(self.bin)
        out = bytearray(total_len)
        struct.pack_into("<III", out, 0, 0x46546C67, 2, total_len)
        struct.pack_into("<II", out, 12, len(jbytes), 0x4E4F534A)
        out[20 : 20 + len(jbytes)] = jbytes
        boff = 20 + len(jbytes)
        struct.pack_into("<II", out, boff, len(self.bin), 0x004E4942)
        out[boff + 8 : boff + 8 + len(self.bin)] = self.bin
        return bytes(out)


def trs_to_mat4(node: dict[str, Any]) -> np.ndarray:
    """Returns 4x4 float64 local matrix of a glTF node."""
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape((4, 4)).T

    m = np.eye(4, dtype=np.float64)
    if "rotation" in node:
        x, y, z, w = node["rotation"]
        xx, yy, zz = x * x, y * y, z * z
        xy, xz, yz = x * y, x * z, y * z
        wx, wy, wz = w * x, w * y, w * z
        m[:3, :3] = np.array(
            [
                [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)],
                [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)],
                [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)],
            ],
            dtype=np.float64,
        )
    if "scale" in node:
        sx, sy, sz = node["scale"]
        m[:3, 0] *= sx
        m[:3, 1] *= sy
        m[:3, 2] *= sz
    if "translation" in node:
        m[:3, 3] = node["translation"]
    return m


def read_accessor_np(
    g: dict[str, Any], raw: bytes, bin_off: int, acc_idx: int, cache: dict[int, np.ndarray]
) -> np.ndarray:
    if acc_idx in cache:
        return cache[acc_idx]
    acc = g["accessors"][acc_idx]
    bv = g["bufferViews"][acc["bufferView"]]
    comp_map = {
        5120: np.int8,
        5121: np.uint8,
        5122: np.int16,
        5123: np.uint16,
        5125: np.uint32,
        5126: np.float32,
    }
    ncomp_map = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
    dtype = np.dtype(comp_map[acc["componentType"]])
    ncomp = ncomp_map[acc["type"]]
    count = acc["count"]
    off = bin_off + bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = bv.get("byteStride")
    elem_bytes = dtype.itemsize * ncomp

    if not stride or stride == elem_bytes:
        arr = np.frombuffer(raw, dtype=dtype, count=count * ncomp, offset=off)
        arr = arr.reshape((count, ncomp)) if ncomp > 1 else arr
    else:
        raw_slice = np.frombuffer(raw, dtype=np.uint8, count=count * stride, offset=off)
        raw_slice = raw_slice.reshape((count, stride))[:, :elem_bytes]
        arr = np.ascontiguousarray(raw_slice).view(dtype).reshape((count, ncomp))
        if ncomp == 1:
            arr = arr[:, 0]

    if acc.get("normalized") and dtype != np.float32:
        if dtype == np.uint8:
            arr = arr.astype(np.float32) / 255.0
        elif dtype == np.uint16:
            arr = arr.astype(np.float32) / 65535.0
    cache[acc_idx] = arr
    return arr


def read_glb_image(
    g: dict[str, Any], raw: bytes, bin_off: int, glb_dir: Path, tex_idx: int
) -> Image.Image | None:
    if tex_idx is None or tex_idx < 0 or tex_idx >= len(g.get("textures", [])):
        return None
    src_idx = g["textures"][tex_idx].get("source")
    if src_idx is None or src_idx >= len(g.get("images", [])):
        return None
    img_def = g["images"][src_idx]
    bvi = img_def.get("bufferView")
    if bvi is not None:
        bv = g["bufferViews"][bvi]
        off = bin_off + bv.get("byteOffset", 0)
        return Image.open(io.BytesIO(raw[off : off + bv["byteLength"]]))
    uri = img_def.get("uri")
    if uri:
        if uri.startswith("data:"):
            _, b64 = uri.split(",", 1)
            return Image.open(io.BytesIO(base64.b64decode(b64)))
        img_path = glb_dir / uri
        if img_path.exists():
            return Image.open(img_path)
    return None


def decode_vpk_textures_batch(
    cli: Path, dota_vpk: Path, vtex_paths: list[str], stage_dir: Path
) -> dict[str, Path]:
    """Batch-decompile .vtex_c files from pak01_dir.vpk into PNGs in parallel."""
    out_map: dict[str, Path] = {}
    unique = sorted(set(vtex_paths))
    if not unique:
        return out_map

    def _one(rel: str) -> tuple[str, Path | None]:
        vpk_key = rel if rel.endswith("_c") else f"{rel}_c"
        safe = re.sub(r"[^a-zA-Z0-9._-]+", "_", rel) + ".png"
        dst = stage_dir / safe
        subprocess.run(
            [
                str(cli),
                "-i",
                str(dota_vpk),
                "--vpk_filepath",
                vpk_key,
                "-d",
                "-o",
                str(dst),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return rel, dst if dst.exists() else None

    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_one, rel) for rel in unique]
        for f in as_completed(futs):
            rel, p = f.result()
            if p is not None:
                out_map[rel] = p
    return out_map


def should_skip_node(name: str) -> bool:
    low = name.lower()
    if any(tok in low for tok in SKIP_LAYER_TOKENS):
        return True
    if any(tok in low for tok in SKIP_NAME_TOKENS):
        return True
    return False


def build_map_glb(
    n0_glb_path: Path,
    cli: Path,
    dota_vpk: Path,
    out_map_glb: Path,
    out_heightmap_png: Path,
    max_tex: int = 512,
) -> None:
    t0 = time.time()
    glb_dir = n0_glb_path.parent
    raw = n0_glb_path.read_bytes()
    clen, _ = struct.unpack_from("<II", raw, 12)
    g = json.loads(raw[20 : 20 + clen].decode("utf-8"))
    bin_off = 20 + clen + 8

    src_mats = g.get("materials", [])
    src_meshes = g.get("meshes", [])
    src_nodes = g.get("nodes", [])
    acc_cache: dict[int, np.ndarray] = {}

    # 1. Collect all multiblend g_tColor0..3 vtex paths and batch-decode them
    mb_vtex_needed: list[str] = []
    is_mb_mat: dict[int, bool] = {}
    for i, mt in enumerate(src_mats):
        vm = mt.get("extras", {}).get("vmat", {})
        is_mb = vm.get("ShaderName") == "multiblend.vfx"
        is_mb_mat[i] = is_mb
        if is_mb:
            tp = vm.get("TextureParams", {})
            for k in range(4):
                v = tp.get(f"g_tColor{k}")
                if v:
                    mb_vtex_needed.append(v)

    with tempfile.TemporaryDirectory(prefix="dota3d_map_vtex_") as td:
        stage = Path(td)
        vtex_pngs = decode_vpk_textures_batch(cli, dota_vpk, mb_vtex_needed, stage)
        print(f"  [multiblend textures] decoded {len(vtex_pngs)}/{len(set(mb_vtex_needed))} vtex layers")

        # 2. Traverse scene graph and group primitives by exact geometry signature
        #    so repeated props (>= INSTANCING_THRESHOLD) become GPU InstancedMesh,
        #    while terrain & unique meshes compact and batch by material.
        # Signature: (pos_acc, nrm_acc, uv_acc, idx_min, idx_max, idx_len, mat_idx)
        sig_groups: dict[tuple[Any, ...], list[tuple[dict[str, Any], np.ndarray, float, str]]] = {}
        static_buckets: dict[int, list[tuple[dict[str, Any], np.ndarray, float]]] = {}
        skipped_nodes = 0
        kept_prims = 0

        def walk(node_idx: int, parent_m: np.ndarray, skip_branch: bool) -> None:
            nonlocal skipped_nodes, kept_prims
            nd = src_nodes[node_idx]
            nname = nd.get("name", "")
            skip_here = skip_branch or should_skip_node(nname)
            world_m = parent_m @ trs_to_mat4(nd)

            mi = nd.get("mesh")
            if mi is not None:
                msh = src_meshes[mi]
                mname = msh.get("name", "")
                if skip_here or should_skip_node(mname):
                    skipped_nodes += 1
                else:
                    det = float(np.linalg.det(world_m[:3, :3]))
                    for prim in msh.get("primitives", []):
                        mat_i = prim.get("material")
                        attrs = prim.get("attributes", {})
                        if mat_i is None or "POSITION" not in attrs:
                            continue
                        m_def = src_mats[mat_i]
                        m_low = m_def.get("name", "").lower()
                        if m_low in SKIP_MAT_NAMES:
                            skipped_nodes += 1
                            continue
                        bcf_chk = m_def.get("pbrMetallicRoughness", {}).get("baseColorFactor")
                        if bcf_chk and max(bcf_chk[:3]) < 0.002 and not m_def.get("extras", {}).get("vmat", {}).get("IntParams", {}).get("F_ADDITIVE_BLEND"):
                            skipped_nodes += 1
                            continue
                        kept_prims += 1
                        # Multiblend terrain and mirrored props always go to static batched Map_dota
                        if is_mb_mat.get(mat_i, False) or det <= 0 or "indices" not in prim:
                            static_buckets.setdefault(mat_i, []).append((prim, M_S2V_TO_MAP @ world_m, det))
                            continue

                        inds = read_accessor_np(g, raw, bin_off, prim["indices"], acc_cache)
                        if inds.size == 0:
                            continue
                        sig = (
                            attrs["POSITION"],
                            attrs.get("NORMAL"),
                            attrs.get("TEXCOORD_0"),
                            int(inds.min()),
                            int(inds.max()),
                            int(inds.size),
                            mat_i,
                        )
                        sig_groups.setdefault(sig, []).append((prim, world_m, det, mname))

            for ci in nd.get("children", []):
                walk(ci, world_m, skip_here)

        sc0 = g["scenes"][g.get("scene", 0)]
        ident = np.eye(4, dtype=np.float64)
        for root_i in sc0.get("nodes", []):
            walk(root_i, ident, False)

        # Split sig_groups into GPU-instanced prototypes vs static batched buckets
        instanced_groups: list[tuple[tuple[Any, ...], list[tuple[dict[str, Any], np.ndarray, float, str]]]] = []
        instanced_total_nodes = 0
        for sig, grp in sig_groups.items():
            if len(grp) >= INSTANCING_THRESHOLD:
                instanced_groups.append((sig, grp))
                instanced_total_nodes += len(grp)
            else:
                mat_i = sig[6]
                for prim, world_m, det, _ in grp:
                    static_buckets.setdefault(mat_i, []).append((prim, M_S2V_TO_MAP @ world_m, det))

        print(
            f"  [scene graph] kept {kept_prims} prims (skipped {skipped_nodes}): "
            f"{instanced_total_nodes} GPU-instanced across {len(instanced_groups)} prototypes, "
            f"{sum(len(v) for v in static_buckets.values())} static across {len(static_buckets)} mats"
        )

        # 3. Material builder (cached by source mat_i)
        writer = GlbWriter()
        mat_map: dict[int, tuple[int, bool]] = {}
        mb_mat_count = 0

        def get_out_material(mat_i: int) -> tuple[int, bool]:
            nonlocal mb_mat_count
            if mat_i in mat_map:
                return mat_map[mat_i]

            mt = src_mats[mat_i]
            mname = mt.get("name", f"mat_{mat_i}")
            vm = mt.get("extras", {}).get("vmat", {})
            shader = vm.get("ShaderName", "")
            ip = vm.get("IntParams", {})
            fp = vm.get("FloatParams", {})
            vp = vm.get("VectorParams", {})
            tp = vm.get("TextureParams", {})
            src_pbr = mt.get("pbrMetallicRoughness", {})

            pbr: dict[str, Any] = {"metallicFactor": 0.05, "roughnessFactor": 0.85}
            gmat: dict[str, Any] = {"name": mname, "pbrMetallicRoughness": pbr}

            if shader == "multiblend.vfx":
                mb_mat_count += 1
                t_slots: list[int | None] = [None, None, None, None]
                for k in range(4):
                    vrel = tp.get(f"g_tColor{k}")
                    p_png = vtex_pngs.get(vrel) if vrel else None
                    if p_png and p_png.exists():
                        with Image.open(p_png) as im:
                            need_a = k >= 1
                            t_slots[k] = writer.add_image_texture(
                                ("vtex", vrel, need_a, max_tex),
                                im,
                                need_alpha=need_a,
                                max_size=max_tex,
                                jpeg_quality=88,
                            )
                if t_slots[0] is None and "baseColorTexture" in src_pbr:
                    src_ti = src_pbr["baseColorTexture"]["index"]
                    im0 = read_glb_image(g, raw, bin_off, glb_dir, src_ti)
                    if im0 is not None:
                        t_slots[0] = writer.add_image_texture(
                            ("n0_tex", src_ti, False, max_tex),
                            im0,
                            need_alpha=False,
                            max_size=max_tex,
                        )
                if t_slots[0] is not None:
                    pbr["baseColorTexture"] = {"index": t_slots[0]}

                if "normalTexture" in mt:
                    nti = mt["normalTexture"]["index"]
                    nim = read_glb_image(g, raw, bin_off, glb_dir, nti)
                    if nim is not None:
                        out_n = writer.add_image_texture(
                            ("n0_norm", nti, min(512, max_tex)),
                            nim,
                            need_alpha=False,
                            max_size=min(512, max_tex),
                            lossless=True,
                        )
                        gmat["normalTexture"] = {"index": out_n, "scale": 0.75}

                uv_params: list[list[float]] = []
                tint_params: list[list[float]] = []
                for k in range(4):
                    sc = float(fp.get(f"g_flTexCoordScale{k}", 1.0))
                    rot = float(fp.get(f"g_flTexCoordRotate{k}", 0.0))
                    offv = vp.get(f"g_vTexCoordOffset{k}", [0.0, 0.0, 0.0, 0.0])
                    uv_params.append([round(sc, 4), round(rot, 4), round(float(offv[0]), 4), round(float(offv[1]), 4)])

                    tc = vp.get(f"g_vColorTint{k}", [1.0, 1.0, 1.0, 1.0])
                    tb = vp.get(f"g_vColorTintB{k}")
                    use_tb = (
                        tb is not None
                        and not (
                            abs(tb[0] - 1.0) < 1e-3
                            and abs(tb[1] - 1.0) < 1e-3
                            and abs(tb[2] - 1.0) < 1e-3
                            and tb[3] < 0.01
                        )
                    )
                    if use_tb:
                        tint_params.append(
                            [
                                round(float(tc[0] * 0.75 + tb[0] * 0.25), 4),
                                round(float(tc[1] * 0.75 + tb[1] * 0.25), 4),
                                round(float(tc[2] * 0.75 + tb[2] * 0.25), 4),
                            ]
                        )
                    else:
                        tint_params.append([round(float(tc[0]), 4), round(float(tc[1]), 4), round(float(tc[2]), 4)])

                pbr["roughnessFactor"] = 0.92
                pbr["metallicFactor"] = 0.02
                gmat["extras"] = {
                    "dotaMultiblend": {
                        "tex1": t_slots[1],
                        "tex2": t_slots[2],
                        "tex3": t_slots[3],
                        "uv": uv_params,
                        "tint": tint_params,
                        "twoLayer": bool(ip.get("F_TWO_LAYER_BLEND", 0)),
                    }
                }
                idx = len(writer.materials)
                writer.materials.append(gmat)
                mat_map[mat_i] = (idx, True)
                return idx, True

            if shader == "water_dota.vfx":
                pbr["baseColorFactor"] = [0.08, 0.24, 0.34, 0.74]
                pbr["roughnessFactor"] = 0.14
                pbr["metallicFactor"] = 0.26
                gmat["alphaMode"] = "BLEND"
                gmat["doubleSided"] = True
                if "normalTexture" in mt:
                    nti = mt["normalTexture"]["index"]
                    nim = read_glb_image(g, raw, bin_off, glb_dir, nti)
                    if nim is not None:
                        out_n = writer.add_image_texture(
                            ("n0_norm", nti, min(512, max_tex)),
                            nim,
                            need_alpha=False,
                            max_size=min(512, max_tex),
                            lossless=True,
                        )
                        gmat["normalTexture"] = {"index": out_n, "scale": 0.45}
                idx = len(writer.materials)
                writer.materials.append(gmat)
                mat_map[mat_i] = (idx, False)
                return idx, False

            alpha_mode = mt.get("alphaMode")
            is_additive = bool(ip.get("F_ADDITIVE_BLEND"))
            is_translucent = bool(ip.get("F_TRANSLUCENT")) and not is_additive
            is_blend = alpha_mode == "BLEND" or is_translucent or is_additive
            is_mask = (alpha_mode == "MASK" or bool(ip.get("F_ALPHA_TEST"))) and not is_additive
            need_a = is_blend or is_mask
            has_tint_mask = bool(ip.get("F_TINT_MASK"))

            if "baseColorTexture" in src_pbr:
                sti = src_pbr["baseColorTexture"]["index"]
                im = read_glb_image(g, raw, bin_off, glb_dir, sti)
                if im is not None:
                    out_t = writer.add_image_texture(
                        ("n0_tex", sti, need_a, max_tex),
                        im,
                        need_alpha=need_a,
                        max_size=max_tex,
                        jpeg_quality=85,
                    )
                    pbr["baseColorTexture"] = {"index": out_t}

            if "baseColorFactor" in src_pbr:
                bcf = [float(x) for x in src_pbr["baseColorFactor"]]
                if is_additive:
                    # Lift dark linear tint gently for self-lit additive water foam / sunbeams / glow
                    lifted = [min(1.0, max(0.0, x) ** 0.55) for x in bcf[:3]]
                    pbr["baseColorFactor"] = [round(lifted[0], 4), round(lifted[1], 4), round(lifted[2], 4), 1.0]
                else:
                    # Source2Viewer linearizes sRGB entity/material tint with pow(x, 2.2) across the full texture
                    # even when Valve's shader applies F_TINT_MASK selectively, crushing Dire cliffs/rocks to ~3%.
                    if max(bcf[:3]) < 0.45:
                        if has_tint_mask:
                            lifted = [min(1.0, 0.24 + 0.76 * (max(0.0, x) ** 0.5)) for x in bcf[:3]]
                        else:
                            lifted = [min(1.0, 0.14 + 0.86 * (max(0.0, x) ** 0.55)) for x in bcf[:3]]
                        bcf[0], bcf[1], bcf[2] = lifted[0], lifted[1], lifted[2]
                    if not is_blend and len(bcf) == 4:
                        bcf[3] = 1.0
                    pbr["baseColorFactor"] = [round(x, 4) for x in bcf]

            if "normalTexture" in mt and not is_blend:
                nti = mt["normalTexture"]["index"]
                nim = read_glb_image(g, raw, bin_off, glb_dir, nti)
                if nim is not None:
                    out_n = writer.add_image_texture(
                        ("n0_norm", nti, min(256, max_tex)),
                        nim,
                        need_alpha=False,
                        max_size=min(256, max_tex),
                        lossless=True,
                    )
                    gmat["normalTexture"] = {"index": out_n, "scale": 0.72}

            mlow = mname.lower()
            if is_additive:
                gmat["alphaMode"] = "BLEND"
                gmat["doubleSided"] = True
                # Calibrate additive opacity so river foam, sunbeams, and mist blend subtly like Dota 2
                if "lightrays" in mlow or "vapor" in mlow:
                    add_op = 0.28
                elif "glow" in mlow or "cracks_glow" in mlow:
                    add_op = 0.55
                elif "water_edges" in mlow or "riverflow" in mlow:
                    add_op = 0.62
                else:
                    add_op = 0.72
                gmat["extras"] = {"dotaAdditive": True, "dotaOpacity": add_op}
            elif is_blend:
                gmat["alphaMode"] = "BLEND"
                gmat["doubleSided"] = True
                gmat["extras"] = {"dotaDecal": True}
                if "water" in mlow or "river" in mlow:
                    pbr["roughnessFactor"] = 0.18
                    pbr["metallicFactor"] = 0.25
            elif is_mask:
                gmat["alphaMode"] = "MASK"
                gmat["alphaCutoff"] = float(mt.get("alphaCutoff", 0.35))
                gmat["doubleSided"] = True
            elif bool(ip.get("F_RENDER_BACKFACES")) or mt.get("doubleSided"):
                gmat["doubleSided"] = True

            idx = len(writer.materials)
            writer.materials.append(gmat)
            mat_map[mat_i] = (idx, False)
            return idx, False

        # 4. Build static batched Map_dota mesh (with per-primitive vertex compaction!)
        static_prims: list[dict[str, Any]] = []
        total_static_verts = 0
        total_static_tris = 0
        hm_size = 512
        hm_grid = np.full((hm_size, hm_size), -1e9, dtype=np.float32)

        for mat_i in sorted(static_buckets.keys()):
            items = static_buckets[mat_i]
            out_mat_idx, is_mb = get_out_material(mat_i)

            pos_parts: list[np.ndarray] = []
            norm_parts: list[np.ndarray] = []
            uv_parts: list[np.ndarray] = []
            col_parts: list[np.ndarray] = []
            blend_parts: list[np.ndarray] = []
            soft_parts: list[np.ndarray] = []
            idx_parts: list[np.ndarray] = []
            vert_base = 0

            for prim, full_m, det in items:
                attrs = prim.get("attributes", {})
                pos_full = read_accessor_np(g, raw, bin_off, attrs["POSITION"], acc_cache)
                if pos_full.shape[0] == 0:
                    continue

                # Compact vertex buffers to ONLY vertices referenced by this primitive's indices!
                if "indices" in prim:
                    inds_raw = read_accessor_np(g, raw, bin_off, prim["indices"], acc_cache).astype(np.uint32).ravel()
                    if inds_raw.size == 0:
                        continue
                    uniq_v, inds = np.unique(inds_raw, return_inverse=True)
                    inds = inds.astype(np.uint32)
                else:
                    uniq_v = np.arange(pos_full.shape[0], dtype=np.uint32)
                    inds = uniq_v

                n_verts = int(uniq_v.shape[0])
                if n_verts == 0:
                    continue

                pos = pos_full[uniq_v].astype(np.float64)
                lin = full_m[:3, :3]
                trans = full_m[:3, 3]
                t_pos = (pos @ lin.T + trans).astype(np.float32)
                pos_parts.append(t_pos)

                if is_mb:
                    u = ((t_pos[:, 0] + DOTA_WORLD_HALF) / (2.0 * DOTA_WORLD_HALF) * (hm_size - 1)).astype(np.int32)
                    v = ((t_pos[:, 2] + DOTA_WORLD_HALF) / (2.0 * DOTA_WORLD_HALF) * (hm_size - 1)).astype(np.int32)
                    ok = (u >= 0) & (u < hm_size) & (v >= 0) & (v < hm_size)
                    if np.any(ok):
                        np.maximum.at(hm_grid, (v[ok], u[ok]), t_pos[ok, 1])

                if "NORMAL" in attrs:
                    nrm = read_accessor_np(g, raw, bin_off, attrs["NORMAL"], acc_cache)[uniq_v].astype(np.float64)
                    try:
                        nmat = np.linalg.inv(lin).T
                    except np.linalg.LinAlgError:
                        nmat = lin
                    t_nrm = nrm @ nmat.T
                    lens = np.linalg.norm(t_nrm, axis=1, keepdims=True)
                    lens = np.where(lens > 1e-8, lens, 1.0)
                    t_nrm = (t_nrm / lens).astype(np.float32)
                else:
                    t_nrm = np.tile(np.array([[0.0, 1.0, 0.0]], dtype=np.float32), (n_verts, 1))
                norm_parts.append(t_nrm)

                if "TEXCOORD_0" in attrs:
                    uv0 = read_accessor_np(g, raw, bin_off, attrs["TEXCOORD_0"], acc_cache)[uniq_v].astype(np.float32)
                    uv0 = uv0[:, :2] if (uv0.ndim == 2 and uv0.shape[1] >= 2) else np.zeros((n_verts, 2), dtype=np.float32)
                else:
                    uv0 = np.zeros((n_verts, 2), dtype=np.float32)
                uv_parts.append(uv0)

                if is_mb:
                    if "_TEXCOORD_1" in attrs:
                        b = read_accessor_np(g, raw, bin_off, attrs["_TEXCOORD_1"], acc_cache)[uniq_v].astype(np.float32)
                        b_u8 = np.empty((n_verts, 4), dtype=np.uint8)
                        b_u8[:, :3] = np.clip(b[:, :3] * 255.0 + 0.5, 0, 255).astype(np.uint8)
                        b_u8[:, 3] = 255
                    else:
                        b_u8 = np.zeros((n_verts, 4), dtype=np.uint8)
                        b_u8[:, 3] = 255
                    blend_parts.append(b_u8)

                    if "_TEXCOORD_2" in attrs:
                        s = read_accessor_np(g, raw, bin_off, attrs["_TEXCOORD_2"], acc_cache)[uniq_v].astype(np.float32)
                        s_u8 = np.empty((n_verts, 4), dtype=np.uint8)
                        s_u8[:, :3] = np.clip(s[:, :3] * 0.5 * 255.0 + 0.5, 0, 255).astype(np.uint8)
                        s_u8[:, 3] = 255
                    else:
                        s_u8 = np.full((n_verts, 4), 64, dtype=np.uint8)
                        s_u8[:, 3] = 255
                    soft_parts.append(s_u8)

                    if "_TEXCOORD_3" in attrs:
                        c = read_accessor_np(g, raw, bin_off, attrs["_TEXCOORD_3"], acc_cache)[uniq_v].astype(np.float32)
                        c_u8 = np.empty((n_verts, 4), dtype=np.uint8)
                        c_u8[:, :3] = np.clip(c[:, :3] * 255.0 + 0.5, 0, 255).astype(np.uint8)
                        c_u8[:, 3] = 255
                    else:
                        c_u8 = np.full((n_verts, 4), 255, dtype=np.uint8)
                    col_parts.append(c_u8)

                if det < 0 and inds.size >= 3:
                    tris = inds[: (inds.size // 3) * 3].reshape(-1, 3).copy()
                    tris[:, [1, 2]] = tris[:, [2, 1]]
                    inds = tris.ravel()
                idx_parts.append(inds + np.uint32(vert_base))
                vert_base += n_verts

            if vert_base == 0 or not idx_parts:
                continue

            all_pos = np.ascontiguousarray(np.vstack(pos_parts), dtype=np.float32)
            all_nrm = np.ascontiguousarray(np.vstack(norm_parts), dtype=np.float32)
            all_uv = np.ascontiguousarray(np.vstack(uv_parts), dtype=np.float32)
            all_idx = np.ascontiguousarray(np.concatenate(idx_parts), dtype=np.uint32)

            total_static_verts += vert_base
            total_static_tris += len(all_idx) // 3

            pmin = all_pos.min(axis=0).tolist()
            pmax = all_pos.max(axis=0).tolist()
            p_attrs: dict[str, int] = {
                "POSITION": writer.add_accessor(all_pos.tobytes(), 5126, "VEC3", vert_base, 34962, pmin, pmax),
                "NORMAL": writer.add_accessor(all_nrm.tobytes(), 5126, "VEC3", vert_base, 34962),
                "TEXCOORD_0": writer.add_accessor(all_uv.tobytes(), 5126, "VEC2", vert_base, 34962),
            }
            if is_mb:
                all_col = np.ascontiguousarray(np.vstack(col_parts), dtype=np.uint8)
                all_blend = np.ascontiguousarray(np.vstack(blend_parts), dtype=np.uint8)
                all_soft = np.ascontiguousarray(np.vstack(soft_parts), dtype=np.uint8)
                p_attrs["COLOR_0"] = writer.add_accessor(all_col.tobytes(), 5121, "VEC4", vert_base, 34962, normalized=True)
                p_attrs["_DOTA_BLEND"] = writer.add_accessor(all_blend.tobytes(), 5121, "VEC4", vert_base, 34962, normalized=True)
                p_attrs["_DOTA_SOFT"] = writer.add_accessor(all_soft.tobytes(), 5121, "VEC4", vert_base, 34962, normalized=True)

            if vert_base <= 65535:
                idx_acc = writer.add_accessor(all_idx.astype(np.uint16).tobytes(), 5123, "SCALAR", len(all_idx), 34963)
            else:
                idx_acc = writer.add_accessor(all_idx.tobytes(), 5125, "SCALAR", len(all_idx), 34963)

            static_prims.append({"attributes": p_attrs, "indices": idx_acc, "material": out_mat_idx})

        root_children: list[int] = []
        writer.meshes.append({"name": "Map_dota_static", "primitives": static_prims})
        static_node_idx = len(writer.nodes)
        writer.nodes.append({"name": "Map_dota_static", "mesh": 0})
        root_children.append(static_node_idx)

        # 5. Build GPU-instanced prop prototypes (stored ONCE + binary MAT4 instance accessor)
        total_proto_verts = 0
        total_proto_tris = 0
        for p_idx, (sig, grp) in enumerate(instanced_groups):
            prim0, _, _, sample_name = grp[0]
            mat_i = sig[6]
            out_mat_idx, _ = get_out_material(mat_i)
            attrs = prim0["attributes"]

            inds_raw = read_accessor_np(g, raw, bin_off, prim0["indices"], acc_cache).astype(np.uint32).ravel()
            uniq_v, inds = np.unique(inds_raw, return_inverse=True)
            inds = inds.astype(np.uint32)
            n_verts = int(uniq_v.shape[0])
            if n_verts == 0:
                continue

            # Store prototype geometry in Hammer units (scaled by METERS_TO_HAMMER)
            pos_local = (read_accessor_np(g, raw, bin_off, attrs["POSITION"], acc_cache)[uniq_v] * METERS_TO_HAMMER).astype(np.float32)
            if "NORMAL" in attrs:
                nrm_local = read_accessor_np(g, raw, bin_off, attrs["NORMAL"], acc_cache)[uniq_v].astype(np.float32)
            else:
                nrm_local = np.tile(np.array([[0.0, 1.0, 0.0]], dtype=np.float32), (n_verts, 1))
            if "TEXCOORD_0" in attrs:
                uv_local = read_accessor_np(g, raw, bin_off, attrs["TEXCOORD_0"], acc_cache)[uniq_v].astype(np.float32)
                uv_local = uv_local[:, :2] if (uv_local.ndim == 2 and uv_local.shape[1] >= 2) else np.zeros((n_verts, 2), dtype=np.float32)
            else:
                uv_local = np.zeros((n_verts, 2), dtype=np.float32)

            total_proto_verts += n_verts
            total_proto_tris += len(inds) // 3

            pmin = pos_local.min(axis=0).tolist()
            pmax = pos_local.max(axis=0).tolist()
            p_attrs = {
                "POSITION": writer.add_accessor(np.ascontiguousarray(pos_local).tobytes(), 5126, "VEC3", n_verts, 34962, pmin, pmax),
                "NORMAL": writer.add_accessor(np.ascontiguousarray(nrm_local).tobytes(), 5126, "VEC3", n_verts, 34962),
                "TEXCOORD_0": writer.add_accessor(np.ascontiguousarray(uv_local).tobytes(), 5126, "VEC2", n_verts, 34962),
            }
            if n_verts <= 65535:
                idx_acc = writer.add_accessor(inds.astype(np.uint16).tobytes(), 5123, "SCALAR", len(inds), 34963)
            else:
                idx_acc = writer.add_accessor(inds.tobytes(), 5125, "SCALAR", len(inds), 34963)

            # Build N x 16 column-major float32 instance matrices in Map_dota Hammer space:
            # I_k = R_S2V_TO_MAP @ W_k_hammer  (where translation is scaled by METERS_TO_HAMMER)
            mats_colmajor = np.empty((len(grp), 16), dtype=np.float32)
            for k, (_, wm, _, _) in enumerate(grp):
                w_h = wm.copy()
                w_h[:3, 3] *= METERS_TO_HAMMER
                inst_m = R_S2V_TO_MAP @ w_h
                mats_colmajor[k] = inst_m.T.ravel().astype(np.float32)

            inst_acc = writer.add_accessor(mats_colmajor.tobytes(), 5126, "MAT4", len(grp))
            mesh_idx = len(writer.meshes)
            proto_name = f"inst_{p_idx}_{sample_name[:36]}"
            writer.meshes.append(
                {
                    "name": proto_name,
                    "primitives": [{"attributes": p_attrs, "indices": idx_acc, "material": out_mat_idx}],
                }
            )
            node_idx = len(writer.nodes)
            writer.nodes.append(
                {
                    "name": proto_name,
                    "mesh": mesh_idx,
                    "extras": {"dotaInstanceAccessor": inst_acc},
                }
            )
            root_children.append(node_idx)

        root_idx = len(writer.nodes)
        writer.nodes.append({"name": "Map_dota", "children": root_children})
        writer.scene_nodes.append(root_idx)

        out_map_glb.parent.mkdir(parents=True, exist_ok=True)
        glb_bytes = writer.to_glb_bytes()
        out_map_glb.write_bytes(glb_bytes)
        print(
            f"  [map.glb] -> {out_map_glb} ({len(glb_bytes) / 1048576:.2f} MB, "
            f"{len(writer.materials)} mats ({mb_mat_count} multiblend), {len(writer.images)} imgs, "
            f"static={total_static_verts:,}v/{total_static_tris:,}t, "
            f"inst_protos={len(instanced_groups)} ({total_proto_verts:,}v/{total_proto_tris:,}t x {instanced_total_nodes} insts), "
            f"{time.time() - t0:.1f}s)"
        )

        # 6. Save rasterized heightmap.png from latest terrain vertices
        valid = hm_grid > -1e8
        if np.any(valid):
            filled = hm_grid.copy()
            filled[~valid] = 128.0
            norm_h = np.clip((filled + 64.0) / 768.0 * 255.0, 0, 255).astype(np.uint8)
            Image.fromarray(norm_h, mode="L").save(out_heightmap_png, format="PNG", optimize=True)
            print(f"  [heightmap.png] -> {out_heightmap_png} ({hm_size}x{hm_size})")


def extract_trees_json(
    cli: Path, map_vpk: Path, map_name: str, out_trees_json: Path
) -> None:
    """Extract all ent_dota_tree instances from latest default_ents.vents_c into trees.json."""
    with tempfile.TemporaryDirectory(prefix="dota3d_ents_") as td:
        ents_txt = Path(td) / "default_ents.txt"
        subprocess.run(
            [
                str(cli),
                "-i",
                str(map_vpk),
                "--vpk_filepath",
                f"maps/{map_name}/entities/default_ents.vents_c",
                "-d",
                "-o",
                str(ents_txt),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
        txt = ents_txt.read_text(encoding="utf-8", errors="replace")

    blocks = [b.strip() for b in re.split(r"(?m)^====\d+====\s*$", txt) if b.strip()]
    types: list[str] = []
    type_to_idx: dict[str, int] = {}
    instances: list[list[float | int]] = []

    def parse_vec3(raw_val: str) -> tuple[float, float, float] | None:
        nums = re.findall(r"[-+]?\d+(?:\.\d+)?", raw_val)
        return (float(nums[0]), float(nums[1]), float(nums[2])) if len(nums) >= 3 else None

    for b in blocks:
        if '"ent_dota_tree"' not in b:
            continue
        kv: dict[str, str] = {}
        for line in b.splitlines():
            m = re.match(r'^(\S+)\s+"([^"]*)"', line.strip())
            if m:
                kv[m.group(1)] = m.group(2)
            else:
                m2 = re.match(r"^(\S+)\s+(.+)$", line.strip())
                if m2:
                    kv[m2.group(1)] = m2.group(2).strip()
        if kv.get("classname") != "ent_dota_tree":
            continue

        orig = parse_vec3(kv.get("origin", ""))
        if not orig:
            continue
        ang = parse_vec3(kv.get("angles", "")) or (0.0, 0.0, 0.0)
        scl = parse_vec3(kv.get("scales", "")) or (1.0, 1.0, 1.0)

        m_mod = re.search(r'"([^"]+)"', kv.get("model", ""))
        model_path = m_mod.group(1) if m_mod else "models/props_tree/tree_pine_01.vmdl"
        species = Path(model_path).stem
        if species not in type_to_idx:
            type_to_idx[species] = len(types)
            types.append(species)

        instances.append(
            [
                round(orig[0], 1),
                round(orig[1], 1),
                round(orig[2], 1),
                round(ang[1], 1),
                round(scl[0], 2),
                type_to_idx[species],
            ]
        )

    out_trees_json.parent.mkdir(parents=True, exist_ok=True)
    out_trees_json.write_text(
        json.dumps({"types": types, "instances": instances}, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"  [trees.json] -> {out_trees_json} ({len(instances)} trees, {len(types)} species)")


def extract_minimap_png(cli: Path, dota_vpk: Path, out_minimap: Path) -> None:
    """Extract official latest Dota 2 1024x1024 minimap cropped accurately to [-8200, +8200]."""
    vpk = VpkIndex(dota_vpk)
    overview_txt = (vpk.read("resource/overviews/dota.txt") or b"").decode("utf-8", errors="replace")
    m_x = re.search(r"pos_x\s+([-\d.]+)", overview_txt)
    m_sc = re.search(r"scale\s+([-\d.]+)", overview_txt)
    half_vpk = abs(float(m_x.group(1))) if m_x else 9472.0
    if m_sc:
        half_vpk = max(half_vpk, float(m_sc.group(1)) * 512.0)

    psd_cands = sorted(
        k for k in vpk.entries if k.startswith("materials/overviews/dota_psd_") and k.endswith(".vtex_c")
    )
    tga_cands = sorted(
        k for k in vpk.entries if k.startswith("materials/overviews/dota_tga_") and k.endswith(".vtex_c")
    )
    target_vtex = (psd_cands or tga_cands or ["materials/overviews/dota_psd.vtex_c"])[0]

    with tempfile.TemporaryDirectory(prefix="dota3d_minimap_") as td:
        raw_png = Path(td) / "minimap_raw.png"
        subprocess.run(
            [
                str(cli),
                "-i",
                str(dota_vpk),
                "--vpk_filepath",
                target_vtex,
                "-d",
                "-o",
                str(raw_png),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
        im = Image.open(raw_png).convert("RGBA")

    w, h = im.size
    bg = Image.new("RGBA", (w, h), (10, 15, 22, 255))
    bg.alpha_composite(im)
    rgb = bg.convert("RGB")

    margin_frac = max(0.0, (half_vpk - DOTA_WORLD_HALF) / (2.0 * half_vpk))
    mx = int(round(margin_frac * w))
    my = int(round(margin_frac * h))
    cropped = rgb.crop((mx, my, w - mx, h - my)).resize((1024, 1024), Image.Resampling.LANCZOS)

    out_minimap.parent.mkdir(parents=True, exist_ok=True)
    cropped.save(out_minimap, format="PNG", optimize=True)
    print(
        f"  [minimap.png] -> {out_minimap} (source={target_vtex}, half_vpk={half_vpk:.0f}, "
        f"crop={mx}px, {out_minimap.stat().st_size // 1024} KB)"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract latest PC Dota 2 VPK map, trees, and minimap")
    parser.add_argument("--map-vpk", type=Path, default=DEFAULT_MAP_VPK, help="Path to dota.vpk (or seasonal map vpk)")
    parser.add_argument("--dota-vpk", type=Path, default=DEFAULT_DOTA_VPK, help="Path to game/dota/pak01_dir.vpk")
    parser.add_argument("--cli", type=Path, default=DEFAULT_S2V_CLI, help="Path to Source2Viewer-CLI.exe")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR, help="Output assets/map directory")
    parser.add_argument("--reuse-n0", type=Path, default=None, help="Optional pre-exported n0.glb path")
    parser.add_argument("--max-tex", type=int, default=512, help="Max texture dimension in map.glb (default 512)")
    args = parser.parse_args()

    map_name = args.map_vpk.stem
    print(f"Extracting latest Dota 2 map '{map_name}' from {args.map_vpk} -> {args.out}")
    args.out.mkdir(parents=True, exist_ok=True)

    extract_minimap_png(args.cli, args.dota_vpk, args.out / "minimap.png")
    extract_trees_json(args.cli, args.map_vpk, map_name, args.out / "trees.json")

    if args.reuse_n0 and args.reuse_n0.exists():
        print(f"  [n0.glb] reusing {args.reuse_n0}")
        build_map_glb(
            args.reuse_n0,
            args.cli,
            args.dota_vpk,
            args.out / "map.glb",
            args.out / "heightmap.png",
            max_tex=args.max_tex,
        )
    else:
        with tempfile.TemporaryDirectory(prefix="dota3d_world_") as td:
            n0_glb = Path(td) / "n0.glb"
            print(f"  [n0.glb] exporting maps/{map_name}/worldnodes/n0.vwnod_c via Source2Viewer-CLI...")
            subprocess.run(
                [
                    str(args.cli),
                    "-i",
                    str(args.map_vpk),
                    "--vpk_filepath",
                    f"maps/{map_name}/worldnodes/n0.vwnod_c",
                    "--gltf_export_format",
                    "glb",
                    "--gltf_export_materials",
                    "--gltf_textures_adapt",
                    "-o",
                    str(n0_glb),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            build_map_glb(
                n0_glb,
                args.cli,
                args.dota_vpk,
                args.out / "map.glb",
                args.out / "heightmap.png",
                max_tex=args.max_tex,
            )

    print("Done! Latest Dota 2 3D map, trees, and minimap extracted cleanly.")


if __name__ == "__main__":
    main()

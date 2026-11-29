#!/usr/bin/env python3
"""
Extracts official Dota 2 Simplified Chinese & English localization, hero/ability/item
metadata (primary attribute, max level, mana cost, cooldown, innate/ultimate/shard flags,
icon mapping), and high-resolution Panorama PNG icons (heroes, spells, items, attributes)
directly from local PC Dota 2 VPK archives into assets/ui/.

Produces:
  assets/ui/i18n.json
  assets/ui/icons/heroes/<slug>.png
  assets/ui/icons/spells/<slug>.png
  assets/ui/icons/items/<slug>.png
  assets/ui/icons/misc/{str,agi,int,all,innate}.png

Usage:
  python scripts/extract_vpk_ui.py
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from extract_vpk_particles import (  # noqa: E402
    DEFAULT_DOTA_VPK,
    DEFAULT_S2V_CLI,
    REPO_ROOT,
    VpkIndex,
)

DEFAULT_UI_OUT = REPO_ROOT / "assets" / "ui"

# Regex for Valve KV1 localization lines: "token" "value"
TOKEN_RE = re.compile(r'^\s*"([^"]+)"\s+"((?:\\.|[^"\\])*)"', re.MULTILINE)


def parse_localization_tokens(text: str) -> dict[str, str]:
    """Parse Valve localization .txt into lowercase-key -> value dict."""
    if text.startswith("\ufeff"):
        text = text[1:]
    out: dict[str, str] = {}
    for m in TOKEN_RE.finditer(text):
        k = m.group(1).strip().lower()
        v = (
            m.group(2)
            .replace('\\"', '"')
            .replace("\\n", " ")
            .replace("\\t", " ")
            .replace("\\\\", "\\")
            .strip()
        )
        if k not in out:
            out[k] = v
        # Valve 7.38+ localization uses ":n" suffix for noun/display names
        if k.endswith(":n") and not k.endswith("__en:n"):
            base_k = k[:-2]
            if base_k not in out:
                out[base_k] = v
    return out


class KV1Parser:
    """Minimal recursive-descent Valve KeyValues v1 parser for npc_heroes / npc_abilities / items."""

    def __init__(self, text: str):
        if text.startswith("\ufeff"):
            text = text[1:]
        self.text = text
        self.n = len(text)
        self.pos = 0

    def skip_ws(self) -> None:
        while self.pos < self.n:
            ch = self.text[self.pos]
            if ch in " \t\r\n":
                self.pos += 1
            elif ch == "/" and self.pos + 1 < self.n and self.text[self.pos + 1] == "/":
                end = self.text.find("\n", self.pos + 2)
                self.pos = self.n if end == -1 else end + 1
            elif ch == "#":
                # Skip preprocessor directives like #base
                end = self.text.find("\n", self.pos + 1)
                self.pos = self.n if end == -1 else end + 1
            else:
                break

    def read_token(self) -> str | None:
        self.skip_ws()
        if self.pos >= self.n:
            return None
        ch = self.text[self.pos]
        if ch in "{}":
            self.pos += 1
            return ch
        if ch == '"':
            self.pos += 1
            buf: list[str] = []
            while self.pos < self.n:
                c = self.text[self.pos]
                if c == "\\" and self.pos + 1 < self.n:
                    nxt = self.text[self.pos + 1]
                    buf.append({"n": "\n", "t": "\t", '"': '"', "\\": "\\"}.get(nxt, nxt))
                    self.pos += 2
                elif c == '"':
                    self.pos += 1
                    break
                else:
                    buf.append(c)
                    self.pos += 1
            return "".join(buf)
        start = self.pos
        while self.pos < self.n and self.text[self.pos] not in ' \t\r\n{}"':
            self.pos += 1
        return self.text[start : self.pos]

    def parse_block(self) -> dict[str, Any]:
        obj: dict[str, Any] = {}
        while True:
            key = self.read_token()
            if key is None or key == "}":
                break
            val = self.read_token()
            if val is None or val == "}":
                break
            if val == "{":
                child = self.parse_block()
                if key in obj and isinstance(obj[key], dict):
                    obj[key].update(child)
                else:
                    obj[key] = child
            else:
                # Skip optional platform condition tokens like [$WIN32]
                self.skip_ws()
                if self.pos < self.n and self.text[self.pos] == "[":
                    end_b = self.text.find("]", self.pos)
                    if end_b != -1:
                        self.pos = end_b + 1
                obj[key] = val
        return obj


def parse_kv1(text: str) -> dict[str, Any]:
    return KV1Parser(text).parse_block()


def parse_num_list(raw: Any, as_int: bool = False) -> list[int | float] | None:
    if not isinstance(raw, str):
        return None
    parts = [p for p in re.split(r"[\s,]+", raw.strip()) if p]
    vals: list[int | float] = []
    for p in parts:
        try:
            f = float(p)
            vals.append(int(round(f)) if as_int else round(f, 1))
        except ValueError:
            pass
    if not vals or all(v == 0 for v in vals):
        return None
    # Collapse constant arrays [100, 100, 100, 100] -> [100]
    if len(set(vals)) == 1:
        return [vals[0]]
    return vals


def extract_ability_values(kv: dict[str, Any]) -> dict[str, str]:
    """Flatten Valve KV1 AbilityValues / AbilitySpecial into lowercase-key -> display string."""
    out: dict[str, str] = {}
    av = kv.get("AbilityValues")
    if isinstance(av, dict):
        for k, v in av.items():
            raw_val: str | None = None
            if isinstance(v, str):
                raw_val = v.strip()
            elif isinstance(v, dict) and isinstance(v.get("value"), str):
                raw_val = v["value"].strip()
            if raw_val is not None:
                out[k.lower()] = raw_val
    aspec = kv.get("AbilitySpecial")
    if isinstance(aspec, dict):
        for _, block in aspec.items():
            if isinstance(block, dict):
                for k, v in block.items():
                    if k.lower() != "var_type" and isinstance(v, str):
                        out.setdefault(k.lower(), v.strip())
    return out


def format_kv_val(raw: str) -> str:
    parts = [p for p in re.split(r"\s+", raw.strip()) if p]
    if not parts:
        return ""
    if len(set(parts)) == 1:
        return parts[0]
    return "/".join(parts)


def clean_desc(raw: str | None, ab_vals: dict[str, str] | None = None) -> str | None:
    if not raw:
        return None
    s = re.sub(r"</h[1-6]>", " ", raw, flags=re.IGNORECASE)
    s = re.sub(r"<br\s*/?>", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"<[^>]+>", "", s)

    def _sub(m: re.Match[str]) -> str:
        name = m.group(1).lower()
        is_pct = m.group(2) == "%%"
        if ab_vals and name in ab_vals:
            val = format_kv_val(ab_vals[name])
            if val:
                return f"{val}%" if is_pct else val
        return "%" if is_pct else ""

    s = re.sub(r"%([a-zA-Z0-9_]+)(%%|%)", _sub, s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > 180:
        s = s[:177].rstrip() + "…"
    return s or None


def map_primary_attr(raw: str | None) -> str:
    if not raw:
        return "all"
    u = raw.upper()
    if "STRENGTH" in u:
        return "str"
    if "AGILITY" in u:
        return "agi"
    if "INTELLECT" in u or "INTELLIGENCE" in u:
        return "int"
    return "all"


def build_ability_entry(
    key: str,
    kv: dict[str, Any],
    zh_tokens: dict[str, str],
    en_tokens: dict[str, str],
    spell_vtex_set: set[str],
) -> dict[str, Any]:
    low = key.lower()
    tok = f"dota_tooltip_ability_{low}"
    zh = zh_tokens.get(tok)
    en = en_tokens.get(tok)

    behavior = str(kv.get("AbilityBehavior", "")).upper()
    ab_type_raw = str(kv.get("AbilityType", "")).upper()
    is_innate = str(kv.get("Innate", "")) == "1" or "DOTA_ABILITY_BEHAVIOR_INNATE_UI" in behavior
    is_ult = "ULTIMATE" in ab_type_raw
    is_shard = str(kv.get("IsGrantedByShard", "")) == "1"
    is_scepter = str(kv.get("IsGrantedByScepter", "")) == "1"
    is_passive = "DOTA_ABILITY_BEHAVIOR_PASSIVE" in behavior
    is_hidden = "DOTA_ABILITY_BEHAVIOR_HIDDEN" in behavior
    is_not_learnable = "DOTA_ABILITY_BEHAVIOR_NOT_LEARNABLE" in behavior

    # Determine type tag
    if is_innate:
        ab_type = "innate"
    elif is_ult:
        ab_type = "ult"
    elif is_shard:
        ab_type = "shard"
    elif is_scepter:
        ab_type = "scepter"
    elif is_hidden or is_not_learnable:
        ab_type = "sub"
    else:
        ab_type = "basic"

    # Determine MaxLevel
    max_lv: int | None = None
    if kv.get("MaxLevel") is not None:
        try:
            max_lv = int(float(str(kv["MaxLevel"])))
        except ValueError:
            max_lv = None
    if max_lv is None:
        if is_innate or is_shard or is_scepter:
            max_lv = 1
        elif is_ult:
            max_lv = 3
        else:
            max_lv = 4

    ab_vals = extract_ability_values(kv)
    mana = parse_num_list(kv.get("AbilityManaCost") or ab_vals.get("abilitymanacost"), as_int=True)
    cd = parse_num_list(kv.get("AbilityCooldown") or ab_vals.get("abilitycooldown"), as_int=False)

    # Resolve icon slug against actual VPK spellicons
    tex_name = str(kv.get("AbilityTextureName", "")).strip().lower()
    icon: str | None = None
    for cand in [tex_name, low]:
        if cand and cand in spell_vtex_set:
            icon = cand
            break
    if icon is None and is_innate:
        icon = "__innate__"

    entry: dict[str, Any] = {
        "maxLv": max_lv,
        "type": ab_type,
    }
    if zh:
        entry["zh"] = zh
    if en:
        entry["en"] = en
    if icon:
        entry["icon"] = icon
    if mana:
        entry["mana"] = mana
    if cd:
        entry["cd"] = cd
    if is_passive:
        entry["passive"] = True
    if is_hidden:
        entry["hidden"] = True

    d_zh = clean_desc(zh_tokens.get(f"{tok}_description"), ab_vals)
    d_en = clean_desc(en_tokens.get(f"{tok}_description"), ab_vals)
    if d_zh:
        entry["descZh"] = d_zh
    if d_en:
        entry["descEn"] = d_en
    return entry


def build_unit_dictionary() -> dict[str, dict[str, str]]:
    """Standard non-hero unit & building localization dictionary."""
    return {
        "dota_goodguys_tower1_top": {"zh": "天辉上路一塔", "en": "Radiant Top T1 Tower"},
        "dota_goodguys_tower2_top": {"zh": "天辉上路二塔", "en": "Radiant Top T2 Tower"},
        "dota_goodguys_tower3_top": {"zh": "天辉上路高地塔", "en": "Radiant Top T3 Tower"},
        "dota_goodguys_tower1_mid": {"zh": "天辉中路一塔", "en": "Radiant Mid T1 Tower"},
        "dota_goodguys_tower2_mid": {"zh": "天辉中路二塔", "en": "Radiant Mid T2 Tower"},
        "dota_goodguys_tower3_mid": {"zh": "天辉中路高地塔", "en": "Radiant Mid T3 Tower"},
        "dota_goodguys_tower1_bot": {"zh": "天辉下路一塔", "en": "Radiant Bot T1 Tower"},
        "dota_goodguys_tower2_bot": {"zh": "天辉下路二塔", "en": "Radiant Bot T2 Tower"},
        "dota_goodguys_tower3_bot": {"zh": "天辉下路高地塔", "en": "Radiant Bot T3 Tower"},
        "dota_goodguys_tower4": {"zh": "天辉门牙塔", "en": "Radiant T4 Tower"},
        "dota_badguys_tower1_top": {"zh": "夜魇上路一塔", "en": "Dire Top T1 Tower"},
        "dota_badguys_tower2_top": {"zh": "夜魇上路二塔", "en": "Dire Top T2 Tower"},
        "dota_badguys_tower3_top": {"zh": "夜魇上路高地塔", "en": "Dire Top T3 Tower"},
        "dota_badguys_tower1_mid": {"zh": "夜魇中路一塔", "en": "Dire Mid T1 Tower"},
        "dota_badguys_tower2_mid": {"zh": "夜魇中路二塔", "en": "Dire Mid T2 Tower"},
        "dota_badguys_tower3_mid": {"zh": "夜魇中路高地塔", "en": "Dire Mid T3 Tower"},
        "dota_badguys_tower1_bot": {"zh": "夜魇下路一塔", "en": "Dire Bot T1 Tower"},
        "dota_badguys_tower2_bot": {"zh": "夜魇下路二塔", "en": "Dire Bot T2 Tower"},
        "dota_badguys_tower3_bot": {"zh": "夜魇下路高地塔", "en": "Dire Bot T3 Tower"},
        "dota_badguys_tower4": {"zh": "夜魇门牙塔", "en": "Dire T4 Tower"},
        "dota_goodguys_fort": {"zh": "天辉遗迹", "en": "Radiant Ancient"},
        "dota_badguys_fort": {"zh": "夜魇遗迹", "en": "Dire Ancient"},
        "dota_fountain": {"zh": "泉水", "en": "Fountain"},
        "good_rax_melee_top": {"zh": "天辉上路近战兵营", "en": "Radiant Top Melee Rax"},
        "good_rax_range_top": {"zh": "天辉上路远程兵营", "en": "Radiant Top Ranged Rax"},
        "good_rax_melee_mid": {"zh": "天辉中路近战兵营", "en": "Radiant Mid Melee Rax"},
        "good_rax_range_mid": {"zh": "天辉中路远程兵营", "en": "Radiant Mid Ranged Rax"},
        "good_rax_melee_bot": {"zh": "天辉下路近战兵营", "en": "Radiant Bot Melee Rax"},
        "good_rax_range_bot": {"zh": "天辉下路远程兵营", "en": "Radiant Bot Ranged Rax"},
        "bad_rax_melee_top": {"zh": "夜魇上路近战兵营", "en": "Dire Top Melee Rax"},
        "bad_rax_range_top": {"zh": "夜魇上路远程兵营", "en": "Dire Top Ranged Rax"},
        "bad_rax_melee_mid": {"zh": "夜魇中路近战兵营", "en": "Dire Mid Melee Rax"},
        "bad_rax_range_mid": {"zh": "夜魇中路远程兵营", "en": "Dire Mid Ranged Rax"},
        "bad_rax_melee_bot": {"zh": "夜魇下路近战兵营", "en": "Dire Bot Melee Rax"},
        "bad_rax_range_bot": {"zh": "夜魇下路远程兵营", "en": "Dire Bot Ranged Rax"},
        "npc_dota_roshan": {"zh": "肉山", "en": "Roshan"},
        "npc_dota_miniboss": {"zh": "痛苦魔方", "en": "Tormentor"},
        "npc_dota_observer_wards": {"zh": "侦查守卫", "en": "Observer Ward"},
        "npc_dota_sentry_wards": {"zh": "岗哨守卫", "en": "Sentry Ward"},
        "npc_dota_courier": {"zh": "信使", "en": "Courier"},
        "npc_dota_creep_goodguys_melee": {"zh": "天辉近战小兵", "en": "Radiant Melee Creep"},
        "npc_dota_creep_goodguys_ranged": {"zh": "天辉远程小兵", "en": "Radiant Ranged Creep"},
        "npc_dota_goodguys_siege": {"zh": "天辉攻城车", "en": "Radiant Siege Creep"},
        "npc_dota_creep_badguys_melee": {"zh": "夜魇近战小兵", "en": "Dire Melee Creep"},
        "npc_dota_creep_badguys_ranged": {"zh": "夜魇远程小兵", "en": "Dire Ranged Creep"},
        "npc_dota_badguys_siege": {"zh": "夜魇攻城车", "en": "Dire Siege Creep"},
        "npc_dota_creep_goodguys_flagbearer": {"zh": "天辉旗手小兵", "en": "Radiant Flagbearer"},
        "npc_dota_creep_badguys_flagbearer": {"zh": "夜魇旗手小兵", "en": "Dire Flagbearer"},
        "npc_dota_venomancer_plague_ward_1": {"zh": "瘟疫守卫", "en": "Plague Ward"},
        "npc_dota_venomancer_plague_ward_2": {"zh": "瘟疫守卫", "en": "Plague Ward"},
        "npc_dota_venomancer_plague_ward_3": {"zh": "瘟疫守卫", "en": "Plague Ward"},
        "npc_dota_venomancer_plague_ward_4": {"zh": "瘟疫守卫", "en": "Plague Ward"},
        "npc_dota_watch_tower": {"zh": "前哨", "en": "Outpost"},
        "npc_dota_lantern": {"zh": "观察者", "en": "Watcher"},
    }


def export_icons(vpk_path: Path, cli: Path, out_dir: Path, force: bool) -> dict[str, int]:
    """Batch-decompile Panorama hero, spell, item, and attribute icons into clean PNGs."""
    icons_dir = out_dir / "icons"
    heroes_dir = icons_dir / "heroes"
    spells_dir = icons_dir / "spells"
    items_dir = icons_dir / "items"
    misc_dir = icons_dir / "misc"
    for d in (heroes_dir, spells_dir, items_dir, misc_dir):
        d.mkdir(parents=True, exist_ok=True)

    counts = {"heroes": 0, "spells": 0, "items": 0, "misc": 0}
    with tempfile.TemporaryDirectory(prefix="dota3d_ui_icons_") as tmp:
        stage = Path(tmp)

        def run_dir(vpk_prefix: str) -> None:
            subprocess.run(
                [
                    str(cli),
                    "-i",
                    str(vpk_path),
                    "--vpk_filepath",
                    vpk_prefix,
                    "-e",
                    "vtex_c",
                    "-d",
                    "-o",
                    str(stage),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

        # 1. Heroes
        if force or len(list(heroes_dir.glob("*.png"))) < 100:
            run_dir("panorama/images/heroes/")
            h_src = stage / "panorama" / "images" / "heroes"
            if h_src.exists():
                for p in h_src.glob("npc_dota_hero_*.png"):
                    stem = p.stem
                    if "_alt" in stem or "_persona" in stem:
                        continue
                    slug = stem.removeprefix("npc_dota_hero_").removesuffix("_png")
                    dst = heroes_dir / f"{slug}.png"
                    shutil.copy2(p, dst)
        counts["heroes"] = len(list(heroes_dir.glob("*.png")))

        # 2. Items
        if force or len(list(items_dir.glob("*.png"))) < 400 or not (items_dir / "mask_of_madness.png").exists():
            run_dir("panorama/images/items/")
            i_src = stage / "panorama" / "images" / "items"
            if i_src.exists():
                for p in i_src.glob("*.png"):
                    stem = p.stem
                    if stem.endswith("_psd"):
                        continue
                    slug = stem.removesuffix("_png")
                    dst = items_dir / f"{slug}.png"
                    shutil.copy2(p, dst)
        counts["items"] = len(list(items_dir.glob("*.png")))

        # 3. Base Spell Icons (top-level only; skip cosmetic arcana/immortal subfolders)
        if force or len(list(spells_dir.glob("*.png"))) < 800:
            run_dir("panorama/images/spellicons/")
            s_src = stage / "panorama" / "images" / "spellicons"
            if s_src.exists():
                for p in s_src.glob("*.png"):
                    stem = p.stem
                    if stem.endswith("_psd"):
                        continue
                    slug = stem.removesuffix("_png")
                    dst = spells_dir / f"{slug}.png"
                    shutil.copy2(p, dst)
        counts["spells"] = len(list(spells_dir.glob("*.png")))

        # 4. Attribute + Innate Misc Icons
        misc_targets = {
            "str": "panorama/images/primary_attribute_icons/primary_attribute_icon_strength_psd.vtex_c",
            "agi": "panorama/images/primary_attribute_icons/primary_attribute_icon_agility_psd.vtex_c",
            "int": "panorama/images/primary_attribute_icons/primary_attribute_icon_intelligence_psd.vtex_c",
            "all": "panorama/images/primary_attribute_icons/primary_attribute_icon_all_psd.vtex_c",
            "innate": "panorama/images/hud/facets/innate_icon_large_png.vtex_c",
        }
        for name, vpk_key in misc_targets.items():
            dst = misc_dir / f"{name}.png"
            if force or not dst.exists():
                subprocess.run(
                    [str(cli), "-i", str(vpk_path), "--vpk_filepath", vpk_key, "-d", "-o", str(stage)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
                rel_png = vpk_key[:-7] + ".png"
                src_p = stage / rel_png
                if src_p.exists():
                    shutil.copy2(src_p, dst)
        counts["misc"] = len(list(misc_dir.glob("*.png")))

    return counts


def extract_ui(vpk_path: Path, cli: Path, out_dir: Path, force_icons: bool, skip_icons: bool) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    vpk = VpkIndex(vpk_path)

    # 1. Load official Chinese + English localization tokens
    ab_zh = parse_localization_tokens(
        (vpk.read("resource/localization/abilities_schinese.txt") or b"").decode("utf-8", errors="replace")
    )
    ab_en = parse_localization_tokens(
        (vpk.read("resource/localization/abilities_english.txt") or b"").decode("utf-8", errors="replace")
    )
    rp_zh = parse_localization_tokens(
        (vpk.read("resource/localization/richpresence_schinese.txt") or b"").decode("utf-8", errors="replace")
    )
    dota_zh = parse_localization_tokens(
        (vpk.read("resource/localization/dota_schinese.txt") or b"").decode("utf-8", errors="replace")
    )
    dota_en = parse_localization_tokens(
        (vpk.read("resource/localization/dota_english.txt") or b"").decode("utf-8", errors="replace")
    )

    # Index available icon slugs in VPK
    spell_vtex_set = {
        k[len("panorama/images/spellicons/") : -len("_png.vtex_c")]
        for k in vpk.entries
        if k.startswith("panorama/images/spellicons/") and k.count("/") == 3 and k.endswith("_png.vtex_c")
    }
    item_vtex_set = {
        k[len("panorama/images/items/") : -len("_png.vtex_c")]
        for k in vpk.entries
        if k.startswith("panorama/images/items/") and k.count("/") == 3 and k.endswith("_png.vtex_c")
    }

    # 2. Parse all hero definitions & embedded AbilityDefinitions
    heroes: dict[str, dict[str, Any]] = {}
    abilities: dict[str, dict[str, Any]] = {}

    hero_files = sorted(
        k for k in vpk.entries if k.startswith("scripts/npc/heroes/npc_dota_hero_") and k.endswith(".txt")
    )
    for hf in hero_files:
        if hf.endswith("npc_dota_hero_base.txt"):
            continue
        raw = vpk.read(hf)
        if not raw:
            continue
        parsed = parse_kv1(raw.decode("utf-8", errors="replace"))
        root = parsed.get("DOTAHeroes") if isinstance(parsed.get("DOTAHeroes"), dict) else parsed
        for npc_name, hkv in root.items():
            if not isinstance(hkv, dict) or not npc_name.startswith("npc_dota_hero_"):
                continue
            slug = npc_name[len("npc_dota_hero_") :].lower()
            zh_name = (
                ab_zh.get(f"{npc_name.lower()}:n")
                or rp_zh.get(f"#{npc_name.lower()}")
                or dota_zh.get(npc_name.lower())
                or slug
            )
            en_name = (
                ab_zh.get(f"{npc_name.lower()}__en:n")
                or ab_en.get(f"{npc_name.lower()}:n")
                or dota_en.get(npc_name.lower())
                or slug.replace("_", " ").title()
            )
            attr = map_primary_attr(hkv.get("AttributePrimary"))
            heroes[slug] = {"zh": zh_name, "en": en_name, "attr": attr}

            # Parse hero's AbilityDefinitions block
            ab_defs = hkv.get("AbilityDefinitions")
            if isinstance(ab_defs, dict):
                for ab_key, ab_kv in ab_defs.items():
                    if not isinstance(ab_kv, dict):
                        continue
                    if ab_key.startswith("special_bonus_") or ab_key == "generic_hidden":
                        continue
                    abilities[ab_key.lower()] = build_ability_entry(
                        ab_key, ab_kv, ab_zh, ab_en, spell_vtex_set
                    )

    # 3. Parse generic/neutral abilities in scripts/npc/npc_abilities.txt
    ab_raw = vpk.read("scripts/npc/npc_abilities.txt")
    if ab_raw:
        parsed_ab = parse_kv1(ab_raw.decode("utf-8", errors="replace"))
        ab_root = parsed_ab.get("DOTAAbilities") if isinstance(parsed_ab.get("DOTAAbilities"), dict) else parsed_ab
        for ab_key, ab_kv in ab_root.items():
            if not isinstance(ab_kv, dict):
                continue
            low = ab_key.lower()
            if low in abilities or low.startswith("special_bonus_") or low in ("version", "ability_base", "default_attack", "generic_hidden"):
                continue
            if f"dota_tooltip_ability_{low}" in ab_zh or low in spell_vtex_set:
                abilities[low] = build_ability_entry(ab_key, ab_kv, ab_zh, ab_en, spell_vtex_set)

    # 4. Parse all items from scripts/npc/items.txt
    items: dict[str, dict[str, Any]] = {}
    items_raw = vpk.read("scripts/npc/items.txt")
    if items_raw:
        parsed_it = parse_kv1(items_raw.decode("utf-8", errors="replace"))
        it_root = parsed_it.get("DOTAAbilities") if isinstance(parsed_it.get("DOTAAbilities"), dict) else parsed_it
        for it_key, it_kv in it_root.items():
            if not isinstance(it_kv, dict) or not it_key.lower().startswith("item_"):
                continue
            low = it_key.lower()
            tok = f"dota_tooltip_ability_{low}"
            is_recipe = low.startswith("item_recipe_")
            zh = ab_zh.get(tok)
            en = ab_en.get(tok)
            if is_recipe and not zh:
                base_key = "item_" + low[len("item_recipe_") :]
                base_zh = ab_zh.get(f"dota_tooltip_ability_{base_key}")
                base_en = ab_en.get(f"dota_tooltip_ability_{base_key}")
                if base_zh:
                    zh = f"{base_zh}卷轴"
                if base_en:
                    en = f"{base_en} Recipe"

            tex_raw = str(it_kv.get("AbilityTextureName", "")).strip().lower()
            slug_cand = low[len("item_") :]
            icon: str | None = None
            if is_recipe:
                icon = "recipe"
            else:
                for cand in [tex_raw.removeprefix("item_"), slug_cand]:
                    if cand and cand in item_vtex_set:
                        icon = cand
                        break

            entry: dict[str, Any] = {}
            if zh:
                entry["zh"] = zh
            if en:
                entry["en"] = en
            if icon:
                entry["icon"] = icon
            if it_kv.get("ItemCost") is not None:
                try:
                    c = int(float(str(it_kv["ItemCost"])))
                    if c > 0:
                        entry["cost"] = c
                except ValueError:
                    pass
            it_vals = extract_ability_values(it_kv)
            mana = parse_num_list(it_kv.get("AbilityManaCost") or it_vals.get("abilitymanacost"), as_int=True)
            if mana:
                entry["mana"] = mana
            cd = parse_num_list(it_kv.get("AbilityCooldown") or it_vals.get("abilitycooldown"), as_int=False)
            if cd:
                entry["cd"] = cd
            d_zh = clean_desc(ab_zh.get(f"{tok}_description"), it_vals)
            d_en = clean_desc(ab_en.get(f"{tok}_description"), it_vals)
            if d_zh:
                entry["descZh"] = d_zh
            if d_en:
                entry["descEn"] = d_en
            if entry:
                items[low] = entry

    # Catch any extra localized item keys not in items.txt (e.g. seasonal/neutral items)
    for slug in item_vtex_set:
        low = f"item_{slug}"
        if low not in items:
            tok = f"dota_tooltip_ability_{low}"
            if tok in ab_zh:
                extra: dict[str, Any] = {
                    "zh": ab_zh[tok],
                    "en": ab_en.get(tok) or ab_zh.get(f"{tok}__en:n") or slug.replace("_", " ").title(),
                    "icon": slug,
                }
                d_zh = clean_desc(ab_zh.get(f"{tok}_description"))
                d_en = clean_desc(ab_en.get(f"{tok}_description"))
                if d_zh:
                    extra["descZh"] = d_zh
                if d_en:
                    extra["descEn"] = d_en
                items[low] = extra

    # 5. Export PNG icons
    icon_counts = {"heroes": 0, "spells": 0, "items": 0, "misc": 0}
    if not skip_icons:
        icon_counts = export_icons(vpk_path, cli, out_dir, force_icons)

    # 6. Write compact assets/ui/i18n.json
    payload = {
        "schema": "dota2-3d-ui-i18n/v1",
        "heroes": dict(sorted(heroes.items())),
        "abilities": dict(sorted(abilities.items())),
        "items": dict(sorted(items.items())),
        "units": build_unit_dictionary(),
    }
    i18n_path = out_dir / "i18n.json"
    i18n_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    sz_kb = i18n_path.stat().st_size / 1024.0
    print(
        f"Wrote {i18n_path} ({sz_kb:.1f} KB): "
        f"{len(heroes)} heroes, {len(abilities)} abilities, {len(items)} items."
    )
    print(f"Icons in {out_dir / 'icons'}: {icon_counts}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Extract Dota 2 official Chinese/English UI metadata & PNG icons.")
    ap.add_argument("--dota-vpk", type=Path, default=DEFAULT_DOTA_VPK)
    ap.add_argument("--cli", type=Path, default=DEFAULT_S2V_CLI)
    ap.add_argument("--out", type=Path, default=DEFAULT_UI_OUT)
    ap.add_argument("--force-icons", action="store_true")
    ap.add_argument("--skip-icons", action="store_true")
    args = ap.parse_args()
    extract_ui(args.dota_vpk, args.cli, args.out, args.force_icons, args.skip_icons)


if __name__ == "__main__":
    main()

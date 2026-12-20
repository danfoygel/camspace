# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml>=6", "pandas>=2"]
# ///
"""Merge the open camera-spec datasets in data/raw/ into one tidy table.

    uv run pipeline/build_dataset.py

Writes data/cameras.csv, data/cameras.json and data/coverage.md.

Sources, in order of precedence (a later source only fills fields still empty):
  opd      Open Product Data digital-cameras (DPReview-derived, 1994-2025, richest specs)
  cdb      imigueldiaz/cameras_db (digicamdb.com-derived, 1994-2022, more brands)
  jw       jwillmer/dslr-model-spec-db (DPReview/Wikidata-derived, ~500 cameras)
  mvg      openMVG CameraSensorSizeDatabase (sensor size + pixel dimensions; enrich only)
  lensfun  lensfun camera list (lens mount + crop factor; enrich only)
"""
from __future__ import annotations

import csv
import glob
import json
import math
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from pathlib import Path

import pandas as pd
import yaml

sys.path.insert(0, str(Path(__file__).parent))
import parse as P  # noqa: E402
import prices  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "data"

# --------------------------------------------------------------------------- schema

IDENTITY = ["id", "brand", "model", "name", "aliases"]
LABELS = ["category", "body_type", "sensor_format", "sensor_type", "lens_mount", "award"]
FEATURES = [
    # when / how much
    "year", "announced", "msrp_usd", "msrp_usd_2024",
    # sensor
    "sensor_w_mm", "sensor_h_mm", "sensor_area_mm2", "crop_factor",
    "megapixels", "pixel_pitch_um",
    "iso_min", "iso_max", "iso_max_boost",
    # lens (35mm-equivalent; fixed-lens cameras only)
    "interchangeable_lens", "focal_wide_mm", "focal_tele_mm", "zoom_ratio",
    "aperture_wide", "aperture_tele",
    # body / handling
    "weight_g", "width_mm", "height_mm", "depth_mm", "volume_cm3",
    "screen_in", "screen_dots", "screen_articulated", "touchscreen",
    "viewfinder", "has_viewfinder", "evf",
    # performance
    "shutter_fastest_s", "shutter_slowest_s", "burst_fps", "af_points",
    # capabilities
    "raw", "stabilization", "weather_sealed", "builtin_flash", "hotshoe",
    "video_lines", "video_fps", "wifi", "gps", "hdmi", "mic_port",
    "battery_aa", "battery_cipa",
    # DPReview's verdict (reviewed cameras only)
    "review_score", "award_level",
]
META = ["msrp_source", "sources", "source_urls"]
COLUMNS = IDENTITY + LABELS + FEATURES + META

# --------------------------------------------------------------------------- names

BRANDS = {
    "oly": "Olympus", "olympus": "Olympus", "fuji": "Fujifilm", "fujifilm": "Fujifilm",
    "konicaminolta": "Konica Minolta", "konica minolta": "Konica Minolta",
    "omsystem": "OM System", "om system": "OM System", "om digital solutions": "OM System",
    "hp": "HP", "dxo_labs": "DxO", "dxo": "DxO", "ge": "GE", "jvc": "JVC",
    "gopro": "GoPro", "dji": "DJI", "yi": "YI", "benq": "BenQ", "agfaphoto": "AgfaPhoto",
    "agfa": "Agfa", "sealife": "SeaLife", "cybershot": "Sony", "mavica": "Sony",
}


def norm_brand(b: str) -> str:
    b = (b or "").strip()
    return BRANDS.get(b.lower(), BRANDS.get(b.lower().replace(" ", ""), b[:1].upper() + b[1:]))


# Series names and model-code prefixes that one source sometimes omits:
#   "Cyber-shot DSC-RX100 II" ~ "RX100 II",  "OM-D E-M5 Mark II" ~ "E-M5 II",  "Lumix DC-GH5" ~ "GH5",
#   "Alpha 7R" ~ "a7R",  "PowerShot SX400 IS" ~ "SX400".
# Only used for the fuzzy key, and fuzzy matches must also agree on year (see merge_sources).
# Deliberately leaves IXUS/ELPH/IXY alone: Canon reuses those numbers for different cameras.
SERIES = (
    "powershot|cyber-?shot|lumix|coolpix|finepix|exilim|optio|easyshare|digimax|camedia|dimage|"
    "photosmart|eos|digital|tough|stylus|pen|om-?d|om system|alpha|xacti|dsc|dmc|dc|ilce|slt"
)


# Brands that sources file the same cameras under (OM System cameras are often listed as Olympus).
MATCH_BRAND = {"om system": "olympus"}


def keys_for(brand: str, model: str) -> list[str]:
    """Matching keys: an exact one, then a looser '~' one."""
    b = norm_brand(brand).lower()
    m = (model or "").lower().strip()
    for w in {b, b.replace(" ", "")}:
        if m.startswith(w + " "):
            m = m[len(w) + 1:]
    m = re.sub(r"\bmark\s*(?=[ivx]+\b)|\bmk\s*(?=[ivx]+\b)", "", m)
    m = re.sub(r"\bmark\s*(\d)\b", r"\1", m)
    k1 = re.sub(r"[^a-z0-9]", "", m)
    k2 = re.sub(rf"^(?:(?:{SERIES})(?:\b|[- ])\s*-?)+", "", m)
    if b == "sony":
        k2 = re.sub(r"^a\s*-?(?=\d)", "", k2)      # Sony "a7R" ~ "Alpha 7R"
    k2 = re.sub(r"\s+i?(is|hs)$", "", k2)          # "SX400 IS" ~ "SX400", "SZ-16 iHS" ~ "SZ-16"
    k2 = re.sub(r"[^a-z0-9]", "", k2)
    bk = re.sub(r"[^a-z0-9]", "", MATCH_BRAND.get(b, b))
    out = [f"{bk}|{k1}"]
    if k2:
        out.append(f"{bk}|~{k2}")
    return out


def split_aliases(name: str) -> tuple[str, list[str]]:
    """'Canon PowerShot SD1000 (Digital IXUS 70)' -> ('Canon PowerShot SD1000', ['Digital IXUS 70']).
    'PowerShot SD960 IS / Digital IXUS 110 IS' -> ('PowerShot SD960 IS', ['Digital IXUS 110 IS'])."""
    aliases = re.findall(r"\(([^)]*)\)", name or "")
    base = re.sub(r"\s*\([^)]*\)", "", name or "").strip()
    if " / " in base:
        base, *rest = [x.strip() for x in base.split(" / ")]
        aliases += rest
    m = re.fullmatch(r"(.*?)([A-Za-z-]*\d+\w*)/([A-Za-z-]*\d+\w*)", base)  # "FZ80/FZ82"
    if m:
        base = m.group(1) + m.group(2)
        aliases.append(m.group(1) + m.group(3))
    out = []
    for a in aliases:
        out += [x.strip() for x in re.split(r"\s*/\s*|,\s*|\s+or\s+", a) if x.strip()]
    return base, [a for a in out if good_alias(a)]


def good_alias(a: str) -> bool:
    """Drop aliases that can't identify a camera on their own: years, bare numbers, 'Typ 113', 'Digital IXUS'."""
    a = a.strip()
    return (len(a) >= 3 and re.search(r"\d", a) and re.search(r"[A-Za-z]", a)
            and not re.fullmatch(r"(typ|type)\s*\d+", a, re.I))


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


# --------------------------------------------------------------------------- derived fields

SENSOR_TYPES = {"ccd": "CCD", "cmos": "CMOS", "bsi-cmos": "BSI-CMOS", "stacked cmos": "Stacked CMOS",
                "cmos (foveon x3)": "Foveon", "foveon": "Foveon", "exrcmos": "CMOS", "jfet": "Other",
                "live mos": "CMOS", "nmos": "Other"}

# Plausible ranges; values outside are parse errors or typos in the sources and are dropped.
VALID = {
    "megapixels": (0.05, 500), "iso_min": (6, 3200), "iso_max": (50, 2_000_000), "iso_max_boost": (50, 5_000_000),
    "shutter_fastest_s": (1 / 100_000, 1 / 50), "shutter_slowest_s": (1 / 60, 3600 * 24),
    "burst_fps": (0.1, 1000), "af_points": (1, 10_000), "video_fps": (5, 1000), "video_lines": (0, 4320),
    "zoom_ratio": (1, 150), "aperture_wide": (0.7, 16), "aperture_tele": (0.7, 32), "msrp_usd": (20, 100_000),
    "screen_in": (0.5, 10), "screen_dots": (10_000, 20_000_000), "battery_cipa": (20, 10_000),
    "review_score": (1, 100),
}


def finish(r: dict) -> dict:
    """Fill fields that can be computed from others (called after merging)."""
    for k, (lo, hi) in VALID.items():
        if r.get(k) is not None and not (lo <= r[k] <= hi):
            r[k] = None
    if r.get("iso_min") and r.get("iso_max") and r["iso_min"] > r["iso_max"]:
        r["iso_min"] = r["iso_max"] = None
    if r.get("sensor_type"):
        r["sensor_type"] = SENSOR_TYPES.get(str(r["sensor_type"]).strip().lower(), str(r["sensor_type"]).strip())
    if r.get("sensor_w_mm") and r.get("sensor_h_mm"):
        w, h = r["sensor_w_mm"], r["sensor_h_mm"]
        r["sensor_area_mm2"] = round(w * h, 2)
        r["crop_factor"] = round(math.hypot(36, 24) / math.hypot(w, h), 2)
        if r.get("megapixels"):
            r["pixel_pitch_um"] = round(1000 * math.sqrt(w * h / (r["megapixels"] * 1e6)), 2)
    elif r.get("crop_factor"):
        # rebuild approximate sensor dims from a crop factor (assume 3:2 for >= APS-C, else 4:3)
        d = math.hypot(36, 24) / r["crop_factor"]
        ar = 1.5 if r["crop_factor"] <= 2.1 else 4 / 3
        h = d / math.hypot(ar, 1)
        r["sensor_w_mm"], r["sensor_h_mm"] = round(ar * h, 2), round(h, 2)
        return finish(r)
    if r.get("focal_wide_mm") and r.get("focal_tele_mm"):
        r["zoom_ratio"] = round(r["focal_tele_mm"] / r["focal_wide_mm"], 2)
    if all(r.get(k) for k in ("width_mm", "height_mm", "depth_mm")):
        r["volume_cm3"] = round(r["width_mm"] * r["height_mm"] * r["depth_mm"] / 1000, 1)
    if r.get("viewfinder"):
        r["has_viewfinder"] = r["viewfinder"] not in ("none",)
        r["evf"] = r["viewfinder"] == "electronic"
    if r.get("announced") and not r.get("year"):
        r["year"] = int(r["announced"][:4])
    r["sensor_format"] = sensor_format(r)
    r["category"] = category(r)
    return r


def sensor_format(r) -> str | None:
    cf = r.get("crop_factor")
    if not cf:
        return None
    if cf < 0.9:
        return "Medium format"
    if cf < 1.2:
        return "Full frame"
    if cf < 1.45:
        return "APS-H"
    if cf < 1.75:
        return "APS-C"
    if cf < 2.3:
        return "Four Thirds"
    if cf < 3.2:
        return '1"'
    if cf < 4.5:
        return '2/3" – 1/1.7"'
    return 'Small (≤1/1.8")'


def category(r) -> str:
    """A human label for colouring plots. Never used as an embedding feature."""
    bt = (r.get("body_type") or "").lower()
    cf = r.get("crop_factor") or 99
    if "action" in bt:
        return "Action / 360"
    if r.get("interchangeable_lens"):
        if "mirrorless" in bt:
            return "Mirrorless"
        if "slr" in bt and "bridge" not in bt:
            return "DSLR"
        if r.get("viewfinder") == "optical-ttl":
            return "DSLR"
        return "Mirrorless"
    if "bridge" in bt or (r.get("zoom_ratio") or 0) >= 15:
        return "Bridge / superzoom"
    if "large sensor" in bt or cf <= 3.2:
        return "Large-sensor compact"
    if r.get("weather_sealed") == "waterproof":
        return "Rugged / waterproof"
    if "ultracompact" in bt:
        return "Ultracompact"
    return "Compact"


def viewfinder_kind(s) -> str | None:
    if not s:
        return None
    t = str(s).lower()
    if t.startswith(("none", "no")) or "optional" in t:
        return "none"
    if "electronic" in t or "evf" in t:
        return "electronic"
    if "pentaprism" in t or "pentamirror" in t or "ttl" in t:
        return "optical-ttl"
    if "optical" in t or "rangefinder" in t or "tunnel" in t:
        return "optical"
    return None


def stabilization_kind(s) -> str | None:
    if s is None:
        return None
    t = str(s).lower()
    if not t or t == "unknown":
        return None
    if "sensor" in t:
        return "sensor-shift"
    if "optical" in t or "lens" in t:
        return "optical"
    if "digital" in t or "electronic" in t:
        return "digital"
    if t.startswith(("no", "none", "0")):
        return "none"
    return None


def sealing_kind(s) -> str | None:
    if s is None:
        return None
    t = str(s).lower()
    if not t or t == "unknown":
        return None
    if "waterproof" in t or "underwater" in t:
        return "waterproof"
    if t.startswith("yes"):
        return "sealed"
    if t.startswith("no"):
        return "no"
    return None


def articulation(s) -> str | None:
    if not s:
        return None
    t = str(s).lower()
    if "fully" in t or "vari" in t or "swivel" in t:
        return "fully-articulated"
    if "tilt" in t:
        return "tilting"
    if t.startswith(("fixed", "no")):
        return "fixed"
    return None


# --------------------------------------------------------------------------- loaders

# DPReview used two award systems: before 2009 Highly Recommended ... Below Average, from 2009
# Gold / Silver / no award. award_level puts both on one approximate 0-4 scale.
AWARDS = {
    "gold": ("Gold", 4), "highlyRecommended": ("Highly Recommended", 4),
    "silver": ("Silver", 3), "recommended": ("Recommended", 3),
    "aboveAverage": ("Above Average", 2), "noAward": ("No award", 2),
    "average": ("Average", 1), "belowAverage": ("Below Average", 0),
}

PRICE_PAIRS: list[tuple[float, float, str, int]] = []  # ($, local, currency, year) for calibration


def load_opd() -> list[dict]:
    out = []
    for f in sorted(glob.glob(str(RAW / "opd" / "database" / "*.yaml"))):
        d = yaml.safe_load(open(f, encoding="utf-8")) or {}
        s = d.get("Specs") or {}
        url = d.get("URL") or ""
        parts = url.strip("/").split("/")  # products/<brand>/<kind>/<code>
        brand = norm_brand(parts[1]) if len(parts) > 2 else norm_brand((d.get("Name") or "").split()[0])
        kind = parts[2] if len(parts) > 3 else ""
        name, aliases = split_aliases(d.get("Name") or "")
        model = name
        for w in (brand, brand.replace(" ", ""), "Olympus", "Fujifilm", "Fuji"):
            if model.lower().startswith(w.lower() + " "):
                model = model[len(w) + 1:]
                break
        r = {"brand": brand, "model": model, "name": f"{brand} {model}", "aliases": aliases,
             "source_url": "https://www.dpreview.com" + url if url else None}
        r["announced"] = P.date_from(s.get("Announced"))
        r["year"] = P.year_from(s.get("Announced"))
        r["msrp_usd"] = P.usd(s.get("MSRP"))
        if r["msrp_usd"]:
            r["msrp_source"] = "opd"
            lp = prices.local_price(s.get("MSRP"))
            if lp and r["year"]:
                PRICE_PAIRS.append((r["msrp_usd"], lp[0], lp[1], r["year"]))
        else:
            r["_msrp_local"] = prices.local_price(s.get("MSRP"))
        r["body_type"] = s.get("BodyType") or None
        dims = P.sensor_dims(s.get("SensorSize"))
        if dims:
            r["sensor_w_mm"], r["sensor_h_mm"] = dims
        r["sensor_type"] = s.get("SensorType") or None
        px = P.pixel_dims(s.get("MaxResolution"))
        mp_nominal = P.num(s.get("EffectivePixels"))
        mp_px = round(px[0] * px[1] / 1e6, 1) if px else None
        # Max resolution is more precise than the rounded nominal figure, unless it is an interpolated mode
        r["megapixels"] = mp_px if mp_px and mp_nominal and abs(mp_px - mp_nominal) <= 1.5 else (mp_nominal or mp_px)
        r["iso_min"], r["iso_max"], r["iso_max_boost"] = P.iso_range(s.get("ISO"))
        boost = P.num(s.get("BoostedISOMaximum"))
        if boost:
            r["iso_max_boost"] = max(boost, r["iso_max_boost"] or 0)
        r["lens_mount"] = s.get("LensMount") or None
        r["interchangeable_lens"] = kind == "slrs" or bool(r["lens_mount"])
        if not r["interchangeable_lens"]:
            fl = P.range2(s.get("FocalLengthEquiv"))
            if fl:
                r["focal_wide_mm"], r["focal_tele_mm"] = fl
            ap = P.range2(s.get("MaximumAperture"), "F")
            if ap:
                r["aperture_wide"], r["aperture_tele"] = ap
        fm = P.num(s.get("FocalLengthMultiplier"))
        if fm and not dims:
            r["crop_factor"] = fm
        r["weight_g"] = P.grams(s.get("WeightIncBatteries"))
        d3 = P.dims_mm(s.get("Dimensions"))
        if d3:
            r["width_mm"], r["height_mm"], r["depth_mm"] = d3
        r["screen_in"] = P.num(s.get("ScreenSize"))
        r["screen_dots"] = P.num(s.get("ScreenDots"))
        r["screen_articulated"] = articulation(s.get("ArticulatedLCD"))
        r["touchscreen"] = P.yes_no(s.get("TouchScreen"))
        r["viewfinder"] = viewfinder_kind(s.get("ViewfinderType"))
        r["shutter_fastest_s"] = P.shutter_seconds(s.get("MaximumShutterSpeed"))
        e = P.shutter_seconds(s.get("MaximumShutterSpeedElectronic"))
        if e and (not r["shutter_fastest_s"] or e < r["shutter_fastest_s"]):
            r["shutter_fastest_s"] = e
        r["shutter_slowest_s"] = P.shutter_seconds(s.get("MinimumShutterSpeed"))
        r["burst_fps"] = P.num(s.get("ContinuousDrive"))
        r["af_points"] = P.num(s.get("NumberOfFocusPoints"))
        uf = str(s.get("UncompressedFormat") or "")
        r["raw"] = True if "RAW" in uf.upper() else (False if uf in ("No", "TIFF") else None)
        r["stabilization"] = stabilization_kind(s.get("ImageStabilization"))
        r["weather_sealed"] = sealing_kind(s.get("EnvironmentallySealed"))
        r["builtin_flash"] = P.yes_no(s.get("BuiltInFlash"))
        ef = str(s.get("ExternalFlash") or "").lower()
        r["hotshoe"] = ("hot" in ef or "shoe" in ef) if ef else None
        r["video_lines"], r["video_fps"] = P.video_max(s.get("Resolutions"))
        if r["video_lines"] is None and str(s.get("Resolutions") or "").strip().lower() in ("none", "no"):
            r["video_lines"] = 0
        w = str(s.get("Wireless") or "").lower()
        r["wifi"] = True if "built" in w else None
        g = str(s.get("GPS") or "").lower()
        r["gps"] = True if g.startswith("built") else (False if g else None)
        r["hdmi"] = P.yes_no(s.get("HDMI"))
        mp = s.get("MicrophonePort")
        r["mic_port"] = P.yes_no(mp)
        b = str(s.get("Battery") or "") + " " + str(s.get("BatteryDescription") or "")
        r["battery_aa"] = (" AA" in " " + b.upper() + " " and "AAA" not in b.upper()) if b.strip() else None
        r["battery_cipa"] = P.num(s.get("BatteryLifeCIPA"))
        score = P.num(d.get("ReviewScore"))
        r["review_score"] = score if score else None  # 0 means "not reviewed"
        if d.get("Award") in AWARDS:
            r["award"], r["award_level"] = AWARDS[d["Award"]]
        out.append(r)
    return out


def load_cdb() -> list[dict]:
    con = sqlite3.connect(RAW / "cdb" / "src" / "cameras_db" / "cameras_db.db")
    con.row_factory = sqlite3.Row
    out = []
    for row in con.execute("select * from cameras"):
        s = dict(row)
        brand = norm_brand(s["brand"])
        model, aliases = split_aliases((s["model"] or "").strip())
        aliases += [a.strip() for a in re.split(r",|/", s.get("also_known_as") or "") if good_alias(a)]
        r = {"brand": brand, "model": model, "name": f"{brand} {model}", "aliases": aliases,
             "source_url": s["url"]}
        r["year"] = s["year"]
        if s["sensor_size_w"] and s["sensor_size_h"]:
            w, h = float(s["sensor_size_w"]), float(s["sensor_size_h"])
            if 1 < w < 80:
                r["sensor_w_mm"], r["sensor_h_mm"] = max(w, h), min(w, h)
        if "sensor_w_mm" not in r:
            dims = P.sensor_dims(s["sensor_size"])
            if dims:
                r["sensor_w_mm"], r["sensor_h_mm"] = dims
        r["sensor_type"] = s["sensor_type"] or None
        mp = P.num(s["effective_megapixels"]) or P.num(s["megapixels"])
        if not mp and s["sensor_px_w"] and s["sensor_px_h"]:
            mp = round(s["sensor_px_w"] * s["sensor_px_h"] / 1e6, 1)
        r["megapixels"] = mp if mp and 0.05 <= mp <= 500 else None
        if s["crop_factor"] and "sensor_w_mm" not in r:
            r["crop_factor"] = P.num(s["crop_factor"])
        r["iso_min"], r["iso_max"], r["iso_max_boost"] = P.iso_range(s["iso"])
        fl = P.range2(s["focal_length_35mm_equiv"])
        ap = P.range2(s["max_aperture"], "f")
        # digicamdb leaves lens fields empty for interchangeable-lens bodies, but also for
        # compacts it simply lacks data on; only call it interchangeable for a Four Thirds or larger sensor.
        big_sensor = r.get("sensor_w_mm", 0) >= 17 or (r.get("crop_factor") or 99) <= 2.1
        r["interchangeable_lens"] = not fl and not ap and big_sensor
        if fl:
            r["focal_wide_mm"], r["focal_tele_mm"] = fl
        if ap:
            r["aperture_wide"], r["aperture_tele"] = ap
        r["weight_g"] = P.grams(s["weight"])
        d3 = P.dims_mm(s["dimensions"])
        if d3:
            r["width_mm"], r["height_mm"], r["depth_mm"] = d3
        r["screen_in"] = P.num(s["screen_size"])
        r["screen_dots"] = P.num(s["screen_resolution"])
        r["viewfinder"] = viewfinder_kind(s["viewfinder"])
        r["shutter_fastest_s"] = P.shutter_seconds(s["max_shutter_speed"])
        r["shutter_slowest_s"] = P.shutter_seconds(s["min_shutter_speed"])
        r["raw"] = P.yes_no(s["raw_support"])
        r["builtin_flash"] = P.yes_no(s["built_in_flash"])
        r["hotshoe"] = P.yes_no(s["external_flash"])
        vl, vf = P.video_max(s["max_video_resolution"])
        r["video_lines"], r["video_fps"] = vl, vf
        if vl is None and s["video_capture"] == 0:
            r["video_lines"] = 0
        r["wifi"] = P.yes_no(s["wireless"])
        g = str(s["gps"] or "").lower()
        r["gps"] = True if g.startswith(("yes", "built")) else (False if g.startswith(("no", "none")) else None)
        r["hdmi"] = P.yes_no(s["hdmi"])
        bat = str(s["battery"] or "").upper()
        r["battery_aa"] = (bool(re.search(r"\bAA\b", bat))) if bat else None
        out.append(r)
    return out


def load_jw() -> list[dict]:
    out = []
    with open(RAW / "jw" / "Database" / "dslr-model-spec-db.csv", encoding="utf-8") as f:
        for s in csv.DictReader(f):
            brand = norm_brand(s["Brand"])
            model = (s["Model"] or s["Name"]).strip()
            if model.lower().startswith(brand.lower() + " "):
                model = model[len(brand) + 1:]
            r = {"brand": brand, "model": model, "name": f"{brand} {model}",
                 "aliases": [a for a in [s.get("Alias", "").strip()] if good_alias(a)],
                 "source_url": s.get("Wikipedia Link") or None}
            r["announced"] = P.date_from(s["Announced"])
            r["year"] = P.year_from(s["Year"]) or P.year_from(s["Announced"])
            r["body_type"] = s["Body type"] or None
            dims = P.sensor_dims((s["Sensor size (mm)"] or "") + " mm")
            if dims:
                r["sensor_w_mm"], r["sensor_h_mm"] = dims
            mp = P.num(s["Effective pixels (MP)"])
            r["megapixels"] = mp if mp and 1 <= mp <= 200 else None
            r["sensor_type"] = (s["Sensor type"] or "").strip() or None
            r["lens_mount"] = s["Lens mount"] or None
            r["interchangeable_lens"] = True if r["lens_mount"] else None
            r["iso_min"], r["iso_max"], r["iso_max_boost"] = P.iso_range(s["ISO"])
            r["viewfinder"] = viewfinder_kind(s["Viewfinder type"])
            r["burst_fps"] = P.num(s["Continuous drive (fps)"])
            w = P.num(s["Weight in gram (inc. batteries)"])
            r["weight_g"] = w if w and 50 <= w <= 6000 else None
            d3 = P.dims_mm(s["Dimensions"])
            if d3:
                r["width_mm"], r["height_mm"], r["depth_mm"] = d3
            r["stabilization"] = stabilization_kind(s["Image stabilization"])
            r["weather_sealed"] = sealing_kind(s["Environmentally sealed"])
            r["touchscreen"] = P.yes_no(s["Touch screen"])
            r["screen_articulated"] = articulation(s["Articulated LCD"])
            out.append(r)
    return out


def load_mvg() -> dict[str, dict]:
    idx = {}
    with open(RAW / "mvg" / "sensor_database_detailed.csv", encoding="utf-8") as f:
        for s in csv.DictReader(f):
            try:
                w, h = float(s["SensorWidth(mm)"]), float(s["SensorHeight(mm)"])
            except ValueError:
                continue
            rec = {"sensor_w_mm": max(w, h), "sensor_h_mm": min(w, h)}
            try:
                pw, ph = int(s["SensorWidth(pixels)"]), int(s["SensorHeight(pixels)"])
                rec["megapixels"] = round(pw * ph / 1e6, 1)
            except ValueError:
                pass
            for k in keys_for(s["CameraMaker"], s["CameraModel"]):
                idx.setdefault(k, rec)
    return idx


def load_lensfun() -> dict[str, dict]:
    idx = {}
    for f in glob.glob(str(RAW / "lensfun" / "data" / "db" / "*.xml")):
        try:
            root = ET.parse(f).getroot()
        except ET.ParseError:
            continue
        for cam in root.iter("camera"):
            maker = cam.findtext("maker") or ""
            models = [m.text for m in cam.findall("model") if m.text]
            mount = cam.findtext("mount")
            cf = cam.findtext("cropfactor")
            rec = {"lens_mount_lf": mount, "crop_factor": float(cf) if cf else None}
            for m in models:
                for k in keys_for(maker, m):
                    idx.setdefault(k, rec)
    return idx


# --------------------------------------------------------------------------- merge

def merge_sources() -> tuple[list[dict], dict]:
    stats = {}
    conflicts: list[dict] = []
    merged: list[dict] = []

    index: dict[str, list[int]] = defaultdict(list)

    def add_keys(i, r):
        for nm in [r["model"]] + list(r.get("aliases") or []):
            for k in keys_for(r["brand"], nm):
                if i not in index[k]:
                    index[k].append(i)

    def year_ok(a, b):
        return a is None or b is None or abs(a - b) <= 1

    def find(r):
        """Exact keys first, then fuzzy; the primary name beats aliases; the year must agree within one."""
        names = [r["model"]] + list(r.get("aliases") or [])
        for exact in (True, False):
            for nm in names:
                cands = []
                for k in keys_for(r["brand"], nm):
                    if ("|~" in k) == (not exact):
                        cands += [i for i in index.get(k, []) if year_ok(merged[i].get("year"), r.get("year"))]
                cands = list(dict.fromkeys(cands))
                if len(cands) == 1 or (exact and cands):
                    return cands[0]
        return None

    for src, loader in (("opd", load_opd), ("cdb", load_cdb), ("jw", load_jw)):
        recs = loader()
        matched = new = 0
        for r in recs:
            i = find(r) if merged else None
            if i is None and src == "jw":
                continue  # enrich-only: its unmatched rows are regional-name duplicates (EOS Kiss X7 = Rebel SL1)
            if i is None:
                r = dict(r)
                r["sources"] = [src]
                r["source_urls"] = [r.pop("source_url")] if r.get("source_url") else []
                r["aliases"] = list(dict.fromkeys(r.get("aliases") or []))
                merged.append(r)
                add_keys(len(merged) - 1, r)
                new += 1
            else:
                m = merged[i]
                matched += 1
                note_conflicts(conflicts, src, m, r)
                if src not in m["sources"]:
                    m["sources"].append(src)
                if r.get("source_url") and r["source_url"] not in m["source_urls"]:
                    m["source_urls"].append(r["source_url"])
                for nm in [r["model"]] + list(r.get("aliases") or []):
                    if nm and nm != m["model"] and nm not in m["aliases"]:
                        m["aliases"].append(nm)
                for k, v in r.items():
                    if k in ("brand", "model", "name", "aliases", "source_url"):
                        continue
                    if m.get(k) is None and v is not None:
                        m[k] = v
                # an exact date beats a year-only record
                add_keys(i, r)
        stats[src] = {"records": len(recs), "matched_existing": matched, "added": new}

    # enrichment-only sources
    for src, idx in (("mvg", load_mvg()), ("lensfun", load_lensfun())):
        hits = 0
        for m in merged:
            rec = None
            for nm in [m["model"]] + m["aliases"]:
                k = keys_for(m["brand"], nm)[0]  # exact key only: these sources carry no year to check
                if k in idx and len(index.get(k, [])) <= 1:
                    rec = idx[k]
                    break
            if not rec:
                continue
            hits += 1
            used = False
            if src == "mvg":
                if m.get("sensor_w_mm") is None and m.get("crop_factor") is None:
                    m["sensor_w_mm"], m["sensor_h_mm"] = rec["sensor_w_mm"], rec["sensor_h_mm"]
                    used = True
                if m.get("megapixels") is None and rec.get("megapixels"):
                    m["megapixels"] = rec["megapixels"]
                    used = True
            else:
                mount = rec.get("lens_mount_lf")
                fixed = mount and re.search(r"fixed|^canon(pro|g\d|s\d)|^olympus(c|sp|e10)|compact", mount, re.I)
                if mount and not fixed and m.get("lens_mount") is None and m.get("interchangeable_lens"):
                    m["lens_mount"] = mount
                    used = True
                if m.get("sensor_w_mm") is None and m.get("crop_factor") is None and rec.get("crop_factor"):
                    m["crop_factor"] = rec["crop_factor"]
                    used = True
            if used and src not in m["sources"]:
                m["sources"].append(src)
        stats[src] = {"records": len(idx), "matched_existing": hits, "added": 0}

    stats["prices"] = apply_prices(merged, find)
    pd.DataFrame(conflicts).to_csv(OUT / "merge_conflicts.csv", index=False)
    return merged, stats


def apply_prices(merged: list[dict], find) -> dict:
    """Fill msrp_usd from £/€ launch prices and data/prices_extra.csv; add inflation-adjusted price."""
    factors = prices.calibrate(PRICE_PAIRS)
    converted = extra = 0
    for m in merged:
        lp = m.pop("_msrp_local", None)
        if m.get("msrp_usd") is None and lp and m.get("year"):
            m["msrp_usd"] = prices.to_usd(lp[0], lp[1], m["year"])
            m["msrp_source"] = f"opd ({lp[1]}→USD)"
            converted += 1
    path = OUT / "prices_extra.csv"
    unmatched = []
    if path.exists():
        for row in csv.DictReader(open(path, encoding="utf-8")):
            r = {"brand": norm_brand(row["brand"]), "model": row["model"], "aliases": [],
                 "year": int(row["year"]) if row.get("year") else None}
            i = find(r)
            if i is None:
                unmatched.append(f"{row['brand']} {row['model']}")
                continue
            m = merged[i]
            if m.get("msrp_usd") is not None:
                continue
            cur = (row.get("currency") or "USD").upper()
            amount = float(row["amount"])
            m["msrp_usd"] = amount if cur == "USD" else prices.to_usd(amount, cur, m.get("year") or r["year"])
            m["msrp_source"] = row["source"] + ("" if cur == "USD" else f" ({cur}→USD)")
            extra += 1
    for m in merged:
        m["msrp_usd_2024"] = prices.real_usd(m.get("msrp_usd"), m.get("year"))
    if unmatched:
        print("prices_extra.csv rows with no matching camera:", "; ".join(unmatched))
    return {"records": len(PRICE_PAIRS), "matched_existing": converted + extra, "added": 0,
            "converted_from_gbp_eur": converted, "from_prices_extra": extra, "factors": factors}


CHECKS = {"megapixels": 0.12, "sensor_w_mm": 0.12, "weight_g": 0.2, "year": None}


def note_conflicts(conflicts, src, m, r):
    """Record big disagreements between a matched record and the camera it was merged into."""
    for k, tol in CHECKS.items():
        a, b = m.get(k), r.get(k)
        if a is None or b is None:
            continue
        bad = abs(a - b) > 1 if tol is None else abs(a - b) / max(abs(a), abs(b)) > tol
        if bad:
            conflicts.append({"camera": m["name"], "matched": f"{r['brand']} {r['model']}", "source": src,
                              "field": k, "kept": a, "other": b})


def main():
    merged, stats = merge_sources()
    rows = []
    seen_ids = Counter()
    for r in merged:
        r = finish(r)
        base = slug(f"{r['brand']} {r['model']}")
        seen_ids[base] += 1
        r["id"] = base if seen_ids[base] == 1 else f"{base}-{seen_ids[base]}"
        rows.append({c: r.get(c) for c in COLUMNS})

    df = pd.DataFrame(rows, columns=COLUMNS)
    df = df.sort_values(["brand", "year", "model"], na_position="last").reset_index(drop=True)
    for c in ("year",):
        df[c] = df[c].astype("Int64")

    csv_df = df.copy()
    for c in ("aliases", "sources", "source_urls"):
        csv_df[c] = csv_df[c].map(lambda v: "; ".join(v) if isinstance(v, list) else v)
    csv_df.to_csv(OUT / "cameras.csv", index=False)

    records = json.loads(df.to_json(orient="records"))
    (OUT / "cameras.json").write_text(json.dumps(records, ensure_ascii=False, separators=(",", ":")))

    write_coverage(df, stats)
    print(f"{len(df)} cameras -> data/cameras.csv, data/cameras.json")
    for k, v in stats.items():
        print(f"  {k:8s} {v}")


def write_coverage(df: pd.DataFrame, stats: dict):
    n = len(df)
    lines = ["# Dataset coverage", "", f"**{n} cameras**, generated by `pipeline/build_dataset.py`.", ""]
    lines += ["## Sources", "", "| source | records | matched an existing camera | added as new |", "|---|---|---|---|"]
    for k, v in stats.items():
        if k == "prices":
            continue
        lines.append(f"| {k} | {v['records']} | {v['matched_existing']} | {v['added']} |")
    p = stats.get("prices", {})
    lines += ["", f"Prices: {p.get('converted_from_gbp_eur', 0)} converted from £/€ launch prices "
              f"(US/European price factors {p.get('factors')}), {p.get('from_prices_extra', 0)} from "
              "`data/prices_extra.csv`. `msrp_usd_2024` is in constant 2024 US dollars (US CPI)."]
    lines += ["", "## Field completeness", "", "| field | filled | % |", "|---|---|---|"]
    for c in LABELS + FEATURES:
        filled = int(df[c].notna().sum())
        lines.append(f"| {c} | {filled} | {100 * filled / n:.0f}% |")
    lines += ["", "## Cameras by category", "", "| category | count |", "|---|---|"]
    for k, v in df["category"].value_counts().items():
        lines.append(f"| {k} | {v} |")
    lines += ["", "## Cameras by year", "", "| year | count |", "|---|---|"]
    for k, v in df["year"].value_counts().sort_index().items():
        lines.append(f"| {k} | {v} |")
    lines += ["", "## Top brands", "", "| brand | count |", "|---|---|"]
    for k, v in df["brand"].value_counts().head(30).items():
        lines.append(f"| {k} | {v} |")
    (OUT / "coverage.md").write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()

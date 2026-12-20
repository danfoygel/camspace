# /// script
# requires-python = ">=3.11"
# dependencies = ["pandas>=2"]
# ///
"""Write a compact, column-oriented copy of data/cameras.csv for the web page.

    uv run pipeline/export_web.py        # -> docs/data/cameras.json
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent

LABELS = ["id", "name", "brand", "category", "body_type", "sensor_format", "sensor_type", "lens_mount",
          "viewfinder", "stabilization", "weather_sealed", "screen_articulated", "msrp_source", "award"]
NUMERIC = [
    "year", "msrp_usd", "msrp_usd_2024",
    "sensor_area_mm2", "crop_factor", "megapixels", "pixel_pitch_um", "iso_min", "iso_max", "iso_max_boost",
    "focal_wide_mm", "focal_tele_mm", "zoom_ratio", "aperture_wide", "aperture_tele",
    "weight_g", "volume_cm3", "screen_in", "screen_dots",
    "shutter_fastest_s", "shutter_slowest_s", "burst_fps", "af_points",
    "video_lines", "video_fps", "battery_cipa", "review_score", "award_level",
]
BOOLEAN = ["interchangeable_lens", "touchscreen", "has_viewfinder", "evf", "raw", "builtin_flash", "hotshoe",
           "wifi", "gps", "hdmi", "mic_port", "battery_aa"]


def sig(v, digits=4):
    """Round to significant digits to keep the JSON small."""
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    if v == 0:
        return 0
    return float(f"{v:.{digits}g}") if abs(v) < 1e6 else round(v)


def main():
    df = pd.read_csv(ROOT / "data" / "cameras.csv")
    cols = LABELS + NUMERIC + BOOLEAN
    out = {"columns": cols, "rows": []}
    for _, r in df.iterrows():
        row = []
        for c in LABELS:
            v = r[c]
            row.append(None if pd.isna(v) else str(v))
        for c in NUMERIC:
            row.append(sig(r[c]))
        for c in BOOLEAN:
            v = r[c]
            row.append(None if pd.isna(v) else (1 if v in (True, "True", 1) else 0))
        out["rows"].append(row)
    dst = ROOT / "docs" / "data" / "cameras.json"
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    print(f"{len(out['rows'])} cameras -> {dst.relative_to(ROOT)} ({dst.stat().st_size / 1e6:.2f} MB)")


if __name__ == "__main__":
    main()

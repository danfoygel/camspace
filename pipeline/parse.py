"""Small, forgiving parsers that turn free-text camera spec strings into numbers.

Every function returns None when it can't find a value, so callers can
fall back to another source.
"""
from __future__ import annotations

import re
from datetime import datetime

NUM = r"(\d+(?:[.,]\d+)?)"


def num(s) -> float | None:
    """First number in a string ('20,1' and '1,040,000' are both handled)."""
    if s is None:
        return None
    if isinstance(s, (int, float)):
        return float(s)
    s = str(s).strip()
    # thousands separators: 1,040,000
    if re.fullmatch(r"\d{1,3}(,\d{3})+", s.split()[0] if s.split() else ""):
        return float(s.split()[0].replace(",", ""))
    m = re.search(NUM, s)
    if not m:
        return None
    return float(m.group(1).replace(",", "."))


def year_from(s) -> int | None:
    if s is None:
        return None
    m = re.search(r"(19[89]\d|20[0-3]\d)", str(s))
    return int(m.group(1)) if m else None


def date_from(s) -> str | None:
    """'Aug 26, 2008' or '2009-04-14T00:00:00Z' -> '2008-08-26'."""
    if not s:
        return None
    s = str(s).strip()
    for fmt in ("%b %d, %Y", "%B %d, %Y", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return None


def sensor_dims(s) -> tuple[float, float] | None:
    """'1/2.3" (6.17 x 4.55 mm)' / '35.9 x 23.9 mm' -> (w, h) in mm."""
    if not s:
        return None
    m = re.search(r"(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*mm", str(s))
    if not m:
        return None
    w, h = float(m.group(1)), float(m.group(2))
    if w < h:
        w, h = h, w
    if not (1 < w < 80 and 1 < h < 60):
        return None
    return w, h


def pixel_dims(s) -> tuple[int, int] | None:
    """'3648 x 2756' -> (3648, 2756); takes the largest pair in the string."""
    if not s:
        return None
    pairs = [(int(a), int(b)) for a, b in re.findall(r"(\d{3,5})\s*[x×]\s*(\d{3,5})", str(s))]
    if not pairs:
        return None
    return max(pairs, key=lambda p: p[0] * p[1])


def range2(s, prefix: str = "") -> tuple[float, float] | None:
    """'35–140 mm' -> (35, 140); 'F2.7–5.6' -> (2.7, 5.6); '42 mm' -> (42, 42)."""
    if not s:
        return None
    s = str(s).replace(",", ".")
    m = re.search(rf"{prefix}\s*(\d+(?:\.\d+)?)\s*(?:[-–—~]|to)\s*{prefix}?\s*(\d+(?:\.\d+)?)", s, re.I)
    if m:
        a, b = float(m.group(1)), float(m.group(2))
        return (a, b) if a <= b else (b, a)
    m = re.search(rf"{prefix}\s*(\d+(?:\.\d+)?)", s, re.I)
    if m:
        a = float(m.group(1))
        return a, a
    return None


def shutter_seconds(s) -> float | None:
    """'1/1600 sec' -> 0.000625; '30 sec' -> 30; '2.5 sec' -> 2.5."""
    if not s:
        return None
    s = str(s).replace(",", ".")
    m = re.search(r"(\d+(?:\.\d+)?)\s*/\s*(\d+(?:\.\d+)?)", s)
    if m:
        d = float(m.group(2))
        return float(m.group(1)) / d if d else None
    v = num(s)
    return v if v and v > 0 else None


# Standard ISO stops at or above 1000, used to tell "12,800" (one value) from "100,200" (two values).
_ISO_STOPS = {1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 10000, 12800, 16000, 20000,
              25600, 32000, 40000, 51200, 64000, 80000, 102400, 128000, 160000, 204800, 256000, 409600,
              819200, 1638400, 3276800, 3280000, 4560000}


def _iso_numbers(s: str) -> list[float]:
    out = []
    for tok in re.findall(r"\d+(?:,\d{3})*", s):
        parts = tok.split(",")
        if len(parts) > 1 and int("".join(parts)) in _ISO_STOPS:
            out.append(float("".join(parts)))
        else:
            out += [float(p) for p in parts]
    return [x for x in out if 6 <= x <= 5_000_000]


def iso_range(s) -> tuple[float | None, float | None, float | None]:
    """ISO text -> (native_min, native_max, max_including_boost).

    Values in parentheses or after 'boost'/'expand'/'extended'/'Hi' count only
    towards the boosted maximum. Commas are list separators unless they form a
    standard ISO stop ('12,800').
    """
    if not s:
        return None, None, None
    s = str(s)
    all_nums = _iso_numbers(s)
    native = re.sub(r"\([^)]*\)", " ", s)
    native = re.split(r"boost|expand|extend|\bhi\b|\blo\b|\bh\d", native, flags=re.I)[0]
    nat = _iso_numbers(native) or all_nums
    if not all_nums:
        return None, None, None
    return min(nat), max(nat), max(all_nums)


_NAMED_RES = [(r"\b8k\b", 4320), (r"\b6k\b", 3240), (r"\b5\.?[0-9]?k\b", 2880), (r"\b(c?4k|uhd)\b", 2160),
              (r"\b2\.?[0-9]?k\b", 1440), (r"\b(1080[pi]?|full ?hd|fhd)\b", 1080), (r"\b(720p|hd)\b", 720),
              (r"\bvga\b", 480), (r"\bqvga\b", 240)]


def video_max(s) -> tuple[int | None, float | None]:
    """Movie resolutions text -> (max frame height in lines, max fps at that height)."""
    if not s:
        return None, None
    s = str(s)
    best_h, best_fps = None, None
    # one chunk per resolution so frame rates can be attributed to it
    for chunk in re.split(r",\s*(?=\d{3,5}\s*[x×])|/\s*(?=\d{3,5}\s*[x×])|;", s):
        m = re.search(r"(\d{3,5})\s*[x×]\s*(\d{3,5})", chunk)
        if m:
            h = min(int(m.group(1)), int(m.group(2)))
        else:
            h = next((v for pat, v in _NAMED_RES if re.search(pat, chunk, re.I)), None)
            if h is None:
                continue
        fps_vals = [float(x) for x in re.findall(r"(\d+(?:\.\d+)?)\s*(?=[,/)\s]*(?:fps|p\b|i\b|p/|p,|p\)))", chunk)]
        fps_vals += [float(x) for x in re.findall(r"\((\d+(?:\.\d+)?)(?:,\s*\d+(?:\.\d+)?)*\s*fps", chunk)]
        fps_vals += [float(x) for x in re.findall(r"\bat\s+(\d+(?:\.\d+)?)", chunk)]
        fps_vals = [f for f in fps_vals if 1 <= f <= 1000 and f not in (480, 576, 720, 1080, 2160)]
        fps = max(fps_vals) if fps_vals else None
        if best_h is None or h > best_h or (h == best_h and (fps or 0) > (best_fps or 0)):
            best_h, best_fps = h, fps
    return best_h, best_fps


def dims_mm(s) -> tuple[float, float, float] | None:
    """'96 x 63 x 31 mm' -> (96, 63, 31)."""
    if not s:
        return None
    m = re.search(r"(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)", str(s))
    if not m:
        return None
    vals = tuple(float(g.replace(",", ".")) for g in m.groups())
    if not all(5 <= v <= 400 for v in vals):
        return None
    return vals


def grams(s) -> float | None:
    if not s:
        return None
    m = re.search(r"(\d+(?:[.,]\d+)?)\s*g\b", str(s))
    v = float(m.group(1).replace(",", ".")) if m else num(s)
    return v if v and 20 <= v <= 6000 else None


def usd(s) -> float | None:
    """Launch price in USD from an MSRP string; None if only other currencies are given."""
    if not s:
        return None
    s = str(s)
    m = re.search(r"(?:US)?\$\s*(\d[\d,]*(?:\.\d+)?)", s)
    if m:
        v = float(m.group(1).replace(",", ""))
    elif re.fullmatch(r"\s*\d[\d,]*(?:\.\d+)?\s*", s):
        v = float(s.replace(",", ""))
    else:
        return None
    return v if 20 <= v <= 100_000 else None


def yes_no(s) -> bool | None:
    if s is None:
        return None
    if isinstance(s, (int, float)):
        return bool(s)
    t = str(s).strip().lower()
    if not t or t in ("unknown", "n/a", "?"):
        return None
    if t.startswith(("no", "none", "0", "false")):
        return False
    if t.startswith(("yes", "built", "1", "true", "optional")):
        return True
    return None

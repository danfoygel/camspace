# /// script
# requires-python = ">=3.11"
# dependencies = ["pandas>=2"]
# ///
"""Pilot: find US launch prices in archived DPReview announcement articles.

Until 2010 DPReview news URLs carried the date (news/YYMM/YYMMDDNN<slug>.asp; from 2011
news/YYYY/MM/DD/<slug>), so a camera's announcement date leads to that day's articles.
For each camera: list that day's archived articles (and the next day's) with the Wayback
CDX API, keep those whose slug contains the model code, fetch the archived page, and take
the dollar amount nearest a mention of the model. The quoted sentence is kept as evidence.

    uv run pilot/wayback_prices.py pilot/sample.csv pilot/wayback_results.csv

Requests are cached in pilot/cache/ and spaced about a second apart.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import html
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "pilot" / "cache"
UA = "camspace-research/0.1 (educational camera dataset; low request rate)"
SERIES = re.compile(
    r"\b(canon|nikon|sony|olympus|panasonic|fujifilm|fuji|samsung|casio|pentax|ricoh|kodak|sigma|toshiba|hp|"
    r"konica|minolta|leica|powershot|cyber-?shot|lumix|coolpix|finepix|exilim|optio|easyshare|dimage|photosmart|"
    r"digital|camera|zoom|eos|pen|dsc|dmc|dc)\b", re.I)
_last = 0.0


def get(url: str) -> str | None:
    global _last
    f = CACHE / (hashlib.sha1(url.encode()).hexdigest() + ".txt")
    if f.exists():
        return f.read_text(encoding="utf-8", errors="ignore")
    for attempt in range(3):
        wait = 1.2 - (time.time() - _last)
        if wait > 0:
            time.sleep(wait)
        _last = time.time()
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            body = urllib.request.urlopen(req, timeout=40).read().decode("utf-8", errors="ignore")
            CACHE.mkdir(parents=True, exist_ok=True)
            f.write_text(body, encoding="utf-8")
            return body
        except Exception as e:  # noqa: BLE001
            if "404" in str(e):
                return None
            time.sleep(3 * (attempt + 1))
    return None


def day_articles(d: dt.date) -> list[tuple[str, str]]:
    """(original_url, timestamp) of archived DPReview news articles for one day."""
    prefixes = [f"dpreview.com/news/{d:%y%m}/{d:%y%m%d}*", f"dpreview.com/news/{d:%Y/%m/%d}/*"]
    out = {}
    for p in prefixes:
        q = urllib.parse.urlencode({"url": p, "fl": "original,timestamp,statuscode", "collapse": "urlkey", "limit": 200})
        body = get(f"https://web.archive.org/cdx/search/cdx?{q}") or ""
        for line in body.splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[2] == "200":
                url = re.sub(r":80/", "/", parts[0])
                if "/print" in url or "?" in url:
                    continue
                out.setdefault(url, parts[1])
    return list(out.items())


def model_codes(name: str) -> list[str]:
    """'Panasonic Lumix DMC-FX8' -> ['fx8']; 'Canon EOS-1D Mark II N' -> ['1dmarkiin', '1d']."""
    m = SERIES.sub(" ", name.lower())
    m = re.sub(r"mark\s*", "mk", m)
    joined = re.sub(r"[^a-z0-9]", "", m)
    toks = [re.sub(r"[^a-z0-9]", "", t) for t in re.split(r"[\s/]+", m)]
    digit_toks = [t for t in toks if re.search(r"\d", t)]
    codes = [joined] + sorted(digit_toks, key=len, reverse=True)
    return [c for c in dict.fromkeys(codes) if len(c) >= 2]


def page_text(raw: str) -> str:
    raw = re.sub(r"(?is)<(script|style).*?</\1>", " ", raw)
    raw = re.sub(r"(?is)<!--.*?-->", " ", raw)
    t = html.unescape(re.sub(r"<[^>]+>", " ", raw))
    return re.sub(r"\s+", " ", t)


PRICE = re.compile(r"(?:US\s?\$|\$|USD\s?)\s?(\d{1,2}(?:,\d{3})+|\d{2,5})(?:\.\d{2})?(?!\s?(?:million|bn|billion))")


def slug_position(slug: str, codes: list[str]) -> int | None:
    """Order of this camera among the cameras named in a slug, by digit runs:
    'samsungst700pl170pl120' + 'pl120' -> 2;  'canone1a1000isa2000is' + 'a1000is' -> 1."""
    runs = [m.start() for m in re.finditer(r"\d+", slug)]
    for c in codes:
        at = slug.find(c)
        if at < 0:
            continue
        m = re.search(r"\d", c)
        start = at + (m.start() if m else 0)
        return next((k for k, r in enumerate(runs) if r == start), None)
    return None


def find_price(text: str, codes: list[str], slug_order: str | None = None) -> tuple[float | None, str | None]:
    """Dollar amount nearest a mention of the model; prefers sentences that name it."""
    flat = re.sub(r"[^a-z0-9]", "", text.lower())
    if not any(c in flat for c in codes):
        return None, None
    sentences = re.split(r"(?<=[.!?])\s+", text)
    best = None
    for i, s in enumerate(sentences):
        prices = [float(p.replace(",", "")) for p in PRICE.findall(s)]
        prices = [p for p in prices if 30 <= p <= 50_000]
        if not prices:
            continue
        # distance (in sentences) to the nearest mention of the model
        dists = [abs(i - j) for j, t in enumerate(sentences)
                 if any(c in re.sub(r"[^a-z0-9]", "", t.lower()) for c in codes)]
        if not dists:
            continue
        d = min(dists)
        # the sentence itself must talk about price/availability: this rejects page chrome such as
        # a "Latest news" sidebar ("10 accessories for under $250")
        if not re.search(r"price|priced|retail|msrp|available|availability|cost|sell|ship|\bat \$", s, re.I):
            continue
        if re.search(r"latest news|buyers' guide|just posted", s, re.I):
            continue
        score = (d,)
        pick = prices[0]
        if len(prices) > 1 and re.search(r"respectively", s, re.I) and slug_order:
            # "...retail prices of $279.99, $199.99 and $149.99 respectively": the cameras appear in
            # the same order in the article slug (e.g. samsungst700pl170pl120)
            pos = slug_position(slug_order, codes)
            if pos is not None and pos < len(prices):
                pick = prices[pos]
        if best is None or score < best[0]:
            best = (score, pick, s.strip()[:300])
    if best is None or best[0][0] > 3:
        return None, None
    return best[1], best[2]


def lookup(name: str, announced: str) -> dict:
    d0 = dt.date.fromisoformat(announced)
    codes = model_codes(name)
    tried = 0
    for d in (d0, d0 + dt.timedelta(days=1), d0 - dt.timedelta(days=1)):
        arts = day_articles(d)
        ranked = sorted(arts, key=lambda a: -max((len(c) for c in codes if c in a[0].lower().replace("-", "").replace("_", "")), default=0))
        for url, ts in ranked[:3]:
            if not any(c in url.lower().replace("-", "").replace("_", "") for c in codes):
                continue
            tried += 1
            raw = get(f"https://web.archive.org/web/{ts}id_/{url}")
            if not raw:
                continue
            slug = url.rstrip("/").split("/")[-1].lower().replace(".asp", "")
            slug_flat = re.sub(r"^\d+", "", slug.replace("-", "").replace("_", ""))
            price, evidence = find_price(page_text(raw), codes, slug_flat)
            if price:
                return {"wayback_usd": price, "article": url, "archived": ts, "evidence": evidence, "articles_tried": tried}
        if tried:
            break
    return {"wayback_usd": None, "article": None, "archived": None, "evidence": None, "articles_tried": tried}


def main(src: str, dst: str):
    sample = pd.read_csv(src)
    cams = pd.read_csv(ROOT / "data" / "cameras.csv", usecols=["id", "announced"])
    sample = sample.merge(cams, on="id", how="left")
    rows = []
    for _, r in sample.iterrows():
        res = {"id": r["id"], "name": r["name"], "year": r["year"], "set": r.get("set")}
        if isinstance(r["announced"], str):
            res.update(lookup(r["name"], r["announced"]))
        print(f"{r['name']:32s} {res.get('wayback_usd')}  {res.get('article') or ''}", flush=True)
        rows.append(res)
    pd.DataFrame(rows).to_csv(dst, index=False)


if __name__ == "__main__":
    main(*sys.argv[1:3])

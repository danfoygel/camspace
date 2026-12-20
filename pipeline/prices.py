"""Launch-price helpers: currency conversion and inflation adjustment.

Reference data (fetched by pipeline/fetch_reference.sh into data/ref/):
  cpi_usa.json             World Bank FP.CPI.TOTL, US consumer price index (2010 = 100), annual
  ecb_USD_per_EUR.csv      ECB annual average USD per EUR
  ecb_GBP_per_EUR.csv      ECB annual average GBP per EUR

European launch prices include VAT and are usually set higher than US prices, so a plain
exchange-rate conversion overstates them. `calibrate()` measures the typical ratio from
cameras whose MSRP lists both a $ and a £/€ price, and `to_usd()` applies it.
"""
from __future__ import annotations

import csv
import json
import re
import statistics
from pathlib import Path

REF = Path(__file__).resolve().parent.parent / "data" / "ref"
CPI_BASE_YEAR = 2024


def _ecb(cur: str) -> dict[int, float]:
    with open(REF / f"ecb_{cur}_per_EUR.csv", encoding="utf-8") as f:
        return {int(r["TIME_PERIOD"]): float(r["OBS_VALUE"]) for r in csv.DictReader(f)}


def _cpi() -> dict[int, float]:
    d = json.loads((REF / "cpi_usa.json").read_text())
    return {int(r["date"]): r["value"] for r in d[1] if r["value"] is not None}


USD_PER_EUR = _ecb("USD")
GBP_PER_EUR = _ecb("GBP")
CPI = _cpi()
# US launch price / (European price converted at the market rate); replaced by calibrate()
FACTOR = {"EUR": 0.82, "GBP": 0.80}


def usd_per(cur: str, year: int) -> float | None:
    """Market rate: US dollars per unit of `cur` in `year` (clamped to the ECB series, 1999+)."""
    if cur == "USD":
        return 1.0
    y = min(max(year or 2010, min(USD_PER_EUR)), max(USD_PER_EUR))
    if cur == "EUR":
        return USD_PER_EUR[y]
    if cur == "GBP":
        return USD_PER_EUR[y] / GBP_PER_EUR[y]
    return None


def local_price(s) -> tuple[float, str] | None:
    """First £ or € amount in an MSRP string: '£129 / €149' -> (129.0, 'GBP')."""
    if not s:
        return None
    m = re.search(r"([£€])\s*(\d[\d,]*(?:\.\d+)?)", str(s))
    if not m:
        return None
    return float(m.group(2).replace(",", "")), {"£": "GBP", "€": "EUR"}[m.group(1)]


def calibrate(pairs: list[tuple[float, float, str, int]]) -> dict[str, float]:
    """pairs: (usd, local_amount, currency, year) from MSRP strings that list both."""
    for cur in ("EUR", "GBP"):
        ratios = [u / (v * usd_per(c, y)) for u, v, c, y in pairs if c == cur and v]
        if len(ratios) >= 10:
            FACTOR[cur] = round(statistics.median(ratios), 3)
    return dict(FACTOR)


def to_usd(amount: float, cur: str, year: int) -> float | None:
    """Estimated US launch price for a launch price in another currency."""
    rate = usd_per(cur, year)
    if rate is None or amount is None:
        return None
    return round(amount * rate * FACTOR.get(cur, 1.0), 2)


def real_usd(usd: float | None, year: int | None) -> float | None:
    """Nominal US dollars in `year` -> constant CPI_BASE_YEAR dollars."""
    if usd is None or year is None:
        return None
    y = min(int(year), max(CPI))
    if y not in CPI:
        return None
    return round(usd * CPI[CPI_BASE_YEAR] / CPI[y], 0)

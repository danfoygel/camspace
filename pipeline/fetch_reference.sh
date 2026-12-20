#!/usr/bin/env bash
# Fetch reference data for price conversion into data/ref/ (small; committed with the repo).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data/ref
curl -sfL "https://api.worldbank.org/v2/country/USA/indicator/FP.CPI.TOTL?format=json&per_page=200&date=1990:2030" -o data/ref/cpi_usa.json
for c in USD GBP; do
  curl -sfL "https://data-api.ecb.europa.eu/service/data/EXR/A.$c.EUR.SP00.A?format=csvdata" -o "data/ref/ecb_${c}_per_EUR.csv"
done
echo "data/ref updated"

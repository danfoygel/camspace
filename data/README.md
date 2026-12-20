# Camera specifications dataset

About 3,800 digital still cameras from 1994–2025. They come from five open sources, merged into
one row per camera with numeric, embedding-ready features.

| file | what |
|---|---|
| `cameras.csv` | the dataset, one row per camera (list fields joined with `; `) |
| `cameras.json` | the same rows as a JSON array, for the web page |
| `coverage.md` | row counts per source, field completeness, cameras per category, year and brand |
| `merge_conflicts.csv` | merged cameras whose sources disagree a lot, kept for auditing |
| `prices_extra.csv` | hand-checked launch prices from other sources (Wikidata, archived DPReview announcements), each with its source |
| `ref/` | US CPI (World Bank) and ECB EUR/GBP exchange rates used for price conversion |
| `raw/` | upstream repositories at pinned commits (git-ignored; see below) |

## Rebuild

```bash
pipeline/fetch_sources.sh            # clone the sources at the pinned commits into data/raw/
pipeline/fetch_reference.sh          # refresh CPI and exchange rates in data/ref/ (optional; committed)
uv run pipeline/build_dataset.py     # parse, merge, write data/cameras.*
uv run pipeline/export_web.py        # compact copy for the web page: docs/data/cameras.json
```

`UPDATE=1 pipeline/fetch_sources.sh` moves every source to its latest commit. After that,
update the pins in the script.

## Sources

Each one is listed in order of precedence. A later source only fills fields that are still empty.

| key | source | covers | license |
|---|---|---|---|
| `opd` | [open-product-data/digital-cameras](https://github.com/open-product-data/digital-cameras) | 2,584 cameras, 1994–2025, about 90 spec fields; derived from DPReview's product database | none stated |
| `cdb` | [imigueldiaz/cameras_db](https://github.com/imigueldiaz/cameras_db) | 3,798 cameras, 1994–2022, more small brands; scraped from digicamdb.com | GPL-3.0 |
| `jw` | [jwillmer/dslr-model-spec-db](https://github.com/jwillmer/dslr-model-spec-db) | about 500 DSLR/mirrorless bodies (2014–17); enrich only | GPL-3.0 |
| `mvg` | [openMVG/CameraSensorSizeDatabase](https://github.com/openMVG/CameraSensorSizeDatabase) | sensor size and pixel dimensions; enrich only | MIT |
| `lensfun` | [lensfun](https://github.com/lensfun/lensfun) camera list | lens mount and crop factor; enrich only | CC BY-SA 3.0 |

Specs are facts, but some of these collections carry licenses or come from commercial sites. So any
published page should credit all five, and the license question needs a decision before the data
is redistributed.

The original sites (DPReview, digicamdb) now block automated access with bot checks, so this
project uses only the existing open snapshots and does not scrape.

## How cameras are matched

The matcher normalises names to a `brand|model` key, with regional aliases from the sources
(e.g. *PowerShot SD1000 = Digital IXUS 70*). If no exact key matches, it tries a looser key that
drops series names and model-code prefixes that only some sources use (*Cyber-shot DSC-RX100 II ≈ RX100 II*,
*OM-D E-M5 Mark II ≈ E-M5 II*, *Lumix DC-GH5 ≈ GH5*). Any match must also agree on year within ±1,
which keeps apart reused names such as the 2000 and 2011 *PowerShot S100*.

## Columns

**Identity and labels.** Use these for colouring, search and tooltips. They're descriptive, so they aren't meant
as embedding features.

| column | meaning |
|---|---|
| `id`, `brand`, `model`, `name`, `aliases` | identity; aliases are regional or alternative names |
| `category` | DSLR, Mirrorless, Large-sensor compact, Bridge / superzoom, Compact, Ultracompact, Rugged / waterproof, Action / 360; derived from body type, lens and sensor |
| `body_type` | DPReview body type when known |
| `sensor_format` | Medium format, Full frame, APS-H, APS-C, Four Thirds, 1", 2/3"–1/1.7", Small; from crop factor |
| `sensor_type` | CCD, CMOS, BSI-CMOS, Stacked CMOS, Foveon, Other |
| `lens_mount` | lens mount for interchangeable-lens cameras |
| `award` | DPReview award: Gold, Silver, No award (from 2009); Highly Recommended, Recommended, Above Average, Average, Below Average (before 2009) |

**Numeric and boolean features.**

| column | unit / values |
|---|---|
| `year`, `announced` | announcement year; exact date when known |
| `msrp_usd` | launch price in US dollars (sparse, see below) |
| `msrp_usd_2024` | the same price in constant 2024 dollars (US CPI); 2025 prices are left as is |
| `msrp_source` | where the price came from: `opd`, `opd (GBP→USD)`, a Wikidata ID or a DPReview article URL |
| `sensor_w_mm`, `sensor_h_mm`, `sensor_area_mm2`, `crop_factor` | sensor geometry; crop factor is relative to 36×24 mm |
| `megapixels`, `pixel_pitch_um` | effective resolution; pixel pitch in µm |
| `iso_min`, `iso_max`, `iso_max_boost` | native ISO range; maximum including boosted modes |
| `interchangeable_lens` | true for DSLR, mirrorless and rangefinder bodies |
| `focal_wide_mm`, `focal_tele_mm`, `zoom_ratio` | built-in lens, 35 mm-equivalent (fixed-lens cameras only) |
| `aperture_wide`, `aperture_tele` | built-in lens maximum aperture (f-number) |
| `weight_g` | grams |
| `width_mm`, `height_mm`, `depth_mm`, `volume_cm3` | body size; volume is the bounding box |
| `screen_in`, `screen_dots` | rear screen diagonal (inches) and resolution (dots) |
| `screen_articulated` | fixed, tilting, fully-articulated |
| `touchscreen` | boolean |
| `viewfinder`, `has_viewfinder`, `evf` | none, optical (tunnel/rangefinder), optical-ttl (SLR), electronic |
| `shutter_fastest_s`, `shutter_slowest_s` | seconds (e.g. 1/4000 → 0.00025) |
| `burst_fps`, `af_points` | continuous shooting rate; number of AF points |
| `raw` | shoots raw files |
| `stabilization` | none, optical, sensor-shift, digital |
| `weather_sealed` | no, sealed, waterproof |
| `builtin_flash`, `hotshoe` | boolean |
| `video_lines`, `video_fps` | best video mode: frame height (0 = no video) and its frame rate |
| `wifi`, `gps`, `hdmi`, `mic_port` | boolean |
| `battery_aa`, `battery_cipa` | runs on AA cells; CIPA shots per charge |
| `review_score` | DPReview overall review score, 0–100 (426 cameras, 2008–2025) |
| `award_level` | both award systems on one approximate scale: 4 = Gold / Highly Recommended, 3 = Silver / Recommended, 2 = Above Average / No award, 1 = Average, 0 = Below Average (668 cameras) |

`sources` lists the sources that contributed to each row; `source_urls` links to their pages.

## Known gaps and caveats

- **Price is sparse.** 610 cameras (16%) have a launch price. Almost all come from `opd`,
  which has prices only for cameras announced in 2011 or later (about 75% of its 2012+
  cameras). 16 of them were listed only in £ or €. Those are converted at the ECB rate for the
  launch year and then scaled by the typical US/European price ratio, measured from cameras
  listing both (about 0.78 for €, 0.80 for £), because European prices include VAT. Only 12
  cameras from before 2012 have a price. See `pilot/RESULTS.md` for options to fill that gap.
- **Recent years are thin.** After 2022, only `opd` contributes, about 25 cameras a year. The
  real number of new models is higher, and phones and film cameras aren't included at all.
- **Weight isn't always measured the same way.** DPReview weights include batteries, while
  digicamdb's often don't (typically 40–100 g less). Cameras that come only from `cdb`
  (about 1,250, mostly older compacts from small brands) may read light.
- **Missing doesn't mean "no".** Booleans like `wifi`, `gps` and `mic_port` are empty when a
  source didn't say, which for older cameras usually means the feature is absent. The visualizer
  should decide how to impute these.
- **Reviews cover few cameras, and not evenly.** Only cameras DPReview fully reviewed have a
  score (11%) or award (17%), mostly interchangeable-lens and enthusiast models. Scores and awards
  were likely judged against a camera's peers at the time, so they don't compare well across eras
  or camera types, and the mapping between the two award systems is approximate. DPReview's review
  text (summaries, conclusions) is left out on purpose: it is their copyrighted writing.
- Sparse fields (under 50% filled): `burst_fps`, `af_points`, `screen_articulated`,
  `video_fps`, `wifi`, `gps`, `mic_port`, `battery_cipa`, `lens_mount`, `msrp_usd`.
- Values outside plausible ranges are treated as parse errors and dropped (see `VALID` in
  `pipeline/build_dataset.py`).

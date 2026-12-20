# Camspace

An interactive way to learn how **embeddings** work, using about 3,800 digital cameras (1994–2025)
described by hand-made features: sensor size, megapixels, weight, zoom, price and so on.

The page lays the cameras out in 2-D and lets you change:

- **the algorithm**: PCA, t-SNE, UMAP, or two raw features as a baseline
- **its settings**: perplexity, neighbours, minimum distance, initialization, random seed
- **which cameras**: year range, only cameras with a known price
- **which features**, and whether each one is log-transformed
- **preprocessing**: how missing values are handled, and how features are scaled

Each run reports **neighbours kept**: of each camera's 10 nearest neighbours in feature space,
the share that are also among its 10 nearest on the map. Click a camera to see those neighbours
linked on the plot.

## Layout

| path | what |
|---|---|
| `docs/` | the static site, served by GitHub Pages (no build step) |
| `docs/js/features.js` | feature definitions and the preprocessing pipeline |
| `docs/js/embed-worker.js` | PCA, Barnes-Hut t-SNE and UMAP ([umap-js](https://github.com/PAIR-code/umap-js)) in a Web Worker |
| `docs/js/plot.js`, `docs/js/app.js` | canvas scatter plot and UI |
| `data/` | the merged dataset, with a data dictionary in [`data/README.md`](data/README.md) |
| `pipeline/` | scripts that fetch the open sources and build the dataset |
| `pilot/` | the launch-price pilot (Wayback Machine vs AI recall), see [`pilot/RESULTS.md`](pilot/RESULTS.md) |

## Run locally

```bash
python3 -m http.server 8765 --directory docs
```

Then open http://localhost:8765.

## Rebuild the data

```bash
pipeline/fetch_sources.sh
uv run pipeline/build_dataset.py
uv run pipeline/export_web.py
```

## Publish on GitHub Pages

Push the repository to GitHub. Then, under **Settings → Pages**, choose "Deploy from a branch",
select branch `main` and folder `/docs`.

## Data sources and credits

[Open Product Data](https://github.com/open-product-data/digital-cameras) (from DPReview),
[cameras_db](https://github.com/imigueldiaz/cameras_db) (from digicamdb.com, GPL-3.0),
[dslr-model-spec-db](https://github.com/jwillmer/dslr-model-spec-db) (GPL-3.0),
[openMVG CameraSensorSizeDatabase](https://github.com/openMVG/CameraSensorSizeDatabase) (MIT),
[lensfun](https://github.com/lensfun/lensfun) (CC BY-SA 3.0), Wikidata, ECB exchange rates,
and World Bank US CPI.

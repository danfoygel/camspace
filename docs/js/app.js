import { FEATURES, FEATURE_BY_KEY, PRESETS, completeness, buildMatrix, knn, featureValue } from "./features.js";
import { Scatter, procrustes } from "./plot.js";

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ state

const state = {
  cams: [],
  method: "umap",
  features: new Map(), // key -> { on, log }
  matrix: null,        // last buildMatrix result
  Y: null,             // last finished layout (Float32Array, rows of matrix)
  layoutRows: null,    // camera indices for Y
  info: null,
  selected: -1,        // camera index
  colorBy: "type3",
  brand: "Canon",
  hiddenGroups: new Set(),
  running: false,
};

const ABOUT = {
  pca: `<p><strong>PCA</strong> rotates the feature space and keeps the two directions with the most spread.
    It is linear, so the axes mean something (see the loadings below) and distances are roughly faithful,
    but curved or clustered structure gets squashed together.</p>`,
  tsne: `<p><strong>t-SNE</strong> places cameras so that each one keeps its nearest neighbours nearby.
    Clusters are usually real, but the <em>space between</em> clusters and their sizes mean little. Perplexity
    is roughly “how many neighbours count”: low values fracture the map, high values smooth it.</p>`,
  umap: `<p><strong>UMAP</strong> builds a neighbour graph and lays it out in 2-D. Like t-SNE it trusts local
    neighbourhoods; it often keeps a bit more of the large-scale arrangement. <em>Neighbors</em> trades local
    detail for global shape; <em>min distance</em> controls how tightly points pack.</p>`,
  axes: `<p><strong>Two features, no embedding.</strong> A plain scatter of two (scaled) features: the baseline
    every embedding is trying to beat. Anything the other methods separate that these two axes can’t is
    coming from the other features.</p>`,
};

// ------------------------------------------------------------------ colours

function cssVar(name) {
  return getComputedStyle(document.body).getPropertyValue(name).trim();
}
function seqRamp() {
  return cssVar("--seq").split(/\s+/).filter(Boolean);
}

const GROUPINGS = {
  type3: {
    label: "Camera type",
    groups: ["Interchangeable lens", "Bridge / large-sensor compact", "Compact"],
    of: (c) => (c.category === "DSLR" || c.category === "Mirrorless" ? 0
      : c.category === "Bridge / superzoom" || c.category === "Large-sensor compact" ? 1 : 2),
  },
  lens3: {
    label: "Lens system",
    groups: ["DSLR", "Mirrorless", "Fixed lens"],
    of: (c) => (c.category === "DSLR" ? 0 : c.category === "Mirrorless" ? 1 : 2),
  },
};

const SEQ = {
  year: { label: "Year", get: (c) => c.year, log: false, fmt: (v) => String(Math.round(v)) },
  price: { label: "Launch price (2024 $)", get: (c) => c.msrp_usd_2024, log: true, fmt: fmtMoney },
  sensor: { label: "Sensor area", get: (c) => c.sensor_area_mm2, log: true, fmt: (v) => `${fmtNum(v)} mm²` },
  review: { label: "DPReview score", get: (c) => c.review_score, log: false, fmt: (v) => String(Math.round(v)), noClip: true },
  award: { label: "DPReview award level", get: (c) => c.award_level, log: false, noClip: true,
    fmt: (v) => ["Below Average", "Average", "Above Avg. / No award", "Silver / Recommended", "Gold / Highly Rec."][Math.round(v)] ?? String(v) },
};

function colorOptions() {
  const opts = [
    ["type3", "Camera type (3 groups)"],
    ["lens3", "Lens system (3 groups)"],
    ["year", "Year"],
    ["price", "Launch price (2024 $)"],
    ["sensor", "Sensor size"],
    ["review", "DPReview score"],
    ["award", "DPReview award level"],
    ["brand", "Brand (highlight one)"],
  ];
  const own = ["year", "msrp_usd_2024", "sensor_area_mm2", "review_score", "award_level"];
  for (const f of FEATURES) if (f.kind === "num" && !own.includes(f.key)) opts.push([`f:${f.key}`, `Feature: ${f.label}`]);
  return opts;
}

/** Returns { colors[], dim Uint8Array, order[], legend } for the rows currently plotted. */
function computeColors(rows) {
  const n = rows.length;
  const colors = new Array(n);
  const dim = new Uint8Array(n);
  const other = cssVar("--other");
  const series = [cssVar("--series-1"), cssVar("--series-2"), cssVar("--series-3")];
  let legend;
  const cb = state.colorBy;

  if (GROUPINGS[cb]) {
    const g = GROUPINGS[cb];
    const counts = [0, 0, 0];
    rows.forEach((ci, i) => {
      const k = g.of(state.cams[ci]);
      counts[k]++;
      colors[i] = series[k];
      if (state.hiddenGroups.has(`${cb}:${k}`)) dim[i] = 1;
    });
    legend = { kind: "cat", title: g.label, items: g.groups.map((name, k) => ({ name, color: series[k], count: counts[k], key: `${cb}:${k}` })) };
  } else if (cb === "brand") {
    let count = 0;
    rows.forEach((ci, i) => {
      const hit = state.cams[ci].brand === state.brand;
      colors[i] = hit ? series[0] : other;
      if (hit) count++;
    });
    legend = { kind: "cat", title: "Brand", items: [{ name: state.brand, color: series[0], count }, { name: "Other brands", color: other, count: n - count }] };
  } else {
    let spec = SEQ[cb];
    if (!spec && cb.startsWith("f:")) {
      const f = FEATURE_BY_KEY[cb.slice(2)];
      spec = { label: f.label, get: (c) => featureValue(c, f), log: !!f.log, fmt: fmtNum };
    }
    const ramp = seqRamp();
    const vals = rows.map((ci) => spec.get(state.cams[ci]));
    const tr = (v) => (spec.log ? Math.log10(Math.max(v, 1e-9)) : v);
    const present = vals.filter((v) => v != null).map(tr).sort((a, b) => a - b);
    // clip to the 2nd-98th percentile so outliers don't wash out the ramp (not for short ordinal scales)
    const lo = (spec.noClip ? present[0] : present[Math.floor(present.length * 0.02)]) ?? 0;
    const hi = (spec.noClip ? present[present.length - 1] : present[Math.ceil(present.length * 0.98) - 1]) ?? 1;
    let missing = 0;
    vals.forEach((v, i) => {
      if (v == null) { colors[i] = other; missing++; return; }
      const t = Math.min(1, Math.max(0, (tr(v) - lo) / (hi - lo || 1)));
      colors[i] = ramp[Math.round(t * (ramp.length - 1))];
    });
    const inv = (t) => (spec.log ? 10 ** t : t);
    legend = { kind: "seq", title: spec.label, ramp, lo: spec.fmt(inv(lo)), hi: spec.fmt(inv(hi)), missing, other };
  }
  // draw order: grey/dimmed first, so coloured points sit on top
  const order = [...Array(n).keys()].sort((a, b) => (colors[a] === other) - (colors[b] === other)).reverse();
  return { colors, dim, order, legend };
}

function renderLegend(legend) {
  const el = $("legend");
  el.replaceChildren();
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = legend.title;
  el.append(title);
  if (legend.kind === "cat") {
    for (const it of legend.items) {
      const row = document.createElement("div");
      row.className = "item" + (it.key && state.hiddenGroups.has(it.key) ? " off" : "");
      const dot = document.createElement("span");
      dot.className = "dot"; dot.style.background = it.color;
      const name = document.createElement("span"); name.textContent = it.name;
      const count = document.createElement("span"); count.className = "count"; count.textContent = it.count.toLocaleString();
      row.append(dot, name, count);
      if (it.key) {
        row.title = "Click to dim / undim";
        row.addEventListener("click", () => {
          state.hiddenGroups.has(it.key) ? state.hiddenGroups.delete(it.key) : state.hiddenGroups.add(it.key);
          recolor();
        });
      }
      el.append(row);
    }
  } else {
    const ramp = document.createElement("div");
    ramp.className = "ramp";
    ramp.style.background = `linear-gradient(to right, ${legend.ramp.join(",")})`;
    const ends = document.createElement("div");
    ends.className = "ends";
    const a = document.createElement("span"); a.textContent = legend.lo;
    const b = document.createElement("span"); b.textContent = legend.hi;
    ends.append(a, b);
    el.append(ramp, ends);
    if (legend.missing) {
      const row = document.createElement("div");
      row.className = "item";
      const dot = document.createElement("span"); dot.className = "dot"; dot.style.background = legend.other;
      const name = document.createElement("span"); name.textContent = "No data";
      const count = document.createElement("span"); count.className = "count"; count.textContent = legend.missing.toLocaleString();
      row.append(dot, name, count);
      el.append(row);
    }
  }
}

// ------------------------------------------------------------------ formatting

function fmtNum(v) {
  if (v == null) return "–";
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${Math.round(v / 1e3)}k`;
  if (a >= 100) return Math.round(v).toLocaleString();
  if (a >= 10) return v.toFixed(1).replace(/\.0$/, "");
  return v.toPrecision(2);
}
function fmtMoney(v) { return v == null ? "–" : `$${Math.round(v).toLocaleString()}`; }
function fmtShutter(v) { return v == null ? "–" : v >= 1 ? `${fmtNum(v)} s` : `1/${Math.round(1 / v)} s`; }

const SPEC_ROWS = [
  ["Year", (c) => c.year ?? "–"],
  ["Category", (c) => c.category ?? "–"],
  ["Launch price", (c) => (c.msrp_usd == null ? "–" : `${fmtMoney(c.msrp_usd)} (${fmtMoney(c.msrp_usd_2024)} in 2024 $)`)],
  ["Sensor", (c) => (c.sensor_format ? `${c.sensor_format}, ${fmtNum(c.sensor_area_mm2)} mm²` : "–")],
  ["Megapixels", (c) => fmtNum(c.megapixels)],
  ["Lens", (c) => (c.interchangeable_lens ? c.lens_mount || "Interchangeable" : c.focal_wide_mm ? `${fmtNum(c.focal_wide_mm)}–${fmtNum(c.focal_tele_mm)} mm (${fmtNum(c.zoom_ratio)}×)` : "–")],
  ["Weight", (c) => (c.weight_g == null ? "–" : `${fmtNum(c.weight_g)} g`)],
  ["Volume", (c) => (c.volume_cm3 == null ? "–" : `${fmtNum(c.volume_cm3)} cm³`)],
  ["Viewfinder", (c) => c.viewfinder ?? "–"],
  ["Max ISO", (c) => (c.iso_max == null ? "–" : Math.round(c.iso_max).toLocaleString())],
  ["Fastest shutter", (c) => fmtShutter(c.shutter_fastest_s)],
  ["DPReview", (c) => (c.review_score == null && c.award == null ? "not reviewed" : [c.review_score != null ? `${Math.round(c.review_score)}/100` : null, c.award].filter(Boolean).join(", "))],
  ["Video", (c) => (c.video_lines == null ? "–" : c.video_lines === 0 ? "none" : `${c.video_lines}p${c.video_fps ? " @ " + fmtNum(c.video_fps) : ""}`)],
];

// ------------------------------------------------------------------ controls

function buildFeatureList() {
  const comp = completeness(state.cams);
  PRESETS.dense.features = FEATURES.filter((f) => comp[f.key] >= 0.8).map((f) => f.key);
  const root = $("feature-list");
  root.replaceChildren();
  const groups = [...new Set(FEATURES.map((f) => f.group))];
  for (const g of groups) {
    const box = document.createElement("div");
    box.className = "fgroup";
    const h = document.createElement("h3"); h.textContent = g;
    box.append(h);
    for (const f of FEATURES.filter((x) => x.group === g)) {
      const row = document.createElement("div");
      row.className = "feat";
      const on = document.createElement("input");
      on.type = "checkbox"; on.id = `f-${f.key}`; on.dataset.key = f.key;
      const name = document.createElement("label");
      name.className = "name"; name.htmlFor = on.id; name.textContent = f.label;
      name.title = `${f.label}: ${Math.round(comp[f.key] * 100)}% of cameras have a value`;
      const bar = document.createElement("div");
      bar.className = "bar"; bar.title = name.title;
      const fill = document.createElement("span"); fill.style.width = `${Math.round(comp[f.key] * 100)}%`;
      bar.append(fill);
      const logWrap = document.createElement("label");
      logWrap.className = "log";
      if (f.kind === "num") {
        const lg = document.createElement("input");
        lg.type = "checkbox"; lg.checked = !!f.log; lg.dataset.logKey = f.key;
        lg.setAttribute("aria-label", `Log-transform ${f.label}`);
        logWrap.append(lg, document.createTextNode("log"));
      }
      row.append(on, name, bar, logWrap);
      box.append(row);
      state.features.set(f.key, { on: false, log: !!f.log });
    }
    root.append(box);
  }
  root.addEventListener("change", (e) => {
    const t = e.target;
    if (t.dataset.key) state.features.get(t.dataset.key).on = t.checked;
    if (t.dataset.logKey) state.features.get(t.dataset.logKey).log = t.checked;
    $("preset").value = "";
    schedule();
  });
}

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  for (const [key, s] of state.features) {
    s.on = p.features.includes(key);
    $(`f-${key}`).checked = s.on;
  }
  $("year-from").value = p.yearFrom || 1994;
  $("year-to").value = 2025;
  $("price-only").checked = false;
}

function selectedFeatures() {
  return [...state.features].filter(([, s]) => s.on).map(([key, s]) => ({ key, log: s.log }));
}

function showParams() {
  document.querySelectorAll(".params").forEach((el) => {
    el.classList.toggle("on", el.dataset.for.split(" ").includes(state.method));
  });
}

function fillAxisSelects(columns) {
  for (const id of ["axis-x", "axis-y"]) {
    const sel = $(id);
    const prev = sel.value;
    sel.replaceChildren(...columns.map((c, i) => new Option(c, String(i))));
    if (prev !== "" && +prev < columns.length) sel.value = prev;
    else sel.value = String(id === "axis-x" ? 0 : Math.min(1, columns.length - 1));
  }
}

// ------------------------------------------------------------------ run

let timer = null;
function schedule(delay = 250) {
  clearTimeout(timer);
  timer = setTimeout(run, delay);
}

let worker = null;
let runId = 0;

function run() {
  const feats = selectedFeatures();
  const opts = {
    features: feats,
    missing: $("missing").value,
    scaling: $("scaling").value,
    yearFrom: +$("year-from").value || 1994,
    yearTo: +$("year-to").value || 2025,
    priceOnly: $("price-only").checked,
  };
  if (!feats.length) return showEmpty("Pick at least one feature.");
  const M = buildMatrix(state.cams, opts);
  if (M.n < 10) return showEmpty(`Only ${M.n} cameras are left after filtering${opts.missing === "drop" ? " and dropping incomplete ones" : ""}. Loosen the filters or fill missing values instead of dropping.`);
  $("empty").hidden = true;
  fillAxisSelects(M.columns);
  if (state.method === "axes" && M.d < 2) return showEmpty("Pick at least two features for a two-feature plot.");
  state.matrix = M;

  const params = {
    perplexity: +$("perplexity").value,
    init: $("tsne-init").value,
    nNeighbors: +$("nn").value,
    minDist: +$("mindist").value,
    seed: +$("seed").value || 1,
    xCol: +$("axis-x").value,
    yCol: +$("axis-y").value,
    iterations: 750,
  };

  worker?.terminate();
  worker = new Worker(new URL("./embed-worker.js", import.meta.url), { type: "module" });
  const id = ++runId;
  const method = state.method;
  const prevY = state.Y, prevRows = state.layoutRows;
  const align = method === "tsne" || method === "umap"; // their rotation is arbitrary; PCA's and raw axes' are not
  const pairs = [];
  if (align && prevY) {
    const where = new Map(prevRows.map((ci, i) => [ci, i]));
    M.rows.forEach((ci, j) => { if (where.has(ci)) pairs.push([where.get(ci), j]); });
  }
  const sameRows = prevRows && prevRows.length === M.rows.length && prevRows.every((v, i) => v === M.rows[i]);
  state.running = true;
  setStatus(M, null);
  $("progress").hidden = method === "pca" || method === "axes";
  setProgress(0);
  let shown = false; // has this run put its own points on the plot yet?
  const show = (Y, opts) => {
    if (!shown) { state.colorsFor = M.rows; recolor(false); shown = true; }
    plot.setPositions(Y, opts);
  };

  worker.onmessage = (ev) => {
    if (id !== runId) return;
    const msg = ev.data;
    if (msg.type === "progress") {
      let Y = normalize(msg.Y);
      if (pairs.length) Y = procrustes(prevY, Y, pairs);
      if (!shown && !sameRows) { plot.selected = -1; plot.links = []; }
      show(Y, { animate: false });
      plot.fit(); plot.draw();
      setProgress(msg.iter / msg.total);
    } else if (msg.type === "done") {
      let Y = normalize(msg.Y);
      if (pairs.length) Y = procrustes(prevY, Y, pairs);
      const tween = sameRows && !shown; // animate between algorithms when the cameras are the same
      state.Y = Y; state.layoutRows = M.rows; state.info = msg.info; state.running = false;
      show(Y, { animate: tween, fit: true });
      if (!tween) { plot.fit(); plot.draw(); }
      $("progress").hidden = true;
      setStatus(M, msg.info);
      renderAbout(M, msg.info);
      updateSelection();
    } else if (msg.type === "error") {
      state.running = false;
      $("progress").hidden = true;
      showEmpty(`Something went wrong: ${msg.message}`);
    }
  };
  worker.postMessage({ method, X: M.X, n: M.n, d: M.d, params });
}

/** Centre a layout and scale it to unit RMS radius, so layouts from different methods are comparable. */
function normalize(Y) {
  const n = Y.length / 2;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += Y[2 * i]; my += Y[2 * i + 1]; }
  mx /= n; my /= n;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (Y[2 * i] - mx) ** 2 + (Y[2 * i + 1] - my) ** 2;
  const s = Math.sqrt(ss / n) || 1;
  const out = new Float32Array(Y.length);
  for (let i = 0; i < n; i++) { out[2 * i] = (Y[2 * i] - mx) / s; out[2 * i + 1] = (Y[2 * i + 1] - my) / s; }
  return out;
}

function showEmpty(text) {
  const el = $("empty");
  el.textContent = text;
  el.hidden = false;
  plot.setPositions(new Float32Array(0), { animate: false });
  $("legend").replaceChildren();
  $("status").textContent = "";
}

function setProgress(f) {
  $("progress").firstElementChild.style.width = `${Math.round(f * 100)}%`;
}

function setStatus(M, info) {
  const parts = [`${M.n.toLocaleString()} cameras`, `${M.d} dimensions`];
  if (M.steps.afterMissing < M.steps.afterFilter) parts.push(`${(M.steps.afterFilter - M.steps.afterMissing).toLocaleString()} dropped as incomplete`);
  if (info) {
    if (info.preservation != null) parts.push(`neighbours kept: ${Math.round(info.preservation * 100)}%`);
    parts.push(`${info.seconds.toFixed(1)} s`);
  } else parts.push("computing…");
  $("status").textContent = parts.join(" · ");
  $("status").title = "Neighbours kept: of each camera’s 10 nearest neighbours in feature space, the share that are also among its 10 nearest on the map (sampled).";
}

function recolor(draw = true) {
  const rows = state.colorsFor || [];
  const { colors, dim, order, legend } = computeColors(rows);
  plot.colors = colors; plot.dim = dim; plot.order = order;
  renderLegend(legend);
  if (draw) plot.draw();
}

// ------------------------------------------------------------------ panels

function renderAbout(M, info) {
  $("about").innerHTML = ABOUT[state.method];
  const box = $("pca-loadings");
  box.replaceChildren();
  if (state.method === "pca" && info.loadings) {
    const p = document.createElement("p");
    p.textContent = `PC1 explains ${(info.explained[0] * 100).toFixed(0)}% of the variance and PC2 ${(info.explained[1] * 100).toFixed(0)}%. The features that drive each axis:`;
    box.append(p);
    const grid = document.createElement("div");
    grid.className = "loadings";
    info.loadings.forEach((vec, k) => {
      const col = document.createElement("div");
      const h = document.createElement("h3");
      h.textContent = k === 0 ? "PC1 (horizontal)" : "PC2 (vertical)";
      col.append(h);
      const top = vec.map((v, j) => [j, v]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 6);
      for (const [j, v] of top) {
        const row = document.createElement("div"); row.className = "lrow";
        const name = document.createElement("span"); name.className = "name"; name.textContent = M.columns[j]; name.title = `${M.columns[j]}: ${v.toFixed(2)}`;
        const bar = document.createElement("div"); bar.className = "lbar";
        const s = document.createElement("span");
        const w = Math.min(50, Math.abs(v) * 50);
        if (v >= 0) { s.style.left = "50%"; s.style.width = `${w}%`; } else { s.className = "neg"; s.style.left = `${50 - w}%`; s.style.width = `${w}%`; }
        bar.append(s);
        row.append(name, bar);
        col.append(row);
      }
      grid.append(col);
    });
    box.append(grid);
  } else if (state.method === "axes") {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = `X: ${M.columns[+$("axis-x").value]} · Y: ${M.columns[+$("axis-y").value]} (after scaling).`;
    box.append(p);
  }
}

function updateSelection() {
  const el = $("selection");
  const M = state.matrix;
  if (state.selected < 0 || !M || !state.Y) { plot.selected = -1; plot.links = []; plot.draw(); return; }
  const r = M.rows.indexOf(state.selected);
  const cam = state.cams[state.selected];
  el.replaceChildren();
  const t = document.createElement("p"); t.className = "sel-title"; t.textContent = cam.name;
  el.append(t);
  if (r < 0) {
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = "This camera isn’t on the current map (filtered out or dropped for missing values).";
    el.append(p);
    plot.selected = -1; plot.links = []; plot.draw();
    return;
  }
  const specs = document.createElement("div"); specs.className = "specs";
  for (const [k, f] of SPEC_ROWS) {
    const d = document.createElement("div");
    const a = document.createElement("span"); a.textContent = k;
    const b = document.createElement("span"); b.textContent = String(f(cam));
    d.append(a, b); specs.append(d);
  }
  el.append(specs);

  // neighbours in feature space vs on the map
  const nb = knn(M, r, 10);
  const Y = state.Y;
  const d2 = [];
  for (let j = 0; j < M.n; j++) {
    if (j === r) continue;
    d2.push([j, (Y[2 * j] - Y[2 * r]) ** 2 + (Y[2 * j + 1] - Y[2 * r + 1]) ** 2]);
  }
  d2.sort((a, b) => a[1] - b[1]);
  const mapRank = new Map(d2.map(([j], k) => [j, k + 1]));
  const cap = document.createElement("p"); cap.className = "hint";
  cap.textContent = "Its 10 nearest neighbours in feature space, and where they rank by distance on the map (1 = closest). Large ranks are neighbours the layout pulled apart.";
  el.append(cap);
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  thead.innerHTML = "<tr><th>Camera</th><th class='num'>Year</th><th class='num'>Feature distance</th><th class='num'>Rank on map</th></tr>";
  const tbody = document.createElement("tbody");
  for (const [j, dist] of nb) {
    const ci = M.rows[j];
    const c = state.cams[ci];
    const tr = document.createElement("tr"); tr.className = "clickable";
    const rank = mapRank.get(j);
    const cells = [c.name, c.year ?? "–", dist.toFixed(2), rank.toLocaleString()];
    cells.forEach((v, k) => {
      const td = document.createElement("td");
      td.textContent = String(v);
      if (k > 0) td.className = "num";
      if (k === 3 && rank > 50) td.className = "num far";
      tr.append(td);
    });
    tr.addEventListener("click", () => select(ci));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  el.append(table);
  plot.selected = r;
  plot.links = nb.map(([j]) => j);
  plot.draw();
}

function select(ci, center = false) {
  state.selected = ci;
  updateSelection();
  if (center && plot.selected >= 0) {
    const r = plot.selected;
    plot.view.cx = plot.pos[2 * r]; plot.view.cy = plot.pos[2 * r + 1];
    plot.draw();
  }
}

// ------------------------------------------------------------------ tooltip

function showTooltip(i, sx, sy) {
  const tip = $("tooltip");
  if (i < 0 || !state.matrix) { tip.hidden = true; return; }
  const rows = state.colorsFor;
  const cam = state.cams[rows[i]];
  tip.replaceChildren();
  const s = document.createElement("strong"); s.textContent = cam.name;
  tip.append(s);
  const kv = [
    ["Year", cam.year ?? "–"],
    ["Type", cam.category ?? "–"],
    ["Sensor", cam.sensor_format ?? "–"],
    ["Megapixels", fmtNum(cam.megapixels)],
    ["Weight", cam.weight_g == null ? "–" : `${fmtNum(cam.weight_g)} g`],
    ["Launch price", fmtMoney(cam.msrp_usd)],
  ];
  if (cam.review_score != null || cam.award != null) {
    kv.push(["DPReview", [cam.review_score != null ? `${Math.round(cam.review_score)}/100` : null, cam.award].filter(Boolean).join(", ")]);
  }
  if (state.colorBy.startsWith("f:")) {
    const f = FEATURE_BY_KEY[state.colorBy.slice(2)];
    kv.push([f.label, fmtNum(featureValue(cam, f))]);
  }
  for (const [k, v] of kv) {
    const row = document.createElement("div"); row.className = "kv";
    const a = document.createElement("span"); a.textContent = k;
    const b = document.createElement("span"); b.textContent = String(v);
    row.append(a, b); tip.append(row);
  }
  tip.hidden = false;
  const wrap = $("plot").getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = sx + 14, y = sy + 14;
  if (x + w > wrap.width - 4) x = sx - w - 14;
  if (y + h > wrap.height - 4) y = sy - h - 14;
  tip.style.left = `${Math.max(4, x)}px`; tip.style.top = `${Math.max(4, y)}px`;
}

// ------------------------------------------------------------------ download

function download() {
  const M = state.matrix, Y = state.Y;
  if (!M || !Y || state.layoutRows !== M.rows) return;
  const lines = [["id", "name", "year", "category", "x", "y", ...M.columns].join(",")];
  const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  M.rows.forEach((ci, r) => {
    const c = state.cams[ci];
    const feats = Array.from(M.X.subarray(r * M.d, r * M.d + M.d), (v) => v.toFixed(4));
    lines.push([q(c.id), q(c.name), c.year ?? "", q(c.category), Y[2 * r].toFixed(4), Y[2 * r + 1].toFixed(4), ...feats].join(","));
  });
  const blob = new Blob([lines.join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `camspace-${state.method}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ------------------------------------------------------------------ init

const plot = new Scatter($("plot"), { onHover: showTooltip, onClick: (i) => { if (i >= 0) select(state.colorsFor[i]); } });

async function init() {
  const res = await fetch("data/cameras.json");
  const data = await res.json();
  state.cams = data.rows.map((row) => Object.fromEntries(data.columns.map((c, k) => [c, row[k]])));

  buildFeatureList();
  const presetSel = $("preset");
  presetSel.append(new Option("Custom", ""));
  for (const [k, p] of Object.entries(PRESETS)) presetSel.append(new Option(p.label, k));
  presetSel.value = "default";
  applyPreset("default");
  presetSel.addEventListener("change", () => { applyPreset(presetSel.value); schedule(0); });

  const cb = $("color-by");
  for (const [v, l] of colorOptions()) cb.append(new Option(l, v));
  cb.value = state.colorBy;
  cb.addEventListener("change", () => {
    state.colorBy = cb.value;
    $("brand-wrap").hidden = cb.value !== "brand";
    recolor();
  });
  const brandCounts = {};
  for (const c of state.cams) brandCounts[c.brand] = (brandCounts[c.brand] || 0) + 1;
  const brands = Object.entries(brandCounts).sort((a, b) => b[1] - a[1]);
  for (const [b, n] of brands) $("brand").append(new Option(`${b} (${n})`, b));
  $("brand").value = state.brand;
  $("brand").addEventListener("change", () => { state.brand = $("brand").value; recolor(); });

  const names = $("camera-names");
  for (const c of state.cams) names.append(new Option(c.name));
  const byName = new Map(state.cams.map((c, i) => [c.name.toLowerCase(), i]));
  $("search").addEventListener("change", () => {
    const i = byName.get($("search").value.trim().toLowerCase());
    if (i != null) select(i, true);
  });

  document.querySelectorAll('input[name="method"]').forEach((r) => r.addEventListener("change", () => {
    state.method = r.value; showParams(); schedule(0);
  }));
  for (const [id, out, fmt] of [["perplexity", "perplexity-out", (v) => v], ["nn", "nn-out", (v) => v], ["mindist", "mindist-out", (v) => (+v).toFixed(2)]]) {
    $(id).addEventListener("input", () => { $(out).textContent = fmt($(id).value); schedule(400); });
  }
  for (const id of ["tsne-init", "seed", "missing", "scaling", "year-from", "year-to", "price-only", "axis-x", "axis-y"]) {
    $(id).addEventListener("change", () => schedule(0));
  }
  $("reset-view").addEventListener("click", () => { plot.fit(); plot.draw(); });
  $("download").addEventListener("click", download);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => recolor());

  showParams();
  run();
}

init().catch((e) => showEmpty(`Could not load the data: ${e.message}`));

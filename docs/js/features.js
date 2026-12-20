// Feature definitions and the preprocessing pipeline:
//   filter cameras -> pick features -> handle missing values -> log transform -> scale -> matrix

// kind: "num" (continuous), "bool" (0/1). log: default log-transform for skewed quantities.
// get: optional accessor when the feature is derived from a label column.
export const FEATURES = [
  { key: "year", label: "Year announced", group: "When & price", kind: "num", log: false },
  { key: "msrp_usd_2024", label: "Launch price (2024 $)", group: "When & price", kind: "num", log: true },

  { key: "sensor_area_mm2", label: "Sensor area", group: "Sensor", kind: "num", log: true },
  { key: "megapixels", label: "Megapixels", group: "Sensor", kind: "num", log: true },
  { key: "pixel_pitch_um", label: "Pixel size", group: "Sensor", kind: "num", log: true },
  { key: "iso_max", label: "Max native ISO", group: "Sensor", kind: "num", log: true },
  { key: "iso_min", label: "Min native ISO", group: "Sensor", kind: "num", log: true },
  { key: "bsi", label: "BSI / stacked sensor", group: "Sensor", kind: "bool",
    get: (c) => (c.sensor_type == null ? null : /BSI|Stacked/.test(c.sensor_type) ? 1 : 0) },

  { key: "interchangeable_lens", label: "Interchangeable lens", group: "Lens", kind: "bool" },
  { key: "focal_wide_mm", label: "Lens wide end (35mm eq.)", group: "Lens", kind: "num", log: true },
  { key: "focal_tele_mm", label: "Lens tele end (35mm eq.)", group: "Lens", kind: "num", log: true },
  { key: "zoom_ratio", label: "Zoom ratio", group: "Lens", kind: "num", log: true },
  { key: "aperture_wide", label: "Max aperture (wide)", group: "Lens", kind: "num", log: true },

  { key: "weight_g", label: "Weight", group: "Body", kind: "num", log: true },
  { key: "volume_cm3", label: "Volume", group: "Body", kind: "num", log: true },
  { key: "screen_in", label: "Screen size", group: "Body", kind: "num", log: false },
  { key: "screen_dots", label: "Screen resolution", group: "Body", kind: "num", log: true },
  { key: "articulated", label: "Tilting / articulated screen", group: "Body", kind: "bool",
    get: (c) => (c.screen_articulated == null ? null : c.screen_articulated === "fixed" ? 0 : 1) },
  { key: "touchscreen", label: "Touchscreen", group: "Body", kind: "bool" },
  { key: "has_viewfinder", label: "Has viewfinder", group: "Body", kind: "bool" },
  { key: "evf", label: "Electronic viewfinder", group: "Body", kind: "bool" },
  { key: "sealed", label: "Weather sealed / waterproof", group: "Body", kind: "bool",
    get: (c) => (c.weather_sealed == null ? null : c.weather_sealed === "no" ? 0 : 1) },
  { key: "battery_aa", label: "Runs on AA batteries", group: "Body", kind: "bool" },

  { key: "shutter_fastest_s", label: "Fastest shutter", group: "Performance", kind: "num", log: true },
  { key: "shutter_slowest_s", label: "Slowest shutter", group: "Performance", kind: "num", log: true },
  { key: "burst_fps", label: "Burst rate", group: "Performance", kind: "num", log: true },
  { key: "af_points", label: "AF points", group: "Performance", kind: "num", log: true },
  { key: "battery_cipa", label: "Battery life (CIPA)", group: "Performance", kind: "num", log: true },

  { key: "raw", label: "Shoots raw", group: "Capabilities", kind: "bool" },
  { key: "stabilized", label: "Image stabilization", group: "Capabilities", kind: "bool",
    get: (c) => (c.stabilization == null ? null : c.stabilization === "none" ? 0 : 1) },
  { key: "builtin_flash", label: "Built-in flash", group: "Capabilities", kind: "bool" },
  { key: "hotshoe", label: "Hot shoe", group: "Capabilities", kind: "bool" },
  { key: "video_lines", label: "Video resolution (lines)", group: "Capabilities", kind: "num", log: false },
  { key: "video_fps", label: "Video frame rate", group: "Capabilities", kind: "num", log: true },
  { key: "wifi", label: "Wi-Fi", group: "Capabilities", kind: "bool" },
  { key: "gps", label: "GPS", group: "Capabilities", kind: "bool" },
  { key: "hdmi", label: "HDMI", group: "Capabilities", kind: "bool" },
  { key: "mic_port", label: "Mic input", group: "Capabilities", kind: "bool" },

  { key: "review_score", label: "DPReview score", group: "Reviews", kind: "num", log: false },
  { key: "award_level", label: "DPReview award level", group: "Reviews", kind: "num", log: false },
];

export const FEATURE_BY_KEY = Object.fromEntries(FEATURES.map((f) => [f.key, f]));

export const PRESETS = {
  default: {
    label: "Balanced default",
    features: ["year", "sensor_area_mm2", "megapixels", "interchangeable_lens", "zoom_ratio", "weight_g",
      "volume_cm3", "screen_in", "has_viewfinder", "evf", "builtin_flash", "hotshoe", "battery_aa", "iso_max"],
  },
  physical: { label: "Size & shape only", features: ["weight_g", "volume_cm3", "screen_in", "sensor_area_mm2"] },
  sensor: { label: "Sensor only", features: ["sensor_area_mm2", "megapixels", "pixel_pitch_um", "iso_max", "iso_min", "bsi"] },
  noyear: {
    label: "Default without year",
    features: ["sensor_area_mm2", "megapixels", "interchangeable_lens", "zoom_ratio", "weight_g", "volume_cm3",
      "screen_in", "has_viewfinder", "evf", "builtin_flash", "hotshoe", "battery_aa", "iso_max"],
  },
  dense: { label: "Everything ≥ 80% filled", features: null }, // filled in at load time
  price: {
    label: "With price (2011+ only)",
    features: ["msrp_usd_2024", "sensor_area_mm2", "megapixels", "interchangeable_lens", "weight_g", "volume_cm3",
      "evf", "burst_fps", "video_lines", "iso_max", "year"],
    yearFrom: 2011,
  },
};

export function featureValue(cam, f) {
  const v = f.get ? f.get(cam) : cam[f.key];
  return v == null || Number.isNaN(v) ? null : Number(v);
}

export function completeness(cams) {
  const out = {};
  for (const f of FEATURES) {
    let n = 0;
    for (const c of cams) if (featureValue(c, f) != null) n++;
    out[f.key] = n / cams.length;
  }
  return out;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Build the feature matrix.
 * opts: { features: [{key, log}], missing: "drop"|"median"|"median+flag", scaling: "z"|"minmax"|"none",
 *         yearFrom, yearTo, priceOnly }
 * returns { rows: [camera index], X: Float64Array (n*d row-major), d, columns: [names], steps: {...} }
 */
export function buildMatrix(cams, opts) {
  const feats = opts.features.map((s) => ({ ...FEATURE_BY_KEY[s.key], useLog: s.log && FEATURE_BY_KEY[s.key].kind === "num" }));
  const steps = {};

  // 1. filter cameras
  let rows = [];
  for (let i = 0; i < cams.length; i++) {
    const c = cams[i];
    if (opts.yearFrom && c.year < opts.yearFrom) continue;
    if (opts.yearTo && c.year > opts.yearTo) continue;
    if (opts.priceOnly && c.msrp_usd_2024 == null) continue;
    rows.push(i);
  }
  steps.afterFilter = rows.length;

  // raw values (null = missing)
  let vals = feats.map((f) => rows.map((i) => featureValue(cams[i], f)));

  // 2. missing values
  const missingCounts = vals.map((col) => col.filter((v) => v == null).length);
  steps.missing = Object.fromEntries(feats.map((f, j) => [f.key, missingCounts[j]]));
  if (opts.missing === "drop") {
    const keep = rows.map((_, r) => vals.every((col) => col[r] != null));
    rows = rows.filter((_, r) => keep[r]);
    vals = vals.map((col) => col.filter((_, r) => keep[r]));
  }
  steps.afterMissing = rows.length;

  // 3. log transform (before imputation so the median is taken on the transformed scale)
  const columns = [];
  const cols = [];
  feats.forEach((f, j) => {
    let col = vals[j];
    if (f.useLog) {
      const hasZero = col.some((v) => v != null && v <= 0);
      col = col.map((v) => (v == null ? null : Math.log10(hasZero ? v + 1 : v)));
    }
    columns.push(f.useLog ? `${f.label} (log)` : f.label);
    cols.push(col);
  });

  // impute
  const flags = [];
  cols.forEach((col, j) => {
    if (opts.missing === "drop") return;
    const present = col.filter((v) => v != null);
    const med = median(present);
    if (opts.missing === "median+flag" && present.length < col.length) {
      flags.push({ name: `${feats[j].label} missing`, col: col.map((v) => (v == null ? 1 : 0)) });
    }
    for (let r = 0; r < col.length; r++) if (col[r] == null) col[r] = med;
  });
  for (const fl of flags) {
    cols.push(fl.col);
    columns.push(fl.name);
  }

  // 4. scale
  const d = cols.length;
  const n = rows.length;
  const X = new Float64Array(n * d);
  const scale = [];
  cols.forEach((col, j) => {
    let a = 0, b = 1;
    if (opts.scaling === "z") {
      const mean = col.reduce((s, v) => s + v, 0) / (n || 1);
      const sd = Math.sqrt(col.reduce((s, v) => s + (v - mean) ** 2, 0) / (n || 1)) || 1;
      a = mean; b = sd;
    } else if (opts.scaling === "minmax") {
      let lo = Infinity, hi = -Infinity;
      for (const v of col) { if (v < lo) lo = v; if (v > hi) hi = v; }
      a = lo; b = hi - lo || 1;
    }
    scale.push({ a, b });
    for (let r = 0; r < n; r++) X[r * d + j] = (col[r] - a) / b;
  });

  return { rows, X, n, d, columns, steps, flags: flags.length };
}

/** k nearest neighbours of row r in the matrix (Euclidean), excluding itself. */
export function knn(M, r, k) {
  const { X, n, d } = M;
  const out = [];
  for (let s = 0; s < n; s++) {
    if (s === r) continue;
    let dist = 0;
    for (let j = 0; j < d; j++) { const t = X[r * d + j] - X[s * d + j]; dist += t * t; }
    out.push([s, Math.sqrt(dist)]);
  }
  out.sort((a, b) => a[1] - b[1]);
  return out.slice(0, k);
}

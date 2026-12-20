// Embedding worker: PCA, Barnes-Hut t-SNE, UMAP (umap-js), plus a neighbourhood-preservation score.
// Messages in:  { method, X: Float64Array, n, d, params }
// Messages out: { type: "progress", Y: Float32Array, iter, total }
//               { type: "done", Y: Float32Array, info }
//               { type: "error", message }

import { UMAP } from "https://cdn.jsdelivr.net/npm/umap-js@1.4.0/+esm";

// ------------------------------------------------------------------ utilities

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// ------------------------------------------------------------------ PCA

/** Eigen-decomposition of a symmetric matrix (Jacobi rotations). Returns {values, vectors(column-major rows)} sorted desc. */
function jacobiEigen(A, d) {
  const a = Float64Array.from(A);
  const V = new Float64Array(d * d);
  for (let i = 0; i < d; i++) V[i * d + i] = 1;
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < d; p++) for (let q = p + 1; q < d; q++) off += a[p * d + q] ** 2;
    if (off < 1e-18) break;
    for (let p = 0; p < d; p++) {
      for (let q = p + 1; q < d; q++) {
        const apq = a[p * d + q];
        if (Math.abs(apq) < 1e-15) continue;
        const theta = (a[q * d + q] - a[p * d + p]) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < d; k++) {
          const akp = a[k * d + p], akq = a[k * d + q];
          a[k * d + p] = c * akp - s * akq;
          a[k * d + q] = s * akp + c * akq;
        }
        for (let k = 0; k < d; k++) {
          const apk = a[p * d + k], aqk = a[q * d + k];
          a[p * d + k] = c * apk - s * aqk;
          a[q * d + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < d; k++) {
          const vkp = V[k * d + p], vkq = V[k * d + q];
          V[k * d + p] = c * vkp - s * vkq;
          V[k * d + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const idx = [...Array(d).keys()].sort((i, j) => a[j * d + j] - a[i * d + i]);
  return {
    values: idx.map((i) => a[i * d + i]),
    vectors: idx.map((i) => Array.from({ length: d }, (_, k) => V[k * d + i])),
  };
}

function pca(X, n, d) {
  const mean = new Float64Array(d);
  for (let r = 0; r < n; r++) for (let j = 0; j < d; j++) mean[j] += X[r * d + j] / n;
  const C = new Float64Array(d * d);
  for (let r = 0; r < n; r++) {
    for (let i = 0; i < d; i++) {
      const xi = X[r * d + i] - mean[i];
      for (let j = i; j < d; j++) C[i * d + j] += xi * (X[r * d + j] - mean[j]);
    }
  }
  for (let i = 0; i < d; i++) for (let j = i; j < d; j++) { C[i * d + j] /= Math.max(1, n - 1); C[j * d + i] = C[i * d + j]; }
  const { values, vectors } = jacobiEigen(C, d);
  const total = values.reduce((s, v) => s + Math.max(v, 0), 0) || 1;
  const comps = vectors.slice(0, 2);
  while (comps.length < 2) comps.push(new Array(d).fill(0));
  // sign convention: largest-magnitude loading positive, so runs are comparable
  for (const v of comps) {
    let m = 0;
    for (const x of v) if (Math.abs(x) > Math.abs(m)) m = x;
    if (m < 0) for (let k = 0; k < d; k++) v[k] = -v[k];
  }
  const Y = new Float32Array(n * 2);
  for (let r = 0; r < n; r++) {
    let a = 0, b = 0;
    for (let j = 0; j < d; j++) { const x = X[r * d + j] - mean[j]; a += x * comps[0][j]; b += x * comps[1][j]; }
    Y[r * 2] = a; Y[r * 2 + 1] = b;
  }
  return { Y, explained: values.slice(0, 2).map((v) => Math.max(v, 0) / total), loadings: comps };
}

// ------------------------------------------------------------------ nearest neighbours

/** Exact kNN by brute force: returns {idx: Int32Array(n*k), dist2: Float64Array(n*k)} sorted ascending. */
function knnAll(X, n, d, k) {
  const idx = new Int32Array(n * k), dist2 = new Float64Array(n * k);
  const hd = new Float64Array(k), hi = new Int32Array(k); // max-heap
  for (let i = 0; i < n; i++) {
    let size = 0;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      let s = 0;
      for (let t = 0; t < d; t++) { const v = X[i * d + t] - X[j * d + t]; s += v * v; }
      if (size < k) {
        let c = size++;
        hd[c] = s; hi[c] = j;
        while (c > 0) { const p = (c - 1) >> 1; if (hd[p] >= hd[c]) break; [hd[p], hd[c]] = [hd[c], hd[p]]; [hi[p], hi[c]] = [hi[c], hi[p]]; c = p; }
      } else if (s < hd[0]) {
        hd[0] = s; hi[0] = j;
        let c = 0;
        for (;;) {
          const l = 2 * c + 1, r = l + 1;
          let m = c;
          if (l < k && hd[l] > hd[m]) m = l;
          if (r < k && hd[r] > hd[m]) m = r;
          if (m === c) break;
          [hd[m], hd[c]] = [hd[c], hd[m]]; [hi[m], hi[c]] = [hi[c], hi[m]]; c = m;
        }
      }
    }
    const order = [...Array(size).keys()].sort((a, b) => hd[a] - hd[b]);
    order.forEach((o, t) => { idx[i * k + t] = hi[o]; dist2[i * k + t] = hd[o]; });
  }
  return { idx, dist2 };
}

/** Share of each point's k nearest neighbours in feature space that are also among its k nearest in 2-D. */
function neighbourhoodPreservation(X, n, d, Y, k = 10, sample = 800) {
  if (n <= k + 1) return null;
  const rand = mulberry32(7);
  const picks = n <= sample ? [...Array(n).keys()] : Array.from({ length: sample }, () => Math.floor(rand() * n));
  let kept = 0;
  const hdD = new Float64Array(n), loD = new Float64Array(n);
  for (const i of picks) {
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let t = 0; t < d; t++) { const v = X[i * d + t] - X[j * d + t]; s += v * v; }
      hdD[j] = j === i ? Infinity : s;
      const dx = Y[i * 2] - Y[j * 2], dy = Y[i * 2 + 1] - Y[j * 2 + 1];
      loD[j] = j === i ? Infinity : dx * dx + dy * dy;
    }
    const topHi = new Set([...Array(n).keys()].sort((a, b) => hdD[a] - hdD[b]).slice(0, k));
    const topLo = [...Array(n).keys()].sort((a, b) => loD[a] - loD[b]).slice(0, k);
    for (const j of topLo) if (topHi.has(j)) kept++;
  }
  return kept / (picks.length * k);
}

// ------------------------------------------------------------------ t-SNE (Barnes-Hut)

function tsneAffinities(X, n, d, perplexity) {
  const k = Math.min(n - 1, Math.floor(3 * perplexity));
  const { idx, dist2 } = knnAll(X, n, d, k);
  const P = new Float64Array(n * k);
  const target = Math.log(perplexity);
  for (let i = 0; i < n; i++) {
    let beta = 1, lo = -Infinity, hi = Infinity;
    const off = i * k;
    // scale distances by the nearest one for numerical stability
    for (let it = 0; it < 64; it++) {
      let sum = 0, H = 0;
      for (let t = 0; t < k; t++) { const p = Math.exp(-beta * (dist2[off + t] - dist2[off])); P[off + t] = p; sum += p; }
      for (let t = 0; t < k; t++) { P[off + t] /= sum; if (P[off + t] > 1e-12) H -= P[off + t] * Math.log(P[off + t]); }
      if (Math.abs(H - target) < 1e-5) break;
      if (H > target) { lo = beta; beta = hi === Infinity ? beta * 2 : (beta + hi) / 2; }
      else { hi = beta; beta = lo === -Infinity ? beta / 2 : (beta + lo) / 2; }
    }
  }
  // symmetrise: p_ij = (p_j|i + p_i|j) / 2n  -> CSR
  const map = new Map();
  for (let i = 0; i < n; i++) {
    for (let t = 0; t < k; t++) {
      const j = idx[i * k + t], v = P[i * k + t];
      const a = Math.min(i, j), b = Math.max(i, j), key = a * n + b;
      map.set(key, (map.get(key) || 0) + v);
    }
  }
  const rowsList = Array.from({ length: n }, () => []);
  for (const [key, v] of map) {
    const a = Math.floor(key / n), b = key - a * n, p = v / (2 * n);
    rowsList[a].push([b, p]); rowsList[b].push([a, p]);
  }
  const rowPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rowPtr[i + 1] = rowPtr[i] + rowsList[i].length;
  const col = new Int32Array(rowPtr[n]), val = new Float64Array(rowPtr[n]);
  for (let i = 0; i < n; i++) rowsList[i].forEach(([j, p], t) => { col[rowPtr[i] + t] = j; val[rowPtr[i] + t] = p; });
  return { rowPtr, col, val };
}

// Quadtree stored in flat arrays for speed.
class QuadTree {
  constructor(maxNodes) {
    this.cx = new Float64Array(maxNodes); this.cy = new Float64Array(maxNodes);
    this.mass = new Float64Array(maxNodes);
    this.x0 = new Float64Array(maxNodes); this.y0 = new Float64Array(maxNodes); this.w = new Float64Array(maxNodes);
    this.child = new Int32Array(maxNodes * 4);
    this.point = new Int32Array(maxNodes);
    this.max = maxNodes;
  }
  build(Y, n) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = Y[2 * i], y = Y[2 * i + 1];
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    const w = Math.max(maxx - minx, maxy - miny) * 1.0001 + 1e-9;
    this.count = 1;
    this.reset(0, minx, miny, w);
    for (let i = 0; i < n; i++) this.insert(0, i, Y[2 * i], Y[2 * i + 1], 0);
  }
  reset(node, x0, y0, w) {
    this.x0[node] = x0; this.y0[node] = y0; this.w[node] = w;
    this.mass[node] = 0; this.cx[node] = 0; this.cy[node] = 0; this.point[node] = -1;
    this.child.fill(-1, node * 4, node * 4 + 4);
  }
  insert(node, i, x, y, depth) {
    const m = this.mass[node];
    this.cx[node] = (this.cx[node] * m + x) / (m + 1);
    this.cy[node] = (this.cy[node] * m + y) / (m + 1);
    this.mass[node] = m + 1;
    const isLeaf = this.child[node * 4] === -1 && this.child[node * 4 + 1] === -1 && this.child[node * 4 + 2] === -1 && this.child[node * 4 + 3] === -1;
    if (m === 0) { this.point[node] = i; return; }
    if (isLeaf && depth > 40) return; // duplicate points: keep as an aggregate
    if (isLeaf && this.point[node] >= 0) {
      const p = this.point[node];
      this.point[node] = -1;
      this.place(node, p, this._Y[2 * p], this._Y[2 * p + 1], depth);
    }
    this.place(node, i, x, y, depth);
  }
  place(node, i, x, y, depth) {
    const h = this.w[node] / 2;
    const qx = x >= this.x0[node] + h ? 1 : 0, qy = y >= this.y0[node] + h ? 1 : 0;
    const q = qy * 2 + qx;
    let c = this.child[node * 4 + q];
    if (c === -1) {
      if (this.count >= this.max) return;
      c = this.count++;
      this.reset(c, this.x0[node] + qx * h, this.y0[node] + qy * h, h);
      this.child[node * 4 + q] = c;
    }
    this.insert(c, i, x, y, depth + 1);
  }
}

async function tsne(X, n, d, params, post) {
  const perplexity = Math.max(2, Math.min(params.perplexity || 30, (n - 1) / 3));
  const iters = params.iterations || 750;
  const rand = mulberry32(params.seed || 1);
  const { rowPtr, col, val } = tsneAffinities(X, n, d, perplexity);

  // initialisation: PCA (keeps global structure, reproducible) or random
  const Y = new Float64Array(n * 2);
  if (params.init === "random") {
    for (let i = 0; i < 2 * n; i++) Y[i] = gaussian(rand) * 1e-4;
  } else {
    const P0 = pca(X, n, d).Y;
    let sd = 0;
    for (let i = 0; i < n; i++) sd += P0[2 * i] ** 2;
    sd = Math.sqrt(sd / n) || 1;
    for (let i = 0; i < 2 * n; i++) Y[i] = (P0[i] / sd) * 1e-4;
  }

  const exagIters = 250, exag0 = 12;
  const lr = Math.max(n / exag0, 50);
  const gains = new Float64Array(2 * n).fill(1);
  const upd = new Float64Array(2 * n);
  const grad = new Float64Array(2 * n);
  const tree = new QuadTree(8 * n + 16);
  const theta2 = 0.25; // theta = 0.5

  for (let it = 0; it < iters; it++) {
    const exag = it < exagIters ? exag0 : 1;
    const mom = it < exagIters ? 0.5 : 0.8;
    // repulsive forces (Barnes-Hut)
    tree._Y = Y;
    tree.build(Y, n);
    let Z = 0;
    const rep = grad; rep.fill(0);
    const stack = new Int32Array(tree.count + 8);
    for (let i = 0; i < n; i++) {
      const xi = Y[2 * i], yi = Y[2 * i + 1];
      let sp = 0; stack[sp++] = 0;
      let fx = 0, fy = 0;
      while (sp) {
        const node = stack[--sp];
        const m = tree.mass[node];
        if (m === 0) continue;
        const dx = xi - tree.cx[node], dy = yi - tree.cy[node];
        const d2 = dx * dx + dy * dy;
        const isLeaf = tree.child[node * 4] === -1 && tree.child[node * 4 + 1] === -1 && tree.child[node * 4 + 2] === -1 && tree.child[node * 4 + 3] === -1;
        const w = tree.w[node];
        if (isLeaf || w * w < theta2 * d2) {
          if (isLeaf && tree.point[node] === i && m === 1) continue;
          const self = isLeaf && d2 === 0 ? 1 : 0; // exclude self from an aggregate of duplicates
          const mm = m - self;
          if (mm <= 0) continue;
          const q = 1 / (1 + d2);
          Z += mm * q;
          fx += mm * q * q * dx; fy += mm * q * q * dy;
        } else {
          for (let c = 0; c < 4; c++) { const ch = tree.child[node * 4 + c]; if (ch !== -1) stack[sp++] = ch; }
        }
      }
      rep[2 * i] = fx; rep[2 * i + 1] = fy;
    }
    // attractive forces + update
    for (let i = 0; i < n; i++) {
      let ax = 0, ay = 0;
      const xi = Y[2 * i], yi = Y[2 * i + 1];
      for (let t = rowPtr[i]; t < rowPtr[i + 1]; t++) {
        const j = col[t];
        const dx = xi - Y[2 * j], dy = yi - Y[2 * j + 1];
        const q = 1 / (1 + dx * dx + dy * dy);
        ax += val[t] * q * dx; ay += val[t] * q * dy;
      }
      const gx = 4 * (exag * ax - rep[2 * i] / Z);
      const gy = 4 * (exag * ay - rep[2 * i + 1] / Z);
      for (const [o, g] of [[0, gx], [1, gy]]) {
        const k = 2 * i + o;
        gains[k] = Math.sign(g) !== Math.sign(upd[k]) ? gains[k] + 0.2 : Math.max(gains[k] * 0.8, 0.01);
        upd[k] = mom * upd[k] - lr * gains[k] * g;
      }
    }
    for (let k = 0; k < 2 * n; k++) Y[k] += upd[k];
    if (it % 10 === 0 || it === iters - 1) {
      post({ type: "progress", Y: Float32Array.from(Y), iter: it + 1, total: iters });
      await tick();
    }
  }
  return { Y: Float32Array.from(Y), info: { perplexity } };
}

// ------------------------------------------------------------------ UMAP

async function umap(X, n, d, params, post) {
  const rand = mulberry32(params.seed || 1);
  const data = Array.from({ length: n }, (_, r) => Array.from(X.subarray(r * d, r * d + d)));
  const nNeighbors = Math.max(2, Math.min(params.nNeighbors || 15, n - 1));
  const u = new UMAP({ nComponents: 2, nNeighbors, minDist: params.minDist ?? 0.1, random: rand });
  const nEpochs = u.initializeFit(data);
  for (let e = 0; e < nEpochs; e++) {
    u.step();
    if (e % 10 === 0 || e === nEpochs - 1) {
      const emb = u.getEmbedding();
      const Y = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) { Y[2 * i] = emb[i][0]; Y[2 * i + 1] = emb[i][1]; }
      post({ type: "progress", Y, iter: e + 1, total: nEpochs });
      await tick();
    }
  }
  const emb = u.getEmbedding();
  const Y = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { Y[2 * i] = emb[i][0]; Y[2 * i + 1] = emb[i][1]; }
  return { Y, info: { nNeighbors, minDist: params.minDist ?? 0.1 } };
}

// ------------------------------------------------------------------ two raw features

function axes(X, n, d, params) {
  const Y = new Float32Array(n * 2);
  const a = params.xCol ?? 0, b = params.yCol ?? Math.min(1, d - 1);
  for (let i = 0; i < n; i++) { Y[2 * i] = X[i * d + a]; Y[2 * i + 1] = X[i * d + b]; }
  return { Y, info: {} };
}

// ------------------------------------------------------------------ dispatch

self.onmessage = async (ev) => {
  const { method, X, n, d, params } = ev.data;
  const post = (m) => self.postMessage(m);
  try {
    let res;
    if (n < 3 || d < 1) throw new Error("Not enough cameras or features to embed.");
    const t0 = performance.now();
    if (method === "pca") {
      const p = pca(X, n, d);
      res = { Y: p.Y, info: { explained: p.explained, loadings: p.loadings } };
    } else if (method === "tsne") {
      res = await tsne(X, n, d, params, post);
    } else if (method === "umap") {
      res = await umap(X, n, d, params, post);
    } else if (method === "axes") {
      res = axes(X, n, d, params);
    } else {
      throw new Error(`Unknown method ${method}`);
    }
    res.info.seconds = (performance.now() - t0) / 1000;
    res.info.preservation = neighbourhoodPreservation(X, n, d, res.Y);
    post({ type: "done", Y: res.Y, info: res.info });
  } catch (e) {
    post({ type: "error", message: String(e && e.message ? e.message : e) });
  }
};

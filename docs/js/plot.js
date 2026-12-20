// Canvas scatter plot: equal-aspect layout, zoom/pan, nearest-point hover, animated transitions.

export class Scatter {
  constructor(canvas, { onHover, onClick }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onHover = onHover;
    this.onClick = onClick;
    this.n = 0;
    this.pos = new Float32Array(0);    // current drawn positions (data units)
    this.from = null; this.to = null;  // animation endpoints
    this.colors = [];                  // css colour per point
    this.order = null;                 // draw order (highlighted last)
    this.dim = null;                   // Uint8Array: 1 = dimmed
    this.selected = -1;
    this.hovered = -1;
    this.links = [];                   // indices to connect to the selected point
    this.view = { cx: 0, cy: 0, scale: 1 };
    this.radius = 3;
    this._bindEvents();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  /** Set new target positions (Float32Array n*2). animate: tween from current positions. */
  setPositions(Y, { animate = true, fit = false } = {}) {
    const n = Y.length / 2;
    if (n !== this.n || !animate) {
      this.n = n;
      this.pos = Float32Array.from(Y);
      this.from = this.to = null;
      if (fit) this.fit();
      this.draw();
      return;
    }
    this.from = Float32Array.from(this.pos);
    this.to = Float32Array.from(Y);
    if (fit) this.fit(this.to);
    const t0 = performance.now(), dur = 450;
    const step = (now) => {
      const t = Math.min(1, (now - t0) / dur);
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      for (let i = 0; i < this.pos.length; i++) this.pos[i] = this.from[i] + (this.to[i] - this.from[i]) * e;
      this.draw();
      if (t < 1 && this.to) this._anim = requestAnimationFrame(step);
    };
    cancelAnimationFrame(this._anim);
    this._anim = requestAnimationFrame(step);
  }

  /** Fit the view to the 1st-99th percentile extent, equal aspect. */
  fit(P = this.pos) {
    const n = P.length / 2;
    if (!n) return;
    const xs = new Float32Array(n), ys = new Float32Array(n);
    for (let i = 0; i < n; i++) { xs[i] = P[2 * i]; ys[i] = P[2 * i + 1]; }
    xs.sort(); ys.sort();
    const q = (a, p) => a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))];
    const x0 = q(xs, 0.005), x1 = q(xs, 0.995), y0 = q(ys, 0.005), y1 = q(ys, 0.995);
    const pad = 28;
    const sx = (this.w - 2 * pad) / Math.max(x1 - x0, 1e-9);
    const sy = (this.h - 2 * pad) / Math.max(y1 - y0, 1e-9);
    this.view = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, scale: Math.min(sx, sy) };
  }

  toScreen(x, y) {
    const v = this.view;
    return [this.w / 2 + (x - v.cx) * v.scale, this.h / 2 - (y - v.cy) * v.scale];
  }

  toData(sx, sy) {
    const v = this.view;
    return [v.cx + (sx - this.w / 2) / v.scale, v.cy - (sy - this.h / 2) / v.scale];
  }

  draw() {
    const { ctx, n, pos } = this;
    const css = getComputedStyle(this.canvas);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!n) return;
    const r = this.radius;
    const order = this.order || [...Array(n).keys()];
    // dimmed first, then the rest
    for (const pass of [1, 0]) {
      ctx.globalAlpha = pass ? 0.18 : 0.85;
      for (const i of order) {
        if ((this.dim ? this.dim[i] : 0) !== pass) continue;
        const [x, y] = this.toScreen(pos[2 * i], pos[2 * i + 1]);
        if (x < -r || y < -r || x > this.w + r || y > this.h + r) continue;
        ctx.fillStyle = this.colors[i] || "#888";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    const ring = css.getPropertyValue("--surface-1").trim() || "#fff";
    const ink = css.getPropertyValue("--text-primary").trim() || "#191919";
    // links from the selected point to its feature-space neighbours
    if (this.selected >= 0) {
      const [sx, sy] = this.toScreen(pos[2 * this.selected], pos[2 * this.selected + 1]);
      ctx.strokeStyle = ink;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1;
      for (const j of this.links) {
        const [x, y] = this.toScreen(pos[2 * j], pos[2 * j + 1]);
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(x, y); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      for (const j of this.links) this._ringed(j, r + 1, ring, ink, 1.5);
      this._ringed(this.selected, r + 3, ring, ink, 2.5);
    }
    if (this.hovered >= 0) this._ringed(this.hovered, r + 2, ring, ink, 2);
  }

  _ringed(i, rad, ring, ink, lw) {
    const ctx = this.ctx;
    const [x, y] = this.toScreen(this.pos[2 * i], this.pos[2 * i + 1]);
    ctx.fillStyle = this.colors[i] || "#888";
    ctx.beginPath(); ctx.arc(x, y, rad, 0, 2 * Math.PI); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = ring; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, rad + 1.5, 0, 2 * Math.PI);
    ctx.lineWidth = lw; ctx.strokeStyle = ink; ctx.stroke();
  }

  /** Nearest point to a screen position, within maxPx. */
  pick(sx, sy, maxPx = 14) {
    let best = -1, bd = maxPx * maxPx;
    for (let i = 0; i < this.n; i++) {
      if (this.dim && this.dim[i]) continue;
      const [x, y] = this.toScreen(this.pos[2 * i], this.pos[2 * i + 1]);
      const d = (x - sx) ** 2 + (y - sy) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  _bindEvents() {
    const c = this.canvas;
    let drag = null, moved = false;
    c.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, cx: this.view.cx, cy: this.view.cy };
      moved = false;
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        if (moved) {
          this.view.cx = drag.cx - dx / this.view.scale;
          this.view.cy = drag.cy + dy / this.view.scale;
          this.draw();
          return;
        }
      }
      const i = this.pick(sx, sy);
      if (i !== this.hovered) { this.hovered = i; this.draw(); }
      this.onHover?.(i, sx, sy);
    });
    c.addEventListener("pointerup", (e) => {
      if (drag && !moved) {
        const rect = c.getBoundingClientRect();
        this.onClick?.(this.pick(e.clientX - rect.left, e.clientY - rect.top));
      }
      drag = null;
    });
    c.addEventListener("pointerleave", () => { this.hovered = -1; this.draw(); this.onHover?.(-1); });
    c.addEventListener("wheel", (e) => {
      // plain scrolling scrolls the page; pinch (trackpads report ctrlKey) or Ctrl/Cmd + wheel zooms
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      const [dx, dy] = this.toData(sx, sy);
      const f = Math.exp(-e.deltaY * 0.0015);
      this.view.scale *= f;
      // keep the point under the cursor fixed
      this.view.cx = dx - (sx - this.w / 2) / this.view.scale;
      this.view.cy = dy + (sy - this.h / 2) / this.view.scale;
      this.draw();
    }, { passive: false });
  }
}

/** Rotate/reflect/scale B onto A (orthogonal Procrustes in 2-D) using rows present in both. */
export function procrustes(A, B, pairs) {
  // pairs: array of [ia, ib]
  if (pairs.length < 3) return B;
  let ax = 0, ay = 0, bx = 0, by = 0;
  for (const [i, j] of pairs) { ax += A[2 * i]; ay += A[2 * i + 1]; bx += B[2 * j]; by += B[2 * j + 1]; }
  const m = pairs.length;
  ax /= m; ay /= m; bx /= m; by /= m;
  let sxx = 0, sxy = 0, syx = 0, syy = 0, nb = 0, na = 0;
  for (const [i, j] of pairs) {
    const a0 = A[2 * i] - ax, a1 = A[2 * i + 1] - ay, b0 = B[2 * j] - bx, b1 = B[2 * j + 1] - by;
    sxx += b0 * a0; sxy += b0 * a1; syx += b1 * a0; syy += b1 * a1;
    nb += b0 * b0 + b1 * b1; na += a0 * a0 + a1 * a1;
  }
  // best rotation and best reflection; keep whichever fits better
  const rot = Math.atan2(sxy - syx, sxx + syy);
  const ref = Math.atan2(sxy + syx, sxx - syy);
  const scoreRot = (sxx + syy) * Math.cos(rot) + (sxy - syx) * Math.sin(rot);
  const scoreRef = (sxx - syy) * Math.cos(ref) + (sxy + syx) * Math.sin(ref);
  const useRef = scoreRef > scoreRot;
  const th = useRef ? ref : rot;
  const c = Math.cos(th), s = Math.sin(th);
  const scale = Math.max(useRef ? scoreRef : scoreRot, 1e-12) / (nb || 1);
  const out = new Float32Array(B.length);
  for (let j = 0; j < B.length / 2; j++) {
    const b0 = B[2 * j] - bx, b1 = useRef ? -(B[2 * j + 1] - by) : B[2 * j + 1] - by;
    out[2 * j] = ax + scale * (c * b0 - s * b1);
    out[2 * j + 1] = ay + scale * (s * b0 + c * b1);
  }
  return out;
}

// 縫い目の描画と、拡大・移動の操作。
// 座標の単位は 0.1 mm。画面上の位置 = 座標 * view.scale + (view.ox, view.oy)。

const THREAD_WIDTH = 3.6; // 糸の太さ。約 0.36 mm
const PX_PER_UNIT_AT_100 = 96 / 254; // 表示倍率 100% (実寸相当) のときの、1 単位あたりの画素数
const MAX_SCALE = 60;
const CHUNK = 3000; // これだけ線をためたら一度描く。長すぎるパスは描画が極端に遅くなる

export function fitView([x0, y0, x1, y1], width, height, padding = 0) {
  const dw = Math.max(x1 - x0, 1);
  const dh = Math.max(y1 - y0, 1);
  const scale = Math.min((width - 2 * padding) / dw, (height - 2 * padding) / dh);
  return {
    scale,
    ox: (width - dw * scale) / 2 - x0 * scale,
    oy: (height - dh * scale) / 2 - y0 * scale,
  };
}

// 先頭から upTo 点目までの縫い目を描く
export function paintStitches(ctx, design, view, upTo = design.stitches, minWidth = 1) {
  const { coords, runs, threads } = design;
  const { scale: s, ox, oy } = view;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(minWidth, THREAD_WIDTH * s);
  let start = 0; // この区間の最初の点の番号
  let current = -1;
  let pending = 0;
  for (const [threadIndex, length] of runs) {
    if (start >= upTo) break;
    const n = Math.min(length, upTo - start);
    if (threadIndex !== current) {
      if (pending) ctx.stroke();
      ctx.beginPath();
      pending = 0;
      ctx.strokeStyle = threads[threadIndex].color;
      current = threadIndex;
    }
    let i = start * 2;
    let x = coords[i] * s + ox;
    let y = coords[i + 1] * s + oy;
    ctx.moveTo(x, y);
    if (n === 1) ctx.lineTo(x, y); // 1 点だけの区間は点として描く
    for (let k = 1; k < n; k++) {
      i += 2;
      x = coords[i] * s + ox;
      y = coords[i + 1] * s + oy;
      ctx.lineTo(x, y);
      if (++pending >= CHUNK) {
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x, y);
        pending = 0;
      }
    }
    pending++;
    start += length;
  }
  if (pending) ctx.stroke();
}

// 区間と区間の間の糸の渡り (ジャンプ) を破線で描く
export function paintJumps(ctx, design, view, upTo = design.stitches, color = "rgba(0,0,0,.4)") {
  const { coords, runs } = design;
  const { scale: s, ox, oy } = view;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = color;
  ctx.beginPath();
  let start = 0;
  for (let r = 0; r < runs.length - 1; r++) {
    const end = start + runs[r][1]; // 次の区間の最初の点
    if (end >= upTo) break;
    const a = (end - 1) * 2;
    const b = end * 2;
    ctx.moveTo(coords[a] * s + ox, coords[a + 1] * s + oy);
    ctx.lineTo(coords[b] * s + ox, coords[b + 1] * s + oy);
    start = end;
  }
  ctx.stroke();
  ctx.restore();
}

// 全体が収まる大きさで 1 枚の画像に描く (縮小画像と PNG の書き出しで使う)
export function renderToCanvas(design, width, height, { padding = 0, background = null, minWidth = 1 } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  paintStitches(ctx, design, fitView(design.bounds, width, height, padding), design.stitches, minWidth);
  return canvas;
}

// 背景色が暗いかどうか (上に重ねる線の色を決める)
export function isDark(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 128;
}

export class Viewer {
  constructor(canvas, { onView } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.design = null;
    this.view = { scale: 1, ox: 0, oy: 0 };
    this.count = 0; // 先頭から何点目まで描くか
    this.options = { grid: true, jumps: false, fabric: "#ffffff" };
    this.onView = onView || (() => {});
    this.fitted = true; // 利用者が拡大や移動をするまでは、枠の大きさが変わるたびに全体表示し直す
    this.width = 0;
    this.height = 0;
    this._frame = 0;
    new ResizeObserver(() => this._resize()).observe(canvas.parentElement);
    this._bindInput();
    this._resize();
  }

  setDesign(design) {
    this.design = design;
    this.count = design ? design.stitches : 0;
    this.fit();
  }

  setCount(count) {
    this.count = Math.max(0, Math.min(count, this.design ? this.design.stitches : 0));
    this.render();
  }

  setOption(name, value) {
    this.options[name] = value;
    this.render();
  }

  get zoomPercent() {
    return Math.round((this.view.scale / PX_PER_UNIT_AT_100) * 100);
  }

  fit() {
    this.fitted = true;
    if (this.design && this.width && this.height) {
      const padding = Math.min(48, Math.min(this.width, this.height) * 0.08);
      this.view = fitView(this.design.bounds, this.width, this.height, padding);
      if (this.view.scale > MAX_SCALE) this.zoomAt(MAX_SCALE / this.view.scale, this.width / 2, this.height / 2, true);
    }
    this._changed();
  }

  // 画面上の点 (cx, cy) を動かさずに factor 倍する
  zoomAt(factor, cx = this.width / 2, cy = this.height / 2, keepFitted = false) {
    if (!this.design) return;
    const v = this.view;
    const [x0, y0, x1, y1] = this.design.bounds;
    const minScale = Math.min(this.width / Math.max(x1 - x0, 1), this.height / Math.max(y1 - y0, 1)) * 0.2;
    const scale = Math.max(minScale, Math.min(MAX_SCALE, v.scale * factor));
    const f = scale / v.scale;
    this.view = { scale, ox: cx - (cx - v.ox) * f, oy: cy - (cy - v.oy) * f };
    if (!keepFitted) this.fitted = false;
    this._changed();
  }

  panBy(dx, dy) {
    if (!this.design) return;
    this.view = { ...this.view, ox: this.view.ox + dx, oy: this.view.oy + dy };
    this.fitted = false;
    this._changed();
  }

  render() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = 0;
      this._draw();
    });
  }

  _changed() {
    this.onView(this);
    this.render();
  }

  _resize() {
    const box = this.canvas.parentElement;
    const width = box.clientWidth;
    const height = box.clientHeight;
    if (!width || !height) return;
    const dpr = window.devicePixelRatio || 1;
    const dx = (width - this.width) / 2;
    const dy = (height - this.height) / 2;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    if (this.fitted) {
      this.fit();
    } else {
      // 見ている中心を保つ
      this.view = { ...this.view, ox: this.view.ox + dx, oy: this.view.oy + dy };
      this._changed();
    }
    this._draw(); // 大きさを変えた直後は描画面が空になるので、次のフレームを待たずに描く
  }

  _draw() {
    const { ctx, design, view, options } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = options.fabric;
    ctx.fillRect(0, 0, this.width, this.height);
    if (!design) return;
    const dark = isDark(options.fabric);
    if (options.grid) this._drawGrid(dark);
    if (options.jumps) paintJumps(ctx, design, view, this.count, dark ? "rgba(255,255,255,.55)" : "rgba(0,0,0,.45)");
    paintStitches(ctx, design, view, this.count);
    if (this.count > 0 && this.count < design.stitches) this._drawNeedle(dark);
  }

  // 10 mm ごとの方眼。50 mm ごとに濃い線
  _drawGrid(dark) {
    const { ctx, view } = this;
    const step = 100 * view.scale;
    if (step < 6) return;
    const ink = dark ? "255,255,255" : "0,0,0";
    const line = (everyFifth) => {
      ctx.beginPath();
      const firstX = Math.ceil(-view.ox / step);
      for (let k = firstX; k * step + view.ox <= this.width; k++) {
        if ((k % 5 === 0) !== everyFifth) continue;
        const x = Math.round(k * step + view.ox) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, this.height);
      }
      const firstY = Math.ceil(-view.oy / step);
      for (let k = firstY; k * step + view.oy <= this.height; k++) {
        if ((k % 5 === 0) !== everyFifth) continue;
        const y = Math.round(k * step + view.oy) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(this.width, y);
      }
      ctx.stroke();
    };
    ctx.lineWidth = 1;
    ctx.strokeStyle = `rgba(${ink},${dark ? 0.09 : 0.06})`;
    line(false);
    ctx.strokeStyle = `rgba(${ink},${dark ? 0.2 : 0.14})`;
    line(true);
  }

  // 再生中の針の位置
  _drawNeedle(dark) {
    const { ctx, design, view } = this;
    const i = (this.count - 1) * 2;
    const x = design.coords[i] * view.scale + view.ox;
    const y = design.coords[i + 1] * view.scale + view.oy;
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = dark ? "rgba(0,0,0,.6)" : "rgba(255,255,255,.9)";
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = dark ? "#fff" : "#111";
    ctx.stroke();
  }

  _bindInput() {
    const el = this.canvas;
    const pointers = new Map();
    let pinch = 0; // 2 本指の間隔

    const local = (e) => {
      const r = el.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    el.addEventListener("pointerdown", (e) => {
      if (!this.design) return;
      el.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, local(e));
      pinch = 0;
      el.classList.add("dragging");
    });

    el.addEventListener("pointermove", (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const now = local(e);
      pointers.set(e.pointerId, now);
      if (pointers.size === 1) {
        this.panBy(now[0] - prev[0], now[1] - prev[1]);
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) this.zoomAt(distance / pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
        pinch = distance;
      }
    });

    const release = (e) => {
      pointers.delete(e.pointerId);
      pinch = 0;
      if (!pointers.size) el.classList.remove("dragging");
    };
    el.addEventListener("pointerup", release);
    el.addEventListener("pointercancel", release);

    el.addEventListener(
      "wheel",
      (e) => {
        if (!this.design) return;
        e.preventDefault();
        const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY; // 行単位で届く場合は画素に直す
        this.zoomAt(Math.exp(-delta * 0.0015), ...local(e));
      },
      { passive: false },
    );

    el.addEventListener("dblclick", () => this.fit());
  }
}

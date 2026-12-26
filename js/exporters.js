// 画像 (PNG、SVG) への書き出しと、印刷用の紙面づくり。
import { renderToCanvas } from "./viewer.js";

const THREAD_WIDTH = 3.6; // viewer.js と同じ糸の太さ (0.1 mm 単位)
const MARGIN = 20; // 図案の周りの余白 (2 mm)

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function sizeOf(design) {
  const [x0, y0, x1, y1] = design.bounds;
  return { widthMm: (x1 - x0) / 10, heightMm: (y1 - y0) / 10 };
}

export function formatSize(design) {
  const { widthMm, heightMm } = sizeOf(design);
  const inch = (mm) => (mm / 25.4).toFixed(2);
  return `${widthMm.toFixed(1)} × ${heightMm.toFixed(1)} mm (${inch(widthMm)} × ${inch(heightMm)} in)`;
}

// 300 dpi 相当で描く。長い辺は 4000 画素まで
export function toPngBlob(design, { background = null } = {}) {
  const { widthMm, heightMm } = sizeOf(design);
  const padMm = MARGIN / 10;
  const perMm = Math.min(300 / 25.4, 4000 / (Math.max(widthMm, heightMm) + 2 * padMm));
  const width = Math.max(16, Math.round((widthMm + 2 * padMm) * perMm));
  const height = Math.max(16, Math.round((heightMm + 2 * padMm) * perMm));
  const canvas = renderToCanvas(design, width, height, { padding: padMm * perMm, background });
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("png"))), "image/png"),
  );
}

// 実寸 (mm) の大きさを持つ SVG。同じ糸が続く区間は 1 つの path にまとめる
export function toSvg(design, { background = null, scale = 1 } = {}) {
  const { coords, runs, threads } = design;
  const [x0, y0, x1, y1] = design.bounds;
  const w = x1 - x0 + 2 * MARGIN;
  const h = y1 - y0 + 2 * MARGIN;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${((w / 10) * scale).toFixed(2)}mm" height="${((h / 10) * scale).toFixed(2)}mm" viewBox="${x0 - MARGIN} ${y0 - MARGIN} ${w} ${h}">`,
  ];
  if (background) out.push(`<rect x="${x0 - MARGIN}" y="${y0 - MARGIN}" width="${w}" height="${h}" fill="${esc(background)}"/>`);
  out.push(`<g fill="none" stroke-width="${THREAD_WIDTH}" stroke-linecap="round" stroke-linejoin="round">`);
  let start = 0;
  let current = -1;
  let d = [];
  const flush = () => {
    if (d.length) out.push(`<path stroke="${esc(threads[current].color)}" d="${d.join("")}"/>`);
    d = [];
  };
  for (const [threadIndex, length] of runs) {
    if (threadIndex !== current) {
      flush();
      current = threadIndex;
    }
    let i = start * 2;
    d.push(`M${coords[i]} ${coords[i + 1]}`);
    if (length === 1) d.push("h0"); // 1 点だけの区間は点として描く
    for (let k = 1; k < length; k++) {
      i += 2;
      d.push(`L${coords[i]} ${coords[i + 1]}`);
    }
    start += length;
  }
  flush();
  out.push("</g></svg>");
  return out.join("");
}

// 印刷用の紙面 (図案 + 情報 + 糸の一覧) を HTML で返す。
// 図案は実寸。紙 (A4 とレターの両方) に収まらない大きさのときだけ縮める。
const PRINT_MAX_W = 180;
const PRINT_MAX_H = 170;

export function printSheetHtml(design) {
  const { widthMm, heightMm } = sizeOf(design);
  const fullW = widthMm + (2 * MARGIN) / 10;
  const fullH = heightMm + (2 * MARGIN) / 10;
  const scale = Math.min(1, PRINT_MAX_W / fullW, PRINT_MAX_H / fullH);
  const scaleNote = scale === 1 ? "Printed at actual size (100%)" : `Scaled to ${Math.round(scale * 100)}% to fit the page`;
  const rows = design.threads
    .map((t, i) => {
      const label = [t.name, t.number && `#${t.number}`, t.brand].filter(Boolean).map(esc).join(" · ");
      return `<tr><td>${i + 1}</td><td><svg width="9mm" height="5mm"><rect width="100%" height="100%" fill="${esc(t.color)}" stroke="#555"/></svg></td><td>${label || "—"}</td><td>${esc(t.color.toUpperCase())}</td><td class="num">${t.stitches.toLocaleString("en-US")}</td></tr>`;
    })
    .join("");
  const note = design.colorsAssumed
    ? `<p class="print-note">This file format does not store thread colors. The colors shown are placeholders.</p>`
    : "";
  return `
    <h1>${esc(design.name)}</h1>
    <p class="print-meta">${esc(formatSize(design))} · ${design.stitches.toLocaleString("en-US")} stitches · ${design.threads.length} color${design.threads.length === 1 ? "" : "s"} · ${scaleNote}</p>
    <div class="print-design">${toSvg(design, { scale })}</div>
    <table class="print-threads">
      <thead><tr><th>#</th><th>Color</th><th>Thread</th><th>RGB</th><th class="num">Stitches</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${note}`;
}

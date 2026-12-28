// 画面全体の動き。ファイルを開く、一覧、情報の表示、再生、保存。
import { APP_NAME, APP_VERSION, STORE_URL } from "./config.js";
import { engine } from "./engine.js";
import { formatSize, printSheetHtml, toPngBlob, toSvg } from "./exporters.js";
import { license } from "./store.js";
import { Viewer, renderToCanvas } from "./viewer.js";

const $ = (id) => document.getElementById(id);
const fmt = (n) => n.toLocaleString("en-US");
const plural = (n, word, many = `${word}s`) => `${fmt(n)} ${n === 1 ? word : many}`;
const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
const baseOf = (name) => (name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  node.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return node;
}

const MESSAGES = {
  unsupported: (d) => (d ? `“.${d}” files aren't supported.` : "This kind of file isn't supported."),
  unreadable: () => "This file couldn't be read. It may be damaged, or it isn't an embroidery design.",
  empty: () => "This file doesn't contain any stitches.",
  unwritable: () => "This design couldn't be saved in that format.",
  nothing_open: () => "Open a design first.",
};
const explain = (e) => (MESSAGES[e?.code] ? MESSAGES[e.code](e.detail) : "Something went wrong. Please try again.");

// ---- 状態 ------------------------------------------------------------------
const state = {
  files: [], // { id, name, path, load(), thumb, summary, failed }
  activeId: null,
  design: null,
  brands: new Map(), // 拡張子 -> メーカー名
  writable: [], // [{ ext, brand }]
};

const viewer = new Viewer($("canvas"), {
  onView: (v) => {
    $("zoom-label").textContent = `${v.zoomPercent}%`;
  },
});

// 対応形式は Python 側が持っている。最初の問い合わせが、読み書きの仕組みの起動待ちも兼ねる
const formatsReady = engine.formats().then((formats) => {
  for (const { ext, brand } of formats.readable) state.brands.set(ext, brand);
  // よく使われる形式を上に並べる
  const order = ["pes", "dst", "jef", "exp", "vp3", "xxx", "pec", "u01", "tbf"];
  const rank = (ext) => (order.indexOf(ext) + 1 || order.length + 1);
  formats.writable.sort((a, b) => rank(a.ext) - rank(b.ext));
  state.writable = formats.writable;
  $("file-input").accept = formats.readable.map((f) => `.${f.ext}`).join(",");
  buildFormatUi(formats);
  state.timing = { ...formats.timing, ready: Math.round(performance.now()) }; // 起動にかかった時間 (動作確認用)
});
formatsReady.catch(() => toast("The app couldn't start. Please close it and open it again.", "error", 0));

// ---- 知らせ、待ち表示 --------------------------------------------------------
function toast(message, kind = "info", ms = 6000) {
  const node = el("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  $("toasts").append(node);
  if (ms) setTimeout(() => node.remove(), ms);
}

let busyCount = 0;
function busy(text) {
  busyCount++;
  $("busy-text").textContent = text;
  $("busy").hidden = false;
  return () => {
    if (--busyCount === 0) $("busy").hidden = true;
  };
}

// ---- ファイルの一覧 ----------------------------------------------------------
let nextId = 1;
const entryFromFile = (file, path = file.name) => ({ id: nextId++, name: file.name, path, load: () => file.arrayBuffer() });
const entryFromHandle = (handle, path = handle.name) => ({
  id: nextId++,
  name: handle.name,
  path,
  load: async () => (await handle.getFile()).arrayBuffer(),
});
function entryFromUrl(url) {
  const name = decodeURIComponent(new URL(url, location.href).pathname.split("/").pop());
  return {
    id: nextId++,
    name,
    path: name,
    load: async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    },
  };
}

// フォルダの中の刺繍ファイルを集める (下の階層も 4 段まで)
async function collectFolder(dir, prefix = "", depth = 0, out = []) {
  for await (const handle of dir.values()) {
    if (out.length >= 5000) break;
    if (handle.kind === "file") {
      if (state.brands.has(extOf(handle.name))) out.push(entryFromHandle(handle, prefix + handle.name));
    } else if (depth < 4) {
      await collectFolder(handle, `${prefix}${handle.name}/`, depth + 1, out);
    }
  }
  return out;
}

// entries を一覧に加えて、最初の 1 件を開く。
// explicit: 利用者が名指しで選んだファイル。対応していない形式なら知らせる (フォルダの場合は黙って飛ばす)
async function addEntries(entries, { replace = false, explicit = true } = {}) {
  const done = busy("Starting…");
  try {
    await formatsReady;
  } catch {
    return;
  } finally {
    done();
  }
  const ok = entries.filter((e) => state.brands.has(extOf(e.name)));
  const skipped = entries.length - ok.length;
  if (skipped && explicit) {
    const first = entries.find((e) => !state.brands.has(extOf(e.name)));
    toast(skipped === 1 ? `“${first.name}” isn't a supported embroidery file.` : `${skipped} files aren't supported embroidery files and were skipped.`, "error");
  }
  if (!ok.length) {
    if (!explicit) toast("No embroidery files were found in that folder.");
    return;
  }
  state.files = replace ? ok : [...state.files, ...ok];
  renderFileList();
  openEntry(ok[0]);
}

const thumbQueue = [];
let thumbRunning = false;
const thumbObserver = new IntersectionObserver(
  (items) => {
    for (const item of items) {
      if (!item.isIntersecting) continue;
      thumbObserver.unobserve(item.target);
      const entry = state.files.find((f) => f.id === Number(item.target.dataset.id));
      if (entry && !entry.thumb && !entry.failed) thumbQueue.push(entry);
    }
    pumpThumbs();
  },
  { root: $("file-list"), rootMargin: "200px" },
);

function setThumb(entry, design) {
  entry.thumb = renderToCanvas(design, 128, 128, { padding: 8, minWidth: 1.2 }).toDataURL();
  entry.summary = `${((design.bounds[2] - design.bounds[0]) / 10).toFixed(0)} × ${((design.bounds[3] - design.bounds[1]) / 10).toFixed(0)} mm · ${fmt(design.stitches)} st`;
  updateFileItem(entry);
}

// 見えている行の縮小画像を 1 件ずつ作る
async function pumpThumbs() {
  if (thumbRunning) return;
  thumbRunning = true;
  while (thumbQueue.length) {
    const entry = thumbQueue.shift();
    if (entry.thumb || entry.failed || !state.files.includes(entry)) continue;
    try {
      setThumb(entry, await engine.peek(entry.name, await entry.load()));
    } catch {
      entry.failed = true;
      updateFileItem(entry);
    }
  }
  thumbRunning = false;
}

function renderFileList() {
  const many = state.files.length > 1;
  $("files").hidden = !many;
  $("btn-batch").hidden = !many;
  $("files-count").textContent = plural(state.files.length, "design");
  thumbObserver.disconnect();
  const list = $("file-list");
  list.replaceChildren(
    ...state.files.map((entry) => {
      const item = el(
        "li",
        { "data-id": entry.id, title: entry.path, tabindex: "0", onclick: () => openEntry(entry) },
        el("div", { class: "thumb" }),
        el("div", { class: "file-text" }, el("div", { class: "file-name" }, entry.name), el("div", { class: "file-sub" })),
      );
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEntry(entry);
        }
      });
      return item;
    }),
  );
  for (const entry of state.files) updateFileItem(entry);
  for (const item of list.children) thumbObserver.observe(item);
}

function updateFileItem(entry) {
  const item = $("file-list").querySelector(`[data-id="${entry.id}"]`);
  if (!item) return;
  item.classList.toggle("active", entry.id === state.activeId);
  item.classList.toggle("failed", !!entry.failed);
  const thumb = item.querySelector(".thumb");
  if (entry.thumb && !thumb.firstChild) thumb.append(el("img", { src: entry.thumb, alt: "" }));
  item.querySelector(".file-sub").textContent = entry.failed ? "Can't be opened" : entry.summary || extOf(entry.name).toUpperCase();
}

// ---- 開く --------------------------------------------------------------------
// 続けて何件も選ばれたときに、最後に選ばれたものが必ず表示されるよう、1 件ずつ順に処理する
let openChain = Promise.resolve();
let latestOpen = 0;

function openEntry(entry) {
  const ticket = ++latestOpen;
  openChain = openChain.then(async () => {
    if (ticket !== latestOpen) return; // もう別のファイルが選ばれている
    const done = busy(`Opening ${entry.name}…`);
    try {
      const design = await engine.open(entry.name, await entry.load());
      showDesign(entry, design);
    } catch (e) {
      entry.failed = true;
      updateFileItem(entry);
      toast(`${entry.name}: ${explain(e)}`, "error");
      // 読み書きの側が覚えているデータは、直前に表示していたもののまま
    } finally {
      done();
    }
  });
}

function showDesign(entry, design) {
  stopPlayback();
  const previous = state.activeId;
  state.design = design;
  state.activeId = entry.id;
  entry.failed = false;
  if (!entry.thumb) setThumb(entry, design);
  const old = state.files.find((f) => f.id === previous);
  if (old) updateFileItem(old);
  updateFileItem(entry);
  $("file-list").querySelector(".active")?.scrollIntoView({ block: "nearest" });

  $("empty").hidden = true;
  $("view-controls").hidden = false;
  $("playbar").hidden = false;
  $("info").hidden = false;
  for (const b of document.querySelectorAll(".needs-design")) b.disabled = false;
  document.title = `${design.name} — ${APP_NAME}`;

  viewer.setDesign(design);
  $("sim").max = design.stitches;
  renderInfo();
  updateSim(design.stitches);
}

// ---- 情報の欄 ----------------------------------------------------------------
const EXTRA_LABELS = { name: "Design name", author: "Author", copyright: "Copyright", category: "Category", keywords: "Keywords", comments: "Comments", version: "File version" };

function renderInfo() {
  const d = state.design;
  const ext = extOf(d.name);
  const brand = state.brands.get(ext);
  const rows = [
    ["Format", `${ext.toUpperCase()}${brand ? ` (${brand})` : ""}`],
    ["Size", formatSize(d)],
    ["Stitches", fmt(d.stitches)],
    ["Colors", fmt(d.threads.length)],
    ["Jumps", fmt(d.jumps)],
    ["Trims", fmt(d.trims)],
  ];
  for (const [key, label] of Object.entries(EXTRA_LABELS)) {
    if (d.extras[key] != null) rows.push([label, String(d.extras[key])]);
  }

  const note = d.colorsAssumed
    ? [el("p", { class: "note" }, `${ext.toUpperCase()} files don't store thread colors, so these are placeholders. Click a color to change it.`)]
    : [];
  $("info").replaceChildren(
    el("h2", { title: d.name }, d.name),
    el("dl", { class: "facts" }, rows.map(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
    el("h3", {}, "Threads"),
    ...note,
    el(
      "ol",
      { class: "threads", id: "threads" },
      d.threads.map((t, i) => {
        const picker = el("input", { type: "color", value: t.color, "aria-label": `Color ${i + 1}` });
        const swatch = el("label", { class: "swatch", title: "Change color", style: `background:${t.color}` }, picker);
        picker.addEventListener("input", () => {
          t.color = picker.value;
          swatch.style.background = t.color;
          viewer.render();
        });
        picker.addEventListener("change", () => {
          engine.recolor(i, picker.value).catch((e) => toast(explain(e), "error"));
          const entry = state.files.find((f) => f.id === state.activeId);
          if (entry) {
            entry.thumb = null;
            $("file-list").querySelector(`[data-id="${entry.id}"] .thumb`)?.replaceChildren();
            setThumb(entry, d);
          }
        });
        const sub = [t.number && `#${t.number}`, t.brand, plural(t.stitches, "stitch", "stitches")].filter(Boolean).join(" · ");
        return el(
          "li",
          { "data-thread": i },
          el("span", { class: "t-index" }, String(i + 1)),
          swatch,
          el("div", { class: "t-text" }, el("div", { class: "t-name" }, t.name || `Color ${i + 1}`), el("div", { class: "t-sub" }, sub)),
        );
      }),
    ),
  );
}

// ---- 再生 --------------------------------------------------------------------
let playing = false;
let lastTick = 0;
let carry = 0;

// count 点目がどの糸か
function threadAt(count) {
  let start = 0;
  let thread = 0;
  for (const [index, length] of state.design.runs) {
    thread = index;
    start += length;
    if (start >= count) break;
  }
  return thread;
}

function updateSim(count) {
  const d = state.design;
  count = Math.max(0, Math.min(count, d.stitches));
  viewer.setCount(count);
  $("sim").value = count;
  const all = count === d.stitches;
  const thread = threadAt(Math.max(count, 1));
  $("sim-label").textContent = all ? `${fmt(d.stitches)} stitches` : `${fmt(count)} / ${fmt(d.stitches)} · color ${thread + 1} of ${d.threads.length}`;
  for (const li of document.querySelectorAll("#threads li")) {
    li.classList.toggle("current", !all && Number(li.dataset.thread) === thread);
  }
}

function tick(now) {
  if (!playing) return;
  const d = state.design;
  const rate = Math.max(60, d.stitches / 25) * Number($("sim-speed").value); // 標準の速さで全体が約 25 秒
  carry += (Math.min(100, now - lastTick) / 1000) * rate;
  lastTick = now;
  const step = Math.floor(carry);
  carry -= step;
  const next = viewer.count + step;
  updateSim(next);
  if (next >= d.stitches) stopPlayback();
  else requestAnimationFrame(tick);
}

function startPlayback() {
  if (!state.design || playing) return;
  if (viewer.count >= state.design.stitches) updateSim(0);
  playing = true;
  carry = 0;
  lastTick = performance.now();
  $("btn-play").classList.add("playing");
  $("btn-play").setAttribute("aria-label", "Pause");
  requestAnimationFrame(tick);
}

function stopPlayback() {
  playing = false;
  $("btn-play").classList.remove("playing");
  $("btn-play").setAttribute("aria-label", "Play");
}

// ---- Pro ---------------------------------------------------------------------
function updateProUi() {
  $("btn-upgrade").hidden = license.pro;
  $("pro-badge").hidden = !license.pro;
}

// アプリとして入れて使っているか (ブラウザのタブで開いているのではなく)
const installed = ["standalone", "window-controls-overlay", "minimal-ui"].some((m) => matchMedia(`(display-mode: ${m})`).matches);

function renderUpgrade() {
  const left = license.freeLeft();
  $("btn-buy").hidden = !license.storeAvailable;
  $("btn-buy").disabled = false;
  $("btn-buy").textContent = license.price ? `Buy Pro — ${license.price}` : "Buy Pro";
  $("link-store").hidden = license.storeAvailable || installed || !STORE_URL;
  if (STORE_URL) $("link-store").href = STORE_URL;
  $("upgrade-status").textContent = license.storeAvailable
    ? left
      ? `You have ${plural(left, "free export")} left.`
      : ""
    : installed
      ? `Couldn't connect to the Microsoft Store. Close the app, open it again and try once more. (${license.reason})`
      : "Pro is available in the Microsoft Store version of this app.";
}

async function showUpgrade(reason = "") {
  $("upgrade-reason").textContent = reason;
  $("upgrade-reason").hidden = !reason;
  renderUpgrade();
  $("dlg-upgrade").showModal();
  // 起動直後は Store につながらないことがあるので、つながっていなければここでもう一度試す
  if (!license.storeAvailable && installed) {
    $("upgrade-status").textContent = "Connecting to the Microsoft Store…";
    await license.init();
    updateProUi();
    dgUpdate();
    if (license.pro) {
      $("dlg-upgrade").close();
      toast("Pro is unlocked.", "ok");
    } else {
      renderUpgrade();
    }
  }
}

// 書き出しの前に呼ぶ。続けてよければ true
function mayExport() {
  if (license.pro || license.freeLeft() > 0) return true;
  showUpgrade("You've used your free exports.");
  return false;
}

// 書き出しが済んだあとに呼ぶ
function exported(what) {
  if (license.pro) {
    toast(what, "ok");
    return;
  }
  license.useFree();
  const left = license.freeLeft();
  toast(`${what} ${left ? `${plural(left, "free export")} left.` : "That was your last free export."}`, "ok");
}

// ---- 保存 --------------------------------------------------------------------
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// 保存先を選んでもらって書く。保存したファイル名を返す。利用者がやめたら null
async function saveBlob(blob, name, description) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description, accept: { [blob.type || "application/octet-stream"]: [`.${extOf(name)}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return handle.name;
    } catch (e) {
      if (e.name === "AbortError") return null;
      // 保存先を選ぶ画面を出せなかった場合は、下の方法 (ダウンロード) で保存する
    }
  }
  download(blob, name);
  return name;
}

async function saveAs(ext) {
  if (!state.design || !mayExport()) return;
  const done = busy("Converting…");
  let bytes;
  try {
    bytes = await engine.saveAs(ext);
  } catch (e) {
    toast(explain(e), "error");
    return;
  } finally {
    done();
  }
  const brand = state.brands.get(ext);
  const saved = await saveBlob(new Blob([bytes]), `${baseOf(state.design.name)}.${ext}`, `${ext.toUpperCase()}${brand ? ` (${brand})` : ""} embroidery`);
  if (saved) exported(`Saved ${saved}.`);
}

async function exportImage(kind) {
  const d = state.design;
  if (!d || !mayExport()) return;
  let blob;
  let name;
  if (kind === "svg") {
    blob = new Blob([toSvg(d)], { type: "image/svg+xml" });
    name = `${baseOf(d.name)}.svg`;
  } else {
    blob = await toPngBlob(d, { background: kind === "png" ? viewer.options.fabric : null });
    name = `${baseOf(d.name)}.png`;
  }
  const saved = await saveBlob(blob, name, kind === "svg" ? "SVG drawing" : "PNG picture");
  if (saved) exported(`Saved ${saved}.`);
}

function printDesign() {
  if (!state.design || !mayExport()) return;
  $("print-sheet").innerHTML = printSheetHtml(state.design);
  window.print();
  exported("Sent to the print window.");
}

// ---- まとめて変換 ------------------------------------------------------------
async function existsIn(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e) {
    if (e.name === "NotFoundError") return false;
    if (e.name === "TypeMismatchError") return true; // 同じ名前のフォルダがある
    throw e;
  }
}

// 既にあるファイルは上書きしない。同じ名前があれば「名前 (1).pes」のようにする
async function writeUnique(dir, name, bytes) {
  let candidate = name;
  for (let i = 1; await existsIn(dir, candidate); i++) candidate = `${baseOf(name)} (${i}).${extOf(name)}`;
  const handle = await dir.getFileHandle(candidate, { create: true });
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
}

function openBatch() {
  if (!license.pro) {
    showUpgrade("Converting many files at once is part of Pro.");
    return;
  }
  $("batch-summary").textContent = `${plural(state.files.length, "file")} in the list will be converted.`;
  $("batch-progress").textContent = "";
  $("batch-failed").replaceChildren();
  $("btn-batch-run").disabled = false;
  $("dlg-batch").showModal();
}

async function runBatch() {
  const ext = $("batch-format").value;
  let dir = null;
  if (window.showDirectoryPicker) {
    try {
      dir = await window.showDirectoryPicker({ mode: "readwrite", id: "converted" });
    } catch (e) {
      if (e.name === "AbortError") return;
      throw e;
    }
  }
  $("btn-batch-run").disabled = true;
  $("batch-failed").replaceChildren();
  const files = [...state.files];
  let converted = 0;
  for (const [i, entry] of files.entries()) {
    $("batch-progress").textContent = `Converting ${i + 1} of ${files.length}: ${entry.name}`;
    try {
      const bytes = await engine.convert(entry.name, await entry.load(), ext);
      const name = `${baseOf(entry.name)}.${ext}`;
      if (dir) await writeUnique(dir, name, bytes);
      else download(new Blob([bytes]), name);
      converted++;
    } catch (e) {
      $("batch-failed").append(el("li", {}, `${entry.name}: ${e.code ? explain(e) : "couldn't be saved."}`));
    }
  }
  const failed = files.length - converted;
  $("batch-progress").textContent = `Done. ${plural(converted, "file")} converted${failed ? `, ${failed} skipped` : ""}.`;
  $("btn-batch-run").disabled = false;
}

// ---- メニュー、ダイアログの中身 ------------------------------------------------
function buildFormatUi(formats) {
  $("menu-save").replaceChildren(
    ...formats.writable.map(({ ext, brand }) =>
      el("button", { onclick: () => saveAs(ext) }, el("b", {}, ext.toUpperCase()), el("span", {}, brand)),
    ),
  );
  $("batch-format").replaceChildren(
    ...formats.writable.map(({ ext, brand }) => el("option", { value: ext }, `${ext.toUpperCase()} — ${brand}`)),
  );
  const list = (items) => items.map((f) => f.ext.toUpperCase()).join(" · ");
  $("about-read").textContent = list(formats.readable);
  $("about-write").textContent = list(formats.writable);
  $("formats-line").textContent = `PES · DST · JEF · EXP · VP3 · HUS · XXX · SEW · PEC · and ${formats.readable.length - 9} more`;
}

function closeMenus(except = null) {
  for (const menu of document.querySelectorAll(".menu")) if (menu !== except) menu.hidden = true;
}

// ---- 操作の受け付け ----------------------------------------------------------
function pickFiles() {
  $("file-input").click();
}

async function pickFolder() {
  if (!window.showDirectoryPicker) {
    toast("Opening a folder isn't available in this browser. Choose the files instead.");
    return;
  }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ id: "designs" });
  } catch (e) {
    if (e.name !== "AbortError") toast("That folder couldn't be opened.", "error");
    return;
  }
  const done = busy("Looking for designs…");
  let entries;
  try {
    await formatsReady;
    entries = await collectFolder(dir);
  } finally {
    done();
  }
  entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
  addEntries(entries, { replace: true, explicit: false });
}

function bind() {
  $("btn-open").onclick = pickFiles;
  $("btn-open-2").onclick = pickFiles;
  $("btn-folder").onclick = pickFolder;
  $("btn-sample").onclick = () => addEntries([entryFromUrl("samples/flower.pes")]);
  $("file-input").onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = ""; // 同じファイルをもう一度選べるようにする
    if (files.length) addEntries(files.map((f) => entryFromFile(f)));
  };

  $("btn-print").onclick = printDesign;
  $("btn-batch").onclick = openBatch;
  $("btn-batch-run").onclick = () => runBatch().catch(() => toast("The files couldn't be saved to that folder.", "error"));
  $("btn-upgrade").onclick = () => showUpgrade();
  $("btn-about").onclick = () => $("dlg-about").showModal();
  $("btn-buy").onclick = async () => {
    $("btn-buy").disabled = true;
    try {
      if (await license.buy()) {
        $("dlg-upgrade").close();
        updateProUi();
        toast("Thank you! Pro is unlocked.", "ok");
      } else {
        $("upgrade-status").textContent = "The purchase wasn't completed. You have not been charged.";
      }
    } catch (e) {
      $("upgrade-status").textContent = `The purchase couldn't be completed. Please try again. (${e.name})`;
    } finally {
      $("btn-buy").disabled = false;
      dgUpdate();
    }
  };

  for (const button of document.querySelectorAll("[data-menu]")) {
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $(button.dataset.menu);
      closeMenus(menu);
      menu.hidden = !menu.hidden;
    });
  }
  document.addEventListener("click", () => closeMenus());
  for (const item of document.querySelectorAll("[data-export]")) item.onclick = () => exportImage(item.dataset.export);

  $("btn-zoom-in").onclick = () => viewer.zoomAt(1.25);
  $("btn-zoom-out").onclick = () => viewer.zoomAt(0.8);
  $("btn-fit").onclick = () => viewer.fit();
  $("opt-grid").onchange = (e) => viewer.setOption("grid", e.target.checked);
  $("opt-jumps").onchange = (e) => viewer.setOption("jumps", e.target.checked);
  $("opt-fabric").oninput = (e) => viewer.setOption("fabric", e.target.value);

  $("btn-play").onclick = () => (playing ? stopPlayback() : startPlayback());
  $("sim").oninput = (e) => {
    stopPlayback();
    updateSim(Number(e.target.value));
  };

  // ドラッグ & ドロップ。フォルダを落とした場合は中身を集める
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    $("drop-hint").hidden = false;
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      $("drop-hint").hidden = true;
    }
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $("drop-hint").hidden = true;
    const items = [...e.dataTransfer.items].filter((i) => i.kind === "file");
    if (items.length && items[0].getAsFileSystemHandle) {
      // ハンドルの取り出しは、このイベントの処理中に全部始めておく必要がある
      const handles = (await Promise.all(items.map((i) => i.getAsFileSystemHandle()))).filter(Boolean);
      await formatsReady.catch(() => {});
      const entries = [];
      let fromFolder = false;
      for (const handle of handles) {
        if (handle.kind === "file") entries.push(entryFromHandle(handle));
        else {
          fromFolder = true;
          entries.push(...(await collectFolder(handle, `${handle.name}/`)));
        }
      }
      addEntries(entries, { explicit: !fromFolder });
    } else {
      addEntries([...e.dataTransfer.files].map((f) => entryFromFile(f)));
    }
  });

  window.addEventListener("keydown", (e) => {
    if (document.querySelector("dialog[open]")) return;
    const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) && e.target.type !== "range" && e.target.type !== "checkbox";
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === "o") {
      e.preventDefault();
      pickFiles();
    } else if (ctrl && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (state.design) {
        closeMenus();
        $("menu-save").hidden = false;
        $("menu-save").querySelector("button")?.focus();
      }
    } else if (ctrl && e.key.toLowerCase() === "p") {
      e.preventDefault();
      printDesign();
    } else if (e.key === "Escape") {
      closeMenus();
    } else if (!state.design || typing || ctrl) {
      return;
    } else if (e.key === " " && e.target.tagName !== "BUTTON") {
      e.preventDefault();
      playing ? stopPlayback() : startPlayback();
    } else if (e.key === "+" || e.key === "=") {
      viewer.zoomAt(1.25);
    } else if (e.key === "-") {
      viewer.zoomAt(0.8);
    } else if (e.key === "0") {
      viewer.fit();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && e.target.id !== "sim") {
      e.preventDefault();
      stopPlayback();
      updateSim(viewer.count + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 50 : 1));
    }
  });

  // 印刷が終わったら紙面を片付ける
  window.addEventListener("afterprint", () => $("print-sheet").replaceChildren());
}

// ---- 起動 --------------------------------------------------------------------
bind();
$("about-title").textContent = `${APP_NAME} ${APP_VERSION}`;
license.init().finally(() => {
  updateProUi();
  dgUpdate();
});

// 一時的な診断 (2026-12-28)。Store から入れたアプリで購入の流れを確かめている間だけ、
// 画面の左下に Store の応答を小さく出す。一般公開の前に、この関数と呼び出しを消す
function dgUpdate() {
  if (!installed) return;
  let box = $("dg-box");
  if (!box) {
    box = el("div", { id: "dg-box" });
    box.style.cssText = "position:fixed;left:6px;bottom:4px;z-index:9;font:11px Consolas,monospace;color:#555;pointer-events:none;max-width:95vw";
    document.body.append(box);
  }
  box.textContent = `DG4 store=${license.storeAvailable} pro=${license.pro} reason=[${license.reason}] ${JSON.stringify(license.diag)}`;
}

// エクスプローラーでファイルをダブルクリックして起動された場合
if ("launchQueue" in window) {
  window.launchQueue.setConsumer((params) => {
    if (params.files?.length) addEntries(params.files.map((h) => entryFromHandle(h)));
  });
}

// ?open=相対パス[,相対パス…] で、同じサイトにあるファイルを開く (見本と動作確認用)
const toOpen = new URLSearchParams(location.search).get("open");
if (toOpen) {
  const urls = toOpen.split(",").filter((u) => new URL(u, location.href).origin === location.origin);
  if (urls.length) addEntries(urls.map(entryFromUrl));
}

const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
// この PC での動作確認用に、中の部品を外から触れるようにする
if (isLocal) window.__app = { state, engine, viewer, license, toSvg, toPngBlob, printSheetHtml };

// オフラインでも使えるようにする。この PC での開発中は、古いファイルが残らないよう ?sw=1 のときだけ入れる
if ("serviceWorker" in navigator && (!isLocal || new URLSearchParams(location.search).get("sw") === "1")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

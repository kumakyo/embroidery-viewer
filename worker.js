// 刺繍データの読み書きを担当するワーカー。
// ブラウザ内の Python (Pyodide) に pyembroidery を載せ、py/bridge.py を呼ぶ。
// ファイルはこのワーカーの中のメモリ上の仮想ファイルとして扱い、PC の外には一切送らない。
import { loadPyodide } from "./vendor/pyodide/pyodide.mjs";

// コンパイル済みの pyembroidery (tools/build_vendor.mjs で作る)
const PACKAGE = "./vendor/pyembroidery-1.5.1.pyc.zip";
const WORK = "/work";
let pyodide;
let call; // bridge.call

const timing = {}; // 起動の各段階にかかった時間 (ミリ秒)。動作確認用

async function boot() {
  const t0 = performance.now();
  // Python 本体と並行して、載せるファイルも取りに行く
  const files = Promise.all([
    fetch(new URL(PACKAGE, import.meta.url)).then((r) => r.arrayBuffer()),
    fetch(new URL("./py/bridge.py", import.meta.url)).then((r) => r.text()),
  ]);
  pyodide = await loadPyodide({ indexURL: new URL("./vendor/pyodide/", import.meta.url).href });
  timing.python = Math.round(performance.now() - t0);
  const [pkg, bridge] = await files;
  pyodide.FS.mkdirTree(WORK);
  pyodide.FS.mkdirTree("/app");
  pyodide.unpackArchive(pkg, "zip", { extractDir: "/app" });
  pyodide.FS.writeFile("/app/bridge.py", bridge);
  pyodide.runPython('import sys\nsys.path.insert(0, "/app")');
  call = pyodide.pyimport("bridge").call;
  timing.packages = Math.round(performance.now() - t0) - timing.python;
}

function py(name, ...args) {
  const res = JSON.parse(call(name, JSON.stringify(args)));
  if (!res.ok) throw Object.assign(new Error(res.code), { code: res.code, detail: res.detail });
  return res.result;
}

const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");

function remove(path) {
  try {
    pyodide.FS.unlink(path);
  } catch {
    // 無ければ何もしない
  }
}

// 入力ファイルを仮想ファイルに置き、fn を実行して後始末する
function withInput(name, bytes, fn) {
  const src = `${WORK}/in.${extOf(name) || "bin"}`;
  pyodide.FS.writeFile(src, new Uint8Array(bytes));
  try {
    return fn(src);
  } finally {
    remove(src);
  }
}

function loadDesign(kind, name, bytes) {
  const coordsPath = `${WORK}/coords.bin`;
  return withInput(name, bytes, (src) => {
    const meta = py(kind, src, coordsPath);
    const raw = pyodide.FS.readFile(coordsPath);
    remove(coordsPath);
    const coords = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    return { result: { meta, coords }, transfer: [coords] };
  });
}

function readOutput(path) {
  const raw = pyodide.FS.readFile(path);
  remove(path);
  const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  return { result: bytes, transfer: [bytes] };
}

const handlers = {
  formats: () => ({ result: { ...py("formats"), timing } }),
  open: ({ name, bytes }) => loadDesign("open_file", name, bytes),
  peek: ({ name, bytes }) => loadDesign("peek_file", name, bytes),
  recolor: ({ index, color }) => ({ result: py("recolor", index, color) }),
  saveAs: ({ ext }) => {
    const out = `${WORK}/out.${ext}`;
    py("save_as", out);
    return readOutput(out);
  },
  convert: ({ name, bytes, ext }) =>
    withInput(name, bytes, (src) => {
      const out = `${WORK}/out.${ext}`;
      py("convert_file", src, out);
      return readOutput(out);
    }),
};

const ready = boot();

self.onmessage = async ({ data }) => {
  const { id, type, payload } = data;
  try {
    await ready;
    const { result, transfer = [] } = handlers[type](payload || {});
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (e) {
    self.postMessage({ id, ok: false, code: e.code || "internal", detail: e.detail || String(e.message || e) });
  }
};

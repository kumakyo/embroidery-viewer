// ワーカー (worker.js) への呼び出しを Promise で包む。

export class EngineError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

const worker = new Worker(new URL("../worker.js", import.meta.url), { type: "module" });
const pending = new Map();
let nextId = 1;

worker.onmessage = ({ data }) => {
  const entry = pending.get(data.id);
  if (!entry) return;
  pending.delete(data.id);
  if (data.ok) entry.resolve(data.result);
  else entry.reject(new EngineError(data.code, data.detail));
};
worker.onerror = (e) => {
  // ワーカー自体が起動できなかった場合、待っている呼び出しを全部失敗にする
  for (const entry of pending.values()) entry.reject(new EngineError("engine_failed", e.message));
  pending.clear();
};

function send(type, payload, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

function toDesign(name, { meta, coords }) {
  return { name, ...meta, coords: new Int32Array(coords) };
}

export const engine = {
  formats: () => send("formats"),
  // bytes は ArrayBuffer。ワーカーへは写しを渡すので、呼び出し側の bytes はそのまま使える
  open: async (name, bytes) => toDesign(name, await send("open", { name, bytes })),
  peek: async (name, bytes) => toDesign(name, await send("peek", { name, bytes })),
  recolor: (index, color) => send("recolor", { index, color }),
  saveAs: (ext) => send("saveAs", { ext }),
  convert: (name, bytes, ext) => send("convert", { name, bytes, ext }),
};

// Pro (買い切り) の状態と、Microsoft Store での購入。
// Store から入れたアプリの中でだけ、Digital Goods API で購入と購入済みの確認ができる。
// 参考: https://learn.microsoft.com/microsoft-edge/progressive-web-apps/how-to/digital-goods-api
import { FREE_EXPORTS, PRO_SKU } from "./config.js";

const BILLING = "https://store.microsoft.com/billing";
const KEY_PRO = "evc.pro";
const KEY_USED = "evc.exportsUsed";

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 保存できない環境では覚えないだけ
  }
}

const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);

export const license = {
  pro: false,
  storeAvailable: false, // Store 版として動いていて購入できる
  price: "", // 表示用の価格 (例: $7.99)
  reason: "", // Store につながらなかった理由。問い合わせへの対応用に画面へ出す
  diag: {}, // 起動時に Store から返ってきた内容の記録
  _service: null,

  async init() {
    // 開発中の確認用。この PC で動かしているときだけ ?pro=1 で Pro として扱う
    if (isLocal && new URLSearchParams(location.search).get("pro") === "1") {
      this.pro = true;
      return;
    }
    this.diag = {};
    if (typeof window.getDigitalGoodsService !== "function") {
      this.reason = "no-api"; // ブラウザで開いている場合など
      return;
    }
    try {
      this._service = await window.getDigitalGoodsService(BILLING);
    } catch (e) {
      this.reason = `${e.name}: ${e.message}`;
      return;
    }
    if (!this._service) {
      this.reason = "null-service";
      return;
    }
    this.reason = "";
    this.storeAvailable = true;
    this.pro = read(KEY_PRO) === "1"; // Store に問い合わせできないとき (オフラインなど) は前回の結果を使う
    try {
      const purchases = await this._service.listPurchases();
      this.diag.purchases = purchases.map((p) => p.itemId);
      this.pro = purchases.some((p) => p.itemId === PRO_SKU);
      write(KEY_PRO, this.pro ? "1" : "");
    } catch (e) {
      this.diag.purchases = `${e.name}: ${e.message}`; // 前回の結果のまま
    }
    try {
      const [item] = await this._service.getDetails([PRO_SKU]);
      this.diag.details = item ? `${item.itemId} ${item.price.value} ${item.price.currency}` : "none";
      if (item) {
        this.price = new Intl.NumberFormat(navigator.language, {
          style: "currency",
          currency: item.price.currency,
        }).format(item.price.value);
      }
    } catch (e) {
      this.diag.details = `${e.name}: ${e.message}`; // 価格を出せないだけ
    }
  },

  // Store の購入画面を出す。買えたら true、利用者がやめたら false
  async buy() {
    const methods = [{ supportedMethods: BILLING, data: { sku: PRO_SKU } }];
    let request;
    try {
      request = new PaymentRequest(methods);
    } catch {
      // 合計金額の指定を必須とする実装向け。金額は Store 側で決まるので、ここの値は使われない
      request = new PaymentRequest(methods, { total: { label: "Total", amount: { currency: "USD", value: "0" } } });
    }
    let response;
    try {
      response = await request.show();
    } catch (e) {
      if (e.name === "AbortError") return false;
      throw e;
    }
    await response.complete("success");
    this.pro = true;
    write(KEY_PRO, "1");
    return true;
  },

  freeLeft() {
    return Math.max(0, FREE_EXPORTS - (parseInt(read(KEY_USED), 10) || 0));
  },

  useFree() {
    write(KEY_USED, String((parseInt(read(KEY_USED), 10) || 0) + 1));
  },
};

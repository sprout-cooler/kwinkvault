/**
 * 与 NAS 通信的请求层。
 *
 * 两种入口（地址都由「NAS 地址 + 应用路径」拼出）：
 *  - 设备直连端口（推荐）：base = http://<NAS-IP>:39231，appPath 为空 → http://<ip>:39231/api/...
 *    与 NAS 网页登录态无关，只认 Bearer 设备令牌，浏览器插件必须走这个入口。
 *  - 统一网关（仅浏览器里恰好有 fnOS 登录态时可用）：
 *    base = http://<NAS-IP>:5666，appPath=/app/kwinkvault → http://<ip>:5666/app/kwinkvault/api/...
 *    网关会校验网页登录态，未登录时返回的是登录页 HTML 而不是 JSON。
 */

"use strict";

(function () {
  const NasClient = {
    endpoint(cfg, path) {
      const origin = String(cfg.nasOrigin || "").replace(/\/+$/, "");
      // appPath 允许为空字符串（设备直连端口，API 挂在根路径）
      const app = String(cfg.appPath == null ? "/app/kwinkvault" : cfg.appPath).replace(/\/+$/, "");
      return `${origin}${app}/api${path}`;
    },

    headers(cfg, extra) {
      const h = { ...(extra || {}) };
      if (cfg.token) h["Authorization"] = "Bearer " + cfg.token;
      return h;
    },

    /**
     * 统一解析响应：
     *  - 401 → UNAUTHORIZED（令牌失效）；
     *  - 2xx 但不是 JSON（典型：飞牛网关把未登录请求 302 到登录页，fetch 跟随后拿到 200 HTML）
     *    → BAD_RESPONSE，给出可操作的错误信息，绝不能把 null 当数据返回（options 页曾因此崩在 meta.kdf）。
     */
    async parseResponse(res, url) {
      const ctype = String(res.headers.get("content-type") || "").toLowerCase();
      let data = null;
      let parseError = null;
      // 先看 body 文本：登录页拦截时 content-type 是 text/html，JSON.parse 必失败
      const text = await res.text().catch(() => "");
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (e) {
          parseError = e;
        }
      }
      if (res.status === 401) {
        const err = new Error((data && data.message) || "设备令牌已失效，请重新配对");
        err.code = "UNAUTHORIZED";
        err.status = 401;
        throw err;
      }
      if (!res.ok) {
        const err = new Error((data && data.message) || `HTTP ${res.status}`);
        err.code = (data && data.error) || "ERROR";
        err.status = res.status;
        throw err;
      }
      if (parseError || ctype.indexOf("json") === -1) {
        const looksLikeHtml = /^\s*</.test(text) || ctype.indexOf("html") !== -1;
        const err = new Error(
          looksLikeHtml
            ? "NAS 返回了网页而不是接口数据（通常是地址填成了网关入口、或登录态已失效）。请改用 Web 端生成的「一键配对串」，或把 NAS 地址改为插件直连地址（带 39231 端口、不带 /app/kwinkvault）"
            : `NAS 返回了无法解析的响应（${ctype || "无 Content-Type"}）`,
        );
        err.code = "BAD_RESPONSE";
        err.status = res.status;
        err.url = url;
        throw err;
      }
      return data;
    },

    async request(cfg, method, path, body) {
      const url = this.endpoint(cfg, path);
      const opt = { method, headers: this.headers(cfg) };
      if (body !== undefined) {
        opt.headers["Content-Type"] = "application/json";
        opt.body = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(url, opt);
      } catch (e) {
        const err = new Error("无法连接 NAS，请检查地址、端口与网络（插件需有该地址的访问权限）");
        err.code = "NETWORK";
        throw err;
      }
      return this.parseResponse(res, url);
    },

    health: (cfg) => NasClient.request(cfg, "GET", "/health"),
    session: (cfg) => NasClient.request(cfg, "GET", "/session"),
    vault: (cfg) => NasClient.request(cfg, "GET", "/vault"),
    // 加密的模板与分类定义；服务端只保存 {iv, ct}，插件用 vaultKey 自行解密
    getExtras: (cfg) => NasClient.request(cfg, "GET", "/extras"),
    saveExtras: (cfg, extras) => NasClient.request(cfg, "POST", "/extras", { extras }),
    changes: (cfg, cursor, limit) =>
      NasClient.request(cfg, "GET", `/sync/changes?cursor=${encodeURIComponent(cursor)}&limit=${limit || 200}`),
    push: (cfg, deviceId, ops) => NasClient.request(cfg, "POST", "/sync/push", { deviceId, ops }),
    redeem: async (cfg, body) => {
      const origin = String(cfg.nasOrigin || "").replace(/\/+$/, "");
      const app = String(cfg.appPath == null ? "/app/kwinkvault" : cfg.appPath).replace(/\/+$/, "");
      const url = `${origin}${app}/api/pair/redeem`;
      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (e) {
        const err = new Error("无法连接 NAS，请检查地址、端口与网络（插件需有该地址的访问权限）");
        err.code = "NETWORK";
        throw err;
      }
      const data = await NasClient.parseResponse(res, url);
      if (!data || !data.token) {
        const err = new Error("配对响应缺少设备令牌，请确认 NAS 上的应用版本支持设备直连（1.0.3+）");
        err.code = "BAD_RESPONSE";
        throw err;
      }
      return data;
    },
  };

  self.NasClient = NasClient;
})();

/**
 * Web UI 的 API 客户端。
 * 自动识别运行环境：fnOS 统一网关（/app/kwinkvault）或本地开发（根路径）。
 *
 * ⚠️ 整个文件必须包在 IIFE 里，不能改成顶层声明。
 *
 * 原因：本页用的是「多个经典 <script>」而非 ES Module，所有脚本共享同一个全局词法作用域。
 * 一旦把 `api` / `wsUrl` / `deviceId` / `API_PREFIX` 声明在顶层，就会和 app.js 顶部的
 *   `const { api, wsUrl, deviceId } = window.FnosApi;`
 * 撞名，浏览器直接抛 SyntaxError: Identifier 'api' has already been declared ——
 * app.js 整体不执行，页面只剩一个带样式的空壳。lib/crypto.js 与 lib/csv.js 同样是这个约定。
 */

"use strict";

(function () {
  const API_PREFIX = (() => {
    const seg = window.location.pathname.split("/").filter(Boolean);
    // 网关形态：/app/kwinkvault/...
    if (seg[0] === "app" && seg[1]) return "/" + seg[0] + "/" + seg[1];
    return "";
  })();

  async function api(method, path, body) {
    const opt = { method, credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API_PREFIX + "/api" + path, opt);
    } catch (e) {
      const err = new Error("网络请求失败，请确认应用服务正在运行");
      err.code = "NETWORK";
      throw err;
    }
    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      // 独立部署（Docker）会话过期：回登录页，别把用户留在「无法连接保险库」错误页。
      // 用 <base href> 作基准，根路径与 /app/kwinkvault 网关前缀两种形态都正确。
      if (res.status === 401 && data && data.error === "STANDALONE_LOGIN_REQUIRED") {
        try {
          location.href = new URL("login.html", document.baseURI).href;
        } catch (e) {
          location.href = new URL("login.html", location.href).href;
        }
      }
      const err = new Error(data.message || res.statusText || "请求失败");
      err.code = data.error || "ERROR";
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** WebSocket 地址（沿用当前页面协议与域名，走统一网关） */
  function wsUrl() {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}${API_PREFIX}/api/ws`;
  }

  /**
   * 稳定的设备标识（用于插件配对与同步游标）。
   *
   * ⚠️ `crypto.randomUUID()` 只在安全上下文存在。飞牛桌面用 HTTP 打开应用时
   * 它是 undefined，直接调用会抛 TypeError。这里优先用它，缺失时退化到
   * getRandomValues 手工拼一个 v4（不要用 Math.random —— 设备 id 会参与配对，应保持不可预测）。
   */
  function deviceId() {
    let v = localStorage.getItem("kwinkvault.deviceId");
    if (!v) {
      // 品牌更名（1.2.0）前的旧键：沿用旧设备身份，避免设备列表里多出孤儿条目
      v = localStorage.getItem("fnosvault.deviceId");
      if (v) {
        try {
          localStorage.setItem("kwinkvault.deviceId", v);
        } catch (e) {
          /* ignore */
        }
      }
    }
    if (!v) {
      v = "web-" + _uuidV4().replace(/-/g, "").slice(0, 20);
      localStorage.setItem("kwinkvault.deviceId", v);
    }
    return v;
  }

  function _uuidV4() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [];
    for (let i = 0; i < 256; i++) h.push((i + 0x100).toString(16).slice(1));
    return (
      h[b[0]] + h[b[1]] + h[b[2]] + h[b[3]] + "-" + h[b[4]] + h[b[5]] + "-" +
      h[b[6]] + h[b[7]] + "-" + h[b[8]] + h[b[9]] + "-" +
      h[b[10]] + h[b[11]] + h[b[12]] + h[b[13]] + h[b[14]] + h[b[15]]
    );
  }

  const FnosApi = { api, wsUrl, API_PREFIX, deviceId };
  if (typeof window !== "undefined") window.FnosApi = FnosApi;
  if (typeof globalThis !== "undefined") globalThis.FnosApi = FnosApi;
})();

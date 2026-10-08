/**
 * 「用 NAS 账号授权」确认页脚本（经统一网关打开，网关已校验 NAS 登录态）。
 *
 * 流程：
 *  1. 扩展用 chrome.identity.launchWebAuthFlow 打开本页，URL 带
 *     device_id / device_name / platform / redirect_uri / state；
 *  2. 本页调 GET /api/session 回显当前 NAS 账号（身份来自网关注入的可信 Header）；
 *  3. 用户明确点「授权」后调 POST /api/ext/grant/mint（同源 + 服务端白名单校验）；
 *  4. 拿到令牌后 302/跳转到扩展回调，令牌放在 URL fragment，不进服务端日志。
 */

"use strict";

(function () {
  const qs = new URLSearchParams(location.search);
  const params = {
    deviceId: (qs.get("device_id") || "").trim(),
    deviceName: (qs.get("device_name") || "").trim(),
    platform: (qs.get("platform") || "").trim(),
    redirectUri: (qs.get("redirect_uri") || "").trim(),
    state: (qs.get("state") || "").trim(),
  };

  // 与服务端一致的回调宿主后缀（前端先做一次提示，真正的强校验在服务端）
  function redirectLooksAllowed(u) {
    try {
      const x = new URL(u);
      if (x.protocol !== "https:" || x.pathname !== "/" || x.search) return false;
      const h = x.hostname.toLowerCase();
      return h === "chromiumapp.org" || h.endsWith(".chromiumapp.org")
        || h === "extensions.allizom.org" || h.endsWith(".extensions.allizom.org");
    } catch (e) {
      return false;
    }
  }

  const API_PREFIX = (() => {
    const seg = location.pathname.split("/").filter(Boolean);
    if (seg[0] === "app" && seg[1]) return "/" + seg[0] + "/" + seg[1];
    return "";
  })();

  async function api(method, p, body) {
    const opt = { method, credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(API_PREFIX + "/api" + p, opt);
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) {}
    if (!res.ok) {
      const err = new Error(data.message || data.error || "请求失败（" + res.status + "）");
      err.code = data.error || "ERROR";
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function fail(title, detail) {
    document.getElementById("loading").hidden = true;
    const panel = document.getElementById("panel");
    panel.hidden = false;
    panel.innerHTML = '<div class="grant-title">授权无法完成</div><div class="grant-err">' +
      String(title || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])) +
      (detail ? "\n" + String(detail).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])) : "") +
      "</div>";
  }

  function returnToExtension(fragment) {
    const sep = params.redirectUri.includes("#") ? "&" : "#";
    location.replace(params.redirectUri + sep + fragment);
  }

  function deny() {
    if (redirectLooksAllowed(params.redirectUri)) {
      returnToExtension("error=access_denied&state=" + encodeURIComponent(params.state));
    }
    fail("已拒绝授权。", "你可以关闭此窗口。");
  }

  async function allow() {
    const btn = document.getElementById("g-allow");
    const msg = document.getElementById("g-msg");
    btn.disabled = true;
    btn.textContent = "正在授权…";
    msg.textContent = "";
    try {
      const r = await api("POST", "/ext/grant/mint", {
        deviceId: params.deviceId,
        deviceName: params.deviceName,
        platform: params.platform,
        redirectUri: params.redirectUri,
        state: params.state,
      });
      const frag = new URLSearchParams({
        access_token: r.token,
        device_id: r.deviceId,
        device_name: r.deviceName,
        device_port: r.devicePort == null ? "" : String(r.devicePort),
        state: r.state || "",
      });
      returnToExtension(frag.toString());
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "授权";
      if (e.status === 401) {
        msg.textContent = "NAS 登录态已失效，请关闭本窗口后在插件里重新点击授权。";
      } else if (e.code === "BAD_REDIRECT_URI" || e.code === "CSRF") {
        msg.textContent = "请求来源或回调地址不合法，已拒绝。请从插件重新发起授权。";
      } else {
        msg.textContent = "授权失败：" + e.message;
      }
    }
  }

  (async function boot() {
    if (!params.redirectUri || !params.state || !redirectLooksAllowed(params.redirectUri)) {
      return fail("授权链接参数不完整或回调地址不合法。", "请从浏览器插件重新发起授权。");
    }
    let session;
    try {
      session = await api("GET", "/session");
    } catch (e) {
      if (e.status === 401) return fail("未检测到 NAS 登录状态。", "请先在浏览器中登录飞牛 fnOS，再从插件重新发起授权。");
      return fail("无法连接服务：" + e.message, "确认应用正在运行后，从插件重新发起授权。");
    }
    document.getElementById("loading").hidden = true;
    document.getElementById("panel").hidden = false;
    document.getElementById("m-user").textContent = session.username + (session.isAdmin ? "（管理员）" : "");
    document.getElementById("m-device").textContent = params.deviceName || "浏览器插件（未命名）";
    document.getElementById("m-platform").textContent = { chrome: "Chrome", edge: "Edge", firefox: "Firefox" }[params.platform] || params.platform || "浏览器扩展";
    document.getElementById("g-deny").addEventListener("click", deny);
    document.getElementById("g-allow").addEventListener("click", allow);
  })();
})();

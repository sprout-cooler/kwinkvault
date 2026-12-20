/**
 * 插件「检查更新」（Chrome MV3 SW / Firefox background / 结果页共用）。
 *
 * 为什么不能直接比发行版 tag（实测 2026-12-20 取 Gitee releases/latest）：
 *   本项目发行版 tag 是**应用**版本（tag_name=v1.2.13），插件 zip 是它的附件
 *   （kwinkvault-chrome-1.3.7_20261218.zip）。直接拿 tag 与插件版本比，会把应用版本
 *   当成「插件有新版本」，每次检查都误报。插件最新版本一律从**附件名**取。
 *
 * 版本比较沿用服务端 kwinkvault/app/server/lib/update-check.js 的 compareVersion：
 *   先 trim 再去 v 前缀（顺序不能反，否则 ' v1.2.3' 会被解析成 0.2.3），逐段 parseInt 比较。
 *
 * 权限（2026-12-20 实测，Chromium 143 解包加载）：
 *   - 扩展 SW 直接 fetch Gitee releases/latest **不需要** host 权限（HTTP 200，接口回 ACAO:*）；
 *   - manifest 只写 optional_host_permissions 时安装警告为 []（可选权限不产生安装警告）；
 *   - 无用户手势调用 chrome.permissions.request 会抛
 *     "This function must be called during a user gesture"。
 *   所以正常路径不申请权限；只有请求真失败时才在本次点击里申请一次并重试。
 */

"use strict";

(function () {
  var GITEE_OWNER = "cool_fashion_palace_2514978304";
  var GITEE_REPO = "kwinkvault";
  var RELEASES_URL = "https://gitee.com/" + GITEE_OWNER + "/" + GITEE_REPO + "/releases";
  var LATEST_API = "https://gitee.com/api/v5/repos/" + GITEE_OWNER + "/" + GITEE_REPO + "/releases/latest";
  var GITEE_ORIGIN = "https://gitee.com/*";

  function normalize(v) {
    return String(v == null ? "" : v).trim().replace(/^v/i, "");
  }

  function compareVersion(a, b) {
    var pa = normalize(a).split(".");
    var pb = normalize(b).split(".");
    var n = Math.max(pa.length, pb.length);
    for (var i = 0; i < n; i++) {
      var x = parseInt(pa[i], 10) || 0;
      var y = parseInt(pb[i], 10) || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  // 插件包附件名：kwinkvault-<目标>-<版本>_<日期>.zip
  function pluginVersionOfAsset(name) {
    var m = /^kwinkvault-(?:chrome|edge|firefox)-(\d+\.\d+\.\d+)_/.exec(String(name || ""));
    return m ? m[1] : "";
  }

  function fetchJson(url, ms) {
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms) : 0;
    return fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: ctrl ? ctrl.signal : undefined,
    }).then(function (res) {
      if (!res.ok) {
        var err = new Error("HTTP " + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * 查最新插件版本。永不抛异常：任何失败都折叠成 { ok:false, reason, message }，
   * 调用方一律能给出「暂时无法检查更新，可直接去仓库查看」的降级页。
   * reason: no-asset / no-release（404）/ network（含超时与非 JSON）
   */
  function checkLatest(current, timeoutMs) {
    var cur = normalize(current);
    return fetchJson(LATEST_API, timeoutMs || 8000).then(function (rel) {
      var best = "";
      var assets = (rel && rel.assets) || [];
      for (var i = 0; i < assets.length; i++) {
        var ver = pluginVersionOfAsset(assets[i].name);
        if (ver && (!best || compareVersion(ver, best) > 0)) best = ver;
      }
      if (!best) {
        return {
          ok: false,
          current: cur,
          reason: "no-asset",
          message: "更新源的最新发行版里没有找到插件包。",
          releaseUrl: RELEASES_URL,
        };
      }
      var tag = normalize(rel && rel.tag_name);
      return {
        ok: true,
        current: cur,
        latest: best,
        hasUpdate: compareVersion(best, cur) > 0,
        // 只有「tag 与插件版本同名」的发行版才直达该页；否则回发行版列表，
        // 免得把用户带到应用版本的发行版页面（那里挂的是 fpk）。
        releaseUrl: tag === best ? String(rel.html_url || RELEASES_URL + "/tag/v" + best) : RELEASES_URL,
        notes: String((rel && rel.body) || ""),
        publishedAt: String((rel && (rel.created_at || rel.released_at)) || ""),
      };
    }).catch(function (e) {
      var notFound = e && e.status === 404;
      return {
        ok: false,
        current: cur,
        reason: notFound ? "no-release" : "network",
        message: notFound
          ? "更新源上还没有正式发布记录。"
          : "无法连接更新服务（" + ((e && e.message) || "未知错误") + "）。",
        releaseUrl: RELEASES_URL,
      };
    });
  }

  /** 申请 gitee.com 可选主机权限；返回值只用于诊断：granted / already / denied / unsupported / error:<原文> */
  function ensureGiteePermission() {
    var raw = (self.ExtApi && self.ExtApi.raw) || self.chrome;
    var p = raw && raw.permissions;
    if (!p || !p.request || !p.contains) return Promise.resolve("unsupported");
    return p.contains({ origins: [GITEE_ORIGIN] }).then(function (has) {
      if (has) return "already";
      return p.request({ origins: [GITEE_ORIGIN] }).then(function (ok) {
        return ok ? "granted" : "denied";
      });
    }).catch(function (e) {
      return "error:" + String((e && e.message) || e);
    });
  }

  /** 结果页参数：检查在后台做完，页面只负责展示（不做业务判断、不再发请求） */
  function resultQuery(result) {
    var q = [];
    var push = function (k, v) { q.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v || ""))); };
    push("state", result.ok ? (result.hasUpdate ? "available" : "latest") : "failed");
    push("current", result.current);
    if (result.latest) push("latest", result.latest);
    push("url", result.releaseUrl || RELEASES_URL);
    if (!result.ok) {
      push("reason", result.reason || "network");
      push("message", result.message || "");
    }
    return q.join("&");
  }

  /** 用扩展内页面展示结果：独立小窗口优先，被策略拦下时退回新标签页 */
  function openUpdateResultPage(result) {
    var raw = (self.ExtApi && self.ExtApi.raw) || self.chrome;
    var page = raw.runtime.getURL("update/index.html") + "?" + resultQuery(result);
    try {
      raw.windows.create({ url: page, type: "popup", width: 460, height: 400, focused: true }, function (win) {
        if (raw.runtime.lastError || !win) raw.tabs.create({ url: page });
      });
    } catch (e) {
      raw.tabs.create({ url: page });
    }
  }

  /** 右键「检查更新」完整链路：取最新版 → 失败才申请可选权限重试一次 → 开结果页 */
  function runUpdateCheck() {
    var raw = (self.ExtApi && self.ExtApi.raw) || self.chrome;
    var current = raw.runtime.getManifest().version;
    return checkLatest(current).then(function (result) {
      if (result.ok || result.reason !== "network") return { result: result, perm: "skipped" };
      return ensureGiteePermission().then(function (perm) {
        if (perm !== "granted") return { result: result, perm: perm };
        return checkLatest(current).then(function (retry) {
          return { result: retry.ok ? retry : result, perm: perm };
        });
      });
    }).then(function (r) {
      try {
        console.log("[kwinkvault] 检查更新：current=" + current + " latest=" + (r.result.latest || "-") +
          " ok=" + r.result.ok + " reason=" + (r.result.reason || "-") + " permission=" + r.perm);
      } catch (e) { /* 日志失败不影响展示 */ }
      openUpdateResultPage(r.result);
      return r;
    });
  }

  self.VaultUpdate = {
    checkLatest: checkLatest,
    compareVersion: compareVersion,
    normalize: normalize,
    pluginVersionOfAsset: pluginVersionOfAsset,
    ensureGiteePermission: ensureGiteePermission,
    openUpdateResultPage: openUpdateResultPage,
    runUpdateCheck: runUpdateCheck,
    RELEASES_URL: RELEASES_URL,
    LATEST_API: LATEST_API,
  };
})();

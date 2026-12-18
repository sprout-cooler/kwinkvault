/**
 * 「检查更新」服务端代理（零第三方依赖，只用 Node 内置模块）。
 *
 * 为什么必须走后端：前端只允许连自身（局域网 IP 下直连 Gitee 会被 CORS 拦，
 * 且没有必要为一次版本查询放宽 CSP）。服务端代取后，前端只发一个同源相对请求。
 *
 * 更新源：Gitee 开放 API（公开仓库免 token，实测 200）
 *   GET https://gitee.com/api/v5/repos/{owner}/{repo}/releases/latest
 *   → { tag_name, body, created_at, ... }
 * 用 Gitee 而不是 GitHub：国内 NAS 访问 Gitee 稳定，且本项目发行版也发布在 Gitee。
 *
 * 契约（GET /api/update-check 的响应体，永远 HTTP 200）：
 *   成功 { ok:true,  current, latest, hasUpdate, releaseUrl, notes, publishedAt }
 *   失败 { ok:false, current, reason, message, releaseUrl }
 *
 * 为什么失败也回 200：前端据此把提示降级成「请到应用中心更新」，
 * 5xx 会让前端把它当成应用故障报错，用户看到的是白屏/红色错误而不是温和提示。
 *
 * current 由调用方传入（lib/api.js 的 APP_VERSION），避免与 api.js 形成循环 require。
 */

"use strict";

const https = require("node:https");

// Gitee 仓库地址（唯一事实来源，写在这里而不是散在前端）
const GITEE_OWNER = "cool_fashion_palace_2514978304";
const GITEE_REPO = "kwinkvault";
const RELEASES_URL = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases`;

const TIMEOUT_MS = 6000;
const NOTES_LIMIT = 1500;
/** 响应体上限：发行版元数据只有几 KB（实测现网 2820 字节），上游异常返回大页面时据此快速失败 */
const BODY_LIMIT = 512 * 1024;

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const succeed = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = https.get(
      url,
      {
        headers: { Accept: "application/json", "User-Agent": "kwinkvault-update-check" },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > BODY_LIMIT) {
            req.destroy();
            fail(new Error("更新源响应过大"));
            return;
          }
          chunks.push(c);
        });
        // 上游在响应体中途复位连接时只有 res 会 emit 'error'（req 不再报），
        // 不监听它 Promise 就永远不 settle —— 前端只能干等到自己的 12s 超时才拿到失败。
        res.on("error", fail);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            fail(Object.assign(new Error(`更新源返回 HTTP ${res.statusCode}`), { status: res.statusCode }));
            return;
          }
          try {
            succeed(JSON.parse(text));
          } catch (e) {
            fail(new Error("更新源返回的不是合法 JSON"));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("请求更新源超时")));
    req.on("error", fail);
  });
}

function normalize(v) {
  // 顺序必须是「先 trim 再去 v 前缀」：反过来时 ' v1.2.3' 里的 v 还在，
  // 会被当成版本号第一段（解析成 0.2.3），并且 latest 会原样带着 v 回给前端（显示成 vv1.2.3）。
  return String(v == null ? "" : v)
    .trim()
    .replace(/^v/i, "");
}

/** 语义化版本比较：只比数字段，「-rc1」这类预发布后缀不参与（够用于「有没有新版」判断） */
function compareVersion(a, b) {
  const pa = normalize(a).split(".");
  const pb = normalize(b).split(".");
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = parseInt(pa[i], 10) || 0;
    const y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function truncate(text) {
  const s = String(text || "").trim();
  return s.length > NOTES_LIMIT ? `${s.slice(0, NOTES_LIMIT)}…` : s;
}

/**
 * 查询最新发行版。永不抛异常 —— 任何失败都折叠成 ok:false 的业务对象。
 * @param {string} currentVersion 当前运行版本（lib/api.js 的 APP_VERSION）
 */
async function checkUpdate(currentVersion) {
  const current = normalize(currentVersion);
  const releaseUrl = RELEASES_URL;
  const api = `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}/releases/latest`;
  try {
    const json = await fetchJson(api);
    const latest = normalize(json && (json.tag_name || json.name));
    if (!latest) {
      return { ok: false, current, reason: "empty", message: "更新源没有返回版本号。", releaseUrl };
    }
    return {
      ok: true,
      current,
      latest,
      hasUpdate: compareVersion(latest, current) > 0,
      releaseUrl,
      notes: truncate(json.body),
      publishedAt: json.created_at || json.released_at || "",
    };
  } catch (e) {
    const notFound = e && e.status === 404;
    return {
      ok: false,
      current,
      reason: notFound ? "no-release" : "network",
      message: notFound ? "更新源上还没有正式发布记录。" : `无法连接更新服务（${(e && e.message) || "未知错误"}）。`,
      releaseUrl,
    };
  }
}

module.exports = { checkUpdate, compareVersion, RELEASES_URL };

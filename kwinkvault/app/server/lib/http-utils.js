/**
 * HTTP 基础工具：JSON 读写、静态文件服务（含目录穿越防护）。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, status, obj, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj === undefined ? {} : obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function sendError(res, status, code, message, extraHeaders) {
  sendJson(res, status, { error: code || "ERROR", message: message || "" }, extraHeaders);
}

/** 读取请求体，超过 limit 直接 413 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("PAYLOAD_TOO_LARGE"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, limit) {
  const buf = await readBody(req, limit || 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (e) {
    throw Object.assign(new Error("INVALID_JSON"), { statusCode: 400 });
  }
}

/** 解析 URL，返回 {pathname, searchParams}（不含网关前缀） */
function parseUrl(req) {
  const raw = req.url || "/";
  const qi = raw.indexOf("?");
  const pathname = qi === -1 ? raw : raw.slice(0, qi);
  const search = new URLSearchParams(qi === -1 ? "" : raw.slice(qi + 1));
  return { pathname, searchParams: search };
}

/**
 * 把 HTML 里的 <base href> 校正为实际的网关前缀。
 *
 * 背景：飞牛统一网关的入口是 `/app/kwinkvault`（无尾斜杠），浏览器会以 `/` 为基准解析
 * 页面内的相对路径，把 `styles.css` 变成 `/styles.css`。这个请求不会转发到本应用的
 * socket，而是落到飞牛主站 404 —— 于是页面只剩裸 HTML（无样式、无脚本、破图）。
 *
 * 兜底策略：能替换就替换，替换不到就插到 <head> 之后，再不行就前置。
 * 传空 baseHref 时保持原样，方便本地直接看文件。
 */
function injectBaseHref(html, baseHref) {
  if (!baseHref) return html;
  const tag = `<base href="${baseHref}" />`;
  if (/<base\s+href="[^"]*"\s*\/?>/i.test(html)) {
    return html.replace(/<base\s+href="[^"]*"\s*\/?>/i, tag);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${tag}`);
  }
  return `${tag}\n${html}`;
}

/**
 * 静态文件服务。
 * 安全红线：路径规范化后必须仍在 rootDir 内，拒绝 `..`、拒绝绝对路径逃逸。
 * opts.baseHref：给 HTML 注入/校正 <base href>（网关前缀），见 injectBaseHref。
 */
function serveStatic(res, rootDir, urlPath, opts) {
  opts = opts || {};
  const req = opts.req;
  let rel = decodeURIComponent(urlPath || "/");
  if (rel.includes("\0")) return sendError(res, 400, "BAD_REQUEST");
  if (rel === "/" || rel === "") rel = "/index.html";

  const abs = path.normalize(path.join(rootDir, rel));
  const root = path.normalize(rootDir + path.sep);
  if (!abs.startsWith(root)) {
    return sendError(res, 403, "FORBIDDEN");
  }

  let target = abs;
  let stat = null;
  try {
    stat = fs.statSync(target);
  } catch (e) {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    // SPA 回退：非资源路径回 index.html
    if (!path.extname(rel)) {
      target = path.join(rootDir, "index.html");
      try {
        stat = fs.statSync(target);
      } catch (e) {
        return sendError(res, 404, "NOT_FOUND");
      }
    } else {
      return sendError(res, 404, "NOT_FOUND");
    }
  }

  const ext = path.extname(target).toLowerCase();
  const mime = MIME[ext] || "application/octet-stream";

  // HTML 需要改写 <base href>，不能直接流式返回
  if (ext === ".html" || ext === ".htm") {
    let html;
    try {
      html = fs.readFileSync(target, "utf8");
    } catch (e) {
      return sendError(res, 500, "READ_FAILED");
    }
    const body = Buffer.from(injectBaseHref(html, opts && opts.baseHref), "utf8");
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
    return;
  }

  // no-cache = 浏览器可以缓存，但每次使用前必须向服务端重新校验。
  // 这些资源体积很小（合计不到 200KB），而升级 fpk 后 HTML 立即更新却引用同名
  // css/js —— 若用长 max-age 又没有 ETag，用户会在一小时内拿到「新 HTML + 旧资源」
  // 的错配组合（1.1.1 顶栏版本号样式失效即此问题）。no-cache 让升级即时生效。
  const lastMod = stat.mtime.toUTCString();
  if (req && req.headers["if-modified-since"]) {
    const since = Date.parse(req.headers["if-modified-since"]);
    if (!Number.isNaN(since) && Math.floor(stat.mtimeMs / 1000) <= Math.floor(since / 1000)) {
      res.writeHead(304, { "Cache-Control": "no-cache", "Last-Modified": lastMod });
      res.end();
      return;
    }
  }
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": stat.size,
    "Cache-Control": "no-cache",
    "Last-Modified": lastMod,
    "X-Content-Type-Options": "nosniff",
  });
  fs.createReadStream(target).pipe(res);
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = { sendJson, sendError, readBody, readJsonBody, parseUrl, serveStatic, nowIso, MIME };

/**
 * KwinkVault 服务端入口 —— Node.js 零第三方依赖。
 *
 * 双监听（关键架构）：
 *   1) 统一网关入口：Unix Socket `${TRIM_APPDEST}/app.sock`（fnOS 上）或本地 HTTP（开发）。
 *      飞牛网关强制校验 NAS 网页登录态，并注入 X-Trim-* 头 —— Web UI 走这里。
 *   2) 设备直连 TCP 端口（TRIM_SERVICE_PORT / DEVICE_PORT）：与 NAS 登录态无关，
 *      浏览器插件走这里，鉴权只认配对兑换的 Bearer 设备令牌。
 *      ⚠️ 该端口上的 X-Trim-* 头任何人都能伪造，因此永不采信（见 lib/auth.js）。
 *
 * 为什么必须有第 2 个入口：飞牛统一网关对 /app/<name>/* 的每个请求都校验网页登录态，
 * 浏览器插件没有 fnOS 网页会话（带 Authorization 头的请求会被网关拦成登录页 HTML），
 * 插件拿到的不是 JSON 而是登录页，配对流程在读取保险库元数据时崩溃。
 * 飞牛开发者文档明确：与 NAS 登录态无关的独立服务应使用「端口服务」。
 *
 * 环境变量：
 *   SOCKET_PATH       Unix Socket 绝对路径（优先，网关入口）
 *   PORT              无 Socket 时网关入口的本地 HTTP 端口（默认 8787）
 *   HOST              网关入口本地监听地址（默认 127.0.0.1，容器/局域网需 0.0.0.0）
 *   DEVICE_PORT       设备直连 TCP 端口（NAS 上由 cmd/main 传 TRIM_SERVICE_PORT；
 *                     本地开发默认 8790，设为 "0" 关闭）
 *   DEVICE_HOST       设备直连监听地址（默认 0.0.0.0，局域网必须可达）
 *   GATEWAY_PREFIX    统一网关公开路径，默认 /app/kwinkvault；设为 none 表示根路径直服（Docker）
 *   DEVICE_EXTERNAL_PORT  对外公布的设备端口（Docker 端口映射与容器端口不同时设置，
 *                         Web 端生成「一键配对串」用它拼地址，不影响实际监听端口）
 *   VAULT_DATA_DIR    保险库数据目录。生产 = ${TRIM_PKGVAR}/data（cmd/main 注入，升级保留）；
 *                     本地开发缺省 = 项目根 .devdata/data（不落包目录，否则会被打进 fpk）
 *   BACKUP_DIR        每日密文快照目录（kwinkvault/backups 共享目录）
 *
 * 独立部署形态（Docker / 裸机，无需 fnOS）：
 *   VAULT_STANDALONE=1 + VAULT_ADMIN_PASSWORD(_HASH)。网关入口改由管理口令登录、
 *   HttpOnly Cookie 维持会话，且彻底不信任 X-Trim-* 头；设备直连端口仍是 Bearer 令牌。
 *   详见 lib/standalone-auth.js。未开启时上面整套逻辑为零开销的空分支，fnOS 行为不变。
 */

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const { serveStatic, sendJson, sendError } = require("./lib/http-utils");
const { Api, APP_VERSION } = require("./lib/api");
const { Store } = require("./lib/store");
const { Pairing } = require("./lib/pairing");
const { WsHub } = require("./lib/ws");
const { resolveIdentity } = require("./lib/auth");
const { StandaloneAuth } = require("./lib/standalone-auth");

/* ---------- 配置 ---------- */

const SOCKET_PATH = process.env.SOCKET_PATH || "";
const PORT = Number(process.env.PORT) || 8787;
/**
 * 本地开发监听地址。
 *
 * ⚠️ 为什么需要它：浏览器只在**安全上下文**里提供 `crypto.subtle`，而
 * `localhost` / `127.0.0.1` 被明确视为可信来源 —— 即使走 HTTP 也有 subtle。
 * 所以默认回环地址跑测试时「一切正常」，装机（HTTP + 局域网 IP）却会因
 * `crypto.subtle === undefined` 直接报错。要复现真机环境必须监听局域网地址：
 *   HOST=0.0.0.0 node server.js
 */
const HOST = process.env.HOST || "127.0.0.1";

/*
 * 设备直连端口：
 *  - NAS 上：cmd/main 把 TRIM_SERVICE_PORT 透传为 DEVICE_PORT；
 *  - 本地开发（无 socket）：默认开 8790，方便直连链路测试；DEVICE_PORT=0 关闭。
 */
let DEVICE_PORT = process.env.DEVICE_PORT;
if (DEVICE_PORT === undefined && !SOCKET_PATH) DEVICE_PORT = "8790";
DEVICE_PORT = DEVICE_PORT && DEVICE_PORT !== "0" ? Number(DEVICE_PORT) : 0;
const DEVICE_HOST = process.env.DEVICE_HOST || "0.0.0.0";

// 数据目录：生产由 cmd/main 注入 VAULT_DATA_DIR=${TRIM_PKGVAR}/data（升级保留）。
// 本地直接 node server.js 时没有该变量 —— 绝不能 fallback 到包目录：
// 包目录会被 fnpack 打进 fpk，测试数据会跟着装到用户的 NAS 上，且升级即被覆盖。
// 统一落到项目根的 .devdata/（已在 .gitignore，且不会被打包）。
const DEV_DATA_DIR = path.join(__dirname, "..", "..", "..", ".devdata", "data");
const VAULT_DATA_DIR = process.env.VAULT_DATA_DIR || DEV_DATA_DIR;
const BACKUP_DIR = process.env.BACKUP_DIR || "";
const STATIC_DIR = path.join(__dirname, "public");

/*
 * 防御：Windows Git Bash / MSYS 会把 GATEWAY_PREFIX=/app/kwinkvault 这类值当成 POSIX 路径
 * 改写成 `C:/.../Git/app/kwinkvault`，导致网关前缀剥不掉、所有 API 落到静态页。
 * fnOS 的 shell 不会这样，但本地开发会踩，这里直接拦掉并回退默认值。
 */
// 本地开发 / CI 可以设 VAULT_RATE_LIMIT=0 关掉配对接口限流（否则连跑测试会被 429 挡住）
const RATE_LIMIT_ENABLED = String(process.env.VAULT_RATE_LIMIT || "") !== "0";

const DEFAULT_PREFIX = "/app/kwinkvault";
// none（或 "/"）= 无网关前缀，页面与 API 都从根路径提供服务 —— 独立部署用这个。
const rawEnvPrefix = process.env.GATEWAY_PREFIX;
let rawPrefix;
if (rawEnvPrefix === undefined || rawEnvPrefix === "") rawPrefix = DEFAULT_PREFIX;
else if (rawEnvPrefix === "none" || rawEnvPrefix === "/") rawPrefix = "";
else rawPrefix = rawEnvPrefix.replace(/\/+$/, "");
if (rawPrefix && !rawPrefix.startsWith("/")) {
  console.warn(`[kwink-vault] GATEWAY_PREFIX="${rawPrefix}" 疑似被 shell 改写，已回退为 ${DEFAULT_PREFIX}`);
  rawPrefix = DEFAULT_PREFIX;
}
const GATEWAY_PREFIX = rawPrefix;
const BASE_HREF = GATEWAY_PREFIX ? `${GATEWAY_PREFIX}/` : "/";

// 独立模式：管理口令 + 会话 Cookie。未设置 VAULT_STANDALONE 时为 null，fnOS 路径零改动。
const STANDALONE = StandaloneAuth.fromEnv(process.env);

// 对外公布的设备端口：容器端口与外部映射端口不同时，用它生成正确的插件配对串。
const DEVICE_EXTERNAL_PORT = Number(process.env.DEVICE_EXTERNAL_PORT) || DEVICE_PORT;

if (!SOCKET_PATH && !STANDALONE) {
  console.log("[kwink-vault] 本地开发模式：http://localhost:%s%s", PORT, GATEWAY_PREFIX);
}
if (STANDALONE) {
  console.log("[kwink-vault] 独立部署模式：Web 管理界面监听 %s:%s%s", HOST, PORT, GATEWAY_PREFIX || "/");
  console.log(
    `[kwink-vault] 独立部署模式已启用：Web 管理界面需要管理口令登录；` +
      `X-Trim-* 头一律不采信；数据目录 ${VAULT_DATA_DIR}`,
  );
}

/* ---------- 启动 ---------- */

async function main() {
  fs.mkdirSync(VAULT_DATA_DIR, { recursive: true });

  const store = new Store(VAULT_DATA_DIR, BACKUP_DIR);
  const pairing = new Pairing(VAULT_DATA_DIR, store, { rateLimitEnabled: RATE_LIMIT_ENABLED });
  const wsHub = new WsHub();

  /**
   * 身份解析器：按请求来源分流，是 fnOS / 独立部署两种形态唯一的分叉点。
   * 设备直连端口无论哪种形态都只认 Bearer —— 会话 Cookie 与 X-Trim-* 都不可信。
   */
  const identityResolver = (req, source) => {
    if (source === "device") return resolveIdentity(req, store, { trustGatewayHeaders: false });
    if (STANDALONE) return STANDALONE.resolve(req);
    return resolveIdentity(req, store, { trustGatewayHeaders: true });
  };

  const api = new Api({
    store,
    pairing,
    wsHub,
    devicePort: DEVICE_EXTERNAL_PORT || null,
    identityResolver,
  });

  await store.loadAll();
  await pairing.load();
  const stats = store.vaultStats();
  console.log(
    `[kwink-vault] v${APP_VERSION} loaded: ${stats.users.length} vault(s), ${stats.devices} device record(s)`,
  );

  /**
   * 网关入口请求处理器：剥网关前缀；提供静态页面与全部 API。
   * X-Trim-* 头在这个入口里是飞牛网关注入的，可信。
   */
  function gatewayHandler(req, res) {
    let urlPath = req.url || "/";

    // 统一网关会把 /app/kwinkvault/xxx 原样转发，这里剥掉前缀
    if (GATEWAY_PREFIX && urlPath === GATEWAY_PREFIX) urlPath = "/";
    else if (GATEWAY_PREFIX && urlPath.startsWith(GATEWAY_PREFIX + "/")) urlPath = urlPath.slice(GATEWAY_PREFIX.length);

    // 路由匹配只看 path；query 交给具体 handler 自己解析
    const qi = urlPath.indexOf("?");
    const pathname = qi === -1 ? urlPath : urlPath.slice(0, qi);
    const isApi = pathname === "/api" || pathname.startsWith("/api/");

    if (STANDALONE) {
      // 登录 / 登出 / 会话查询：不需要已登录身份，交给独立鉴权模块
      if (pathname.startsWith("/api/standalone/")) {
        api.cors(res);
        STANDALONE.handleApi(req, res, pathname).catch((e) => {
          console.error("[standalone-api] unhandled", e);
          if (!res.headersSent) sendError(res, 500, "INTERNAL", "internal error");
          else res.end();
        });
        return;
      }
      // 未登录时除健康检查外所有 API 统一返回可识别的 401，前端据此跳登录页。
      // 健康检查保持公开，否则容器 healthcheck 会一直判失败。
      if (isApi && pathname !== "/api/health" && !STANDALONE.resolve(req)) {
        sendError(res, 401, "STANDALONE_LOGIN_REQUIRED", "会话已过期，请重新登录");
        return;
      }
    }

    if (isApi) {
      api.handle(req, res, pathname, "gateway").catch((e) => {
        console.error("[api] unhandled", e);
        if (!res.headersSent) sendError(res, 500, "INTERNAL", "internal error");
        else res.end();
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendError(res, 405, "METHOD_NOT_ALLOWED");
      return;
    }
    // 独立模式未登录：页面请求（含 *.html）一律回登录页；css/js/png 等资源放行（不含数据）
    if (STANDALONE && !STANDALONE.resolve(req)) {
      const ext = (/\.([A-Za-z0-9]+)$/.exec(pathname) || [null, ""])[1].toLowerCase();
      const isAsset = !!ext && ext !== "html" && ext !== "htm";
      if (!isAsset || pathname === "/login.html") {
        serveStatic(res, STATIC_DIR, "/login.html", { baseHref: BASE_HREF, req });
        return;
      }
    }

    // baseHref 必须跟着真实网关前缀走：入口 URL 不带尾斜杠，不给 <base> 的话
    // 页面里的相对路径会解析到站点根，全部 404（详见 public/index.html 里的说明）
    serveStatic(res, STATIC_DIR, pathname, { baseHref: BASE_HREF, req });
  }

  /**
   * 设备直连端口请求处理器：
   *  - 只暴露 /api/*（不发静态页面，攻击面最小化，插件也不需要 HTML）；
   *  - 不剥任何前缀（端口上 API 就在根路径 /api/...）；
   *  - 身份解析强制忽略 X-Trim-*，只认 Bearer 设备令牌 —— 因此 init/rotate/
   *    destroy/devices/pair-create 等「仅网关」接口在这里天然返回 401/403。
   */
  function deviceHandler(req, res) {
    const urlPath = req.url || "/";
    const qi = urlPath.indexOf("?");
    const pathname = qi === -1 ? urlPath : urlPath.slice(0, qi);
    const isApi = pathname === "/api" || pathname.startsWith("/api/");

    if (!isApi) {
      api.cors(res);
      sendJson(res, 404, {
        error: "NOT_FOUND",
        message: "设备直连端口仅提供 /api/* 接口，Web 管理界面请使用 Web 端口打开",
      });
      return;
    }
    api.handle(req, res, pathname, "device").catch((e) => {
      console.error("[device-api] unhandled", e);
      if (!res.headersSent) sendError(res, 500, "INTERNAL", "internal error");
      else res.end();
    });
  }

  // 网关入口服务（socket 或本地 HTTP）
  const gatewayServer = http.createServer(gatewayHandler);

  // WebSocket：/api/ws（带网关前缀时已被剥掉）；设备直连端口不提供 WS
  gatewayServer.on("upgrade", (req, socket) => {
    let urlPath = req.url || "/";
    if (GATEWAY_PREFIX && urlPath === GATEWAY_PREFIX) urlPath = "/";
    else if (GATEWAY_PREFIX && urlPath.startsWith(GATEWAY_PREFIX + "/")) urlPath = urlPath.slice(GATEWAY_PREFIX.length);
    if (urlPath !== "/api/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(req, socket, STANDALONE ? (r) => STANDALONE.resolve(r) : resolveIdentity);
  });

  // 设备直连服务（仅当配置了端口时启动）；任何 WS 升级一律拒绝
  let deviceServer = null;
  if (DEVICE_PORT) {
    deviceServer = http.createServer(deviceHandler);
    deviceServer.on("upgrade", (req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });
  } else if (SOCKET_PATH) {
    console.warn("[kwink-vault] ⚠️ 未提供 DEVICE_PORT/TRIM_SERVICE_PORT，设备直连端口未启动，浏览器插件将无法配对");
  }

  gatewayServer.keepAliveTimeout = 65000;
  if (deviceServer) deviceServer.keepAliveTimeout = 65000;

  const listeners = [];

  await new Promise((resolve, reject) => {
    gatewayServer.once("error", reject);
    if (SOCKET_PATH) {
      try {
        fs.rmSync(SOCKET_PATH, { force: true });
      } catch (e) {
        /* ignore */
      }
      gatewayServer.listen(SOCKET_PATH, () => {
        try {
          fs.chmodSync(SOCKET_PATH, 0o660);
        } catch (e) {
          /* 权限受限时忽略，网关通常仍可访问 */
        }
        console.log(`[kwink-vault] gateway listening on ${SOCKET_PATH} (prefix: ${GATEWAY_PREFIX})`);
        resolve();
      });
    } else {
      gatewayServer.listen(PORT, HOST, () => {
        console.log(`[kwink-vault] gateway listening on http://${HOST}:${PORT}${GATEWAY_PREFIX}`);
        if (HOST !== "127.0.0.1" && HOST !== "localhost") {
          console.log(
            "[kwink-vault] ⚠️ 非回环监听：浏览器经局域网 IP 访问时是非安全上下文，" +
              "crypto.subtle 不存在，将自动启用纯 JS 加密内核（派生较慢，属预期行为）",
          );
        }
        resolve();
      });
    }
  });
  listeners.push(gatewayServer);

  if (deviceServer) {
    await new Promise((resolve, reject) => {
      deviceServer.once("error", reject);
      deviceServer.listen(DEVICE_PORT, DEVICE_HOST, () => {
        console.log(
          `[kwink-vault] device API listening on http://${DEVICE_HOST}:${DEVICE_PORT}/api ` +
            `(仅 Bearer 设备令牌，不校验 NAS 网页登录态)`,
        );
        resolve();
      });
    });
    listeners.push(deviceServer);
  }

  const shutdown = async (signal) => {
    console.log(`[kwink-vault] ${signal} received, shutting down...`);
    try {
      wsHub.stop();
    } catch (e) {
      /* ignore */
    }
    try {
      await store.flushAll();
    } catch (e) {
      console.error("[kwink-vault] flush failed", e);
    }
    await Promise.all(
      listeners.map(
        (srv) =>
          new Promise((resolve) => {
            try {
              srv.close(resolve);
            } catch (e) {
              resolve();
            }
          }),
      ),
    );
    if (SOCKET_PATH) {
      try {
        fs.rmSync(SOCKET_PATH, { force: true });
      } catch (e) {
        /* ignore */
      }
    }
    process.exit(0);
    // 兜底：3 秒后强制退出，避免卡住应用中心的停止流程
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("uncaughtException", (e) => {
    console.error("[kwink-vault] uncaughtException", e);
    shutdown("uncaughtException").catch(() => process.exit(1));
  });
  process.on("unhandledRejection", (e) => {
    console.error("[kwink-vault] unhandledRejection", e);
  });
}

main().catch((e) => {
  console.error("[kwink-vault] failed to start:", e);
  process.exit(1);
});

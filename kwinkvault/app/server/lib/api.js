/**
 * REST API 路由。
 *
 * 鉴权矩阵：
 *   公开        GET /api/health、POST /api/pair/redeem（限流 + 一次性配对码）
 *   网关或设备  /api/session、/api/vault、/api/sync/*
 *   仅网关      /api/vault/rotate、/api/vault/destroy、/api/devices/*、/api/pair/create
 *
 * identityResolver 可注入：fnOS 形态用 auth.resolveIdentity（网关注入 X-Trim-*）；
 * 独立部署（Docker）形态由 StandaloneAuth 提供（HttpOnly 会话 Cookie + 管理口令）。
 * 两种 resolver 都返回 kind="gateway"，因此本文件的全部路由与权限判断无需分支。
 *
 * CSRF 防线：浏览器 modern 请求都带 Sec-Fetch-Site，非 same-origin/none 的网关写请求一律拒绝；
 *          同时所有写接口要求 Content-Type: application/json（表单无法伪造）。
 * CORS 防线：只对 API 放开、不发放凭据，插件用 Bearer Token，不存在 cookie 泄露面。
 */

"use strict";

const { sendJson, sendError, readJsonBody, parseUrl, nowIso } = require("./http-utils");
const { sanitizeDeviceId } = require("./auth");
const { checkUpdate } = require("./update-check");

const APP_VERSION = "1.2.10";
const BODY_LIMIT = 1024 * 1024; // 1MB

function clientIp(req) {
  return String(req.socket.remoteAddress || "unknown").slice(0, 64);
}

class Api {
  constructor({ store, pairing, wsHub, devicePort, identityResolver }) {
    this.store = store;
    this.pairing = pairing;
    this.wsHub = wsHub;
    // 设备直连 TCP 端口号（manifest.service_port -> TRIM_SERVICE_PORT）。
    // Web 端生成「一键配对串」时要用它拼插件直连地址；未配置时为 null。
    this.devicePort = devicePort ? Number(devicePort) : null;
    // 未注入时保持 fnOS 原生行为：网关入口信任 X-Trim-*，设备端口只认 Bearer。
    this.identityResolver =
      identityResolver ||
      ((req, source) =>
        require("./auth").resolveIdentity(req, this.store, { trustGatewayHeaders: source !== "device" }));
  }

  cors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
    res.setHeader("Vary", "Origin");
  }

  /**
   * @param {"gateway"|"device"} [source]
   *   gateway = 请求经统一网关 socket 进入，X-Trim-* 头可信；
   *   device  = 请求经设备直连 TCP 端口进入，X-Trim-* 头一律视为伪造、只认 Bearer。
   * @returns {Promise<boolean>} true = 已处理（含 OPTIONS 短路）
   */
  async handle(req, res, pathname, source) {
    this.cors(res);
    req.__source = source === "device" ? "device" : "gateway";

    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Content-Length": 0 });
      res.end();
      return true;
    }

    const route = `${req.method} ${pathname}`;
    const handler = this.routes[route];
    if (!handler) {
      sendError(res, 404, "NOT_FOUND", `no route: ${route}`);
      return true;
    }

    try {
      await handler.call(this, req, res);
    } catch (e) {
      const status = e.statusCode || 500;
      if (status >= 500) console.error("[api]", route, e);
      sendError(res, status, e.code || e.message || "ERROR", e.message || "");
    }
    return true;
  }

  /** CSRF 检查：仅网关身份的写请求 */
  assertSameSite(req, identity) {
    if (!identity || identity.kind !== "gateway") return;
    const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (site && site !== "same-origin" && site !== "same-site" && site !== "none") {
      throw Object.assign(new Error("CROSS_SITE_BLOCKED"), { statusCode: 403, code: "CSRF" });
    }
  }

  /**
   * 「用 NAS 账号授权」回调地址白名单。
   * 只接受浏览器扩展 identity.launchWebAuthFlow 的固定回调宿主：
   *  - Chrome / Edge：https://<扩展ID>.chromiumapp.org/
   *  - Firefox：     https://<扩展ID>.extensions.allizom.org/
   * 白名单之外一律拒绝，杜绝开放重定向（开发者文档：OAuth 回调路径应窄而明确）。
   */
  static isAllowedGrantRedirect(raw) {
    let u;
    try {
      u = new URL(String(raw || ""));
    } catch (e) {
      return false;
    }
    if (u.protocol !== "https:") return false;
    if (u.pathname !== "/" || u.search) return false;
    const host = u.hostname.toLowerCase();
    return host === "chromiumapp.org" || host.endsWith(".chromiumapp.org")
      || host === "extensions.allizom.org" || host.endsWith(".extensions.allizom.org");
  }

  requireIdentity(req) {
    const identity = this.identityResolver(req, req.__source || "gateway");
    if (!identity) throw Object.assign(new Error("需要登录或设备令牌"), { statusCode: 401, code: "UNAUTHORIZED" });
    return identity;
  }

  requireGateway(req) {
    const identity = this.identityResolver(req, req.__source || "gateway");
    if (!identity) throw Object.assign(new Error("需要登录 Web 管理界面"), { statusCode: 401, code: "UNAUTHORIZED" });
    if (identity.kind !== "gateway") {
      throw Object.assign(new Error("该操作只能在 Web 界面执行"), { statusCode: 403, code: "GATEWAY_ONLY" });
    }
    return identity;
  }

  /* ---------------- 路由表 ---------------- */

  get routes() {
    if (this._routes) return this._routes;
    this._routes = {
      "GET /api/health": (req, res) => {
        sendJson(res, 200, { ok: true, version: APP_VERSION, time: nowIso() });
      },

      // 检查更新：服务端代取 Gitee releases/latest，前端只发同源相对请求（见 lib/update-check.js）。
      // 契约要求「永远 HTTP 200」——取不到更新源时回 ok:false，前端降级为「请到应用中心更新」。
      "GET /api/update-check": async (req, res) => {
        sendJson(res, 200, await checkUpdate(APP_VERSION));
      },

      "GET /api/session": (req, res) => {
        const id = this.requireIdentity(req);
        sendJson(res, 200, {
          kind: id.kind,
          uid: id.uid,
          username: id.username || id.deviceName || "",
          isAdmin: !!id.isAdmin,
          deviceId: id.deviceId || null,
          // 独立部署（Docker）会话：前端据此显示「退出」按钮
          standalone: !!id.standalone,
        });
      },

      "GET /api/vault": (req, res) => {
        const id = this.requireIdentity(req);
        const v = this.store.getVault(id.uid);
        sendJson(res, 200, this.store.fullVault(v));
      },

      /**
       * 加密的模板/分类定义读写。
       * 设备端口也允许访问（插件需要读写），但只认 Bearer；网关写请求仍走 CSRF 校验。
       * 服务端把 extras 当不透明密文，不解析其中的明文结构。
       */
      "GET /api/extras": (req, res) => {
        const id = this.requireIdentity(req);
        sendJson(res, 200, { extras: this.store.getExtras(id.uid) });
      },

      "POST /api/extras": async (req, res) => {
        const id = this.requireIdentity(req);
        if (id.kind === "gateway") this.assertSameSite(req, id);
        const body = await readJsonBody(req, BODY_LIMIT);
        const extras = this.store.setExtras(id.uid, body && body.extras);
        if (this.wsHub) this.wsHub.broadcast(id.uid, this.store.getVault(id.uid).seq, id.deviceId || "web");
        sendJson(res, 200, { extras });
      },

      "POST /api/vault/init": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, BODY_LIMIT);
        const created = this.store.initVault(id.uid, body);
        sendJson(res, 201, created);
      },

      "POST /api/vault/rotate": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, BODY_LIMIT);
        sendJson(res, 200, this.store.rotateVault(id.uid, body));
      },

      "POST /api/vault/destroy": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, 4096);
        if (body && body.confirm !== "DESTROY") {
          throw Object.assign(new Error('需要 confirm: "DESTROY"'), { statusCode: 400, code: "CONFIRM_REQUIRED" });
        }
        this.store.destroyVault(id.uid);
        sendJson(res, 200, { ok: true });
      },

      "GET /api/sync/changes": (req, res) => {
        const id = this.requireIdentity(req);
        const { searchParams } = parseUrl(req);
        sendJson(res, 200, this.store.pullChanges(id.uid, searchParams.get("cursor"), searchParams.get("limit")));
      },

      "POST /api/sync/push": async (req, res) => {
        const id = this.requireIdentity(req);
        if (id.kind === "gateway") this.assertSameSite(req, id);
        const body = await readJsonBody(req, BODY_LIMIT);
        const deviceId = id.kind === "device" ? id.deviceId : sanitizeDeviceId(body.deviceId);
        const result = this.store.pushOps(id.uid, deviceId, body.ops);
        if (result.applied.some((a) => !a.duplicate && !a.unchanged) && this.wsHub) {
          this.wsHub.broadcast(id.uid, result.seq, deviceId || "web");
        }
        sendJson(res, 200, result);
      },

      "GET /api/devices": (req, res) => {
        const id = this.requireGateway(req);
        sendJson(res, 200, { devices: this.store.listDevices(id.uid) });
      },

      "POST /api/devices/revoke": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, 4096);
        const deviceId = sanitizeDeviceId(body.deviceId);
        if (!deviceId) throw Object.assign(new Error("BAD_DEVICE_ID"), { statusCode: 400 });
        const ok = this.store.revokeDevice(id.uid, deviceId);
        sendJson(res, ok ? 200 : 404, { ok });
      },

      "POST /api/pair/create": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, 4096).catch(() => ({}));
        const session = this.pairing.createSession(id.uid, body.deviceName);
        // devicePort 供 Web 端拼「一键配对串」里的插件直连地址（直连端口不经网关、不校验 NAS 登录态）
        sendJson(res, 201, { ...session, devicePort: this.devicePort });
      },

      "GET /api/pair/status": (req, res) => {
        const id = this.requireGateway(req);
        const { searchParams } = parseUrl(req);
        sendJson(res, 200, this.pairing.sessionStatus(searchParams.get("sessionId")));
      },

      "POST /api/pair/redeem": async (req, res) => {
        const limit = this.pairing.checkRateLimit(clientIp(req));
        if (!limit.ok) {
          res.setHeader("Retry-After", String(limit.retryAfter || 60));
          throw Object.assign(new Error("尝试过于频繁，请稍后再试"), { statusCode: 429, code: "RATE_LIMITED" });
        }
        const body = await readJsonBody(req, 4096);
        const result = this.pairing.redeem(body.code, body.deviceId, body.deviceName, body.platform);
        sendJson(res, 200, result);
      },

      /* 「用 NAS 账号授权」（OAuth 风格的设备授权码换令牌）：
         授权页 grant.html 经统一网关打开（网关已校验 NAS 登录态），
         用户在页面上看到账号与设备信息并明确点「授权」后才调用本接口。
         因此本接口：仅网关身份可用、强制同源 CSRF 校验、回调地址走白名单。 */
      "POST /api/ext/grant/mint": async (req, res) => {
        const id = this.requireGateway(req);
        this.assertSameSite(req, id);
        const body = await readJsonBody(req, 4096);
        const redirectUri = String(body.redirectUri || "");
        if (!Api.isAllowedGrantRedirect(redirectUri)) {
          throw Object.assign(new Error("回调地址不在允许列表中"), { statusCode: 400, code: "BAD_REDIRECT_URI" });
        }
        const state = String(body.state || "").slice(0, 128);
        const result = this.pairing.grantDevice(id.uid, body.deviceId, body.deviceName, body.platform);
        // 令牌只在重定向前出现一次，且放在 URL fragment（#后），不会进入服务端访问日志
        sendJson(res, 200, {
          ...result,
          username: id.username || "",
          isAdmin: !!id.isAdmin,
          devicePort: this.devicePort,
          redirectUri,
          state,
        });
      },
    };
    return this._routes;
  }
}

module.exports = { Api, APP_VERSION };

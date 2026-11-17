/**
 * 独立部署（Docker / 裸机）模式的管理员鉴权。
 *
 * 为什么需要它：fnOS 形态下 Web UI 的身份由统一网关注入的 X-Trim-Userid 决定；
 * 独立部署没有网关，若继续信任该请求头，局域网内任何人都能伪造一个 uid 成为
 * 「管理员」（建库 / 摧毁 / 签发配对码）。因此独立模式下：
 *   - X-Trim-* 头一律不采信（本模块根本不读它）；
 *   - 管理员用环境里设置的管理口令登录，换取一枚随机会话令牌；
 *   - 会话令牌放在 HttpOnly + SameSite=Lax 的 Cookie 里，前端 JS 读不到；
 *   - 会话只存在进程内存，服务重启即失效（浏览器插件的设备令牌不受影响）。
 *
 * Resolved identity 的 kind 仍为 "gateway"，这样 Api.requireGateway / requireIdentity
 * 与 CSRF 防线完全复用，无需改动任何业务路由与加密代码。
 *
 * 环境变量：
 *   VAULT_STANDALONE=1                    启用独立模式
 *   VAULT_ADMIN_PASSWORD                  管理口令（明文）
 *   VAULT_ADMIN_PASSWORD_HASH             或管理口令的 sha256 十六进制（推荐，避免 docker inspect 泄露）
 *   VAULT_SESSION_TTL_HOURS=12            会话有效期（小时）
 *   VAULT_COOKIE_SECURE=1                 经 HTTPS 反代时给 Cookie 加 Secure
 *
 * 安全边界：口令只用于「进入 Web 管理界面」，与保险库主密码完全无关，
 * 服务端拿不到主密码，也解不开任何条目密文。
 */

"use strict";

const crypto = require("node:crypto");
const { sendJson, sendError, readJsonBody } = require("./http-utils");

const COOKIE_NAME = "kv_session";
const STANDALONE_UID = "standalone";
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;
const DEFAULT_TTL_HOURS = 12;

function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
}

/** 定长比较，避免按字节早退造成的时序侧信道 */
function timingEqualHex(hexA, hexB) {
  const a = Buffer.from(hexA, "hex");
  const b = Buffer.from(hexB, "hex");
  if (a.length !== 32 || b.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

class StandaloneAuth {
  constructor({ password, passwordHash, ttlHours, cookieSecure }) {
    const rawHash = passwordHash
      ? String(passwordHash).trim().toLowerCase()
      : password
        ? sha256Hex(password)
        : "";
    if (!/^[a-f0-9]{64}$/.test(rawHash)) {
      throw new Error(
        "KwinkVault 独立模式需要管理口令：请设置 VAULT_ADMIN_PASSWORD，" +
          "或 VAULT_ADMIN_PASSWORD_HASH（口令的 sha256 十六进制，64 位）",
      );
    }
    this.passwordHash = rawHash;
    const hours = Number(ttlHours);
    this.ttlMs = (Number.isFinite(hours) && hours > 0 ? Math.min(hours, 168) : DEFAULT_TTL_HOURS) * 3600 * 1000;
    this.cookieSecure = cookieSecure === true;
    /** @type {Map<string, {createdAt:number, expiresAt:number}>} token -> session */
    this.sessions = new Map();
    /** @type {Map<string, {fails:number, until:number}>} ip -> throttle */
    this.fails = new Map();
  }

  /** 环境变量未开启时返回 null，服务端据此保持 fnOS 原生行为 */
  static fromEnv(env) {
    const e = env || process.env;
    if (String(e.VAULT_STANDALONE || "").trim() !== "1") return null;
    return new StandaloneAuth({
      password: e.VAULT_ADMIN_PASSWORD,
      passwordHash: e.VAULT_ADMIN_PASSWORD_HASH,
      ttlHours: e.VAULT_SESSION_TTL_HOURS,
      cookieSecure: String(e.VAULT_COOKIE_SECURE || "").trim() === "1",
    });
  }

  verifyPassword(input) {
    return timingEqualHex(sha256Hex(input === undefined || input === null ? "" : input), this.passwordHash);
  }

  cookieValue(req) {
    const raw = String((req && req.headers && req.headers.cookie) || "");
    const m = /(?:^|;\s*)kv_session=([A-Za-z0-9_-]{20,200})(?:;|$)/.exec(raw);
    return m ? m[1] : null;
  }

  /** @returns {{kind:string, uid:string, username:string, isAdmin:boolean, standalone:boolean}|null} */
  resolve(req) {
    const token = this.cookieValue(req);
    if (!token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    const now = Date.now();
    if (s.expiresAt <= now) {
      this.sessions.delete(token);
      return null;
    }
    // 滑动续期：活跃使用期间不过期
    s.expiresAt = now + this.ttlMs;
    return { kind: "gateway", uid: STANDALONE_UID, username: "admin", isAdmin: true, standalone: true };
  }

  cookieHeader(token, maxAgeSeconds) {
    return (
      `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}` +
      (this.cookieSecure ? "; Secure" : "")
    );
  }

  clearCookieHeader() {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` + (this.cookieSecure ? "; Secure" : "");
  }

  async login(req, res) {
    const ip = String((req.socket && req.socket.remoteAddress) || "unknown").slice(0, 64);
    const st = this.fails.get(ip) || { fails: 0, until: 0 };
    if (st.until > Date.now()) {
      sendError(res, 429, "RATE_LIMITED", "尝试过于频繁，请 60 秒后再试");
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, 4096);
    } catch (e) {
      sendError(res, e.statusCode || 400, e.code || "BAD_REQUEST", e.message || "");
      return;
    }
    if (!this.verifyPassword(typeof body.password === "string" ? body.password : "")) {
      st.fails += 1;
      if (st.fails >= MAX_FAILS) {
        st.fails = 0;
        st.until = Date.now() + LOCK_MS;
      }
      this.fails.set(ip, st);
      sendError(res, 401, "BAD_PASSWORD", "管理口令不正确");
      return;
    }

    this.fails.delete(ip);
    // 顺手清掉过期会话，避免长期运行堆积
    const now = Date.now();
    for (const [t, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(t);

    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { createdAt: now, expiresAt: now + this.ttlMs });
    const maxAge = Math.floor(this.ttlMs / 1000);
    sendJson(
      res,
      200,
      { ok: true, mode: "standalone", expiresIn: maxAge },
      { "Set-Cookie": this.cookieHeader(token, maxAge) },
    );
  }

  logout(req, res) {
    const token = this.cookieValue(req);
    if (token) this.sessions.delete(token);
    sendJson(res, 200, { ok: true }, { "Set-Cookie": this.clearCookieHeader() });
  }

  sessionInfo(req) {
    return { mode: "standalone", loggedIn: !!this.resolve(req), ttlHours: Math.floor(this.ttlMs / 3600000) };
  }

  /** 处理 /api/standalone/*，这些接口不需要已登录身份 */
  async handleApi(req, res, pathname) {
    if (pathname === "/api/standalone/login" && req.method === "POST") return this.login(req, res);
    if (pathname === "/api/standalone/logout" && req.method === "POST") return this.logout(req, res);
    if (pathname === "/api/standalone/session" && req.method === "GET") {
      return sendJson(res, 200, this.sessionInfo(req));
    }
    return sendError(res, 404, "NOT_FOUND", "no standalone route: " + pathname);
  }
}

module.exports = { StandaloneAuth, STANDALONE_UID, COOKIE_NAME };

/**
 * 浏览器插件配对：一次性配对码 -> 长期设备令牌。
 *
 * 安全设计：
 *  - 配对码 12 位 Crockford Base32（约 60bit 熵），只能由已登录的 Web UI 生成；
 *  - 10 分钟有效、单次使用、用后即废；
 *  - 兑换接口是公开的（插件此时还没有任何凭证），因此必须限流：按 IP 10 次/10 分钟，全站 300 次/小时；
 *  - 服务端只存令牌 sha256，令牌本身只在兑换响应里出现一次。
 */

"use strict";

const { nowIso } = require("./http-utils");
const { newPairingCode, normalizePairingCode, newDeviceToken, sha256Hex, sanitizeDeviceId } = require("./auth");

const TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 200;

const IP_HITS_LIMIT = 10;
const IP_HITS_WINDOW = 10 * 60 * 1000;
const GLOBAL_HITS_LIMIT = 300;
const GLOBAL_HITS_WINDOW = 3600 * 1000;

class Pairing {
  constructor(dataDir, store, opts = {}) {
    this.file = require("node:path").join(dataDir, "pairing.json");
    this.store = store;
    this.state = { sessions: [] };
    this.ipHits = new Map();
    this.globalHits = [];
    // 仅本地开发 / CI 用：VAULT_RATE_LIMIT=0 关闭限流，否则连续跑测试会被 429 挡住
    this.rateLimitEnabled = opts.rateLimitEnabled !== false;
  }

  async load() {
    try {
      const fs = require("node:fs");
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (parsed && Array.isArray(parsed.sessions)) this.state = parsed;
    } catch (e) {
      /* 首次运行没有文件 */
    }
    this.prune();
  }

  async persist() {
    const fs = require("node:fs");
    const path = require("node:path");
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.state), "utf8");
    await fs.promises.rename(tmp, this.file);
  }

  prune() {
    const now = Date.now();
    this.state.sessions = this.state.sessions.filter(
      (s) => s.status === "redeemed" ? now - Date.parse(s.redeemedAt || s.createdAt) < 24 * 3600e3 : Date.parse(s.expiresAt) > now,
    );
    if (this.state.sessions.length > MAX_SESSIONS) {
      this.state.sessions = this.state.sessions.slice(-MAX_SESSIONS);
    }
  }

  /* ---------- 限流 ---------- */

  checkRateLimit(ip) {
    if (!this.rateLimitEnabled) return { ok: true, disabled: true };
    const now = Date.now();
    this.globalHits = this.globalHits.filter((t) => now - t < GLOBAL_HITS_WINDOW);
    if (this.globalHits.length >= GLOBAL_HITS_LIMIT) {
      return { ok: false, retryAfter: Math.ceil((GLOBAL_HITS_WINDOW - (now - this.globalHits[0])) / 1000) };
    }

    const rec = this.ipHits.get(ip) || { hits: [], blockedUntil: 0 };
    rec.hits = rec.hits.filter((t) => now - t < IP_HITS_WINDOW);
    if (rec.blockedUntil > now) {
      return { ok: false, retryAfter: Math.ceil((rec.blockedUntil - now) / 1000) };
    }
    rec.hits.push(now);
    if (rec.hits.length > IP_HITS_LIMIT) {
      rec.blockedUntil = now + IP_HITS_WINDOW;
      rec.hits = [];
      this.ipHits.set(ip, rec);
      return { ok: false, retryAfter: Math.ceil(IP_HITS_WINDOW / 1000) };
    }
    this.ipHits.set(ip, rec);

    // 顺手清理过期 IP 记录，避免长驻进程内存膨胀
    if (this.ipHits.size > 5000) {
      for (const [k, v] of this.ipHits) {
        if (v.hits.every((t) => now - t > IP_HITS_WINDOW) && v.blockedUntil < now) this.ipHits.delete(k);
      }
    }
    this.globalHits.push(now);
    return { ok: true };
  }

  /* ---------- 会话 ---------- */

  createSession(uid, deviceName) {
    this.prune();
    const code = newPairingCode();
    const session = {
      id: require("node:crypto").randomBytes(12).toString("base64url"),
      code,
      uid,
      deviceName: String(deviceName || "").slice(0, 64),
      status: "pending",
      createdAt: nowIso(),
      expiresAt: new Date(Date.now() + TTL_MS).toISOString(),
    };
    this.state.sessions.push(session);
    this.persist().catch(() => {});
    return { sessionId: session.id, code, expiresAt: session.expiresAt };
  }

  sessionStatus(sessionId) {
    this.prune();
    const s = this.state.sessions.find((x) => x.id === String(sessionId || ""));
    if (!s) return { status: "unknown" };
    return {
      status: s.status,
      deviceName: s.deviceName,
      deviceId: s.deviceId || null,
      expiresAt: s.expiresAt,
      createdAt: s.createdAt,
    };
  }

  /**
   * 网关会话直接授权（「用 NAS 账号授权」流程）：
   * 调用方身份已由统一网关校验（X-Trim-Userid 可信），且用户在授权页明确点击同意，
   * 因此不需要一次性配对码，直接登记设备并签发长期令牌。
   * @returns {{token, uid, deviceId, deviceName}}
   */
  grantDevice(uid, deviceId, deviceName, platform) {
    const devId = sanitizeDeviceId(deviceId) || require("node:crypto").randomBytes(12).toString("base64url");
    const token = newDeviceToken();
    const finalName = String(deviceName || "浏览器插件").slice(0, 64);
    this.store.upsertDevice(uid, {
      id: devId,
      name: finalName,
      tokenHash: sha256Hex(token),
      platform: String(platform || "extension").slice(0, 32),
    });
    return { token, uid, deviceId: devId, deviceName: finalName };
  }

  /**
   * 用配对码兑换设备令牌。成功后立即作废配对码。
   * @returns {{token, uid, deviceId, deviceName, expiresNever:true}}
   */
  redeem(code, deviceId, deviceName, platform) {
    this.prune();
    // 存储的 code 带连字符（`XXXX-XXXX-XXXX`），用户输入可能没带 —— 两边都归一化后再比
    const normalized = normalizePairingCode(code);
    const session = normalized
      ? this.state.sessions.find((s) => normalizePairingCode(s.code) === normalized)
      : null;
    if (!session) throw Object.assign(new Error("BAD_CODE"), { statusCode: 401 });
    if (session.status !== "pending") throw Object.assign(new Error("CODE_USED"), { statusCode: 409 });
    if (Date.parse(session.expiresAt) <= Date.now()) throw Object.assign(new Error("CODE_EXPIRED"), { statusCode: 410 });

    const devId = sanitizeDeviceId(deviceId) || require("node:crypto").randomBytes(12).toString("base64url");
    const token = newDeviceToken();
    const finalName = String(deviceName || session.deviceName || "浏览器插件").slice(0, 64);

    this.store.upsertDevice(session.uid, {
      id: devId,
      name: finalName,
      tokenHash: sha256Hex(token),
      platform: String(platform || "extension").slice(0, 32),
    });

    session.status = "redeemed";
    session.deviceId = devId;
    session.redeemedAt = nowIso();

    this.persist().catch(() => {});
    return { token, uid: session.uid, deviceId: devId, deviceName: finalName };
  }
}

module.exports = { Pairing, TTL_MS };

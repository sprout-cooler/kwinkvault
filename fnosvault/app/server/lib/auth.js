/**
 * 身份与鉴权。
 *
 * 两条信任链：
 *  1) Web UI 走统一网关：fnOS 校验登录态后注入 X-Trim-Userid / X-Trim-Isadmin / X-Trim-Username，
 *     应用侧以此作为数据归属键。**绝不信任客户端请求体里自报的 uid。**
 *  2) 浏览器插件走设备令牌：配对码一次性换取 Bearer Token（服务端只存 sha256 哈希）。
 */

"use strict";

const crypto = require("node:crypto");

const UID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeUid(raw) {
  const s = String(raw === undefined || raw === null ? "" : raw).trim();
  return UID_RE.test(s) ? s : null;
}

function sanitizeDeviceId(raw) {
  const s = String(raw === undefined || raw === null ? "" : raw).trim();
  return DEVICE_ID_RE.test(s) ? s : null;
}

/** 从统一网关注入的 Header 解析身份 */
function gatewayIdentity(req) {
  const uid = sanitizeUid(req.headers["x-trim-userid"]);
  if (!uid) return null;
  return {
    kind: "gateway",
    uid,
    username: String(req.headers["x-trim-username"] || "").slice(0, 64),
    isAdmin: String(req.headers["x-trim-isadmin"]).toLowerCase() === "true",
  };
}

function bearerToken(req) {
  const h = req.headers["authorization"] || "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

function newDeviceToken() {
  return "fvt_" + crypto.randomBytes(32).toString("base64url");
}

function newPairingCode() {
  // Crockford Base32（去掉易混淆的 I/L/O/U），8 字节随机 -> 12 字符
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = crypto.randomBytes(8);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  out = (out + ALPHABET[0].repeat(3)).slice(0, 12);
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}

function normalizePairingCode(input) {
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const raw = String(input || "").toUpperCase().replace(/[\s-]/g, "");
  if (raw.length !== 12 || [...raw].some((c) => !ALPHABET.includes(c))) return null;
  return raw;
}

/**
 * 解析请求身份：网关优先（同一设备令牌不应覆盖网关会话语义）。
 * @param {object} [opts]
 * @param {boolean} [opts.trustGatewayHeaders=true]
 *   只有经统一网关 socket 进来的请求才能信任 X-Trim-* 头。
 *   设备直连 TCP 端口上这些头可被任何人伪造，必须传 false —— 该端口只认 Bearer 令牌。
 * @returns {{kind:string, uid:string, username?:string, isAdmin?:boolean, deviceId?:string}|null}
 */
function resolveIdentity(req, store, opts) {
  const trustGatewayHeaders = !opts || opts.trustGatewayHeaders !== false;

  if (trustGatewayHeaders) {
    const gw = gatewayIdentity(req);
    if (gw) return gw;
  }

  const token = bearerToken(req);
  if (!token) return null;
  const dev = store.findDeviceByToken(sha256Hex(token));
  if (!dev) return null;
  dev.lastSeenAt = new Date().toISOString();
  store.markDevicesDirty(dev.uid);
  return { kind: "device", uid: dev.uid, deviceId: dev.id, deviceName: dev.name };
}

module.exports = {
  sanitizeUid,
  sanitizeDeviceId,
  gatewayIdentity,
  bearerToken,
  sha256Hex,
  newDeviceToken,
  newPairingCode,
  normalizePairingCode,
  resolveIdentity,
  UID_RE,
  DEVICE_ID_RE,
};

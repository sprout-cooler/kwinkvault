/**
 * KwinkVault —— 端到端加密核心
 *
 * ⚠️ 本文件是唯一事实来源（canonical source）：
 *   - Web UI：由 tools/build-fpk.js 同步到 kwinkvault/app/server/public/lib/crypto.js
 *   - 浏览器插件：由 extension/build.js 同步到各 dist 目录下的 lib/crypto.js
 *   不要直接修改拷贝产物。
 *
 * ═══════════════════ 双后端：原生 WebCrypto 与纯 JS 兜底 ═══════════════════
 *
 * `crypto.subtle` 并不是到处都有 —— 它只存在于「安全上下文」：
 *   https://任意主机 / http://localhost / http://127.0.0.1  → 有
 *   http://192.168.x.x、http://nas.local 等普通 HTTP           → 【没有】
 *
 * 飞牛桌面用 iframe 打开本应用，入口是 `http://<NAS-IP>:5666/app/kwinkvault`，
 * 既不是 HTTPS 也不是回环地址，于是 `crypto.subtle === undefined`。
 * 而本地开发一直是 `http://127.0.0.1:8787`（有 subtle），所以「本地全绿、装机必炸」。
 *
 * 因此本文件对密码学原语做了统一封装：
 *   - 原生 subtle 可用 → 走原生（更快、经过浏览器厂商审计）
 *   - 不可用           → 走 shared/subtle-shim.js 的纯 JS 实现（构建时内联到本文件）
 *   两条路径的输出必须逐字节一致，由 tools/test-subtle-shim.mjs 交叉验证。
 *
 * ───────────────────────── 密钥层级 ─────────────────────────
 *   主密码 ──PBKDF2-SHA256──▶ masterKey（256bit，只在内存，永不上传）
 *      ├─HKDF("fnosvault:enc")──▶ encKey   AES-256-GCM：加密条目密文 / 包裹 vaultKey
 *      └─HKDF("fnosvault:hash")─▶ hashKey  HMAC-SHA256：确定性内容哈希（服务端去重用）
 *   vaultKey = 随机 256bit，真正用来加密每条密码记录
 *
 * 服务端可见：id / rev / updatedAt / deleted / origin / contentHash / 密文
 * 服务端不可见：标题、用户名、密码、URL、备注、TOTP 密钥等
 * ───────────────────────────────────────────────────────────
 */

"use strict";

/* ═══════════ 纯 JS 兜底内核（构建时由 tools/build-fpk.js / extension/build.js 内联） ═══════════ */

/* @@INLINE:subtle-shim.js@@ */

/* ⚠️ 协议常量（1.2.0 品牌更名时特意保留 "fnosvault" 字样）：
 * 以下字符串参与密钥派生（HKDF salt/info）与 verifier 明文，是端到端加密协议的一部分。
 * 改掉它们 = 所有既有保险库 / 恢复码 / 历史记录永远无法解密。与新品牌无关，永不再改。 */
const VAULT_VERIFIER_PLAINTEXT = "fnosvault.v1.verifier";
const RECOVERY_VERIFIER_PLAINTEXT = "fnosvault.v1.recovery.verifier";
const DEFAULT_KDF = Object.freeze({ algo: "PBKDF2-SHA256", iterations: 310000 });
/**
 * 恢复码是 160bit 随机串（不是人类密码），不需要抗字典攻击，
 * 迭代次数可以比主密码低一个量级 —— 否则每次恢复都要等 310000 轮。
 */
const RECOVERY_KDF = Object.freeze({ algo: "PBKDF2-SHA256", iterations: 100000 });

const te = new TextEncoder();
const td = new TextDecoder();

/* ───────────── 编码工具 ───────────── */

function bytesToB64(bytes) {
  let s = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const CH = 0x8000;
  for (let i = 0; i < arr.length; i += CH) {
    s += String.fromCharCode.apply(null, arr.subarray(i, i + CH));
  }
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(String(b64 || ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/**
 * 生成 UUID v4。
 *
 * ⚠️ 不要直接调用 `crypto.randomUUID()` —— 它和 `crypto.subtle` 一样只在安全上下文存在，
 * 飞牛桌面用 HTTP 打开时它是 undefined，点「新建」会抛
 *   TypeError: crypto.randomUUID is not a function
 * 统一走本函数，缺失时由纯 JS 内核按 RFC 4122 生成。
 */
function newUuid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return shim().randomUUID();
}

function utf8(str) {
  return te.encode(String(str));
}

/** 服务端返回的 {iv, ct} 统一转成紧凑形式，避免客户端信任多余字段 */
function normalizeSealed(sealed) {
  if (!sealed || typeof sealed.iv !== "string" || typeof sealed.ct !== "string") {
    throw new Error("INVALID_SEALED");
  }
  return { iv: sealed.iv, ct: sealed.ct };
}

/* ───────────── 密码学后端抽象 ───────────── */

/**
 * 探测原生 WebCrypto 是否可用。局部环境（非安全上下文）下 crypto.subtle 为 undefined。
 * 注意：Node.js 18+ 的 globalThis.crypto.subtle 一直存在，所以服务端测试永远走原生分支，
 * 纯 JS 分支只能靠 tools/test-subtle-shim.mjs 直接调 SubtleShim 来覆盖。
 */
function hasNativeSubtle() {
  try {
    return !!(typeof crypto !== "undefined" && crypto && crypto.subtle && typeof crypto.subtle.importKey === "function");
  } catch (e) {
    return false;
  }
}

const NATIVE_SUBTLE = hasNativeSubtle();
/** 是否在使用纯 JS 兜底（前端据此提示「性能模式」） */
const USING_FALLBACK = !NATIVE_SUBTLE;

/**
 * 取纯 JS 内核：优先用内联的 SubtleShim；若本文件被单独加载（未内联），
 * 尝试从 globalThis 拿（HTML 里可能单独引入过 shared/subtle-shim.js）。
 */
function shim() {
  const s = typeof SubtleShim !== "undefined" ? SubtleShim : globalThis.SubtleShim;
  if (!s) throw new Error("NO_CRYPTO_BACKEND");
  return s;
}

/**
 * 统一密钥句柄。
 * 原生分支持有 CryptoKey；兜底分支只有裸字节 —— 但两条路径的对外行为必须一致，
 * 因此一律通过下面的 kImport* / kSeal / kOpen / kHmac 操作，不要直接碰 crypto.subtle。
 *
 * @typedef {{ raw: Uint8Array, native: CryptoKey|null, kind: "AES-GCM"|"HMAC" }} KeyHandle
 */

function _k(raw, native, kind) {
  return { raw: raw instanceof Uint8Array ? raw : new Uint8Array(raw), native: native || null, kind };
}

async function kImportAes(raw256) {
  const bytes = raw256 instanceof Uint8Array ? raw256 : new Uint8Array(raw256);
  if (!NATIVE_SUBTLE) return _k(bytes, null, "AES-GCM");
  const native = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  return _k(bytes, native, "AES-GCM");
}

async function kImportHmac(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (!NATIVE_SUBTLE) return _k(bytes, null, "HMAC");
  const native = await crypto.subtle.importKey(
    "raw",
    bytes,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  return _k(bytes, null === native ? null : native, "HMAC");
}

/** 导出密钥原始字节（AES 句柄必须 extractable，原生分支用 exportKey） */
async function kExportRaw(handle) {
  if (handle.raw) return handle.raw;
  return new Uint8Array(await crypto.subtle.exportKey("raw", handle.native));
}

/* ───────────── KDF ───────────── */

/**
 * PBKDF2-HMAC-SHA256 派生出 256bit。
 * 纯 JS 兜底分支是同步计算，会阻塞主线程约 1–3 秒（310k 迭代）——
 * 前端必须显示「正在派生密钥…」，这不是可选的体验优化而是必要反馈。
 */
async function pbkdf2Sha256(passwordBytes, saltBytes, iterations) {
  if (NATIVE_SUBTLE) {
    const base = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
      base,
      256,
    );
    return new Uint8Array(bits);
  }
  // 让出一帧，保证「正在派生…」先渲染出来，再进入长阻塞计算
  await new Promise((r) => setTimeout(r, 0));
  return shim().pbkdf2("SHA-256", passwordBytes, saltBytes, iterations, 32);
}

/** HKDF-SHA256 派生 256bit 原始字节（salt 固定为 "fnosvault:v1"） */
async function hkdfSha256(ikm, infoStr) {
  const salt = utf8("fnosvault:v1");
  const info = utf8(infoStr);
  if (NATIVE_SUBTLE) {
    const src = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      src,
      256,
    );
    return new Uint8Array(bits);
  }
  return shim().hkdf("SHA-256", ikm, salt, info, 32);
}

/* ───────────── 对称加密 ───────────── */

/**
 * AES-256-GCM 加密。
 * @param {KeyHandle} key
 * @param {Uint8Array} plaintext
 * @param {Uint8Array|null} aad
 * @returns {Promise<{iv:Uint8Array, ct:Uint8Array}>} iv 12 字节，ct 含 16 字节认证标签
 */
async function kSealRaw(key, plaintext, aad) {
  const iv = randomBytes(12);
  if (key.native) {
    const params = { name: "AES-GCM", iv, tagLength: 128 };
    if (aad) params.additionalData = aad;
    const out = new Uint8Array(await crypto.subtle.encrypt(params, key.native, plaintext));
    return { iv, ct: out };
  }
  const r = shim().aesGcmEncrypt(key.raw, iv, plaintext, aad || new Uint8Array(0));
  return { iv, ct: _concatBytes([r.ciphertext, r.tag]) };
}

async function kOpenRaw(key, iv, ctAndTag, aad) {
  if (key.native) {
    const params = { name: "AES-GCM", iv, tagLength: 128 };
    if (aad) params.additionalData = aad;
    return new Uint8Array(await crypto.subtle.decrypt(params, key.native, ctAndTag));
  }
  // 拆出末 16 字节认证标签；不足 16 字节直接判为非法（对应原生分支的认证失败）
  if (ctAndTag.length < 16) throw new Error("AES_GCM_AUTH_FAILED");
  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);
  return shim().aesGcmDecrypt(key.raw, iv, ct, tag, aad || new Uint8Array(0));
}

/** HMAC-SHA256 签名，返回 32 字节 */
async function kHmacSign(key, msg) {
  if (key.native) {
    return new Uint8Array(await crypto.subtle.sign("HMAC", key.native, msg));
  }
  return shim().hmac("SHA-256", key.raw, msg);
}

function _concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/* ───────────── 内部使用的加密封装（{iv,ct} 都是 B64） ───────────── */

/** 把任意 UTF-8 字符串用 AES-GCM 封装成服务端友好的 {iv,ct}（均 base64） */
async function sealWithKey(key, plaintextStr, aad) {
  const { iv, ct } = await kSealRaw(key, utf8(plaintextStr), aad ? utf8(aad) : null);
  return { iv: bytesToB64(iv), ct: bytesToB64(ct) };
}

/** 解封 sealWithKey / sealString 产出的 {iv,ct} → UTF-8 字符串 */
async function openWithKey(key, sealed, aad) {
  const s = normalizeSealed(sealed);
  const pt = await kOpenRaw(key, b64ToBytes(s.iv), b64ToBytes(s.ct), aad ? utf8(aad) : null);
  return td.decode(pt);
}

/* ═══════════ 以下为对外 API ═══════════ */

function newKdf(iterations) {
  const it = Number(iterations) > 0 ? Number(iterations) : DEFAULT_KDF.iterations;
  return {
    algo: DEFAULT_KDF.algo,
    iterations: it,
    salt: bytesToB64(randomBytes(16)),
    created: new Date().toISOString(),
  };
}

async function deriveMasterBits(password, kdf) {
  if (!kdf || kdf.algo !== DEFAULT_KDF.algo) throw new Error("UNSUPPORTED_KDF");
  return pbkdf2Sha256(utf8(password), b64ToBytes(kdf.salt), kdf.iterations);
}

/** 派生 AES-GCM 密钥句柄（encKey 用），HKDF info 区分主密码 / 恢复码两条链路 */
async function hkdfEncKey(masterBits, info) {
  return kImportAes(await hkdfSha256(masterBits, info));
}

/**
 * 从主密码派生加密密钥（encKey）。解锁 / 创建 / 修改主密码时调用。
 * 注意：内容哈希键不在这里派生 —— 它必须随 vaultKey 走，改主密码后哈希才保持跨设备一致。
 * @returns {Promise<{encKey:KeyHandle, masterBits:Uint8Array}>}
 */
async function deriveKeysFromPassword(password, kdf) {
  const masterBits = await deriveMasterBits(password, kdf);
  const encKey = await hkdfEncKey(masterBits, "fnosvault:enc");
  return { encKey, masterBits };
}

/**
 * 从恢复码派生密钥。与主密码走同一条 PBKDF2，但 HKDF info 不同，
 * 保证「主密码密钥」与「恢复码密钥」不互相推导。
 * @returns {Promise<{encKey:KeyHandle, masterBits:Uint8Array}>}
 */
async function deriveKeysFromRecovery(code, kdf) {
  const masterBits = await deriveMasterBits(normalizeRecoveryCode(code), kdf);
  const encKey = await hkdfEncKey(masterBits, "fnosvault:recovery");
  return { encKey, masterBits };
}

/**
 * 由 vaultKey（裸 256bit）构造可用的 AES-GCM key 句柄。
 * 必须保留原始字节：修改主密码需要重新包裹 vaultKey，插件也需要本地缓存它。
 */
async function importVaultKey(vaultKeyBits) {
  return kImportAes(vaultKeyBits instanceof Uint8Array ? vaultKeyBits : new Uint8Array(vaultKeyBits));
}

/** 内容哈希键：HMAC-SHA256，从 vaultKey 派生 —— 与主密码无关，改主密码后哈希不变 */
async function deriveHashKey(vaultKeyHandle) {
  return kImportHmac(await kExportRaw(vaultKeyHandle));
}

/* ───────────── 对称加密 ───────────── */

/**
 * AES-256-GCM 加密任意 UTF-8 字符串。
 * @param {KeyHandle} key
 * @param {string} plaintext
 * @param {string} [aad] 附加认证数据（建议传记录 id，防止服务端调换记录密文）
 */
async function sealString(key, plaintext, aad) {
  return sealWithKey(key, plaintext, aad);
}

async function openString(key, sealed, aad) {
  return openWithKey(key, sealed, aad);
}

/* ───────────── 内容哈希（确定性，跨设备一致） ───────────── */

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

async function contentHash(hashKey, payload) {
  const mac = await kHmacSign(hashKey, utf8(canonicalJson(payload)));
  return bytesToB64(mac.slice(0, 24)); // 192bit 截断，够防碰撞
}

/* ───────────── 保险库高层操作 ───────────── */

function newVaultKey() {
  return randomBytes(32);
}

/**
 * 创建保险库：返回可直接提交给 /api/vault/init 的对象。
 * 同时生成恢复码 —— 这是主密码遗忘时的唯一退路，必须当场展示给用户保存。
 * @returns {Promise<object>} 其中 recoveryCode 是明文（只出现这一次），recovery 是可上传的密文包裹
 */
async function createVault(password, iterations) {
  const kdf = newKdf(iterations);
  const { encKey } = await deriveKeysFromPassword(password, kdf);
  const vaultKey = newVaultKey();
  const vaultKeyCrypto = await importVaultKey(vaultKey);
  const recovery = await createRecoveryWrap(vaultKeyCrypto);
  return {
    kdf,
    protectedVaultKey: await sealString(encKey, bytesToB64(vaultKey)),
    verifier: await sealString(encKey, VAULT_VERIFIER_PLAINTEXT),
    verifierPlaintext: VAULT_VERIFIER_PLAINTEXT,
    vaultKeyCrypto,
    hashKey: await deriveHashKey(vaultKeyCrypto),
    recoveryCode: recovery.code,
    recovery: recovery.blob,
  };
}

/**
 * 用主密码解锁：校验 verifier，成功则解开 vaultKey。
 * @returns {Promise<{vaultKeyCrypto:CryptoKey, encKey:CryptoKey, hashKey:CryptoKey}>}
 * @throws {Error} BAD_PASSWORD / BAD_VAULT
 */
async function unlockVault(password, kdf, protectedVaultKey, verifier) {
  const { encKey } = await deriveKeysFromPassword(password, kdf);
  let plain;
  try {
    plain = await openString(encKey, verifier);
  } catch (e) {
    throw new Error("BAD_PASSWORD");
  }
  if (plain !== VAULT_VERIFIER_PLAINTEXT) throw new Error("BAD_PASSWORD");
  let vkB64;
  try {
    vkB64 = await openString(encKey, protectedVaultKey);
  } catch (e) {
    throw new Error("BAD_VAULT");
  }
  const vaultKeyCrypto = await importVaultKey(b64ToBytes(vkB64));
  return { vaultKeyCrypto, encKey, hashKey: await deriveHashKey(vaultKeyCrypto) };
}

/** 由已缓存的 vaultKey（B64）恢复工作密钥，插件离线解锁用 */
async function restoreFromVaultKeyB64(vkBase64) {
  const vaultKeyCrypto = await importVaultKey(b64ToBytes(vkBase64));
  return { vaultKeyCrypto, hashKey: await deriveHashKey(vaultKeyCrypto) };
}

/**
 * 修改主密码：换新盐重新派生，只重新包裹 vaultKey，条目密文无需重加密（秒级完成）。
 *
 * ⚠️ verifier 必须与 protectedVaultKey 一起重算。verifier 是解锁时的口令校验块，
 * 如果只换 protectedVaultKey 而留着旧 verifier，下次解锁会用新密钥去解旧密文，
 * AES-GCM 认证失败 —— 表现为「改完密码就再也打不开保险库」。
 */
async function rewrapVault(newPassword, oldKdf, vaultKeyCrypto, newIterations) {
  const kdf = newKdf(newIterations || (oldKdf && oldKdf.iterations));
  const { encKey } = await deriveKeysFromPassword(newPassword, kdf);
  const vkB64 = await exportKeyB64(vaultKeyCrypto);
  return {
    kdf,
    protectedVaultKey: await sealString(encKey, vkB64),
    verifier: await sealString(encKey, VAULT_VERIFIER_PLAINTEXT),
  };
}

/* ───────────── 恢复码（主密码遗忘时的唯一退路） ───────────── */

/**
 * 恢复码专用字母表（Crockford Base32）。
 *
 * 为什么不复用下面的 B32（RFC4648）：
 *   1. TOTP 的密钥必须按 RFC4648 解，动了 B32 会直接弄坏验证码；
 *   2. 恢复码是**要用户手抄在纸上**的，RFC4648 里的 I / L / O / U 与 1、0 极易混写，
 *      抄错一位就等于永久失去保险库。Crockford 去掉了 I L O U，从源头消掉歧义。
 */
const RECOVERY_B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * 生成 160bit 熵的恢复码，显示为 8 组 4 字符（XXXX-XXXX-... 共 32 字符 + 分隔符）。
 * 高熵是安全前提：服务端存的是用它包裹的密文，恢复码本身必须抗离线暴力。
 */
function newRecoveryCode() {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += RECOVERY_B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return formatRecoveryCode(out);
}

/** 把恢复码排成 4 字符一组，便于核对与手抄；已分组的输入保持原样 */
function formatRecoveryCode(code) {
  return normalizeRecoveryCode(code).match(/.{1,4}/g)?.join("-") || "";
}

/**
 * 归一化用户输入：大小写、空格、分隔符都不影响结果；
 * 并按 Crockford 惯例把最容易看错的 I/L 折成 1、O 折成 0 —— 手抄码值错一位就找不回保险库，
 * 这点宽容度是必要的。
 */
function normalizeRecoveryCode(code) {
  return String(code || "")
    .replace(/[\s-]/g, "")
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/**
 * 用（新建的）恢复码包裹 vaultKey，产出可安全存放在服务端的密文三件套。
 * 服务端从头到尾只看到密文 —— 恢复码本身不上传，丢了就真没了。
 * @returns {Promise<{code:string, blob:{kdf, protectedVaultKey, verifier}}>}
 */
async function createRecoveryWrap(vaultKeyCrypto, code) {
  const finalCode = code ? normalizeRecoveryCode(code) : normalizeRecoveryCode(newRecoveryCode());
  const kdf = newKdf(RECOVERY_KDF.iterations);
  const { encKey } = await deriveKeysFromRecovery(finalCode, kdf);
  return {
    code: finalCode,
    blob: {
      kdf,
      protectedVaultKey: await sealString(encKey, await exportKeyB64(vaultKeyCrypto)),
      verifier: await sealString(encKey, RECOVERY_VERIFIER_PLAINTEXT),
    },
  };
}

/**
 * 用恢复码取回 vaultKey，随后即可用它重新设置主密码。
 * @throws {Error} BAD_RECOVERY_CODE / BAD_RECOVERY_BLOB
 */
async function recoverVaultKey(code, recovery) {
  if (!recovery || !recovery.kdf || !recovery.protectedVaultKey || !recovery.verifier) {
    throw new Error("NO_RECOVERY");
  }
  const { encKey } = await deriveKeysFromRecovery(code, recovery.kdf);
  try {
    const check = await openString(encKey, recovery.verifier);
    if (check !== RECOVERY_VERIFIER_PLAINTEXT) throw new Error("BAD_RECOVERY_CODE");
  } catch (e) {
    throw new Error(e.message === "BAD_RECOVERY_CODE" ? e.message : "BAD_RECOVERY_CODE");
  }
  let vkB64;
  try {
    vkB64 = await openString(encKey, recovery.protectedVaultKey);
  } catch (e) {
    throw new Error("BAD_RECOVERY_BLOB");
  }
  const vaultKeyCrypto = await importVaultKey(b64ToBytes(vkB64));
  return { vaultKeyCrypto, hashKey: await deriveHashKey(vaultKeyCrypto) };
}

/** 导出 AES 密钥句柄的原始 256bit（base64）—— 修改主密码 / 插件缓存 vaultKey 用 */
async function exportKeyB64(aesKey) {
  return bytesToB64(await kExportRaw(aesKey));
}

/* ───────────── TOTP（RFC 6238，SHA-1 / 6 位 / 30s） ───────────── */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input) {
  const s = String(input || "").replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("BAD_BASE32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/**
 * RFC 6238 TOTP：HMAC-SHA1 / 6 位 / 30s。
 *
 * 为什么这里用 SHA-1：RFC 6238 的默认且绝大多数站点实现的就是 SHA-1，
 * 换成 SHA-256 会与用户 Authenticator 里显示的验证码对不上（不是安全问题是兼容问题）。
 * SHA-1 在这里只作 HMAC 的 PRF，不涉及抗碰撞性，仍然安全。
 */
async function totp(secretBase32, atMs, digits = 6, step = 30) {
  const keyBytes = base32Decode(secretBase32);
  const counter = Math.floor((atMs || Date.now()) / 1000 / step);
  const msg = new Uint8Array(8);
  const view = new DataView(msg.buffer);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);

  let mac;
  if (NATIVE_SUBTLE) {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  } else {
    mac = shim().hmac("SHA-1", keyBytes, msg);
  }

  const off = mac[mac.length - 1] & 0x0f;
  const code =
    (((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3]) % 10 ** digits;
  return String(code).padStart(digits, "0");
}

/**
 * 解析 otpauth:// URI —— 用户从二维码扫出来的就是这一串，手抄 secret 极易出错。
 * 支持 otpauth://totp/<label>?secret=XXX&issuer=YYY&digits=6&period=30
 * @returns {{secret:string, issuer:string, account:string, digits:number, period:number}|null}
 */
function parseOtpauth(uri) {
  const raw = String(uri || "").trim();
  if (!/^otpauth:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.hostname.toLowerCase() !== "totp") return null; // 暂不支持 hotp
    const secret = (u.searchParams.get("secret") || "").replace(/[\s-]/g, "").toUpperCase();
    if (!secret) return null;
    // label 形如 "GitHub:user@example.com"，URL 解码后按冒号拆
    const label = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const colon = label.indexOf(":");
    const issuer = u.searchParams.get("issuer") || (colon > 0 ? label.slice(0, colon) : "");
    const account = colon > 0 ? label.slice(colon + 1) : "";
    return {
      secret,
      issuer: issuer.trim(),
      account: account.trim(),
      digits: Number(u.searchParams.get("digits")) || 6,
      period: Number(u.searchParams.get("period")) || 30,
    };
  } catch (e) {
    return null;
  }
}

/* ───────────── 密码生成器 ───────────── */

const PW_SETS = {
  lower: "abcdefghijkmnopqrstuvwxyz",
  upper: "ABCDEFGHJKLMNPQRSTUVWXYZ",
  digit: "23456789",
  symbol: "!@#$%^&*()-_=+[]{};:,.?",
};

/** 无偏随机整数 [0, max)：拒绝采样，避免取模偏差 */
function randBelow(max) {
  if (max <= 0) return 0;
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  let v;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit); // 落在尾部不完整区间就重抽
  return v % max;
}

function generatePassword(length = 20, opts = {}) {
  const pools = [];
  if (opts.lower !== false) pools.push(PW_SETS.lower);
  if (opts.upper !== false) pools.push(PW_SETS.upper);
  if (opts.digit !== false) pools.push(PW_SETS.digit);
  if (opts.symbol !== false) pools.push(PW_SETS.symbol);
  const use = pools.length ? pools : [PW_SETS.lower + PW_SETS.digit];
  const len = Math.max(use.length, Math.min(128, Number(length) || 20));

  /*
   * 每个选中的字符类先各取一个，剩下的从合并池随机，最后整体洗牌。
   * 否则 20 位全符号池也可能一个数字都不出，而绝大多数网站强制要求
   * "字母+数字"组合，用户会觉得生成器坏了。
   */
  const out = [];
  for (const pool of use) out.push(pool[randBelow(pool.length)]);
  const all = use.join("");
  while (out.length < len) out.push(all[randBelow(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = randBelow(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join("");
}

/* ───────────── 导出（供 CommonJS 构建脚本内联 / ESM 环境） ───────────── */

const VaultCrypto = {
  DEFAULT_KDF,
  /** 是否有原生 crypto.subtle。false 表示正在跑纯 JS 兜底（HTTP 非安全上下文） */
  hasNative: NATIVE_SUBTLE,
  /** 是否在用纯 JS 兜底内核 */
  usingFallback: USING_FALLBACK,
  /** 当前后端的可读名称，UI 上可显示 */
  backendName: NATIVE_SUBTLE ? "WebCrypto" : "pure-js",
  bytesToB64,
  b64ToBytes,
  randomBytes,
  newUuid,
  newKdf,
  deriveKeysFromPassword,
  importVaultKey,
  deriveHashKey,
  restoreFromVaultKeyB64,
  sealString,
  openString,
  canonicalJson,
  contentHash,
  newVaultKey,
  createVault,
  unlockVault,
  rewrapVault,
  exportKeyB64,
  newRecoveryCode,
  normalizeRecoveryCode,
  formatRecoveryCode,
  createRecoveryWrap,
  recoverVaultKey,
  totp,
  parseOtpauth,
  generatePassword,
};

if (typeof self !== "undefined" && typeof self.VaultCrypto === "undefined") {
  self.VaultCrypto = VaultCrypto;
}
if (typeof globalThis !== "undefined" && typeof globalThis.VaultCrypto === "undefined") {
  globalThis.VaultCrypto = VaultCrypto;
}

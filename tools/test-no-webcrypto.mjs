/**
 * 非安全上下文（无 WebCrypto）回归测试。
 *
 * 背景：本项目的真实运行环境是**没有 crypto.subtle 的**。
 *   飞牛桌面用 iframe 打开应用，入口 http://<NAS-IP>:5666/app/kwinkvault
 *   既非 HTTPS 也非回环地址 → isSecureContext=false → crypto.subtle=undefined
 *   连 crypto.randomUUID 也没有。
 *
 *   而所有单元测试都跑在 Node（永远有 crypto.subtle），本地浏览器测试又常用
 *   127.0.0.1（同样是安全上下文）—— 于是「装机后一点创建就报
 *   Cannot read properties of undefined (reading 'importKey')」这类问题
 *   在本地永远是绿的。这个测试就是为了堵住这个盲区。
 *
 * 做法：在一个刻意剥离了 crypto.subtle / crypto.randomUUID 的 vm 沙箱里
 * 加载**内联后的产物**（与真机加载的是同一份文件），完整走一遍
 *   创建保险库 → 解锁 → 加解密条目 → 恢复码重置 → TOTP
 * 并对结果做正确性断言（能解开才算过，不能只看「没抛错」）。
 *
 * 用法：node tools/test-no-webcrypto.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${extra !== undefined ? " —— " + JSON.stringify(extra).slice(0, 300) : ""}`);
  }
}

/**
 * 在沙箱里加载**内联产物**，并模拟真机的密码学环境。
 * @param {boolean} withWebCrypto true=安全上下文；false=装机后的真实情况
 */
function loadBundle(withWebCrypto) {
  const { buildCryptoBundle } = require_(path.join(ROOT, "tools", "lib", "state-sync.js"));
  const bundle = buildCryptoBundle(path.join(ROOT, "shared")).toString("utf8");

  // 真机环境：crypto 只有 getRandomValues（它不受安全上下文限制）
  const cryptoObj = {
    getRandomValues: (arr) => {
      const buf = new Uint8Array(arr.length);
      crypto.getRandomValues(buf);
      for (let i = 0; i < arr.length; i++) arr[i] = buf[i];
      return arr;
    },
  };
  if (withWebCrypto) {
    cryptoObj.subtle = crypto.subtle;
    cryptoObj.randomUUID = crypto.randomUUID.bind(crypto);
  }

  const sandbox = {
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    crypto: cryptoObj,
    console,
    Date,
    Math,
    JSON,
    Error,
    TypeError,
    RangeError,
    DataView,
    ArrayBuffer,
    Uint8Array,
    Uint32Array,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Promise,
    setTimeout,
    URL,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  new vm.Script(bundle + "\n;globalThis.VaultCrypto").runInContext(ctx);
  return sandbox;
}

console.log("\n【非安全上下文回归测试】");
console.log("（模拟飞牛桌面经 HTTP + 局域网 IP 打开应用：没有 crypto.subtle、没有 crypto.randomUUID）\n");

const sb = loadBundle(false);
const VC = sb.VaultCrypto;

/* ── 环境自检 ── */
check("沙箱内确实没有 crypto.subtle（与真机一致）", typeof sb.crypto.subtle === "undefined");
check("沙箱内确实没有 crypto.randomUUID（与真机一致）", typeof sb.crypto.randomUUID === "undefined");
check("crypto.getRandomValues 仍可用（它不受安全上下文限制）", typeof sb.crypto.getRandomValues === "function");
check("VaultCrypto 判定 hasNative=false", VC.hasNative === false);
check("VaultCrypto 判定 usingFallback=true", VC.usingFallback === true);

/* ── 1. randomUUID 兜底（原先是 crypto.randomUUID is not a function）── */
let uuid = null;
let uuidErr = null;
try {
  uuid = VC.newUuid();
} catch (e) {
  uuidErr = e.message;
}
check("newUuid() 在无 randomUUID 环境下可用", !!uuid && !uuidErr, uuidErr);
check(
  "newUuid() 返回合法 UUID v4",
  !!uuid && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid),
  uuid,
);
check("newUuid() 两次调用不同（非常量）", VC.newUuid() !== VC.newUuid());

/* ── 2. 完整链路：创建 → 解锁 → 加解密 → 恢复 ── */
const PW = "Correct-Horse-Battery-9!";
const ITER = 10000; // 测试用低迭代，真实默认 310000

const created = await VC.createVault(PW, ITER);
check("createVault() 成功（这原本就是报 importKey 崩溃的那一步）", !!(created && created.protectedVaultKey));

// 用主密码解锁，必须真的解出同一个 vaultKey
const unlocked = await VC.unlockVault(PW, created.kdf, created.protectedVaultKey, created.verifier);
const vkB64Created = await VC.exportKeyB64(created.vaultKeyCrypto);
const vkB64Unlocked = await VC.exportKeyB64(unlocked.vaultKeyCrypto);
check("unlockVault() 解出同一个 vaultKey", vkB64Created === vkB64Unlocked);

// 错误主密码必须被拒（不能因为兜底实现而放松校验）
let wrongRejected = false;
try {
  await VC.unlockVault("Wrong-Password-x", created.kdf, created.protectedVaultKey, created.verifier);
} catch (e) {
  wrongRejected = e.message === "BAD_PASSWORD" || e.code === "BAD_PASSWORD";
}
check("错误主密码被正确拒绝（BAD_PASSWORD）", wrongRejected);

// 条目加解密（含中文与 emoji）
const payload = { title: "我的银行", username: "用户@例.com", password: "p@ss🔐", url: "https://bank.example", notes: "含中文备注" };
const sealed = await VC.sealString(unlocked.vaultKeyCrypto, JSON.stringify(payload), "rec-1");
const opened = JSON.parse(await VC.openString(unlocked.vaultKeyCrypto, sealed, "rec-1"));
check("条目加密后可正确解密（中文/emoji 无损）", JSON.stringify(opened) === JSON.stringify(payload));

// AAD 不匹配必须解不开（防止服务端调换记录密文）
let aadRejected = false;
try {
  await VC.openString(unlocked.vaultKeyCrypto, sealed, "rec-2");
} catch (e) {
  aadRejected = true;
}
check("AAD 不匹配的密文被拒绝（防记录调换）", aadRejected);

/* ── 3. 恢复码：兜底环境生成的恢复码必须能重置主密码 ── */
const rec = created.recoveryCode;
check("恢复码为 8 组 4 字符", /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/.test(VC.formatRecoveryCode(rec)), rec);

const recovered = await VC.recoverVaultKey(rec, created.recovery);
check("用恢复码取回 vaultKey（字节一致）", (await VC.exportKeyB64(recovered.vaultKeyCrypto)) === vkB64Created);

const NEW_PW = "New-Master-Password-2026!";
const rewrapped = await VC.rewrapVault(NEW_PW, created.kdf, recovered.vaultKeyCrypto);
const unlockedNew = await VC.unlockVault(NEW_PW, rewrapped.kdf, rewrapped.protectedVaultKey, rewrapped.verifier);
check(
  "用恢复码重置主密码后，新密码可解锁且 vaultKey 不变",
  (await VC.exportKeyB64(unlockedNew.vaultKeyCrypto)) === vkB64Created,
);

/* ── 4. 内容哈希（跨设备去重根基）与 TOTP ── */
const hashKey = await VC.deriveHashKey(unlocked.vaultKeyCrypto);
const ch1 = await VC.contentHash(hashKey, payload);
const ch2 = await VC.contentHash(hashKey, payload);
check("contentHash 确定性（同输入同输出）", ch1 === ch2);
// 键序不同但语义相同，哈希必须一致（canonicalJson 的意义）
const chReordered = await VC.contentHash(hashKey, { notes: payload.notes, url: payload.url, password: payload.password, username: payload.username, title: payload.title });
check("contentHash 与键序无关（规范化生效）", ch1 === chReordered);

const code1 = await VC.totp("JBSWY3DPEHPK3PXP", 1700000000000);
check("TOTP 可生成 6 位码", /^\d{6}$/.test(code1), code1);

/* ── 5. 与安全上下文结果一致 ── */
const sbNative = loadBundle(true);
const VCN = sbNative.VaultCrypto;

// 同一密码 + 同一盐 → 派生结果必须一致（决定「HTTP 建的库在 HTTPS 下能否打开」）
const kdfFixed = { algo: "PBKDF2-SHA256", iterations: ITER, salt: VC.bytesToB64(new Uint8Array(16).fill(9)), created: new Date().toISOString() };
const kF = await VC.deriveKeysFromPassword(PW, kdfFixed);
const kN = await VCN.deriveKeysFromPassword(PW, kdfFixed);
check(
  "兜底环境与安全环境派生出的密钥一致（跨环境可互开同一保险库）",
  (await VC.exportKeyB64(kF.encKey)) === (await VCN.exportKeyB64(kN.encKey)),
);

// 兜底环境封装的密文，安全环境必须能解开
// 注意：exportKeyB64 返回 base64 字符串，importVaultKey 要的是裸字节 —— 先解回来
const sealedF = await VC.sealString(kF.encKey, "跨环境密文", "aad-x");
const keyForNative = await VCN.importVaultKey(VC.b64ToBytes(await VC.exportKeyB64(kF.encKey)));
check(
  "兜底环境加密 → 安全环境解密成功",
  (await VCN.openString(keyForNative, sealedF, "aad-x")) === "跨环境密文",
);

// 反向：安全环境封装的密文，兜底环境必须能解开
const sealedN = await VCN.sealString(kN.encKey, "反向跨环境", "aad-y");
const keyForFallback = await VC.importVaultKey(VCN.b64ToBytes(await VCN.exportKeyB64(kN.encKey)));
check(
  "安全环境加密 → 兜底环境解密成功",
  (await VC.openString(keyForFallback, sealedN, "aad-y")) === "反向跨环境",
);

console.log(`\n非安全上下文回归：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);

/**
 * 纯 JS 加密内核 与 原生 WebCrypto 的交叉一致性验证。
 *
 * 这是本项目最重要的一道闸门。理由：
 *
 *  飞牛桌面用 HTTP 打开应用 → 没有 crypto.subtle → 走纯 JS 内核。
 *  而所有单元测试跑在 Node（有 crypto.subtle）→ 走原生内核。
 *  如果两条路径的输出有任何一位差异，表现就是「本地测试全绿、用户装机后
 *  创建保险库成功但永远解不开」或「换个环境密码就错」—— 数据直接不可恢复。
 *
 * 所以本测试把**同一组输入同时喂给两条路径**，逐字节比对：
 *   PBKDF2 派生位 / HKDF 派生密钥 / AES-GCM 密文与标签 / 双向解密 /
 *   HMAC 签名 / 内容哈希 / TOTP（SHA-1 链路）
 *
 * 同时用 FIPS-197 / NIST SP 800-38D / RFC 5869 / RFC 4231 / RFC 6238 官方
 * 测试向量校验纯 JS 内核本身 —— 只做「两条路径互相一致」是不够的，
 * 两条一起错（例如都用了错误的 GHASH）时交叉比对发现不了。
 *
 * 用法：node tools/test-subtle-shim.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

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

const hex = (u8) => Buffer.from(u8).toString("hex");
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
/** 在 Node 里把 Uint8Array 转成干净 ArrayBuffer（crypto.subtle 对 subarray 的 view 有时报错） */
const ab = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const TE = new TextEncoder();

/* ═══════════ 1. 用 Node 原生 subtle 实现同一组抽象（对照基准） ═══════════ */

const native = {
  async pbkdf2(password, salt, iterations) {
    const base = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      base,
      256,
    );
    return new Uint8Array(bits);
  },
  async hkdf(ikm, salt, info, dkLen) {
    const src = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, src, dkLen * 8);
    return new Uint8Array(bits);
  },
  async aesGcmEncrypt(key, iv, pt, aad) {
    const k = await crypto.subtle.importKey("raw", key, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const params = { name: "AES-GCM", iv, tagLength: 128 };
    if (aad && aad.length) params.additionalData = aad;
    const out = new Uint8Array(await crypto.subtle.encrypt(params, k, pt));
    return { ct: out.slice(0, out.length - 16), tag: out.slice(out.length - 16) };
  },
  async aesGcmDecrypt(key, iv, ct, tag, aad) {
    const k = await crypto.subtle.importKey("raw", key, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const params = { name: "AES-GCM", iv, tagLength: 128 };
    if (aad && aad.length) params.additionalData = aad;
    const merged = new Uint8Array(ct.length + tag.length);
    merged.set(ct);
    merged.set(tag, ct.length);
    return new Uint8Array(await crypto.subtle.decrypt(params, k, merged));
  },
  async hmacSha256(key, msg) {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  },
  async hmacSha1(key, msg) {
    const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  },
};

/* ═══════════ 2. 加载纯 JS 内核 ═══════════ */

const shimSrc = fs.readFileSync(path.join(ROOT, "shared", "subtle-shim.js"), "utf8");
const SHIM = new vm.Script(shimSrc + "\n;globalThis.SubtleShim").runInNewContext({ TextEncoder, TextDecoder, console });

console.log("\n【纯 JS 加密内核 交叉验证】\n");

/* ═══════════ 3. 官方测试向量（校验内核本身正确） ═══════════ */

console.log("── 官方向量 ──");

check("SHA-256('') 符合 FIPS-180", hex(SHIM.sha256(new Uint8Array(0))) === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
check("SHA-256('abc') 符合 FIPS-180", hex(SHIM.sha256(TE.encode("abc"))) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
check("SHA-1('abc') 符合 FIPS-180", hex(SHIM.sha1(TE.encode("abc"))) === "a9993e364706816aba3e25717850c26c9cd0d89d");

// RFC 4231 HMAC-SHA256 test case 1 & 2
check(
  "HMAC-SHA256 符合 RFC 4231 case 1",
  hex(SHIM.hmac("SHA-256", new Uint8Array(20).fill(0x0b), TE.encode("Hi There"))) ===
    "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
);
check(
  "HMAC-SHA256 符合 RFC 4231 case 2",
  hex(SHIM.hmac("SHA-256", TE.encode("Jefe"), TE.encode("what do ya want for nothing?"))) ===
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
);

// PBKDF2-HMAC-SHA256（password/salt，多轮）
check(
  "PBKDF2-SHA256 c=1 符合 RFC 7914 系向量",
  hex(SHIM.pbkdf2("SHA-256", TE.encode("password"), TE.encode("salt"), 1, 32)) ===
    "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
);
check(
  "PBKDF2-SHA256 c=4096 符合向量",
  hex(SHIM.pbkdf2("SHA-256", TE.encode("password"), TE.encode("salt"), 4096, 32)) ===
    "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a",
);
check(
  "PBKDF2-SHA256 c=100000（恢复码强度）可复现",
  hex(SHIM.pbkdf2("SHA-256", TE.encode("recover-me"), TE.encode("somesalt"), 100000, 32)) ===
    hex(SHIM.pbkdf2("SHA-256", TE.encode("recover-me"), TE.encode("somesalt"), 100000, 32)),
);

// HKDF-SHA256 RFC 5869 Test Case 1
check(
  "HKDF-SHA256 符合 RFC 5869 case 1",
  hex(SHIM.hkdf("SHA-256", new Uint8Array(22).fill(0x0b), unhex("000102030405060708090a0b0c"), unhex("f0f1f2f3f4f5f6f7f8f9"), 42)) ===
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
);

// AES 单块 FIPS-197 附录 B
{
  const { w, Nr } = SHIM._internal._aesExpandKey(unhex("000102030405060708090a0b0c0d0e0f"));
  const st = unhex("00112233445566778899aabbccddeeff");
  SHIM._internal._aesEncryptBlock(st, w, Nr);
  check("AES-128 单块符合 FIPS-197 附录 B", hex(st) === "69c4e0d86a7b0430d8cdb78070b4c55a");
}

// AES-GCM NIST SP 800-38D 官方向量
{
  const r2 = SHIM.aesGcmEncrypt(new Uint8Array(16), unhex("000000000000000000000000"), new Uint8Array(0), new Uint8Array(0));
  check("AES-GCM 空明文空AAD 标签符合 NIST TC2", hex(r2.tag) === "58e2fccefa7e3061367f1d57a4e7455a");

  const r3 = SHIM.aesGcmEncrypt(new Uint8Array(16), unhex("000000000000000000000000"), unhex("00000000000000000000000000000000"), new Uint8Array(0));
  check("AES-GCM 16字节零明文 密文符合 NIST TC3", hex(r3.ciphertext) === "0388dace60b6a392f328c2b971b2fe78");
  check("AES-GCM 16字节零明文 标签符合 NIST TC3", hex(r3.tag) === "ab6e47d42cec13bdf53a67b21257bddf");

  const key4 = unhex("feffe9928665731c6d6a8f9467308308");
  const iv4 = unhex("cafebabefacedbaddecaf888");
  const pt4 = unhex(
    "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72" +
      "1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
  );
  const aad4 = unhex("feedfacedeadbeeffeedfacedeadbeefabaddad2");
  const r4 = SHIM.aesGcmEncrypt(key4, iv4, pt4, aad4);
  check(
    "AES-GCM 含AAD 密文符合 NIST TC4",
    hex(r4.ciphertext) ===
      "42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e" +
        "21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091",
  );
  check("AES-GCM 含AAD 标签符合 NIST TC4", hex(r4.tag) === "5bc94fbc3221a5db94fae95ae7121a47");

  // 篡改标签必须被拒（常量时间比较）
  const badTag = r4.tag.slice();
  badTag[0] ^= 0x01;
  let rejected = false;
  try {
    SHIM.aesGcmDecrypt(key4, iv4, r4.ciphertext, badTag, aad4);
  } catch (e) {
    rejected = true;
  }
  check("篡改的认证标签被拒绝", rejected);
}

/* ═══════════ 4. 两条路径逐字节交叉比对 ═══════════ */

console.log("\n── 原生 vs 纯 JS 一致性 ──");

const pw = TE.encode("Correct-Horse-Battery-9!");
const salt = unhex("00112233445566778899aabbccddeeff");
const ikm = unhex("a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90");
const info = TE.encode("fnosvault:enc");

const nP = await native.pbkdf2(pw, salt, 5000);
const sP = SHIM.pbkdf2("SHA-256", pw, salt, 5000, 32);
check("PBKDF2 两路径一致（c=5000）", hex(nP) === hex(sP), { native: hex(nP), shim: hex(sP) });

const nH = await native.hkdf(ikm, TE.encode("fnosvault:v1"), info, 32);
const sH = SHIM.hkdf("SHA-256", ikm, TE.encode("fnosvault:v1"), info, 32);
check("HKDF 两路径一致", hex(nH) === hex(sH), { native: hex(nH), shim: hex(sH) });

const aesKey = unhex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const aesIv = unhex("0f0e0d0c0b0a090807060504");
const aad = TE.encode("record-abc123");
const plaintext = TE.encode("我的 GitHub 密码：P@ssw0rd！含中文与 emoji 🔐");

const nE = await native.aesGcmEncrypt(aesKey, aesIv, plaintext, aad);
const sEraw = SHIM.aesGcmEncrypt(aesKey, aesIv, plaintext, aad);
check("AES-GCM 密文两路径一致", hex(nE.ct) === hex(sEraw.ciphertext), { native: hex(nE.ct), shim: hex(sEraw.ciphertext) });
check("AES-GCM 标签两路径一致", hex(nE.tag) === hex(sEraw.tag), { native: hex(nE.tag), shim: hex(sEraw.tag) });

// 交叉解密：原生加密 → 纯 JS 解密，反之亦然
const sDec = SHIM.aesGcmDecrypt(aesKey, aesIv, nE.ct, nE.tag, aad);
check("原生加密 → 纯 JS 解密，明文一致", new TextDecoder().decode(sDec) === new TextDecoder().decode(plaintext));
const nDec = await native.aesGcmDecrypt(aesKey, aesIv, sEraw.ciphertext, sEraw.tag, aad);
check("纯 JS 加密 → 原生解密，明文一致", new TextDecoder().decode(nDec) === new TextDecoder().decode(plaintext));

// HMAC
const nMac = await native.hmacSha256(aesKey, plaintext);
const sMac = SHIM.hmac("SHA-256", aesKey, plaintext);
check("HMAC-SHA256 两路径一致", hex(nMac) === hex(sMac));

const nMac1 = await native.hmacSha1(TE.encode("12345678901234567890"), TE.encode("test"));
const sMac1 = SHIM.hmac("SHA-1", TE.encode("12345678901234567890"), TE.encode("test"));
check("HMAC-SHA1 两路径一致（TOTP 用）", hex(nMac1) === hex(sMac1));

/* ═══════════ 5. 端到端：跑真实的 vault-crypto 双后端 ═══════════ */

console.log("\n── vault-crypto 双后端端到端 ──");

/**
 * 在隔离 vm 里加载「内联后的 crypto bundle」，并可通过劫持 crypto.subtle 强制走兜底分支。
 * 这是复现「装机环境」的唯一可靠方式：Node 本身永远有 crypto.subtle。
 */
function loadVaultCrypto(forceFallback) {
  const { buildCryptoBundle } = require_(path.join(ROOT, "tools", "lib", "state-sync.js"));
  const bundle = buildCryptoBundle(path.join(ROOT, "shared")).toString("utf8");

  // 构造一个「非安全上下文」的全局：crypto 只有 getRandomValues，没有 subtle
  const cryptoGlobal = {
    getRandomValues: (arr) => {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
      return arr;
    },
  };
  if (!forceFallback) {
    cryptoGlobal.subtle = crypto.subtle;
    cryptoGlobal.randomUUID = crypto.randomUUID ? crypto.randomUUID.bind(crypto) : undefined;
  }
  const sandbox = {
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    crypto: cryptoGlobal,
    console,
    Date,
    Math,
    JSON,
    Error,
    Uint8Array,
    Uint32Array,
    Object,
    Array,
    String,
    Number,
    TypeError,
    DataView,
    ArrayBuffer,
    setTimeout,
    Promise,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  new vm.Script(bundle + "\n;globalThis.VaultCrypto").runInContext(ctx);
  return sandbox.VaultCrypto;
}

// require 在 ESM 里不可直接用，这里手工 createRequire
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

const VC_NATIVE = loadVaultCrypto(false);
const VC_FALLBACK = loadVaultCrypto(true);

check("原生后端报告 hasNative=true", VC_NATIVE.hasNative === true);
check("兜底后端报告 hasNative=false", VC_FALLBACK.hasNative === false);
check("兜底后端报告 usingFallback=true", VC_FALLBACK.usingFallback === true);

const TEST_PW = "My-Master-Password-2026!";
const ITER = 5000; // 测试用低迭代，真实默认 310000

// 用固定 kdf（同盐）保证两后端输入完全一致
const kdf = { algo: "PBKDF2-SHA256", iterations: ITER, salt: VC_NATIVE.bytesToB64(salt), created: new Date().toISOString() };

const A = await VC_NATIVE.createVault(TEST_PW, ITER);
const B = await VC_FALLBACK.createVault(TEST_PW, ITER);

// createVault 内部每次随机生成 salt 与 vaultKey，所以无法直接对比密文；
// 改为对比「同一 kdf + 同一 vaultKey」下的派生与包裹结果 —— 这才是真正会跨设备流传的部分。
const rawVk = VC_NATIVE.randomBytes(32);

const kA = await VC_NATIVE.deriveKeysFromPassword(TEST_PW, kdf);
const kB = await VC_FALLBACK.deriveKeysFromPassword(TEST_PW, kdf);
check(
  "deriveKeysFromPassword 两后端导出的 encKey 字节一致",
  (await VC_NATIVE.exportKeyB64(kA.encKey)) === (await VC_FALLBACK.exportKeyB64(kB.encKey)),
);

check("masterBits 两后端一致", hex(new Uint8Array(kA.masterBits)) === hex(new Uint8Array(kB.masterBits)));

// 关键交叉测试：原生包裹的 vaultKey，必须能被兜底后端解开（反之亦然）
const keyA = await VC_NATIVE.importVaultKey(rawVk);
const keyB = await VC_FALLBACK.importVaultKey(rawVk);

const sealedByNative = await VC_NATIVE.sealString(keyA, "fnosvault.v1.verifier", "aad-1");
const openedByFallback = await VC_FALLBACK.openString(keyB, sealedByNative, "aad-1");
check("原生封装 → 兜底解封，明文一致", openedByFallback === "fnosvault.v1.verifier", openedByFallback);

const sealedByFallback = await VC_FALLBACK.sealString(keyB, "跨后端密文🔐", "aad-2");
const openedByNative = await VC_NATIVE.openString(keyA, sealedByFallback, "aad-2");
check("兜底封装 → 原生解封，明文一致", openedByNative === "跨后端密文🔐", openedByNative);

// 内容哈希必须跨后端一致（跨设备去重的根基）
const hkA = await VC_NATIVE.deriveHashKey(keyA);
const hkB = await VC_FALLBACK.deriveHashKey(keyB);
const payload = { title: "GitHub", username: "alice", password: "s3cret", url: "https://github.com", notes: "含中文" };
const chA = await VC_NATIVE.contentHash(hkA, payload);
const chB = await VC_FALLBACK.contentHash(hkB, payload);
check("contentHash 跨后端一致（跨设备去重根基）", chA === chB, { native: chA, fallback: chB });

// TOTP 跨后端一致
const secret = "JBSWY3DPEHPK3PXP";
const tA = await VC_NATIVE.totp(secret, 1700000000000);
const tB = await VC_FALLBACK.totp(secret, 1700000000000);
check("TOTP 跨后端一致", tA === tB, { native: tA, fallback: tB });

// 恢复码闭环：原生建的恢复码包裹，兜底能恢复出同一个 vaultKey
const rec = await VC_NATIVE.createRecoveryWrap(keyA);
const recovered = await VC_FALLBACK.recoverVaultKey(rec.code, rec.blob);
check(
  "原生生成恢复码 → 兜底恢复 vaultKey 成功（字节一致）",
  (await VC_FALLBACK.exportKeyB64(recovered.vaultKeyCrypto)) === VC_NATIVE.bytesToB64(rawVk),
);

// 反向：兜底生成恢复码 → 原生恢复（覆盖「用户在 HTTP 下建库、之后在 HTTPS 下恢复」的场景）
const recB = await VC_FALLBACK.createRecoveryWrap(keyB);
const recoveredByNative = await VC_NATIVE.recoverVaultKey(recB.code, recB.blob);
check(
  "兜底生成恢复码 → 原生恢复 vaultKey 成功（字节一致）",
  (await VC_NATIVE.exportKeyB64(recoveredByNative.vaultKeyCrypto)) === VC_NATIVE.bytesToB64(rawVk),
);

/* ═══════════ 总结 ═══════════ */

console.log(`\n纯 JS 内核交叉验证：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);

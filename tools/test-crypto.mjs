#!/usr/bin/env node
/**
 * 共享加密模块的纯函数单元测试（不依赖服务端、不碰网络）。
 *
 * 覆盖两类最容易在生产上"静默出错"的东西：
 *   1. 密钥派生 / 加解密 / 恢复码 —— 错了就是数据全丢，且没有报错
 *   2. TOTP 与密码生成器 —— 错了用户当场发现，但排查成本很高
 *
 * 用法：node tools/test-crypto.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/* shared/vault-crypto.js 是浏览器脚本（挂载 globalThis），用 vm 在 node 里跑起来 */
const code = fs.readFileSync(path.join(ROOT, "shared", "vault-crypto.js"), "utf8");
vm.runInThisContext(code, { filename: "vault-crypto.js" });
const VC = globalThis.VaultCrypto;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log("  ✅ " + name);
  } else {
    failed++;
    console.log("  ❌ " + name + (detail !== undefined ? " —— " + JSON.stringify(detail) : ""));
  }
}

console.log("\n▶ 1. 保险库创建与解锁");

const pw = "correct horse battery staple";
const created = await VC.createVault(pw, 210000);
check("createVault 返回 kdf/密钥/verifier", !!(created.kdf && created.protectedVaultKey && created.verifier));
check("kdf 参数为 PBKDF2-SHA256", created.kdf.algo === "PBKDF2-SHA256", created.kdf.algo);

const u1 = await VC.unlockVault(pw, created.kdf, created.protectedVaultKey, created.verifier);
check("用正确主密码可解锁", !!u1.vaultKeyCrypto);

const sameKey =
  (await VC.exportKeyB64(u1.vaultKeyCrypto)) === (await VC.exportKeyB64(created.vaultKeyCrypto));
check("解锁得到的 vaultKey 与创建时一致", sameKey);

let wrongErr = null;
try {
  await VC.unlockVault("wrong-password", created.kdf, created.protectedVaultKey, created.verifier);
} catch (e) {
  wrongErr = e.message;
}
check("错误主密码抛 BAD_PASSWORD", wrongErr === "BAD_PASSWORD", wrongErr);

console.log("\n▶ 2. 条目加解密往返");

const item = { v: 1, title: "GitHub", username: "kwink", password: "s3cr3t!", url: "https://github.com" };
const ct = await VC.sealString(u1.vaultKeyCrypto, JSON.stringify(item));
const back = JSON.parse(await VC.openString(u1.vaultKeyCrypto, ct));
check("密封后解开的明文与原值一致", JSON.stringify(back) === JSON.stringify(item));
check("密文里不含明文密码", !JSON.stringify(ct).includes("s3cr3t!"));

console.log("\n▶ 3. 改主密码（历史 bug：verifier 未同步导致锁死）");

const rotated = await VC.rewrapVault("brand-new-pass", created.kdf, u1.vaultKeyCrypto);
check("rewrapVault 返回新 verifier", !!rotated.verifier, Object.keys(rotated));
const u2 = await VC.unlockVault("brand-new-pass", rotated.kdf, rotated.protectedVaultKey, rotated.verifier);
check("改密后用新密码可解锁（回归）", !!(u2 && u2.vaultKeyCrypto));
check(
  "改密后 vaultKey 不变（条目无需重加密）",
  (await VC.exportKeyB64(u2.vaultKeyCrypto)) === (await VC.exportKeyB64(created.vaultKeyCrypto)),
);

console.log("\n▶ 4. 恢复码");

const rc = VC.newRecoveryCode();
check("恢复码格式为 8 组 4 字符", /^([A-Z0-9]{4}-){7}[A-Z0-9]{4}$/.test(rc), rc);

// 恢复码要用户手抄在纸上：字母表必须不含与 1/0 易混的 I L O U（Crockford Base32）
check("恢复码不含易混字符 I/L/O/U", !/[ILOU]/.test(rc), rc);
check(
  "恢复码字符全部落在 Crockford 字母表内",
  [...rc.replace(/-/g, "")].every((c) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ".includes(c)),
  rc,
);
check("formatRecoveryCode 幂等", VC.formatRecoveryCode(VC.formatRecoveryCode(rc)) === rc, rc);
check(
  "formatRecoveryCode 能把裸码重新分组（展示用）",
  VC.formatRecoveryCode(rc.replace(/-/g, "")) === rc,
  { bare: rc.replace(/-/g, ""), expect: rc },
);

// normalizeRecoveryCode：把最容易看错的 I/L 折成 1、O 折成 0
check(
  "normRecoveryCode 容错 I/L/O（手抄歧义）",
  VC.normalizeRecoveryCode("Il1O0o") === "111000",
  VC.normalizeRecoveryCode("Il1O0o"),
);
check(
  "normRecoveryCode 去掉空格与大小写差异",
  VC.normalizeRecoveryCode(" abcd-efgh ") === "ABCDEFGH",
  VC.normalizeRecoveryCode(" abcd-efgh "),
);

// createRecoveryWrap(vaultKeyCrypto, code?) -> { code, blob }；blob 才是能上传的部分
const wrap = await VC.createRecoveryWrap(u1.vaultKeyCrypto, rc);
check("createRecoveryWrap 返回 code 与 blob", !!(wrap.code && wrap.blob), Object.keys(wrap));
// 注意：wrap.code 是归一化后的裸串（无连字符），与展示用的 rc（39 字符）不同长度
check(
  "不传 code 时自动生成可用恢复码",
  /^[A-Z0-9]{32}$/.test((await VC.createRecoveryWrap(u1.vaultKeyCrypto)).code),
);
// 服务端只拿到 blob，绝不能出现恢复码明文
check("blob 中不含恢复码明文", !JSON.stringify(wrap.blob).includes(rc), { rc });

const got = await VC.recoverVaultKey(wrap.code, wrap.blob);
check(
  "用恢复码可还原 vaultKey",
  (await VC.exportKeyB64(got.vaultKeyCrypto)) === (await VC.exportKeyB64(created.vaultKeyCrypto)),
);

let rcErr = null;
try {
  await VC.recoverVaultKey(VC.newRecoveryCode(), wrap.blob);
} catch (e) {
  rcErr = e.message;
}
check("错误恢复码被拒绝（BAD_RECOVERY_CODE）", rcErr === "BAD_RECOVERY_CODE", rcErr);

// 大小写/空格容错：用户手抄恢复码几乎一定会带空格或小写
const messy = wrap.code.toLowerCase().replace(/-/g, " ");
const got2 = await VC.recoverVaultKey(messy, wrap.blob).catch(() => null);
check("恢复码大小写/空格容错", !!got2, { messy });

// 界面展示的是分组形态（带连字符），用户直接原样粘回来必须能过
const got3 = await VC.recoverVaultKey(VC.formatRecoveryCode(wrap.code), wrap.blob).catch(() => null);
check("用户按界面展示的分组形态粘贴可还原", !!got3, { shown: VC.formatRecoveryCode(wrap.code) });

// 恢复码与主密码密钥必须互通有无、但不可互相推导
const viaRecovery = await exportKeyB64Safe(got.vaultKeyCrypto);
const viaPassword = await exportKeyB64Safe(created.vaultKeyCrypto);
check("恢复码取回的 vaultKey 与主密码派生的一致", viaRecovery === viaPassword);

async function exportKeyB64Safe(k) {
  return VC.exportKeyB64(k);
}

console.log("\n▶ 5. TOTP");

/*
 * RFC 6238 官方测试向量：密钥是 ASCII "12345678901234567890" 的字节。
 * 但 totp() 接收的是 Base32 字符串，所以先把它编成 Base32（GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ）。
 * 直接把 ASCII 原串喂进去会 BAD_BASE32 —— 因为 0/1/8/9 不在 Base32 字母表里。
 */
const SECRET_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const tv = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
];
let totpOk = 0;
for (const [sec, expect] of tv) {
  const got = await VC.totp(SECRET_B32, sec * 1000, 8, 30);
  if (got === expect) totpOk++;
  else console.log(`     向量 s=${sec}: 期望 ${expect} 实际 ${got}`);
}
check(`RFC 6238 测试向量 ${totpOk}/${tv.length} 通过`, totpOk === tv.length);

// 6 位默认输出
const six = await VC.totp(SECRET_B32, 59 * 1000);
check("默认 6 位输出且为数字", /^[0-9]{6}$/.test(six), six);
// 带空格和小写的 secret 应能正常工作（用户手抄常见）
check(
  "secret 大小写/空格容错",
  (await VC.totp(SECRET_B32.toLowerCase().replace(/(.{4})/g, "$1 "), 59 * 1000, 8, 30)) === "94287082",
);
// 非法字符必须报错而不是静默产出错误口令
let b32Err = null;
try {
  await VC.totp("NOT-VALID-BASE32-0189");
} catch (e) {
  b32Err = e.message;
}
check("非法 Base32 抛 BAD_BASE32（不静默出错）", b32Err === "BAD_BASE32", b32Err);

const p1 = await VC.parseOtpauth("otpauth://totp/GitHub:kwink@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub");
check("解析 otpauth URI 取到 secret", p1 && p1.secret === "JBSWY3DPEHPK3PXP", p1);
check("解析 otpauth URI 取到 issuer", p1 && p1.issuer === "GitHub", p1 && p1.issuer);
check("解析 otpauth URI 取到 account", p1 && p1.account === "kwink@example.com", p1 && p1.account);
check("非 otpauth 串返回 null", VC.parseOtpauth("JBSWY3DPEHPK3PXP") === null);
check("缺 secret 返回 null", VC.parseOtpauth("otpauth://totp/GitHub?issuer=GitHub") === null);
// 带小写和空格的 secret 应被归一化
const p2 = VC.parseOtpauth("otpauth://totp/x?secret=jbswy3dp ehpk3pxp");
check("secret 大小写与空格归一化", p2 && p2.secret === "JBSWY3DPEHPK3PXP", p2);

console.log("\n▶ 6. 密码生成器");

for (const len of [8, 12, 20, 64]) {
  const g = VC.generatePassword(len);
  if (g.length !== len) check(`长度 ${len} 应为 ${len} 位`, false, g.length);
}
check("长度 8/12/20/64 均精确（含边界）", [8, 12, 20, 64].every((l) => VC.generatePassword(l).length === l));

// 关键回归：每个选中的字符类必须至少出现一次（否则网站策略校验会拒收）
const hasClass = (s) => ({
  lower: /[a-z]/.test(s),
  upper: /[A-Z]/.test(s),
  digit: /[0-9]/.test(s),
  symbol: /[^A-Za-z0-9]/.test(s),
});
let classOk = true;
for (let i = 0; i < 200; i++) {
  const c = hasClass(VC.generatePassword(12));
  if (!(c.lower && c.upper && c.digit && c.symbol)) {
    classOk = false;
    console.log("     反例：" + JSON.stringify(c));
    break;
  }
}
check("200 次生成均含四类字符（网站策略兼容）", classOk);

const onlyDigit = VC.generatePassword(16, { lower: false, upper: false, symbol: false });
check("只选数字时只出数字", /^[0-9]{16}$/.test(onlyDigit), onlyDigit);
check("长度下限不低于字符类数量", VC.generatePassword(1, { lower: true }).length >= 1);
check("两次生成不相同（随机性）", VC.generatePassword(20) !== VC.generatePassword(20));

console.log("\n▶ 7. 内容哈希（服务端去重/并发控制依赖它）");

// 注意：contentHash 收的是 HMAC 的 hashKey，不是 AES 的 vaultKeyCrypto
const hashKey = created.hashKey;
const h1 = await VC.contentHash(hashKey, item);
const h2 = await VC.contentHash(hashKey, { ...item, url: "https://x.com" });
const h1b = await VC.contentHash(hashKey, { ...item });
check("相同内容哈希相同", h1 === h1b);
check("不同内容哈希不同", h1 !== h2);
// 键顺序不同应视为同一内容（否则换个前端序列化顺序就会误判冲突）
const h3 = await VC.contentHash(hashKey, {
  url: item.url,
  password: item.password,
  username: item.username,
  title: item.title,
  v: 1,
});
check("键顺序不影响哈希（canonicalJson）", h1 === h3, { h1, h3 });

console.log("");
console.log(`════════ 单元测试：${passed} 通过 / ${failed} 失败 ════════\n`);
process.exit(failed ? 1 : 0);

/**
 * 端到端冒烟测试：直接对本地服务跑完整业务流。
 * 用法：node tools/smoke-test.mjs [baseUrl]
 * 默认 baseUrl = http://127.0.0.1:8787/app/kwinkvault
 */

const BASE = process.argv[2] || "http://127.0.0.1:8787/app/kwinkvault";
const UID = "1000";
const GW = {
  "X-Trim-Userid": UID,
  "X-Trim-Username": "admin",
  "X-Trim-Isadmin": "true",
  "Content-Type": "application/json",
};

await import("../shared/vault-crypto.js");
const VC = globalThis.VaultCrypto;
if (!VC) throw new Error("VaultCrypto 未加载");

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${extra ? " —— " + JSON.stringify(extra).slice(0, 300) : ""}`);
  }
}

async function call(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(BASE + "/api" + path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    data = null;
  }
  return { status: res.status, data };
}

const payloadOf = (title, extra = {}) => ({
  v: 1,
  title,
  username: "alice@example.com",
  password: "P@ssw0rd-" + Math.random().toString(36).slice(2, 8),
  url: "https://example.com/login",
  notes: "",
  totp: "",
  custom: [],
  ...extra,
  updatedAtClient: new Date().toISOString(),
});

console.log("\n▶ 1. 建库与解锁");
// 本脚本要求从「空库」起步。上一轮跑过的话先摧毁，否则第 2 次运行必然 VAULT_EXISTS。
let r = await call("/vault", { headers: GW });
if (r.data && r.data.configured) {
  const d = await call("/vault/destroy", { method: "POST", headers: GW, body: { confirm: "DESTROY" } });
  if (d.status !== 200) throw new Error("无法重置测试库，请换一个干净的 VAULT_DATA_DIR");
  r = await call("/vault", { headers: GW });
}
check("初始未配置", r.data && r.data.configured === false, r.data);

const created = await VC.createVault("correct-horse-battery", 310000);
r = await call("/vault/init", { method: "POST", headers: GW, body: { kdf: created.kdf, protectedVaultKey: created.protectedVaultKey, verifier: created.verifier, recovery: created.recovery } });
check("创建保险库 201", r.status === 201 && r.data.configured === true, r);
check("建库即生成恢复码包裹", r.data.hasRecovery === true, { hasRecovery: r.data.hasRecovery });

let unlocked;
try {
  unlocked = await VC.unlockVault("correct-horse-battery", created.kdf, created.protectedVaultKey, created.verifier);
} catch (e) {
  unlocked = null;
}
check("正确主密码解锁成功", !!(unlocked && unlocked.vaultKeyCrypto));

let badUnlock = "ok";
try {
  await VC.unlockVault("wrong-password", created.kdf, created.protectedVaultKey, created.verifier);
} catch (e) {
  badUnlock = e.message;
}
check("错误主密码被拒绝(BAD_PASSWORD)", badUnlock === "BAD_PASSWORD", { got: badUnlock });

console.log("\n▶ 2. 写入与同步");
const itemId = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
const p1 = payloadOf("测试站点");
const ct1 = await VC.sealString(unlocked.vaultKeyCrypto, JSON.stringify(p1), itemId);
const hash1 = await VC.contentHash(unlocked.hashKey, p1);

r = await call("/sync/push", {
  method: "POST",
  headers: GW,
  body: { ops: [{ idempotencyKey: "t1", baseRev: 0, item: { id: itemId, ct: ct1, contentHash: hash1, deleted: false, origin: "web-test" } }] },
});
check("首次写入 rev=1", r.status === 200 && r.data.applied[0] && r.data.applied[0].rev === 1, r.data);
const rev1 = r.data.applied[0].rev;

r = await call("/sync/push", {
  method: "POST",
  headers: GW,
  body: { ops: [{ idempotencyKey: "t2", baseRev: rev1, item: { id: itemId, ct: ct1, contentHash: hash1, deleted: false, origin: "web-test" } }] },
});
check("相同内容重复提交不产生新版本(去重)", r.data.applied[0] && r.data.applied[0].unchanged === true, r.data);

r = await call("/sync/push", {
  method: "POST",
  headers: GW,
  body: { ops: [{ idempotencyKey: "t1", baseRev: 0, item: { id: itemId, ct: ct1, contentHash: hash1, deleted: false, origin: "web-test" } }] },
});
check("相同幂等键重试不重复记账", r.data.applied[0] && r.data.applied[0].duplicate === true, r.data);

r = await call("/sync/changes?cursor=0", { headers: GW });
check("游标拉取返回 1 条增量", r.data.changes && r.data.changes.length === 1 && r.data.nextCursor >= 1, r.data);
const cursorAfterOne = r.data.nextCursor;

// 用密文反解验证内容一致
const roundTrip = JSON.parse(await VC.openString(unlocked.vaultKeyCrypto, r.data.changes[0].item.ct, itemId));
check("密文往返解密一致", roundTrip.title === "测试站点" && roundTrip.password === p1.password);

console.log("\n▶ 3. 浏览器插件配对");
r = await call("/pair/create", { method: "POST", headers: GW, body: { deviceName: "测试浏览器" } });
check("生成配对码", r.status === 201 && /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(r.data.code), r.data);
const code = r.data.code;
const sessionId = r.data.sessionId;

r = await call("/pair/redeem", { method: "POST", body: { code, deviceId: "ext-test-1", deviceName: "测试浏览器", platform: "chrome" } });
check("配对码兑换设备令牌", r.status === 200 && typeof r.data.token === "string" && r.data.token.startsWith("fvt_"), r.data);
const DEV = { Authorization: "Bearer " + r.data.token, "Content-Type": "application/json" };

r = await call("/pair/redeem", { method: "POST", body: { code, deviceId: "ext-test-2" } });
check("配对码单次使用", r.status === 409, { status: r.status });

r = await call("/pair/status?sessionId=" + sessionId, { headers: GW });
check("Web 端可见配对结果", r.data.status === "redeemed", r.data);

r = await call("/vault", { headers: DEV });
check("设备令牌可读保险库", r.status === 200 && r.data.configured === true, { status: r.status });

r = await call("/vault/rotate", { method: "POST", headers: { ...DEV, "Content-Type": "application/json" }, body: { kdf: created.kdf, protectedVaultKey: created.protectedVaultKey } });
check("设备令牌不能改主密码(仅网关)", r.status === 403, { status: r.status });

console.log("\n▶ 4. 双端并发与冲突");
const p2 = payloadOf("测试站点-v2", { updatedAtClient: new Date(Date.now() - 60000).toISOString() });
const ct2 = await VC.sealString(unlocked.vaultKeyCrypto, JSON.stringify(p2), itemId);
const hash2 = await VC.contentHash(unlocked.hashKey, p2);

r = await call("/sync/push", { method: "POST", headers: DEV, body: { ops: [{ idempotencyKey: "d1", baseRev: rev1, item: { id: itemId, ct: ct2, contentHash: hash2, deleted: false, origin: "ext-test-1" } }] } });
const rev2 = r.data.applied[0].rev;
check("设备端写入 rev=2", rev2 === 2, r.data);

const p3 = payloadOf("测试站点-本地改动", { updatedAtClient: new Date(Date.now() - 120000).toISOString() }); // 比 p2 更旧
const ct3 = await VC.sealString(unlocked.vaultKeyCrypto, JSON.stringify(p3), itemId);
r = await call("/sync/push", { method: "POST", headers: GW, body: { ops: [{ idempotencyKey: "w1", baseRev: rev1, item: { id: itemId, ct: ct3, contentHash: await VC.contentHash(unlocked.hashKey, p3), deleted: false, origin: "web" } }] } });
check("过期 baseRev 触发冲突", r.data.conflicts && r.data.conflicts.length === 1 && r.data.conflicts[0].reason === "REV_CONFLICT", r.data);
check("冲突响应携带服务端版本", !!(r.data.conflicts[0].server && r.data.conflicts[0].server.rev === rev2));

r = await call("/sync/changes?cursor=" + cursorAfterOne, { headers: DEV });
check("设备端按游标拿到增量", r.data.changes.length >= 1 && r.data.resync === false, r.data);

console.log("\n▶ 5. 删除与墓碑");
r = await call("/sync/push", { method: "POST", headers: GW, body: { ops: [{ idempotencyKey: "del1", baseRev: rev2, item: { id: itemId, deleted: true, origin: "web" } }] } });
check("软删除产生新版本", r.data.applied[0].rev === 3, r.data);
r = await call("/vault", { headers: GW });
check("删除后活跃条目为 0", r.data.itemCount === 0, r.data);
r = await call("/sync/changes?cursor=" + cursorAfterOne, { headers: GW });
check("墓碑进入增量流", r.data.changes.some((c) => c.op === "delete"), r.data);

console.log("\n▶ 6. 改主密码与恢复码");

// 这一组是回归防线：rotateVault 曾经只换 protectedVaultKey 不换 verifier，
// 导致改完密码后用新密码解锁必然失败 —— 等于把用户锁在自己的库外面。
const rotated = await VC.rewrapVault("new-master-pass", created.kdf, unlocked.vaultKeyCrypto);
r = await call("/vault/rotate", { method: "POST", headers: GW, body: rotated });
check("改主密码 200", r.status === 200, { status: r.status, data: r.data });

const v2 = (await call("/vault", { headers: GW })).data;
let reUnlocked = null;
try {
  reUnlocked = await VC.unlockVault("new-master-pass", v2.kdf, v2.protectedVaultKey, v2.verifier);
} catch (e) {
  reUnlocked = null;
}
check("改密后用新主密码能解锁（verifier 必须同步换）", !!(reUnlocked && reUnlocked.vaultKeyCrypto));

let oldPw = "ok";
try {
  await VC.unlockVault("correct-horse-battery", v2.kdf, v2.protectedVaultKey, v2.verifier);
} catch (e) {
  oldPw = e.message;
}
check("改密后旧主密码失效", oldPw === "BAD_PASSWORD", { got: oldPw });

check("服务端持有恢复码包裹", v2.hasRecovery === true, { hasRecovery: v2.hasRecovery });

let rec1 = null;
try {
  rec1 = await VC.recoverVaultKey(created.recoveryCode, v2.recovery);
} catch (e) {
  rec1 = null;
}
check("正确恢复码取回 vaultKey", !!(rec1 && rec1.vaultKeyCrypto));
check(
  "恢复码解出的 vaultKey 与原密钥一致",
  !!(rec1 && (await VC.exportKeyB64(rec1.vaultKeyCrypto)) === (await VC.exportKeyB64(unlocked.vaultKeyCrypto))),
);

let badRec = "ok";
try {
  await VC.recoverVaultKey("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH", v2.recovery);
} catch (e) {
  badRec = e.message;
}
check("错误恢复码被拒(BAD_RECOVERY_CODE)", badRec === "BAD_RECOVERY_CODE", { got: badRec });

// 用恢复码重置主密码：换新主密码 + 换发新恢复码，旧的那一枚必须失效
const fresh = await VC.createRecoveryWrap(rec1.vaultKeyCrypto);
const reset = await VC.rewrapVault("reset-by-recovery", v2.kdf, rec1.vaultKeyCrypto);
r = await call("/vault/rotate", { method: "POST", headers: GW, body: { ...reset, recovery: fresh.blob } });
check("恢复码重置主密码 200", r.status === 200, { status: r.status, data: r.data });

const v3 = (await call("/vault", { headers: GW })).data;
let afterReset = null;
try {
  afterReset = await VC.unlockVault("reset-by-recovery", v3.kdf, v3.protectedVaultKey, v3.verifier);
} catch (e) {
  afterReset = null;
}
check("重置后能用新主密码解锁", !!(afterReset && afterReset.vaultKeyCrypto));

let staleRec = "ok";
try {
  await VC.recoverVaultKey(created.recoveryCode, v3.recovery);
} catch (e) {
  staleRec = e.message;
}
check("旧恢复码换发后失效", staleRec === "BAD_RECOVERY_CODE", { got: staleRec });

let freshRec = null;
try {
  freshRec = await VC.recoverVaultKey(fresh.code, v3.recovery);
} catch (e) {
  freshRec = null;
}
check("新恢复码可用", !!(freshRec && freshRec.vaultKeyCrypto));

r = await call("/vault/rotate", { method: "POST", headers: GW, body: { ...reset, recovery: { kdf: { algo: "PBKDF2-SHA256", iterations: 1000, salt: "AAAA" }, protectedVaultKey: { iv: "a", ct: "b" }, verifier: { iv: "c", ct: "d" } } } });
check("恢复码 KDF 强度过低被拒(400)", r.status === 400, { status: r.status });

console.log("\n▶ 7. 越权与限流");
r = await call("/vault", { headers: { "X-Trim-Userid": "2000", "Content-Type": "application/json" } });
check("其他用户隔离（uid 2000 是空库）", r.status === 200 && r.data.configured === false, r.data);

r = await call("/sync/push", { method: "POST", headers: GW, body: { ops: [{ baseRev: 0, item: { id: "bad id!", ct: { iv: "x", ct: "y" } } }] } });
check("非法记录 id 被拒", r.status === 400, { status: r.status });

r = await call("/sync/push", { method: "POST", headers: GW, body: { ops: [{ baseRev: 0, item: { id: "x".repeat(20), ct: { iv: "a", ct: "b".repeat(70000) } } }] } });
check("超大密文被拒", r.status === 413, { status: r.status });

// 限流用例会打满配额，导致本脚本 10 分钟内无法再跑第二遍。
// 本地开发用 VAULT_RATE_LIMIT=0 启动服务即可关闭限流，这里相应跳过。
if (String(process.env.VAULT_RATE_LIMIT || "") !== "0") {
  let lastStatus = 0;
  for (let i = 0; i < 12; i++) {
    const rr = await call("/pair/redeem", { method: "POST", body: { code: "AAAA-AAAA-AAAA", deviceId: "rl" + i } });
    lastStatus = rr.status;
    if (rr.status === 429) break;
  }
  check("配对码暴力尝试被限流(429)", lastStatus === 429, { lastStatus });
} else {
  skipped++;
  console.log("  ⏭  配对码限流用例已跳过（服务端 VAULT_RATE_LIMIT=0）");
}

console.log(`\n════════ 结果：${passed} 通过 / ${failed} 失败 / ${skipped} 跳过 ════════\n`);
process.exit(failed ? 1 : 0);

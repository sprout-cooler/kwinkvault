#!/usr/bin/env node
/**
 * extras 接口的 API 级冒烟（自启自停一个独立部署实例）。
 *
 * 覆盖：Web 会话与设备 Bearer 两条入口的读写、未授权负向断言、
 *       GET /api/vault 是否带上 extras、密文落盘且不含明文。
 *
 * 用法：node tools/test-extras-api.mjs
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "kwinkvault/app/server/server.js");
const ADMIN_PW = "Test-Admin-Pw-2026";
const SENTINEL = "PLAINTEXT_SENTINEL_DO_NOT_PERSIST";

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log("  ✅ " + name);
  } else {
    failed++;
    console.log("  ❌ " + name + (detail === undefined ? "" : " —— " + JSON.stringify(detail).slice(0, 320)));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function call(base, urlPath, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(base + urlPath, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    /* 非 JSON 响应 */
  }
  return { status: res.status, data, text, headers: res.headers };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kwinkvault-extras-api-"));
const webPort = await freePort();
const devPort = await freePort();
const WEB = `http://127.0.0.1:${webPort}`;
const DEV = `http://127.0.0.1:${devPort}`;
let proc = null;
const logs = [];

try {
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      VAULT_STANDALONE: "1",
      VAULT_ADMIN_PASSWORD: ADMIN_PW,
      HOST: "127.0.0.1",
      PORT: String(webPort),
      DEVICE_PORT: String(devPort),
      DEVICE_HOST: "127.0.0.1",
      GATEWAY_PREFIX: "none",
      VAULT_RATE_LIMIT: "0",
      VAULT_DATA_DIR: path.join(tmp, "data"),
      BACKUP_DIR: path.join(tmp, "backups"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => logs.push(String(b)));
  proc.stderr.on("data", (b) => logs.push(String(b)));

  for (let i = 0; i < 80; i++) {
    if (proc.exitCode !== null) throw new Error("服务提前退出: " + logs.join("").slice(-600));
    try {
      const r = await fetch(WEB + "/api/health");
      if (r.ok) break;
    } catch (e) {
      /* 等待就绪 */
    }
    await sleep(100);
  }

  const login = await call(WEB, "/api/standalone/login", { method: "POST", body: { password: ADMIN_PW } });
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  const asUser = { Cookie: cookie };

  await import(pathToFileURL(path.join(ROOT, "shared/vault-crypto.js")).href);
  const VC = globalThis.VaultCrypto;
  // 服务端有 KDF 迭代下限；沿用与其他测试一致的 100000 次，避免 BAD_KDF。
  const created = await VC.createVault("extras-api-test-password", 100000);
  const init = await call(WEB, "/api/vault/init", {
    method: "POST",
    headers: asUser,
    body: {
      kdf: created.kdf,
      protectedVaultKey: created.protectedVaultKey,
      verifier: created.verifier,
      recovery: created.recovery,
    },
  });
  check("建库成功（前置条件）", init.status === 201, init.data);

  console.log("\n▶ Web 入口");
  const anon = await call(WEB, "/api/extras");
  check("未登录读取 extras → 401", anon.status === 401, anon.data);

  const before = await call(WEB, "/api/extras", { headers: asUser });
  check("新库 extras 为 null", before.status === 200 && before.data.extras === null, before.data);

  const bad = await call(WEB, "/api/extras", {
    method: "POST",
    headers: asUser,
    body: { extras: { iv: "x", ct: 1 } },
  });
  check("非法密文外壳 → 400", bad.status === 400 && bad.data.error === "BAD_CIPHER", bad.data);

  const plain = JSON.stringify({ templates: [{ name: "手机号+邮箱", fields: ["绑定手机", "备用邮箱"] }], categories: ["工作"], secret: SENTINEL });
  const ct = await VC.sealString(created.vaultKeyCrypto, plain, "kwinkvault-extras");
  const wrote = await call(WEB, "/api/extras", { method: "POST", headers: asUser, body: { extras: ct } });
  check("Web 写入 extras → 200", wrote.status === 200 && !!wrote.data.extras, wrote.data);

  const after = await call(WEB, "/api/extras", { headers: asUser });
  check("Web 读回同一份密文", after.status === 200 && after.data.extras.ct === ct.ct, after.data);

  const vault = await call(WEB, "/api/vault", { headers: asUser });
  check("GET /api/vault 也带上 extras", vault.status === 200 && vault.data.extras && vault.data.extras.ct === ct.ct, vault.data.extras);

  console.log("\n▶ 设备直连入口");
  const devAnon = await call(DEV, "/api/extras");
  check("设备端口匿名读取 → 401", devAnon.status === 401, devAnon.data);

  const devCookie = await call(DEV, "/api/extras", { headers: asUser });
  check("Web 会话 Cookie 在设备端口无效", devCookie.status === 401, devCookie.data);

  const pair = await call(WEB, "/api/pair/create", { method: "POST", headers: asUser, body: { deviceName: "extras-api-test" } });
  const redeemed = await call(DEV, "/api/pair/redeem", {
    method: "POST",
    body: { code: pair.data.code, deviceId: "extras-device-01", deviceName: "extras-api-test", platform: "chrome" },
  });
  const bearer = { Authorization: "Bearer " + redeemed.data.token };

  const devRead = await call(DEV, "/api/extras", { headers: bearer });
  check("插件凭 Bearer 读到同一份密文", devRead.status === 200 && devRead.data.extras.ct === ct.ct, devRead.data);

  const ct2 = await VC.sealString(created.vaultKeyCrypto, JSON.stringify({ templates: [], categories: ["个人"] }), "kwinkvault-extras");
  const devWrite = await call(DEV, "/api/extras", { method: "POST", headers: bearer, body: { extras: ct2 } });
  check("插件凭 Bearer 写入 extras → 200", devWrite.status === 200 && devWrite.data.extras.ct === ct2.ct, devWrite.data);

  console.log("\n▶ 落盘形态");
  await sleep(300);
  const vaultFile = path.join(tmp, "data", "vaults", "uid-standalone", "vault.json");
  const raw = fs.readFileSync(vaultFile, "utf8");
  check("vault.json 保存了 extras 密文", raw.includes('"extras"') && raw.includes(ct2.ct), raw.slice(0, 120));
  check("vault.json 不含模板/分类明文", !raw.includes("手机号+邮箱") && !raw.includes(SENTINEL), raw.slice(0, 120));
} catch (e) {
  failed++;
  console.error("\n💥 测试执行异常：", e);
  console.error(logs.join("").slice(-1200));
} finally {
  if (proc && proc.exitCode === null) {
    proc.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => proc.once("exit", resolve)),
      sleep(4000).then(() => proc.kill("SIGKILL")),
    ]);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`);
  process.exit(failed ? 1 : 0);
}

/**
 * 独立部署（Docker / 裸机）形态冒烟测试：自启自停一个干净实例，零依赖、不需要 Docker。
 *
 *   node tools/test-standalone.mjs
 *
 * 覆盖：管理口令登录、会话 Cookie、X-Trim-* 伪造拒绝、未登录 API/页面拦截、
 *       Web 端建库与配对码、设备直连端口的 Bearer 链路、会话不能跨端口提权、
 *       登出、口令爆破限流、缺口令时拒绝启动、端口映射与配对串一致性。
 *
 * 这是「协议级 + API 级」验证，不是真机验证；真实 NAS / 容器部署由客户按 README 清单确认。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "kwinkvault", "app", "server", "server.js");
const ADMIN_PW = "Test-Admin-Pw-2026";

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${extra === undefined ? "" : " —— " + JSON.stringify(extra).slice(0, 320)}`);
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

async function waitHealth(base, proc, logs) {
  for (let i = 0; i < 80; i++) {
    if (proc.exitCode !== null) throw new Error("服务提前退出: " + logs.join("").slice(-800));
    try {
      const r = await fetch(base + "/api/health");
      if (r.ok) return;
    } catch (e) {
      /* 还没起来 */
    }
    await sleep(100);
  }
  throw new Error("等待服务就绪超时: " + logs.join("").slice(-800));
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
    /* HTML 或空响应 */
  }
  return { status: res.status, data, text, headers: res.headers };
}

function startServer(env) {
  const logs = [];
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (b) => logs.push(String(b)));
  proc.stderr.on("data", (b) => logs.push(String(b)));
  return { proc, logs };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kwinkvault-standalone-"));
let proc = null;

try {
  console.log("\n▶ 0. 缺口令必须拒绝启动");
  {
    const port = await freePort();
    const { proc: p, logs } = startServer({
      VAULT_STANDALONE: "1",
      VAULT_ADMIN_PASSWORD: "",
      VAULT_ADMIN_PASSWORD_HASH: "",
      HOST: "127.0.0.1",
      PORT: String(port),
      DEVICE_PORT: "0",
      GATEWAY_PREFIX: "none",
      VAULT_DATA_DIR: path.join(tmp, "nopw"),
    });
    const code = await new Promise((resolve) => p.on("exit", resolve));
    const out = logs.join("");
    check("未设置管理口令时拒绝启动（exit≠0）", code !== 0, { code });
    check("错误信息指明需要管理口令", /管理口令/.test(out), out.slice(-300));
  }

  const webPort = await freePort();
  const devPort = await freePort();
  const externalPort = await freePort();
  const WEB = `http://127.0.0.1:${webPort}`;
  const DEV = `http://127.0.0.1:${devPort}`;

  const started = startServer({
    VAULT_STANDALONE: "1",
    VAULT_ADMIN_PASSWORD: ADMIN_PW,
    VAULT_SESSION_TTL_HOURS: "12",
    HOST: "127.0.0.1",
    PORT: String(webPort),
    DEVICE_PORT: String(devPort),
    DEVICE_HOST: "127.0.0.1",
    DEVICE_EXTERNAL_PORT: String(externalPort),
    GATEWAY_PREFIX: "none",
    VAULT_DATA_DIR: path.join(tmp, "data"),
    BACKUP_DIR: path.join(tmp, "backups"),
  });
  proc = started.proc;
  await waitHealth(WEB, proc, started.logs);

  let cookie = "";
  const asUser = (extra = {}) => ({ Cookie: cookie, ...extra });

  console.log("\n▶ 1. 未登录：页面与 API 全部拦截");
  {
    const health = await call(WEB, "/api/health");
    check("健康检查公开可用（容器 healthcheck 依赖它）", health.status === 200 && health.data.ok === true, health.data);

    const page = await call(WEB, "/");
    check("根路径返回登录页", page.status === 200 && /登录管理界面/.test(page.text), page.text.slice(0, 120));
    check("登录页已注入根路径 <base href=\"/\">", /<base href="\/"/.test(page.text), page.text.slice(0, 200));
    check("登录页不含主应用视图", !/创建你的密码保险库/.test(page.text));

    const idx = await call(WEB, "/index.html");
    check("直取 /index.html 也回登录页", /登录管理界面/.test(idx.text));

    const css = await call(WEB, "/styles.css");
    check("静态样式资源放行（登录页需要）", css.status === 200 && /body|root|:root/.test(css.text), css.status);

    const session = await call(WEB, "/api/session");
    check("未登录 /api/session → 401 且可识别", session.status === 401 && session.data.error === "STANDALONE_LOGIN_REQUIRED", session.data);

    const vault = await call(WEB, "/api/vault");
    check("未登录 /api/vault → 401", vault.status === 401 && vault.data.error === "STANDALONE_LOGIN_REQUIRED", vault.data);

    const forged = await call(WEB, "/api/session", {
      headers: { "X-Trim-Userid": "1000", "X-Trim-Username": "admin", "X-Trim-Isadmin": "true" },
    });
    check("★ 伪造 X-Trim-* 头不能冒充管理员", forged.status === 401, forged.data);
  }

  console.log("\n▶ 2. 管理口令登录与会话");
  {
    const bad = await call(WEB, "/api/standalone/login", { method: "POST", body: { password: "wrong-pw" } });
    check("错误口令 → 401 BAD_PASSWORD", bad.status === 401 && bad.data.error === "BAD_PASSWORD", bad.data);

    const info0 = await call(WEB, "/api/standalone/session");
    check("会话查询公开且如实返回未登录", info0.status === 200 && info0.data.loggedIn === false, info0.data);

    const ok = await call(WEB, "/api/standalone/login", { method: "POST", body: { password: ADMIN_PW } });
    const setCookie = ok.headers.get("set-cookie") || "";
    check("正确口令 → 200", ok.status === 200 && ok.data.ok === true, ok.data);
    check("Set-Cookie 为 HttpOnly + SameSite=Lax", /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie);
    check("Set-Cookie 带 Path=/ 与 Max-Age", /Path=\//.test(setCookie) && /Max-Age=\d+/.test(setCookie), setCookie);
    cookie = setCookie.split(";")[0];

    const info1 = await call(WEB, "/api/standalone/session", { headers: asUser() });
    check("会话有效 → loggedIn=true", info1.status === 200 && info1.data.loggedIn === true, info1.data);

    const sess = await call(WEB, "/api/session", { headers: asUser() });
    check("业务身份为 gateway/standalone（requireGateway 可用）",
      sess.status === 200 && sess.data.kind === "gateway" && sess.data.uid === "standalone" && sess.data.standalone === true,
      sess.data);

    const page = await call(WEB, "/", { headers: asUser() });
    check("已登录根路径返回主应用", /创建你的密码保险库/.test(page.text));
  }

  console.log("\n▶ 3. Web 管理链路：建库 + 生成配对码");
  await import("../shared/vault-crypto.js");
  const VC = globalThis.VaultCrypto;
  check("加密模块加载成功", !!VC);
  const created = await VC.createVault("correct-horse-battery", 100000);
  const init = await call(WEB, "/api/vault/init", {
    method: "POST",
    headers: asUser(),
    body: {
      kdf: created.kdf,
      protectedVaultKey: created.protectedVaultKey,
      verifier: created.verifier,
      recovery: created.recovery,
    },
  });
  check("★ 独立模式可创建保险库（201）", init.status === 201 && init.data.configured === true, init.data);
  check("建库即生成恢复码包裹", init.data.hasRecovery === true, init.data);

  const pair = await call(WEB, "/api/pair/create", { method: "POST", headers: asUser(), body: { deviceName: "冒烟测试插件" } });
  check("★ 独立模式可生成插件配对码", pair.status === 201 && /^[\dA-Z-]{12,15}$/.test(pair.data.code || ""), pair.data);
  check("配对串使用对外公布端口 DEVICE_EXTERNAL_PORT", pair.data.devicePort === externalPort, {
    got: pair.data.devicePort, expected: externalPort,
  });

  console.log("\n▶ 4. 设备直连端口：会话不能提权，Bearer 才是唯一凭据");
  {
    const anon = await call(DEV, "/api/vault");
    check("设备端口匿名 → 401", anon.status === 401, anon.data);

    const withCookie = await call(DEV, "/api/vault", { headers: asUser() });
    check("★ Web 会话 Cookie 在设备端口无效", withCookie.status === 401, withCookie.data);

    const forged = await call(DEV, "/api/vault", { headers: { "X-Trim-Userid": "standalone" } });
    check("★ 设备端口仍不采信 X-Trim-* 头", forged.status === 401, forged.data);

    const redeemed = await call(DEV, "/api/pair/redeem", {
      method: "POST",
      body: { code: pair.data.code, deviceId: "test-device-01", deviceName: "冒烟测试插件", platform: "chrome" },
    });
    check("★ 用配对码兑换 Bearer 令牌", redeemed.status === 200 && /^fvt_/.test(redeemed.data.token || ""), redeemed.data);

    const bearer = { Authorization: "Bearer " + redeemed.data.token };
    const v = await call(DEV, "/api/vault", { headers: bearer });
    check("★ 插件凭 Bearer 读到保险库（建库结果一致）", v.status === 200 && v.data.configured === true, v.data);

    const sync = await call(DEV, "/api/sync/changes?cursor=0", { headers: bearer });
    check("插件增量同步接口可用", sync.status === 200, sync.data);

    const html = await call(DEV, "/", { headers: bearer });
    check("设备端口不提供 HTML 页面", html.status === 404 && html.data.error === "NOT_FOUND", html.data);
  }

  console.log("\n▶ 5. 登出与爆破限流");
  {
    const out = await call(WEB, "/api/standalone/logout", { method: "POST", headers: asUser(), body: {} });
    check("登出 → 200 且清除 Cookie", out.status === 200 && /Max-Age=0/.test(out.headers.get("set-cookie") || ""), out.data);
    const after = await call(WEB, "/api/session", { headers: asUser() });
    check("旧 Cookie 立即失效", after.status === 401, after.data);

    let last;
    for (let i = 0; i < 5; i++) {
      last = await call(WEB, "/api/standalone/login", { method: "POST", body: { password: "brute-" + i } });
    }
    const blocked = await call(WEB, "/api/standalone/login", { method: "POST", body: { password: ADMIN_PW } });
    check("连续 5 次错口令后锁定（429）", blocked.status === 429 && blocked.data.error === "RATE_LIMITED", blocked.data);
    check("限流前 5 次均为 401 而非意外成功", last && last.status === 401, last && last.data);
  }
} catch (e) {
  failed++;
  console.error("\n💥 测试执行异常：", e);
} finally {
  if (proc && proc.exitCode === null) {
    proc.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => proc.once("exit", resolve)),
      sleep(4000).then(() => proc.kill("SIGKILL")),
    ]);
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    /* 临时目录清理失败不影响结论 */
  }
  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`);
  process.exit(failed ? 1 : 0);
}

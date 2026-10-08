/**
 * 安全上下文探测 —— 证明「本地测试绿、装机必炸」的盲区。
 *
 * 背景：crypto.subtle（WebCrypto）只存在于「安全上下文」：
 *   - https:// 任意主机         → 有
 *   - http://localhost          → 有（localhost 被视为可信来源）
 *   - http://127.0.0.1          → 有（同上）
 *   - http://192.168.x.x / NAS域名（普通 HTTP）→ 【没有】
 *
 * 本项目的 browser-verify.mjs 一直跑 http://127.0.0.1:8899，
 * 所以 crypto.subtle 永远存在，永远测不出问题；
 * 而飞牛桌面用 HTTP 打开应用（type=iframe, protocol=""），非 localhost，
 * crypto.subtle === undefined → 一按下「创建保险库」就抛
 *   Cannot read properties of undefined (reading 'importKey')
 *
 * 本脚本用 Chromium 起一个监听在【非回环地址】上的本地 HTTP 服务，
 * 通过 127.0.0.1 与局域网 IP 两个入口分别访问同一份页面，对比 crypto.subtle 的有无。
 *
 * 用法：node tools/probe-secure-context.mjs
 */

import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_ENTRY || "",
    path.join(
      os.homedir(),
      ".workbuddy",
      "binaries",
      "node",
      "workspace",
      "browser-test",
      "node_modules",
      "playwright",
      "index.mjs",
    ),
  ].filter(Boolean);
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      return await import(pathToFileURL(c).href);
    } catch (e) {
      /* 下一个 */
    }
  }
  try {
    return await import("playwright");
  } catch (e) {
    return null;
  }
}

/** 找一个非回环的局域网 IPv4 */
function lanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return null;
}

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>probe</title></head>
<body><script>
  window.__probe = {
    isSecureContext: window.isSecureContext,
    hasCrypto: typeof crypto !== "undefined",
    hasSubtle: !!(window.crypto && window.crypto.subtle),
    origin: location.origin,
  };
</script></body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(PAGE);
});

await new Promise((r) => server.listen(0, "0.0.0.0", r));
const port = server.address().port;
const ip = lanIp();

const pw = await loadPlaywright();
if (!pw) {
  console.error("未找到 playwright");
  process.exit(2);
}

const browser = await pw.chromium.launch();
const ctx = await browser.newContext();

async function probe(url) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "load", timeout: 10000 });
    await page.waitForFunction(() => !!window.__probe, { timeout: 5000 });
    return await page.evaluate(() => window.__probe);
  } catch (e) {
    return { error: e.message };
  } finally {
    await page.close();
  }
}

console.log(`\n【安全上下文探测】本地服务端口 ${port}\n`);

const loopback = await probe(`http://127.0.0.1:${port}/`);
console.log("① http://127.0.0.1 （browser-verify 用的就是这个）");
console.log(`   isSecureContext=${loopback.isSecureContext}  crypto.subtle=${loopback.hasSubtle}`);

let lan = null;
if (ip) {
  lan = await probe(`http://${ip}:${port}/`);
  console.log(`② http://${ip} （模拟飞牛桌面 HTTP 打开应用）`);
  console.log(`   isSecureContext=${lan.isSecureContext}  crypto.subtle=${lan.hasSubtle}`);
} else {
  console.log("② 未找到局域网 IPv4，跳过对比");
}

await browser.close();
server.close();

console.log("\n结论：");
if (loopback.hasSubtle && lan && !lan.hasSubtle) {
  console.log("  ✅ 证实盲区：回环地址有 crypto.subtle，局域网 HTTP 没有。");
  console.log("     本地测试永远测不出装机后的 WebCrypto 缺失问题。");
} else if (loopback.hasSubtle && !lan) {
  console.log("  ⚠️ 只测到回环地址，无法对比。");
} else {
  console.log("  两个入口结果一致，未复现差异。");
}

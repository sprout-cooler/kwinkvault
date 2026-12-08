#!/usr/bin/env node
/**
 * 模板与分类定义（extras）的服务端单测。
 *
 * 覆盖点：
 *   1. 新库没有 extras；
 *   2. extras 以不透明密文外壳保存，服务端不解析内容；
 *   3. 非法外壳与超限密文被拒绝；
 *   4. publicVault / fullVault 都带上 extras，供 Web 与插件读取；
 *   5. 摧毁保险库会清空 extras；
 *   6. API 路由表包含 GET/POST /api/extras。
 *
 * 用法：node tools/test-extras.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Store } = await import(pathToFileURL(path.join(ROOT, "kwinkvault/app/server/lib/store.js")).href);
const { Api } = await import(pathToFileURL(path.join(ROOT, "kwinkvault/app/server/lib/api.js")).href);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log("  ✅ " + name);
  } else {
    failed++;
    console.log("  ❌ " + name + (detail !== undefined ? " —— " + JSON.stringify(detail).slice(0, 300) : ""));
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kwinkvault-extras-"));
const store = new Store(tmp, "");
await store.loadAll();

console.log("\n▶ extras 存储");
check("新 vault 的 extras 为 null", store.getExtras("u1") === null);

const ct = { iv: "a".repeat(12), ct: "b".repeat(120) };
store.setExtras("u1", ct);
check("extras 按原样保存", JSON.stringify(store.getExtras("u1")) === JSON.stringify(ct));

const v = store.getVault("u1");
check("publicVault 暴露 extras", store.publicVault(v).extras && store.publicVault(v).extras.ct === ct.ct);
check("fullVault 暴露 extras", store.fullVault(v).extras && store.fullVault(v).extras.ct === ct.ct);

let rejected = false;
try {
  store.setExtras("u1", { iv: "x", ct: 123 });
} catch (e) {
  rejected = e.statusCode === 400;
}
check("非法密文外壳被拒绝", rejected);

rejected = false;
try {
  store.setExtras("u1", { iv: "a".repeat(12), ct: "x".repeat(60001) });
} catch (e) {
  rejected = e.statusCode === 413;
}
check("超限密文被拒绝", rejected);

store.destroyVault("u1");
check("摧毁保险库后 extras 清空", store.getExtras("u1") === null);

console.log("\n▶ API 路由");
const api = new Api({ store, pairing: {}, wsHub: null, devicePort: null, identityResolver: () => null });
check("GET /api/extras 已注册", !!api.routes["GET /api/extras"]);
check("POST /api/extras 已注册", !!api.routes["POST /api/extras"]);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n════════ extras 单测：${passed} 通过 / ${failed} 失败 ════════\n`);
process.exit(failed ? 1 : 0);

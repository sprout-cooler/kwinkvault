#!/usr/bin/env node
/**
 * 构建 fpk 应用包。
 *
 * 职责边界：本脚本**不自己造 fpk 格式** —— fpk 由官方 `fnpack build` 生成。
 * 这里做的是打包前的一切准备工作：
 *
 *   1. 把唯一事实来源 shared/vault-crypto.js 同步到各拷贝产物
 *   2. 同步 / 补齐图标
 *   3. 修正在 Windows 上编辑产生的 CRLF（否则 fnOS 上 shell 脚本 bad interpreter）
 *   4. 补可执行权限（Windows 不保留 git 的 mode 位）
 *   5. 校验包结构、JSON 合法性、JS 语法
 *   6. 自动递增版本号（manifest + 后端 APP_VERSION 两处同步递增）
 *   7. 调 fnpack build；产物版本化归档到 releases/（只新增不覆盖）
 *      没装 fnpack 时给出明确指引而不是静默失败
 *
 * 产物规则（fnos-app-sync-expert 金标准 A1/A3）：
 *   - 每次打包自动递增版本号，绝不复用同一版本号重复出包
 *   - 版本号与 Git tag 强绑定：v<新版本> 已存在则拒绝构建
 *   - 产物只落 releases/，命名 <appname>_<version>_<platform>_<YYYYMMDD>[_n].fpk
 *   - 每次构建追加 releases/build-log.json
 *   - releases/ 必须提交 Git 留档（.gitignore 已放行）
 *
 * 用法：
 *   node tools/build-fpk.js                      # 同步 + 校验 + 递增版本 + 打包
 *   node tools/build-fpk.js --check              # 只同步 + 校验，不调 fnpack
 *   node tools/build-fpk.js --bump minor         # minor 递增（默认 patch）
 *   node tools/build-fpk.js --set-version 1.3.0  # 显式指定版本
 *   node tools/build-fpk.js --no-bump            # 沿用当前版本（不推荐，仅排障用）
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync, spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PKG_DIR = path.join(ROOT, "kwinkvault");
const SHARED_DIR = path.join(ROOT, "shared");
const SHARED_CRYPTO = path.join(SHARED_DIR, "vault-crypto.js");
const PUBLIC_CRYPTO = path.join(PKG_DIR, "app", "server", "public", "lib", "crypto.js");
const { buildCryptoBundle, syncCryptoBundle } = require("./lib/state-sync");

const onlyCheck = process.argv.includes("--check");
const noBump = process.argv.includes("--no-bump");

/** 解析 --bump major|minor|patch 与 --set-version X.Y.Z */
function parseVersionArgs() {
  const argv = process.argv;
  const bumpIdx = argv.indexOf("--bump");
  const bump = bumpIdx >= 0 && argv[bumpIdx + 1] ? argv[bumpIdx + 1] : "patch";
  const setIdx = argv.indexOf("--set-version");
  const setVersion = setIdx >= 0 && argv[setIdx + 1] ? argv[setIdx + 1] : null;
  return { bump, setVersion };
}

/** x.y.z → { major, minor, patch } */
function parseSemver(v) {
  const m = String(v).trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`版本号格式非法（需 x.y.z）：${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}

/** 计算下一个版本号 */
function nextVersion(cur, bump) {
  const p = parseSemver(cur);
  if (bump === "major") return `${p.major + 1}.0.0`;
  if (bump === "minor") return `${p.major}.${p.minor + 1}.0`;
  return `${p.major}.${p.minor}.${p.patch + 1}`;
}

/** 写回 manifest 的 version 字段（保留原有行序与注释） */
function writeManifestVersion(newVersion) {
  const p = path.join(PKG_DIR, "manifest");
  const text = fs.readFileSync(p, "utf8");
  const out = text.replace(/^(\s*version\s*=\s*).+$/m, `$1${newVersion}`);
  if (out === text) throw new Error("manifest 里没找到 version 行，拒绝盲写");
  fs.writeFileSync(p, out, "utf8");
}

/**
 * 同步递增后端 APP_VERSION —— 本项目 manifest / lib/api.js / 插件 manifest
 * 三处都带版本号，且校验步骤要求 manifest 与 APP_VERSION 一致（插件可独立演进）。
 * 只改 manifest 会造成「包是 1.2.1、后端自报 1.2.0」的版本串台，排障时互相打架。
 */
function syncServerAppVersion(newVersion) {
  const apiFile = path.join(PKG_DIR, "app", "server", "lib", "api.js");
  if (!fs.existsSync(apiFile)) return false;
  const text = fs.readFileSync(apiFile, "utf8");
  const out = text.replace(/(const\s+APP_VERSION\s*=\s*")[^"]+(")/, `$1${newVersion}$2`);
  if (out === text) {
    info("lib/api.js 里没找到 APP_VERSION 定义，请人工确认版本一致性");
    return false;
  }
  fs.writeFileSync(apiFile, out, "utf8");
  return true;
}

/** Git tag 碰撞检查：v<version> 已存在 = 该版本发过，拒绝复用 */
function gitTagExists(tag) {
  try {
    return execFileSync("git", ["tag", "--list", tag], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() !== "";
  } catch {
    return false; // 非 git 仓库 / 没装 git → 不阻断
  }
}

/**
 * 版本化归档：把 fnpack 产出的包「移动」到 releases/，命名带版本+平台+日期。
 * 只新增不覆盖（极端同日同版本碰撞追加 _n）；用移动而非复制，避免项目根留残骸。
 */
function archiveToReleases(fpkPath) {
  const releasesDir = path.join(ROOT, "releases");
  fs.mkdirSync(releasesDir, { recursive: true });

  const mf = readManifest();
  const appname = mf.appname || "kwinkvault";
  const version = mf.version || "0.0.0";
  const platform = (mf.platform || "all").replace(/[^a-z0-9]/gi, "");
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");

  let dst = path.join(releasesDir, `${appname}_${version}_${platform}_${date}.fpk`);
  let n = 1;
  while (fs.existsSync(dst)) {
    dst = path.join(releasesDir, `${appname}_${version}_${platform}_${date}_${n++}.fpk`);
  }

  // 移动优先（同一文件系统零拷贝）；跨设备时复制后删源，保证不留残骸
  try {
    fs.renameSync(fpkPath, dst);
  } catch {
    fs.copyFileSync(fpkPath, dst);
    fs.rmSync(fpkPath, { force: true });
  }
  return dst;
}

/** 追加构建记录：时间 / 版本 / 平台 / 文件名 / commit / 备注 */
function appendBuildLog(fpkFile, note) {
  const releasesDir = path.join(ROOT, "releases");
  const logPath = path.join(releasesDir, "build-log.json");
  let list = [];
  if (fs.existsSync(logPath)) {
    try {
      list = JSON.parse(fs.readFileSync(logPath, "utf8"));
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }
  }
  const mf = readManifest();
  let commit = null;
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    commit = null;
  }
  list.push({
    ts: new Date().toISOString(),
    appname: mf.appname || "kwinkvault",
    version: mf.version || "0.0.0",
    platform: mf.platform || "all",
    fpk: path.basename(fpkFile),
    commit,
    note: note || "",
  });
  fs.writeFileSync(logPath, JSON.stringify(list, null, 2) + "\n", "utf8");
  return logPath;
}


let failed = 0;
function ok(msg) {
  console.log("  ✅ " + msg);
}
function bad(msg, hint) {
  failed++;
  console.log("  ❌ " + msg + (hint ? " —— " + hint : ""));
}
function info(msg) {
  console.log("  · " + msg);
}

/* ───────────── 1. 读 manifest ───────────── */

function readManifest() {
  const text = fs.readFileSync(path.join(PKG_DIR, "manifest"), "utf8");
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

let manifest;
try {
  manifest = readManifest();
} catch (e) {
  console.error("无法读取 manifest：" + e.message);
  process.exit(1);
}
const APPNAME = manifest.appname || "kwinkvault";
let VERSION = manifest.version || "0.0.0";
console.log(`\n▶ 构建 ${APPNAME} v${VERSION}${onlyCheck ? "（仅检查）" : ""}\n`);

/* ───────────── 2. 同步共享加密模块 ───────────── */

console.log("▶ 同步共享模块");
if (!fs.existsSync(SHARED_CRYPTO)) {
  bad("shared/vault-crypto.js 缺失");
} else {
  // 注意：产物是「vault-crypto.js + 内联的 subtle-shim.js」合成包，
  // 不能直接 copyFileSync —— 少了纯 JS 内核，HTTP 非安全上下文下整个保险库不可用。
  const changed = syncCryptoBundle(SHARED_DIR, PUBLIC_CRYPTO);
  if (changed) ok("已更新 app/server/public/lib/crypto.js（含纯 JS 加密内核）");
  else info("crypto.js 已是最新");
}

/* ───────────── 3. 图标 ───────────── */

console.log("\n▶ 图标");
const iconPairs = [
  [path.join(PKG_DIR, "ICON.PNG"), path.join(PKG_DIR, "app", "ui", "images", "icon_64.png")],
  [path.join(PKG_DIR, "ICON_256.PNG"), path.join(PKG_DIR, "app", "ui", "images", "icon_256.png")],
];
for (const [target, source] of iconPairs) {
  if (fs.existsSync(target)) continue;
  if (!fs.existsSync(source)) {
    bad(`${path.basename(target)} 缺失且无源图`);
    continue;
  }
  fs.copyFileSync(source, target);
  ok(`已从 ${path.relative(PKG_DIR, source)} 生成 ${path.basename(target)}`);
}
for (const [target] of iconPairs) {
  if (fs.existsSync(target)) ok(`${path.basename(target)} 就位`);
}

/* ───────────── 4. 编码规范化（Windows 编辑给 Linux 文件留下的坑） ───────────── */
/*
 * 两类问题都会让 fnOS 上的脚本直接起不来：
 *   - CRLF：#!/bin/bash\r 被当成解释器名 → "bad interpreter: /bin/bash^M"
 *   - UTF-8 BOM：字节序标记顶在 #! 前面 → shebang 失效
 * 两者在 Windows 编辑器（尤其 PowerShell Set-Content -Encoding UTF8）下极容易产生，
 * 且**源文件看着没问题、包里才有问题**，所以必须在打包前统一清洗并逐字节复查。
 */

console.log("\n▶ 编码规范化与权限");

const TEXT_EXT = new Set([".js", ".json", ".html", ".css", ".mjs", ".svg", ".txt", ".md"]);
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function normalizeFile(f) {
  const buf = fs.readFileSync(f);
  let text = buf.toString("utf8");
  const hadBOM = buf.subarray(0, 3).equals(BOM);
  if (hadBOM) text = text.replace(/^﻿/, "");
  const hadCRLF = text.includes("\r\n");
  if (hadCRLF) text = text.replace(/\r\n/g, "\n");
  if (hadBOM || hadCRLF) {
    fs.writeFileSync(f, text, "utf8");
    // 回读校验：只验证清洗动作本身是不够的，必须看产物字节
    const after = fs.readFileSync(f);
    if (after.includes(Buffer.from("\r\n")) || after.subarray(0, 3).equals(BOM)) {
      bad(`${path.relative(ROOT, f)} 编码清洗失败`);
      return ["fail"];
    }
    return [hadBOM && hadCRLF ? "BOM+CRLF" : hadBOM ? "BOM" : "CRLF"];
  }
  return [];
}

const scriptFiles = [];
const cmdDir = path.join(PKG_DIR, "cmd");
if (fs.existsSync(cmdDir)) {
  for (const f of fs.readdirSync(cmdDir)) scriptFiles.push(path.join(cmdDir, f));
}

// 先处理 cmd/（必须可执行），再扫全包文本文件
const normalized = [];
for (const f of scriptFiles) {
  const changes = normalizeFile(f);
  if (changes[0]) normalized.push(`${path.basename(f)}(${changes[0]})`);
  try {
    fs.chmodSync(f, 0o755); // Windows 不保留 git mode 位，每次打包都补一次
  } catch (e) {
    /* 某些文件系统不支持 chmod，忽略 */
  }
}

let scanned = 0;
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".dev-data")) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (TEXT_EXT.has(path.extname(entry.name).toLowerCase()) || entry.parentPath === cmdDir) {
      scanned++;
      const changes = normalizeFile(p);
      if (changes[0]) normalized.push(`${path.relative(ROOT, p)}(${changes[0]})`);
    }
  }
})(PKG_DIR);

if (scriptFiles.length) ok(`cmd/ 下 ${scriptFiles.length} 个脚本已确保可执行 (0755)`);
if (normalized.length) {
  ok(`已清洗 ${normalized.length} 个文件：${normalized.slice(0, 6).join("、")}${normalized.length > 6 ? " …" : ""}`);
} else {
  info(`扫过 ${scanned} 个文本文件，编码已是 UTF-8 无 BOM + LF`);
}

/* ───────────── 5. 结构校验 ───────────── */

console.log("\n▶ 结构校验");
const required = [
  ["manifest", "file"],
  ["ICON.PNG", "file"],
  ["ICON_256.PNG", "file"],
  ["app", "dir"],
  ["cmd", "dir"],
  ["config", "dir"],
  ["wizard", "dir"],
  ["config/privilege", "file"],
  ["config/resource", "file"],
];
for (const [rel, kind] of required) {
  const p = path.join(PKG_DIR, rel);
  const exists = fs.existsSync(p);
  const isRight = exists && (kind === "dir" ? fs.statSync(p).isDirectory() : fs.statSync(p).isFile());
  if (isRight) ok(rel);
  else bad(`${rel} 缺失或类型不对（期望 ${kind}）`);
}

// desktop_uidir 必须与 manifest 一致
const uiDir = manifest.desktop_uidir || "ui";
if (fs.existsSync(path.join(PKG_DIR, "app", uiDir))) ok(`app/${uiDir} 存在（desktop_uidir=${uiDir}）`);
else bad(`app/${uiDir} 不存在（desktop_uidir=${uiDir}）`);

for (const rel of ["config/privilege", "config/resource", `app/${uiDir}/config`]) {
  const p = path.join(PKG_DIR, rel);
  if (!fs.existsSync(p)) continue;
  try {
    JSON.parse(fs.readFileSync(p, "utf8"));
    ok(`${rel} 是合法 JSON`);
  } catch (e) {
    bad(`${rel} JSON 解析失败`, e.message);
  }
}

/* ───────────── 6. JS 语法 ───────────── */

console.log("\n▶ JS 语法检查");
const jsFiles = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (entry.name.endsWith(".js")) jsFiles.push(p);
  }
})(path.join(PKG_DIR, "app", "server"));
jsFiles.push(SHARED_CRYPTO);

/*
 * 用 vm.Script 在内存里做语法解析，而不是 spawn 一个 `node --check`：
 * Windows 沙盒下 spawnSync(process.execPath) 会直接 EBUSY（进程派生被限制），
 * 且每个文件起一个进程在文件多时很慢。vm.Script 只做解析不执行，等价且无外部依赖。
 */
let jsBad = 0;
for (const f of jsFiles) {
  try {
    const code = fs.readFileSync(f, "utf8");
    new vm.Script(code, { filename: f });
  } catch (e) {
    jsBad++;
    bad(`${path.relative(ROOT, f)} 语法错误`, (e && e.message ? e.message : String(e)).split("\n")[0]);
  }
}
if (!jsBad) ok(`${jsFiles.length} 个 JS 文件语法通过`);

/* ───────────── 6.5 版本与入口一致性 ───────────── */
/*
 * 两类"抄模板翻车"在这里拦掉：
 *   ① cmd/main 里写的启动文件在包里根本不存在 → 安装成功但打开 502（Bad Gateway）
 *   ② manifest.version 与后端 APP_VERSION / 插件 manifest 版本号不一致 → 版本串台、排障误判
 */

console.log("\n▶ 版本与入口一致性");

// ① 启动入口：从 cmd/main 里抓 `node <file>`，确认该文件在包内
const mainScript = path.join(cmdDir, "main");
if (fs.existsSync(mainScript)) {
  const mainText = fs.readFileSync(mainScript, "utf8");
  const entryMatch = /(?:^|\s)(?:node|"\$NODE_BIN")\s+([A-Za-z0-9_./-]+\.js)/m.exec(mainText);
  if (!entryMatch) {
    bad("cmd/main 里没找到 `node <file>.js` 启动命令");
  } else {
    const entryRel = entryMatch[1].replace(/^\.\//, "");
    /*
     * TRIM_APPDEST 在包里对应 kwinkvault/app/ 这一层，
     * 所以脚本里的 ${TRIM_APPDEST}/server 实际落在 kwinkvault/app/server。
     * 少算这一层就会误报"入口不存在"（实际是检查逻辑自己错了）。
     */
    const appDir = /APP_DIR\s*=\s*"\$\{?TRIM_APPDEST\}?\/([^"]+)"/.exec(mainText);
    const base = appDir ? path.join(PKG_DIR, "app", appDir[1]) : path.join(PKG_DIR, "app", "server");
    const entryAbs = path.join(base, entryRel);
    if (fs.existsSync(entryAbs)) ok(`启动入口就位：${path.relative(PKG_DIR, entryAbs)}`);
    else bad(`cmd/main 指向 ${entryRel}，但 ${path.relative(ROOT, entryAbs)} 不存在（装完会 502）`);
  }

  // PATH 注入：install_dep_apps 声明了 nodejs_v22，脚本里必须把它加进 PATH
  if (manifest.install_dep_apps && manifest.install_dep_apps.includes("nodejs_v22")) {
    if (/PATH=.*nodejs_v22/.test(mainText)) ok("cmd/main 已注入 nodejs_v22 到 PATH");
    else bad("manifest 声明依赖 nodejs_v22，但 cmd/main 未把 /var/apps/nodejs_v22/target/bin 加入 PATH");
  }
}

// ② 版本号：manifest / 后端 APP_VERSION / 插件 manifest 三处必须一致
function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    return null;
  }
}

const apiLib = path.join(PKG_DIR, "app", "server", "lib", "api.js");
if (fs.existsSync(apiLib)) {
  const m = /const APP_VERSION\s*=\s*"([^"]+)"/.exec(fs.readFileSync(apiLib, "utf8"));
  if (!m) bad("lib/api.js 里找不到 APP_VERSION");
  else if (m[1] === VERSION) ok(`后端 APP_VERSION=${m[1]} 与 manifest 一致`);
  else bad(`版本号不一致：manifest=${VERSION}，lib/api.js=${m[1]}`);
}

const extManifests = [
  path.join(ROOT, "extension", "src", "manifest.base.json"),
  ...["chrome", "firefox", "edge"].map((t) => path.join(ROOT, "extension", "dist", t, "manifest.json")),
];
for (const p of extManifests) {
  if (!fs.existsSync(p)) continue;
  const j = readJsonSafe(p);
  if (!j) {
    bad(`${path.relative(ROOT, p)} JSON 非法`);
    continue;
  }
  if (j.version === VERSION) ok(`插件 ${path.relative(ROOT, p)} version=${j.version} 与 manifest 一致`);
  else info(`插件 ${path.relative(ROOT, p)} version=${j.version}（与 fpk 的 ${VERSION} 独立演进，允许不同）`);
}

/* ───────────── 7. 不该进包的东西 ───────────── */

console.log("\n▶ 清理检查");
const junk = [".DS_Store", "node_modules", ".dev-data"];
let junkFound = 0;
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (junk.includes(entry.name)) {
      junkFound++;
      bad(`发现不应进包的内容：${path.relative(ROOT, p)}`);
    }
    if (entry.isDirectory() && !junk.includes(entry.name)) walk(p);
  }
})(PKG_DIR);
if (!junkFound) ok("没有开发残留文件");

/* ───────────── 8. 递增版本号（fnpack 之前） ───────────── */

console.log("\n▶ 版本号");
let plannedVersion = VERSION;
if (onlyCheck || noBump) {
  info(
    onlyCheck
      ? "--check 模式，保持当前版本不变"
      : "--no-bump 模式，沿用当前版本（仅排障用，正式发版请去掉该参数）",
  );
} else {
  const { bump, setVersion } = parseVersionArgs();
  try {
    const target = setVersion || nextVersion(VERSION, bump);
    const tag = `v${target}`;

    // 版本号与 Git tag 强绑定：tag 已存在 = 该版本发过，拒绝复用
    // 必须在写 manifest 之前检查，这样失败构建不消耗版本号
    if (gitTagExists(tag)) {
      bad(`Git tag ${tag} 已存在 —— 该版本已发布，禁止复用版本号重复出包`);
      console.error("   请用 --bump minor/major 递增，或用 --set-version 指定新版本号。");
      process.exit(1);
    }

    plannedVersion = target;
    writeManifestVersion(target);
    const synced = syncServerAppVersion(target);
    ok(`版本已递增：${VERSION} → ${target}（${setVersion ? "--set-version" : `--bump ${bump}`}）`);
    ok(
      synced
        ? `后端 APP_VERSION 已同步为 ${target}（避免包与后端自报版本串台）`
        : `⚠️ 未找到 lib/api.js 的 APP_VERSION，请人工确认与 manifest 一致`,
    );
    VERSION = target;
  } catch (e) {
    bad(`版本递增失败：${e.message}`);
    process.exit(1);
  }
}

/* ───────────── 9. 调 fnpack ───────────── */

/**
 * fnpack 是官方 CLI，需单独下载。它不必全局安装——便携 exe 放在项目内即可。
 * 探测顺序：FNPACK_PATH 环境变量 → 项目 .tools/ → 系统 PATH。
 */
function findFnpack() {
  if (process.env.FNPACK_PATH) return { cmd: process.env.FNPACK_PATH, from: "FNPACK_PATH" };
  const local = path.join(ROOT, ".tools", process.platform === "win32" ? "fnpack.exe" : "fnpack");
  if (fs.existsSync(local)) return { cmd: local, from: ".tools/" };
  const plain = path.join(ROOT, ".tools", "fnpack");
  if (fs.existsSync(plain)) return { cmd: plain, from: ".tools/" };
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const n of process.platform === "win32" ? ["fnpack.exe", "fnpack"] : ["fnpack"]) {
      const c = path.join(dir, n);
      if (fs.existsSync(c)) return { cmd: c, from: "PATH" };
    }
  }
  return null;
}

console.log("\n▶ 打包");
if (onlyCheck) {
  info("--check 模式，跳过 fnpack");
} else {
  const found = findFnpack();
  if (!found) {
    info("未检测到 fnpack，跳过打包步骤");
    console.log(
      [
        "",
        "  fnpack 是官方打包 CLI（非全局安装也能用，是个便携 exe）：",
        "    https://developer.fnnas.com  → 开发者工具 → fnpack",
        "  下载后任选一种放置方式：",
        `    1) 放到本项目 .tools/ 下（推荐，随项目走）：${path.join(ROOT, ".tools")}`,
        "    2) 放到 PATH，或用 FNPACK_PATH=/path/to/fnpack 指定",
        "",
      ].join("\n"),
    );
  } else {
    ok(`找到 fnpack（${found.from}）：${found.cmd}`);
    // 清掉本次要重新生成的临时产物（不是历史包——历史包都在 releases/，这里不碰）
    // app.tgz 是 fnpack 打包时的内层 tar（未版本化的中间物），同样要清 ——
    // 它不是最终包，留在项目根只会让人误判「根目录那个才是最新」（铁律 0-E）
    const prev = path.join(ROOT, `${APPNAME}.fpk`);
    if (fs.existsSync(prev)) fs.rmSync(prev);
    for (const tmp of [path.join(ROOT, "app.tgz"), path.join(PKG_DIR, "app.tgz")]) {
      if (fs.existsSync(tmp)) {
        fs.rmSync(tmp);
        console.log(`🧹 已清理中间产物: ${path.relative(ROOT, tmp)}`);
      }
    }
    for (const d of ["appdir", "output"]) {
      const p = path.join(PKG_DIR, d);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    }
    try {
      execFileSync(found.cmd, ["build", "--directory", PKG_DIR], {
        stdio: "inherit",
        cwd: ROOT, // fnpack 把产物写到 working directory，固定在项目根便于查找
      });
      const out = path.join(ROOT, `${APPNAME}.fpk`);
      if (!fs.existsSync(out)) {
        bad("fnpack 退出码为 0 但没有找到产物", out);
      } else {
        const kb = (fs.statSync(out).size / 1024).toFixed(1);
        ok(`已生成 ${APPNAME}.fpk（${kb} KB）`);
        // 产物自检：结构（tar.gz 顶层条目）+ 内容（包内前端资源在网关下能否正确加载）
        // 自检必须在归档之前做：包一旦移动到 releases/，路径就变了
        try {
          const info2 = verifyFpk(out);
          ok(`fpk 结构自检通过（顶层 ${info2.entries} 项 / cmd ${info2.cmdScripts} 个 / 包内 ${info2.inner} 项）`);
          ok(
            `包内前端资源自检通过（base href 与 gatewayPrefix ${info2.prefix} 一致、api.js 已收口、` +
              `[hidden] 兜底就位、纯 JS 加密内核已内联）`,
          );
        } catch (e) {
          bad("fpk 自检失败", e.message);
        }

        // 版本化归档到 releases/（移动，不在项目根留残骸；只新增不覆盖）
        try {
          const dst = archiveToReleases(out);
          ok(`已归档到 releases/：${path.basename(dst)}`);
          appendBuildLog(dst, `--bump`);
          ok("已写入 releases/build-log.json");
          console.log(
            [
              "",
              "  🗄️  请把版本化产物与构建记录提交留档：",
              "    git add releases/",
              `    git commit -m "v${VERSION}: <本次改动>"`,
              `    git tag -a v${VERSION} -m "release v${VERSION}"`,
              "    git push <每个远端> main --tags   # 远端名以 git remote 为准",
              "    # tag 推到 GitHub 后，CI 会把本版产物发到三平台「发行版」（fpk + 插件 zip）",
              "",
            ].join("\n"),
          );
        } catch (e) {
          bad("归档到 releases/ 失败", e.message);
        }
      }
    } catch (e) {
      bad("fnpack build 失败", e.message);
    }
  }
}

/**
 * 极简 tar 读取（只认普通文件与目录，够用且不引依赖）。
 * @returns {{names:Set<string>, files:Map<string,Buffer>}}
 */
function tarEntries(tar) {
  const names = new Set();
  const files = new Map();
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar.toString("utf8", off, off + 100).replace(/\0.*$/, "");
    if (!name) break;
    const size = parseInt(tar.toString("utf8", off + 124, off + 136).replace(/\0.*$/, "").trim(), 8) || 0;
    const type = tar.toString("utf8", off + 156, off + 157);
    const dataStart = off + 512;
    const clean = name.replace(/^\.\//, "").replace(/\/$/, "");
    if (clean) names.add(clean);
    if (type === "" || type === "0") files.set(clean, tar.subarray(dataStart, dataStart + size));
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return { names, files };
}

/**
 * 解包校验。分两层：
 *   1. 结构：fpk = tar.gz，顶层含 app.tgz + manifest + cmd/ + config/ + 图标
 *   2. 内容：钻进 app.tgz 检查真正会被下发到设备的文件 —— 只验结构不验内容，
 *      就会出现「包没毛病、装到机器上却是白屏」。这里按飞牛网关规则校验前端资源路径。
 */
function verifyFpk(file) {
  const zlib = require("node:zlib");
  const buf = fs.readFileSync(file);
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error("不是 gzip 格式（fpk 应为 tar.gz）");

  /* ---- 第 1 层：顶层结构 ---- */
  const top = tarEntries(zlib.gunzipSync(buf));
  const need = ["manifest", "app.tgz", "cmd", "config", "ICON.PNG", "ICON_256.PNG"];
  const missing = need.filter((n) => !top.names.has(n));
  if (missing.length) throw new Error("缺少顶层条目: " + missing.join(", "));
  const cmdScripts = [...top.names].filter((n) => n.startsWith("cmd/")).length;
  if (cmdScripts < 8) throw new Error(`cmd/ 下只有 ${cmdScripts} 个脚本，生命周期钩子不完整`);

  /* ---- 第 2 层：包内前端资源 ---- */
  const appTarBuf = top.files.get("app.tgz");
  if (!appTarBuf) throw new Error("app.tgz 未找到或无内容");
  const inner = tarEntries(zlib.gunzipSync(appTarBuf));
  const text = (p) => {
    const b = inner.files.get(p);
    if (!b) throw new Error(`包内缺少 ${p}`);
    return b.toString("utf8");
  };

  // 网关前缀的唯一事实来源是 app/ui/config，用它反查页面里的资源基准
  const uiCfg = JSON.parse(text("ui/config"));
  const entry = Object.values(uiCfg[".url"])[0];
  if (!entry || !entry.gatewayPrefix) throw new Error("app/ui/config 缺少 gatewayPrefix");
  const prefix = String(entry.gatewayPrefix).replace(/\/+$/, "");

  const indexHtml = text("server/public/index.html");
  if (!indexHtml.includes(`<base href="${prefix}/"`)) {
    throw new Error(
      `server/public/index.html 缺少 <base href="${prefix}/">：` +
        `网关入口是 ${entry.url}（无尾斜杠），没有 base 时浏览器会把 styles.css 解析成站点根，` +
        `样式/脚本/图标全部 404，设备上只剩裸 HTML。详见 public/index.html 里的注释。`,
    );
  }

  const apiJs = text("server/public/lib/api.js");
  if (!/^\(function \(\) \{/m.test(apiJs)) {
    throw new Error(
      "server/public/lib/api.js 不是 IIFE：顶层声明会与 app.js 的解构撞名，" +
        "浏览器在解析阶段就抛 SyntaxError，整个页面不会执行。",
    );
  }

  const css = text("server/public/styles.css");
  if (!/\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/.test(css)) {
    throw new Error(
      "server/public/styles.css 缺少 [hidden] { display: none !important; } 兜底：" +
        "任何带 display 的 id/类都会盖掉默认样式表的 [hidden]，可能铺出透明遮罩挡住全部点击。",
    );
  }

  // 包内 crypto.js 必须是「shared/vault-crypto.js + 内联 subtle-shim」的合成包，
  // 与现场重新合成一次逐字节比对 —— 改完 shared 忘了同步、或占位替换失效都会在这里被拦下。
  const expectCrypto = buildCryptoBundle(SHARED_DIR);
  const packedCrypto = inner.files.get("server/public/lib/crypto.js");
  if (!packedCrypto || !expectCrypto.equals(packedCrypto)) {
    throw new Error(
      "包内 server/public/lib/crypto.js 与 shared/ 重新合成的结果不一致，请重新构建",
    );
  }
  // 纯 JS 内核必须在包里，而且要**真的能跑**。
  // 只检查字符串存在是不够的：内核一旦因内联重名而互相覆盖，文件里照样有
  // "SubtleShim" 字样，但运行时会递归爆栈（曾真实发生，且只在浏览器里发作）。
  // 所以这里在剥离了 crypto.subtle 的沙箱里，用包内那一份文件真算一遍。
  const packedCryptoText = packedCrypto.toString("utf8");
  if (!packedCryptoText.includes("SubtleShim") || !packedCryptoText.includes("aesGcmDecrypt")) {
    throw new Error(
      "包内 crypto.js 缺少纯 JS 加密内核（subtle-shim）：" +
        "飞牛桌面用 HTTP 打开应用时 crypto.subtle 不存在，没有兜底会导致创建/解锁保险库直接报错。",
    );
  }
  try {
    const vm = require("node:vm");
    const sandbox = {
      TextEncoder,
      TextDecoder,
      btoa: (s) => Buffer.from(s, "binary").toString("base64"),
      atob: (s) => Buffer.from(s, "base64").toString("binary"),
      // 关键：刻意不给 crypto.subtle，复现装机环境
      crypto: {
        getRandomValues: (arr) => {
          for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
          return arr;
        },
      },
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
    new vm.Script(packedCryptoText + "\n;globalThis.VaultCrypto").runInContext(ctx);
    if (sandbox.VaultCrypto.usingFallback !== true) {
      throw new Error("包内 crypto.js 未能识别出无 crypto.subtle 的降级环境");
    }
    // 用 NIST 向量验一把，确认内核是真的算对了而不是"没报错"
    const shim = sandbox.SubtleShim;
    const t2 = Buffer.from(shim.aesGcmEncrypt(new Uint8Array(16), new Uint8Array(12), new Uint8Array(0), new Uint8Array(0)).tag).toString("hex");
    if (t2 !== "58e2fccefa7e3061367f1d57a4e7455a") {
      throw new Error("包内纯 JS AES-GCM 结果不符 NIST 向量：" + t2);
    }
    const pb = Buffer.from(shim.pbkdf2("SHA-256", Buffer.from("password"), Buffer.from("salt"), 1, 32)).toString("hex");
    if (pb !== "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b") {
      throw new Error("包内纯 JS PBKDF2 结果不符标准向量：" + pb);
    }
  } catch (e) {
    throw new Error("包内纯 JS 加密内核不可用：" + e.message);
  }

  return { entries: top.names.size, cmdScripts, inner: inner.names.size, prefix };
}

/* ───────────── 结果 ───────────── */

console.log("");
if (failed) {
  console.log(`════════ 构建前检查：${failed} 项未通过 ════════\n`);
  process.exit(1);
}
console.log(`════════ 就绪：${APPNAME} v${VERSION} ════════\n`);

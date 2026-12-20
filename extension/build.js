/**
 * 浏览器插件构建脚本：同一份源码产出 Chrome / Edge / Firefox 的可安装目录与分发 zip。
 *
 * 用法：
 *   node build.js                  # 构建全部目标（含 zip + 归档 releases/）
 *   node build.js chrome firefox   # 只构建指定目标
 *   node build.js --no-zip         # 只出目录，不打 zip
 *   node build.js --no-archive     # 出 zip 但不归档到 releases/
 *
 * 产物：
 *   dist/chrome/     Chrome（MV3 service worker）—— 解包目录形态，本地加载调试用
 *   dist/edge/       Edge（基于 Chromium，MV3 与 Chrome 同构 + Edge 商店差异字段）
 *   dist/firefox/    Firefox（MV3 background.scripts + gecko id）
 *   releases/kwinkvault-<target>-<version>_<YYYYMMDD>.zip   可直接上传商店的包
 *                                              （最终打包产物，唯一落点，只新增不覆盖）
 *
 * ⚠️ 最终打包产物唯一落点（铁律 0-E）：
 *    插件 zip 是「能直接发给用户 / 上传商店」的成品包 —— 必须落在 releases/，
 *    并进 Git 留档。dist/ 下只留解包目录形态（本地「加载已解压」调试用）。
 *    （旧版把 zip 同时留在 dist/ 与 releases/，形成双份真相源；且 dist/ 被
 *      .gitignore 的 *.zip 排除，只留在那儿等于从未留档。）
 *
 * 结构约定：
 *   src/manifest.base.json   公共字段
 *   src/manifest.<t>.json    目标差异字段（浅合并覆盖 base）
 *
 * zip 用 Node 内置 zlib 手工构造（crc32 + deflateRaw），不引入任何第三方依赖。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const ROOT = __dirname;
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");
const RELEASES = path.join(ROOT, "..", "releases");
const SHARED_DIR = path.join(ROOT, "..", "shared");
const SHARED_CRYPTO = path.join(SHARED_DIR, "vault-crypto.js");
// 复用与 fpk 构建同一份内联逻辑：产物是「vault-crypto.js + 内联 subtle-shim.js」合成包。
// 插件跑在任意页面上，宿主页可能是 HTTP —— 没有纯 JS 兜底，插件自身的加解密也会挂。
const { syncCryptoBundle } = require("../tools/lib/state-sync");

// 只做 Chromium 系（Chrome/Edge）+ Firefox。Safari 需 Xcode 转换，不在常规构建范围。
const TARGETS = ["chrome", "firefox", "edge"];

// 商店上传用 zip；本地「加载已解压」不需要
const ZIP_NAME = { chrome: "chrome", firefox: "firefox", edge: "edge" };

// 本次构建归档到 releases/ 的文件（打包结束后统一提示）
const archived = [];
// 本次真正新落盘的归档（复用既有包的不算，避免台账重复记录）
const newlyArchived = [];

const COPY_SRC = [
  ["background.js", "background.js"],
  ["content-script.js", "content-script.js"],
  ["lib/browser-api.js", "lib/browser-api.js"],
  ["lib/nas-client.js", "lib/nas-client.js"],
  ["lib/vault-store.js", "lib/vault-store.js"],
  ["lib/sync-engine.js", "lib/sync-engine.js"],
  ["lib/update-check.js", "lib/update-check.js"],
  ["popup/index.html", "popup/index.html"],
  ["popup/popup.js", "popup/popup.js"],
  ["popup/popup.css", "popup/popup.css"],
  ["options/index.html", "options/index.html"],
  ["options/options.js", "options/options.js"],
  ["options/options.css", "options/options.css"],
  ["update/index.html", "update/index.html"],
  ["update/update.js", "update/update.js"],
  ["update/update.css", "update/update.css"],
];

function copy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function build(target) {
  const outDir = path.join(DIST, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const base = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.base.json"), "utf8"));
  const overlayPath = path.join(SRC, `manifest.${target}.json`);
  const overlay = fs.existsSync(overlayPath) ? JSON.parse(fs.readFileSync(overlayPath, "utf8")) : {};
  const manifest = { ...base, ...overlay };

  for (const [src, dest] of COPY_SRC) copy(path.join(SRC, src), path.join(outDir, dest));
  syncCryptoBundle(SHARED_DIR, path.join(outDir, "lib", "crypto.js"));

  for (const icon of fs.readdirSync(path.join(ROOT, "icons"))) {
    copy(path.join(ROOT, "icons", icon), path.join(outDir, "icons", icon));
  }

  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`  ✅ dist/${target}/  (manifest_version=${manifest.manifest_version})`);
  return manifest;
}

/* ───────────── ZIP（Node 内置实现，替代 archiver/adm-zip） ───────────── */

/** 递归收集文件，路径统一成 POSIX 分隔符（zip 规范要求 /） */
function walkFiles(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walkFiles(full, base, out);
    else out.push({ rel: path.relative(base, full).split(path.sep).join("/"), full });
  }
  return out;
}

/** MS-DOS 时间格式（zip 用）：秒只有 2 秒精度 */
function dosStamp(d) {
  return {
    time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
    date: (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff,
  };
}

/**
 * 写一个标准 ZIP。文件条目平铺（不写目录条目），解压工具会自动建目录。
 * manifest.json 天然在根 —— 这是浏览器商店的硬要求。
 */
function writeZip(outFile, files) {
  const { time, date } = dosStamp(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.rel, "utf8");
    const data = fs.readFileSync(f.full);
    const crc = zlib.crc32(data) >>> 0;
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    // 已压缩格式（png）再 deflate 往往更大，那就原样存
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // 本地文件头签名
    lh.writeUInt16LE(20, 4); // 解压所需版本（2.0）
    lh.writeUInt16LE(0x0800, 6); // 文件名按 UTF-8 解释
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28); // extra 长度
    locals.push(lh, nameBuf, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); // 中央目录条目签名
    ch.writeUInt16LE(20, 4); // 生成端版本
    ch.writeUInt16LE(20, 6); // 解压所需版本
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); // extra
    ch.writeUInt16LE(0, 32); // comment
    ch.writeUInt16LE(0, 34); // 起始磁盘号
    ch.writeUInt16LE(0, 36); // 内部属性
    // 外部属性：高 16 位放 Unix 权限 0644。JS 的 << 是有符号 32 位运算，
    // 0o100644 << 16 会得到负数，必须 >>> 0 转回无符号再写。
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42); // 本地头偏移
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // 中央目录结束记录
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // 注释长度

  fs.writeFileSync(outFile, Buffer.concat([...locals, centralBuf, eocd]));
  return files.length;
}

/** 回读校验：确认 zip 能被重新解析，且 manifest.json 在根 */
function verifyZip(file) {
  const buf = fs.readFileSync(file);
  const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdPos < 0) throw new Error("找不到中央目录结束记录，zip 结构损坏");
  const total = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  const names = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`第 ${i + 1} 个中央目录条目签名异常`);
    const nameLen = buf.readUInt16LE(p + 28);
    names.push(buf.toString("utf8", p + 46, p + 46 + nameLen));
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  if (!names.includes("manifest.json")) throw new Error("manifest.json 不在 zip 根目录（商店会拒收）");
  if (!names.includes("background.js")) throw new Error("缺少 background.js");
  return names;
}

/**
 * 载荷内容哈希：只覆盖 zip 里真正会随代码变化的内容（文件相对路径 + 文件字节），
 * 不含 zip 头里的时间戳。同一份源码构建两次，载荷哈希相同；改一行代码，哈希必变。
 * 用途：同一天重复构建时判重，避免 releases/ 里堆出内容相同的 _1 / _2 重复包。
 */
function payloadHash(dir) {
  const h = crypto.createHash("sha256");
  for (const f of walkFiles(dir).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    h.update(f.rel);
    h.update("\0");
    h.update(fs.readFileSync(f.full));
    h.update("\0");
  }
  return h.digest("hex");
}

// 注：原先的 archiveToReleases() 已删除 —— 它是「先在 dist/ 产 zip、再复制到
// releases/」的旧模型，会在两处留下同名包（双份真相源），且 dist/ 被
// .gitignore 的 *.zip 排除，导致 dist/ 那份从未进 Git。
// 现在 pack() 直接把 zip 产到 releases/，并在同目录做载荷哈希判重。

/** 读取 zip 条目并按同一口径算载荷哈希（需解压出字节） */
function zipPayloadHash(zipFile) {
  const buf = fs.readFileSync(zipFile);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < total; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? raw : zlib.inflateRawSync(raw);
    entries.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const h = crypto.createHash("sha256");
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    h.update(e.name);
    h.update("\0");
    h.update(e.data);
    h.update("\0");
  }
  return h.digest("hex");
}

function pack(target, manifest, archive) {
  const outDir = path.join(DIST, target);
  const base = `kwinkvault-${ZIP_NAME[target]}`;

  // 落点纪律（铁律 0-E）：最终包只产在 releases/，dist/ 只留解包目录形态。
  // zip 根必须是内容本身，不能多包一层目录名，否则商店直接拒收。
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  fs.mkdirSync(RELEASES, { recursive: true });

  // 先看今天是否已有「载荷内容完全一致」的归档 —— 有就复用，不重复产包。
  // 载荷哈希只覆盖 zip 内真实内容（不含时间戳），同一份源码构建两次哈希相同。
  const hash = payloadHash(outDir);
  const prefix = `${base}-${manifest.version}_${date}`;
  const existing = fs.readdirSync(RELEASES).filter((f) => f.startsWith(prefix) && f.endsWith(".zip"));
  for (const f of existing) {
    const p = path.join(RELEASES, f);
    if (zipPayloadHash(p) === hash) {
      console.log(`  📦 ${f}  （内容与既有归档一致，复用，不重复产包）`);
      if (archive) {
        archived.push(p);
        console.log(`  📚 已归档到 ${path.relative(path.join(ROOT, ".."), p)}`);
      }
      cleanupDistZips();
      return p;
    }
  }

  let outFile = path.join(RELEASES, `${prefix}.zip`);
  let n = 1;
  while (fs.existsSync(outFile)) {
    outFile = path.join(RELEASES, `${prefix}_${n++}.zip`);
  }

  const files = walkFiles(outDir);
  writeZip(outFile, files);
  const names = verifyZip(outFile); // 回读校验，坏包不出门
  const kb = (fs.statSync(outFile).size / 1024).toFixed(1);
  console.log(`  📦 ${path.basename(outFile)}  ${names.length} 个文件 / ${kb} KB`);

  cleanupDistZips();

  if (archive) {
    archived.push(outFile);
    newlyArchived.push(outFile);
    console.log(`  📚 已归档到 ${path.relative(path.join(ROOT, ".."), outFile)}`);
  }
  return outFile;
}

/**
 * 清理 dist/ 下的历史 zip —— 最终包只准落 releases/（铁律 0-E）。
 * dist/ 只保留解包目录形态（本地「加载已解压」调试用）。
 */
function cleanupDistZips() {
  if (!fs.existsSync(DIST)) return;
  for (const f of fs.readdirSync(DIST)) {
    if (f.toLowerCase().endsWith(".zip")) {
      fs.rmSync(path.join(DIST, f), { force: true });
      console.log(`  🧹 已清理 dist/ 下的最终包（已归档到 releases/）: ${f}`);
    }
  }
}

/**
 * 追加构建台账：把本次归档的插件 zip 记进 releases/build-log.json。
 * 与 fpk 记录同处一个数组，用 kind 区分（fpk 记录没有 kind 字段，靠 fpk 字段识别）。
 */
function appendBuildLog(archivedFiles, version) {
  const logPath = path.join(RELEASES, "build-log.json");
  let list = [];
  if (fs.existsSync(logPath)) {
    try {
      list = JSON.parse(fs.readFileSync(logPath, "utf8"));
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }
  }
  let commit = null;
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: path.join(ROOT, ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    commit = null;
  }
  list.push({
    ts: new Date().toISOString(),
    kind: "extension",
    appname: "kwinkvault",
    version,
    platform: "browser",
    zips: archivedFiles.map((p) => path.basename(p)),
    commit,
    note: "extension build",
  });
  fs.writeFileSync(logPath, JSON.stringify(list, null, 2) + "\n", "utf8");
  return logPath;
}

function main() {
  const argv = process.argv.slice(2);
  const noZip = argv.includes("--no-zip");
  const noArchive = argv.includes("--no-archive");
  const want = argv.filter((a) => TARGETS.includes(a));
  const unknown = argv.filter((a) => !a.startsWith("--") && !TARGETS.includes(a));
  if (unknown.length) {
    console.log(`⚠️  忽略未知目标：${unknown.join(", ")}（支持：${TARGETS.join(" / ")}）`);
  }
  const targets = want.length ? want : TARGETS;

  console.log("🔧 构建浏览器插件…\n");
  const packed = [];
  const versions = new Set();
  for (const t of targets) {
    const manifest = build(t);
    versions.add(manifest.version);
    if (!noZip) packed.push(pack(t, manifest, !noArchive));
  }

  // 只有真正新归档出包时才写台账：复用既有包（幂等命中）不重复记一条
  if (newlyArchived.length) {
    const v = [...versions].join(",");
    appendBuildLog(newlyArchived, v);
    console.log(`\n📋 已写入 ${path.relative(path.join(ROOT, ".."), path.join(RELEASES, "build-log.json"))}`);
  }

  console.log(`\n完成。解包目录在 ${path.relative(process.cwd(), DIST)}/，最终分发包在 releases/（须提交 Git 留档）`);
  console.log("\n本地加载（开发调试）：");
  console.log("  Chrome : chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → dist/chrome");
  console.log("  Edge   : edge://extensions  → 开发人员模式 → 加载解压缩的扩展   → dist/edge");
  console.log("  Firefox: about:debugging#/runtime/this-firefox → 临时载入附加组件 → dist/firefox/manifest.json");
  if (packed.length) {
    console.log("\n商店上传（用 zip）：");
    console.log("  Chrome Web Store : https://chrome.google.com/webstore/devconsole");
    console.log("  Edge Add-ons     : https://partner.microsoft.com/dashboard/microsoftedge");
    console.log("  Firefox AMO      : https://addons.mozilla.org/developers/");
    console.log("\n版本化归档（已在 releases/，须提交 Git 留档）：");
    for (const p of archived) console.log(`  ${path.basename(p)}`);
  }
}

main();

/**
 * 插件发布包完整性校验（独立于 build.js 的构建期回读）。
 * 用法：node tools/verify-extension-zip.mjs [distDir]
 *
 * 校验项：
 *   1. releases/ 下三个目标当天的 zip 存在、可解压、manifest.json 在根目录
 *   2. manifest.json 版本一致，且与 extension/src/manifest.base.json 的 version 相同
 *   3. 关键文件存在：background.js / popup/popup.js / popup/popup.css / lib/nas-client.js 等
 *   4. zip 内 popup.js / background.js / popup.css 含本版本新功能标记（extras / 模板 / 分类 / 布局修复）
 *   5. zip 内文件清单与 extension/dist/<target>/ 目录内容一致（同名同尺寸）
 *
 * ⚠️ 落点纪律（铁律 0-E）：插件 zip 是最终打包产物，唯一落点是 releases/；
 *    extension/dist/ 下只留解包目录形态。这里从 releases/ 读 zip 校验。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.resolve(ROOT, process.argv[2] || "extension/dist");
const RELEASES = path.resolve(ROOT, "releases");
const BASE = path.join(ROOT, "extension/src/manifest.base.json");
const TARGETS = ["chrome", "edge", "firefox"];

let failed = 0;
const ok = (m) => console.log("  ✅ " + m);
const bad = (m) => { failed++; console.log("  ❌ " + m); };

/* ── 最小 ZIP 读取器：解析 EOCD + 中央目录，取出条目名与原始大小 ── */
function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65535; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("找不到 EOCD，zip 结构损坏");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("中央目录签名不匹配");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    // 本地头里重新读数据起点（local 头可能带 extra 字段）
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + csize);
    const data = method === 0 ? raw : zlib.inflateRawSync(raw);
    out.push({ name, size: usize, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function walk(dir, base = "") {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(abs, rel));
    else out.push(rel);
  }
  return out;
}

const baseVersion = JSON.parse(fs.readFileSync(BASE, "utf8")).version;
console.log(`源 manifest.base.json 版本：${baseVersion}\n`);

const REQUIRED = [
  "manifest.json", "background.js", "content-script.js",
  "lib/crypto.js", "lib/nas-client.js", "lib/sync-engine.js", "lib/vault-store.js",
  "lib/update-check.js",
  "popup/index.html", "popup/popup.js", "popup/popup.css",
  "options/index.html", "options/options.js", "options/options.css",
  "update/index.html", "update/update.js", "update/update.css",
];

for (const t of TARGETS) {
  console.log(`== ${t} ==`);
  // 最终包在 releases/ 下（当日归档优先；同版本的历史归档也接受）
  const archPrefix = `kwinkvault-${t}-${baseVersion}_`;
  const archAll = fs.existsSync(RELEASES)
    ? fs.readdirSync(RELEASES).filter((f) => f.startsWith(archPrefix) && f.endsWith(".zip")).sort()
    : [];
  if (!archAll.length) {
    bad(`releases/ 下缺少 kwinkvault-${t}-${baseVersion}_<日期>.zip 归档`);
    console.log();
    continue;
  }
  // 取最新的一个作为主校验对象；其余归档在下面逐个做载荷比对
  const zipPath = path.join(RELEASES, archAll[archAll.length - 1]);
  const extraArch = archAll.slice(0, -1);

  let entries;
  try {
    entries = readZipEntries(fs.readFileSync(zipPath));
  } catch (e) {
    bad(`zip 解析失败：${e.message}`);
    console.log();
    continue;
  }
  ok(`zip 可解析，${entries.length} 个条目`);

  const names = entries.map((e) => e.name);
  if (names.includes("manifest.json")) ok("manifest.json 位于根目录");
  else bad("manifest.json 不在根目录（商店会拒收）");

  const missing = REQUIRED.filter((r) => !names.includes(r));
  if (missing.length) bad(`缺少关键文件：${missing.join(", ")}`);
  else ok(`关键文件齐全（${REQUIRED.length} 项）`);

  const manifest = JSON.parse(entries.find((e) => e.name === "manifest.json").data.toString("utf8"));
  if (manifest.version === baseVersion) ok(`manifest 版本为 ${manifest.version}`);
  else bad(`manifest 版本为 ${manifest.version}，期望 ${baseVersion}`);

  const read = (n) => (entries.find((e) => e.name === n)?.data || Buffer.alloc(0)).toString("utf8");
  const popupJs = read("popup/popup.js");
  const bgJs = read("background.js");
  const popupCss = read("popup/popup.css");
  const nasClient = read("lib/nas-client.js");
  const browserApi = read("lib/browser-api.js");
  const optionsHtml = read("options/index.html");
  const updateCheckJs = read("lib/update-check.js");
  const updateHtml = read("update/index.html");
  const updateJs = read("update/update.js");

  const checks = [
    ["popup.js 含模板套用入口", /e-apply-tpl/.test(popupJs)],
    ["popup.js 含分类选择", /e-category/.test(popupJs)],
    ["popup.js 含 extras 读取", /extras/.test(popupJs)],
    ["background.js 含 extras 同步", /extras/.test(bgJs)],
    ["nas-client.js 含 extras 接口", /extras/.test(nasClient)],
    ["popup.css 含输入框宽度修复", /input:not\(\[type\]\)/.test(popupCss)],
    ["popup.css 标签为块级", /label\s*\{\s*display:\s*block/.test(popupCss)],
    ["popup.js 含新建模板入口", /e-new-tpl/.test(popupJs)],
    ["popup.js 含新建分类入口", /e-new-cat/.test(popupJs)],
    ["popup.js 含模板字段合并函数", /applyTemplateToCustom/.test(popupJs)],
    ["background.js 含接管浏览器密码管理器", /takeoverPasswordManager/.test(bgJs)],
    ["browser-api.js 含 privacy API 抹平", /passwordSavingEnabled/.test(browserApi)],
    ["options 页含接管开关", /p-takeover/.test(optionsHtml)],
    ["manifest 含 privacy 权限", Array.isArray(manifest.permissions) && manifest.permissions.includes("privacy")],
    // 1.3.8：扩展图标右键「检查更新」
    ["background.js 含检查更新菜单项", /kwinkvault-update-check/.test(bgJs)],
    ["background.js 注册了菜单点击处理", /onClicked\.addListener/.test(bgJs)],
    ["update-check.js 含版本比较", /compareVersion/.test(updateCheckJs)],
    ["update-check.js 走 Gitee 发行版接口", /releases\/latest/.test(updateCheckJs)],
    ["update 结果页含三态结构", /id="state"/.test(updateHtml) && /id="open"/.test(updateHtml) && /id="copy"/.test(updateHtml)],
    ["update 页含复制地址与降级文案", /复制地址/.test(updateJs) && /暂时无法检查更新/.test(updateJs)],
    ["manifest 含 contextMenus 权限", Array.isArray(manifest.permissions) && manifest.permissions.includes("contextMenus")],
  ];
  for (const [name, pass] of checks) {
    if (pass) ok(name);
    else bad(name);
  }

  // 与 dist 目录内容比对（同名同尺寸）
  const dirPath = path.join(DIST, t);
  if (!fs.existsSync(dirPath)) {
    bad(`缺少目录 ${path.relative(ROOT, dirPath)}`);
  } else {
    const disk = walk(dirPath);
    const diskSet = new Set(disk);
    const zipSet = new Set(names);
    const onlyZip = names.filter((n) => !diskSet.has(n));
    const onlyDisk = disk.filter((n) => !zipSet.has(n));
    if (!onlyZip.length && !onlyDisk.length) ok(`与 dist/${t}/ 目录内容一致（${disk.length} 个文件）`);
    else bad(`与 dist/${t}/ 不一致：仅 zip 有 [${onlyZip.join(", ")}]，仅目录有 [${onlyDisk.join(", ")}]`);

    let sizeMismatch = [];
    for (const e of entries) {
      const abs = path.join(dirPath, e.name);
      if (fs.existsSync(abs) && fs.statSync(abs).size !== e.size) sizeMismatch.push(e.name);
    }
    if (sizeMismatch.length) bad(`以下文件尺寸不一致：${sizeMismatch.join(", ")}`);
    else ok("同名文件尺寸全部一致");
  }

  // 归档包（releases/）：载荷内容必须与 dist 目录一致
  // 注意：zip 内嵌构建时间戳，字节级 md5 每次构建都不同，只有载荷内容可比。
  const archFiles = [path.basename(zipPath), ...extraArch.map((f) => f)];
  {
    ok(`releases/ 归档 ${archFiles.length} 个：${archFiles.join(", ")}`);
    for (const af of archFiles) {
      let aEntries;
      try {
        aEntries = readZipEntries(fs.readFileSync(path.join(RELEASES, af)));
      } catch (e) {
        bad(`归档 ${af} 解析失败：${e.message}`);
        continue;
      }
      const aMap = new Map(aEntries.map((e) => [e.name, e.data]));
      const dMap = new Map();
      for (const rel of walk(path.join(DIST, t))) {
        dMap.set(rel, fs.readFileSync(path.join(DIST, t, rel)));
      }
      const diffs = [];
      for (const [name, data] of dMap) {
        if (!aMap.has(name)) { diffs.push(`缺 ${name}`); continue; }
        if (!aMap.get(name).equals(data)) diffs.push(`内容不同 ${name}`);
      }
      for (const name of aMap.keys()) if (!dMap.has(name)) diffs.push(`多 ${name}`);
      if (diffs.length) bad(`归档 ${af} 载荷与 dist/${t}/ 不一致：${diffs.slice(0, 5).join("; ")}`);
      else ok(`归档 ${af} 载荷与 dist/${t}/ 完全一致（${dMap.size} 个文件逐字节比对）`);
    }
  }
  console.log();
}

console.log(failed ? `❌ 校验未通过：${failed} 项失败` : "✅ 全部校验通过");
process.exit(failed ? 1 : 0);

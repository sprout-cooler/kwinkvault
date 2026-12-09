#!/usr/bin/env node
/**
 * prune-releases.mjs —— releases/ 历史打包产物清理（铁律 0-I）
 *
 * 规则：releases/ 下每个「应用」的 fpk、每个「插件 + 目标浏览器」的 zip，
 * 只保留版本号最高的那一个；同版本多份（旧命名 vs 带日期戳）时保留带日期戳的那份。
 * 旧品牌名归一到现品牌（kwinkmater→kwinkstock、fnosvault→kwinkvault），
 * 避免同一应用留下两条产品线的最新包。
 *
 * 用法：
 *   node scripts/prune-releases.mjs                 # dry-run，只打印清单
 *   node scripts/prune-releases.mjs --json          # dry-run，输出 JSON 清单
 *   node scripts/prune-releases.mjs --apply         # 执行删除（磁盘 + git rm --cached）
 *   node scripts/prune-releases.mjs --apply --backup <dir>   # 删除前先复制到备份目录
 *
 * 安全护栏：
 *   - 只读 releases/ 下的 *.fpk / *.zip，绝不碰 build-log.json / CHECKSUMS.txt 等元数据
 *   - 每个分组至少保留 1 个文件；分组解析失败的文件一律保留（不删不认识的）
 *   - --apply 下才删除；默认 dry-run 零改动
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const asJson = argv.includes("--json");
const backupIdx = argv.indexOf("--backup");
const backupDir = backupIdx >= 0 ? argv[backupIdx + 1] : null;

const repoRoot = process.cwd();
const relDir = path.join(repoRoot, "releases");

/** 旧品牌 → 现品牌 */
const BRAND_ALIAS = {
  kwinkmater: "kwinkstock",
  fnosvault: "kwinkvault",
};

/** 语义版本号比较：1.0.9 < 1.0.10 */
function cmpVer(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * 解析打包文件名 → { family, version, target, dated, date }
 * 解析不了返回 null（调用方保留该文件）。
 */
function parseAsset(name) {
  const datedM = name.match(/_(\d{8})(?=\.)/) || name.match(/_(\d{8})(?=\.|$)/);
  const dated = !!name.match(/_\d{8}(?=\.|$)/);
  const date = (name.match(/_(\d{8})(?=\.|$)/) || [])[1] || "";

  let m;
  // fpk: <app>_<ver>_<platform>_<date>.fpk
  m = name.match(/^(.+?)_(\d+\.\d+\.\d+)_(all|x86|arm|arm64)_(\d{8})(?:_\d+)?\.fpk$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "fpk", family, version: m[2], target: "*", dated, date };
  }
  // fpk 旧格式：fnosvault-1.1.2.fpk
  m = name.match(/^(.+?)[-_](\d+\.\d+\.\d+)\.fpk$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "fpk", family, version: m[2], target: "*", dated, date };
  }
  // zip: <plugin>-<ver>-<target>[_date].zip   例 kwinkvault-chrome-1.3.5_20261209.zip（target 在前）
  m = name.match(/^(.+?)[-_](chrome|edge|firefox|safari)[-_](\d+\.\d+\.\d+)(?:_(\d{8}))?\.zip$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "zip", family, version: m[3], target: m[2].toLowerCase(), dated, date: m[4] || date };
  }
  // zip: <plugin>-<ver>-<target>[_date].zip   例 kwinkguide-ext-0.4.40-chrome_20261209.zip
  m = name.match(/^(.+?)-(\d+\.\d+\.\d+)-(chrome|edge|firefox|safari)(?:_(\d{8}))?\.zip$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "zip", family, version: m[2], target: m[3].toLowerCase(), dated, date: m[4] || date };
  }
  // zip: <plugin>_<ver>_<target>_<date>.zip   例 kwinkstock-collector_1.0.0_chrome_20261209.zip
  m = name.match(/^(.+?)_(\d+\.\d+\.\d+)_(chrome|edge|firefox|safari)_(\d{8})\.zip$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "zip", family, version: m[2], target: m[3].toLowerCase(), dated: true, date: m[4] };
  }
  // zip: <plugin>-<ver>[_date].zip（无目标）
  m = name.match(/^(.+?)-(\d+\.\d+\.\d+)(?:_(\d{8}))?\.zip$/i);
  if (m) {
    const family = BRAND_ALIAS[m[1].toLowerCase()] || m[1].toLowerCase();
    return { kind: "zip", family, version: m[2], target: "*", dated, date: m[3] || date };
  }
  return null;
}

/** 版本更高者胜；同版本带日期戳者胜；再同则日期大者胜；最后按文件名兜底 */
function better(a, b) {
  const vc = cmpVer(a.info.version, b.info.version);
  if (vc !== 0) return vc > 0;
  if (a.info.dated !== b.info.dated) return a.info.dated;
  const dc = String(a.info.date).localeCompare(String(b.info.date));
  if (dc !== 0) return dc > 0;
  return a.name.localeCompare(b.name) > 0;
}

if (!fs.existsSync(relDir)) {
  console.error(`找不到 releases/ 目录：${relDir}`);
  process.exit(1);
}

const files = fs.readdirSync(relDir).filter((f) => /\.(fpk|zip)$/i.test(f));
const groups = new Map(); // key -> [{name, info}]
const unknown = [];

for (const name of files) {
  const info = parseAsset(name);
  if (!info) {
    unknown.push(name);
    continue;
  }
  const key = `${info.kind}|${info.family}|${info.target}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push({ name, info });
}

const keep = [];
const remove = [];
for (const [, list] of groups) {
  let best = list[0];
  for (const item of list) if (better(item, best)) best = item;
  keep.push(best.name);
  for (const item of list) if (item !== best) remove.push(item.name);
}
keep.sort();
remove.sort();
unknown.sort();

const result = {
  repo: path.basename(repoRoot),
  total: files.length,
  keepCount: keep.length + unknown.length,
  removeCount: remove.length,
  keep: [...keep, ...unknown].sort(),
  remove,
  groups: [...groups.entries()].map(([k, v]) => ({
    group: k,
    keep: v.find((x) => keep.includes(x.name))?.name,
    all: v.map((x) => x.name).sort(),
  })),
};

if (asJson) {
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} else {
  console.log(`📦 仓库：${result.repo}`);
  console.log(`📊 打包文件 ${result.total} 个 → 保留 ${result.keepCount} / 清理 ${result.removeCount}`);
  if (unknown.length) console.log(`⚠️  无法解析（一律保留）：${unknown.join(", ")}`);
  console.log("\n━━ 各分组保留决定 ━━");
  for (const g of result.groups) {
    console.log(`  ${g.group} → 保留 ${g.keep}`);
  }
  console.log("\n━━ 待清理（旧版本）━━");
  for (const n of remove) console.log(`  - ${n}`);
  console.log(apply ? "\n（--apply 已指定，见下方执行输出）" : "\n━━ dry-run 结束，未删除任何文件 ━━");
}

if (apply) {
  if (!remove.length) {
    console.log("没有需要清理的文件。");
    process.exit(0);
  }
  if (backupDir) {
    fs.mkdirSync(backupDir, { recursive: true });
    for (const n of remove) fs.copyFileSync(path.join(relDir, n), path.join(backupDir, n));
    console.log(`📦 已备份 ${remove.length} 个文件到 ${backupDir}`);
  }
  let removed = 0;
  for (const n of remove) {
    const rel = path.posix.join("releases", n);
    // 先解除 Git 追踪（若在库中），再删磁盘文件
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["-C", repoRoot, "rm", "--quiet", "--ignore-unmatch", "--", rel], { stdio: "pipe" });
    } catch {
      // git rm 失败不阻断磁盘删除
    }
    fs.rmSync(path.join(relDir, n), { force: true });
    removed++;
  }
  console.log(`✅ 已清理 ${removed} 个旧版本打包文件`);
}

#!/usr/bin/env node
/**
 * publish-release.mjs —— 发行版（Release）自动发布
 *
 * 用途：把仓库 releases/ 下的最终打包产物（fpk 应用安装包 + 浏览器插件分发 zip）
 *       发布到 GitHub / Gitee / GitCode 三个平台的「发行版」页面，并挂上附件。
 *
 * 平台无关：owner/repo 从 git remote URL 自动解析，平台差异封装在各自适配器里。
 *
 * 用法：
 *   node scripts/publish-release.mjs                       # 用 manifest 版本推算 tag，三平台全发
 *   node scripts/publish-release.mjs --tag v1.2.8           # 指定 tag
 *   node scripts/publish-release.mjs --dry-run              # 只打印计划，不调 API
 *   node scripts/publish-release.mjs --platform gitee       # 只发一个平台
 *   node scripts/publish-release.mjs --assets a.fpk,b.zip   # 手动指定附件，跳过自动推断
 *
 * 令牌（只从环境变量读，绝不写进仓库）：
 *   GITHUB_TOKEN / GH_TOKEN   GitHub 令牌（个人访问令牌，repo + workflow 权限）
 *   GITEE_TOKEN               Gitee 私人令牌（需 projects 权限）
 *   GITCODE_TOKEN             GitCode / AtomGit 用户访问令牌
 *
 * 可选覆盖（一般不需要，remote URL 已能解析出来）：
 *   GITHUB_OWNER / GITHUB_REPO / GITEE_OWNER / GITEE_REPO / GITCODE_OWNER / GITCODE_REPO
 *
 * 退出码：0 全部成功（或按 --strict 判定）；1 有平台失败；2 参数/环境问题
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getToken } from "./release-tokens.mjs";

// ──────────────────────────────────────────────────────────────
// 参数解析
// ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    tag: null,
    platform: "all",
    dryRun: false,
    strict: false,
    assets: null,
    name: null,
    body: null,
    repoRoot: null,
    skipTagPush: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${a} 缺少取值`);
      return v;
    };
    switch (a) {
      case "--tag": args.tag = next(); break;
      case "--platform": args.platform = next(); break;
      case "--assets": args.assets = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--name": args.name = next(); break;
      case "--body": args.body = next(); break;
      case "--repo-root": args.repoRoot = next(); break;
      case "--dry-run": args.dryRun = true; break;
      case "--strict": args.strict = true; break;
      case "--skip-tag-push": args.skipTagPush = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

const HELP = `
publish-release.mjs —— 发行版自动发布

  --tag <tag>       发行版 tag（默认由 manifest version 推算为 v<version>）
  --platform <p>    all | github | gitee | gitcode（默认 all）
  --assets <a,b>    手动指定附件（相对仓库根），跳过自动推断
  --name <text>     发行版标题（默认「<显示名> v<应用版本>」；插件单发时用它写插件版本）
  --body <text>     发行版说明（默认取 manifest changelog 当前应用版本段）
  --repo-root <p>   仓库根（默认由脚本所在位置推算）
  --dry-run         只打印计划，不调用任何 API
  --strict          任一平台缺令牌即失败（默认缺令牌只跳过该平台）
  --skip-tag-push  不尝试补推缺失的 tag（只在确认远端已有 tag 时用）

令牌来自环境变量：GITHUB_TOKEN / GITEE_TOKEN / GITCODE_TOKEN
`;

// ──────────────────────────────────────────────────────────────
// 通用工具
// ──────────────────────────────────────────────────────────────

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * 推导仓库根：从脚本所在目录向上找第一个含 .git 的目录。
 * 脚本正常放在 <repo>/scripts/publish-release.mjs，但为便于集中调试，
 * 也允许它放在仓库外的共享目录 —— 这时靠 --repo-root 或向上查找 .git 定位。
 */
function findRepoRoot(startDir) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.join(startDir, ".."));
}

function log(...a) { console.log(...a); }
function warn(...a) { console.warn("⚠️ ", ...a); }
function err(...a) { console.error("❌ ", ...a); }

function readText(p) {
  return fs.readFileSync(p, "utf8");
}

/** 解析 manifest（key=value 文本格式），返回字段字典 */
function parseManifest(file) {
  const out = {};
  for (const raw of readText(file).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx < 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

/** 找应用 manifest：优先仓库根，其次一级子目录（排除扩展/插件目录） */
function findAppManifest(repoRoot) {
  const rootManifest = path.join(repoRoot, "manifest");
  if (fs.existsSync(rootManifest)) return rootManifest;

  const EXCLUDE = new Set([
    "releases", "extension", "plugins", "node_modules", "tools", "scripts",
    "docs", "dist", "build", ".git", ".github", ".tools", "shared",
  ]);
  let found = null;
  for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || EXCLUDE.has(entry.name)) continue;
    const cand = path.join(repoRoot, entry.name, "manifest");
    if (fs.existsSync(cand)) {
      if (found) throw new Error(`发现多个候选 manifest，无法确定用哪个：${found} / ${cand}`);
      found = cand;
    }
  }
  if (!found) throw new Error(`在 ${repoRoot} 下找不到 manifest 文件`);
  return found;
}

/**
 * 收集插件版本号。
 * 插件版本与应用版本不同步（如 kwinkvault 应用 1.2.8 / 插件 1.3.5），
 * 所以按 extension/ 与 plugins/ 目录下的 manifest*.json 单独取版本。
 */
function findPluginVersions(repoRoot) {
  const roots = [];
  for (const name of ["extension", "plugins"]) {
    const dir = path.join(repoRoot, name);
    if (fs.existsSync(dir)) roots.push(dir);
  }
  const versions = new Set();
  for (const base of roots) {
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (["node_modules", "dist", "dist-chrome", "dist-firefox", "dist-edge", ".git"].includes(e.name)) continue;
        walk(path.join(dir, e.name), depth + 1);
      }
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!/^manifest.*\.json$/i.test(e.name)) continue;
        try {
          const j = JSON.parse(readText(path.join(dir, e.name)));
          if (j && typeof j.version === "string" && j.version.trim()) {
            versions.add(j.version.trim());
          }
        } catch { /* 解析失败就跳过 */ }
      }
    };
    walk(base, 0);
  }
  return [...versions];
}

/**
 * 从 changelog 里切出属于本版本的那一段。
 * manifest 的 changelog 是累积的，形如「1.2.8 xxx。1.2.7 yyy。」，
 * 发行版说明只取当前版本那一段；没有版本前缀时（如「首个版本：…」）退回全文。
 */
function extractChangelogForVersion(changelog, version) {
  if (!changelog) return "";
  const trimmed = changelog.trim();
  const marker = `${version} `;
  if (!trimmed.startsWith(marker)) return trimmed;

  // 找下一个版本段落的起点。版本号后面可能跟空格、英文冒号、中文冒号、
  // 顿号或点号 —— 只认空白会把「0.2.0：新增自动定时备份」这类旧版本
  // 的内容错误地算进当前版本的发行版说明里。
  const re = /\d+\.\d+(?:\.\d+)?[\s:：、.．]/g;
  re.lastIndex = marker.length;
  const m = re.exec(trimmed);
  // 「首个版本：…」这种无版本号的段落标记同样要切开
  if (!m) {
    const alt = /首个版本[\s:：]/g;
    alt.lastIndex = marker.length;
    const m2 = alt.exec(trimmed);
    const seg = m2 ? trimmed.slice(0, m2.index) : trimmed;
    return seg.trim().replace(/[；;，,、\s]+$/, "");
  }
  const seg = trimmed.slice(0, m.index);
  return seg.trim().replace(/[；;，,、\s]+$/, "");
}

/**
 * 附件推断：
 *   fpk  → 文件名含应用版本
 *   zip  → 文件名含任一插件版本
 * 版本号匹配要求边界（前后是分隔符或行尾），避免 1.3 误配 1.3.5。
 * 同目标多份（如旧命名 kwinkguide-ext-0.4.40-chrome.zip 与新命名 …_20261209.zip）
 * 优先取带日期戳的那个 —— 新命名是现行规范（铁律 0-E）。
 */
function inferAssets(repoRoot, appVersion, pluginVersions) {
  const relDir = path.join(repoRoot, "releases");
  if (!fs.existsSync(relDir)) throw new Error(`找不到 releases 目录：${relDir}`);

  const files = fs.readdirSync(relDir).filter((f) => /\.(fpk|zip)$/i.test(f));

  /** 版本号出现在文件名里，且前后是分隔符或行尾 */
  const hasVersion = (f, v) => {
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\d.])${esc}(?![\\d.])`).test(f);
  };

  const pick = (predicate) => {
    const cands = files.filter(predicate);
    if (!cands.length) return [];

    // 按目标键（chrome/edge/firefox/safari）分组，每组优先带日期戳的那份
    // 目标名后面可跟 - _ . 或行尾：kwinkvault-chrome-1.3.5_x.zip 用横线，
    // kwinkstock-collector_1.0.0_chrome_x.zip 用下划线 —— 两种都要认。
    const targetOf = (f) => {
      const m = f.match(/[-_](chrome|edge|firefox|safari)(?=[-_.]|$)/i);
      return m ? m[1].toLowerCase() : "default";
    };
    const dated = (f) => /_\d{8}(\.|$)/.test(f);

    const groups = new Map();
    for (const f of cands) {
      const k = targetOf(f);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    const out = [];
    for (const [, list] of groups) {
      const withDate = list.filter(dated);
      const chosen = (withDate.length ? withDate : list).sort();
      out.push(chosen[chosen.length - 1]);
    }
    return out.sort();
  };

  const fpks = pick((f) => /\.fpk$/i.test(f) && appVersion && hasVersion(f, appVersion));
  const zips = pick(
    (f) =>
      /\.zip$/i.test(f) &&
      pluginVersions.length > 0 &&
      pluginVersions.some((v) => hasVersion(f, v))
  );
  return { fpks, zips };
}

/** 解析 git remote URL → {host, owner, repo} */
function parseRemoteUrl(url) {
  const m = url.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  if (!m) return null;
  let host = "";
  const hm = url.match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([^/:]+)/);
  if (hm) host = hm[1].toLowerCase();
  return { host, owner: m[1], repo: m[2] };
}

/**
 * 解析各平台 owner/repo。
 *
 * 优先级：环境变量 > release.config.json > git remote URL。
 * 本地跑时 git remote 能解析三平台，但为了让归属关系显式可控，
 * 也支持配置文件与环境变量两种注入方式（配置文件优先）。
 */
function resolveRepos(repoRoot) {
  const repos = { github: null, gitee: null, gitcode: null };

  // 1) 配置文件
  const cfgPath = path.join(repoRoot, "release.config.json");
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readText(cfgPath));
      for (const plat of ["github", "gitee", "gitcode"]) {
        const c = cfg[plat] || cfg[plat === "gitcode" ? "gitcode" : plat];
        if (c && c.owner && c.repo) {
          repos[plat] = { owner: c.owner, repo: c.repo, host: c.host };
        }
      }
    } catch (e) {
      warn(`release.config.json 解析失败，将回退到 git remote 推断：${e.message}`);
    }
  }

  // 2) git remote URL（补齐配置里没写的）
  let rv = "";
  try {
    rv = execFileSync("git", ["-C", repoRoot, "remote", "-v"], { encoding: "utf8" });
  } catch { /* 不是 git 仓库也没关系 */ }
  const seen = new Set();
  for (const line of rv.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const url = parts[1];
    if (seen.has(url)) continue;
    seen.add(url);
    const p = parseRemoteUrl(url);
    if (!p) continue;
    if (p.host === "github.com" && !repos.github) repos.github = p;
    else if (p.host === "gitee.com" && !repos.gitee) repos.gitee = p;
    else if ((p.host === "gitcode.com" || p.host === "atomgit.com") && !repos.gitcode) repos.gitcode = p;
  }

  // 3) 环境变量覆盖（优先级最高）
  for (const plat of ["github", "gitee", "gitcode"]) {
    const owner = process.env[`${plat.toUpperCase()}_OWNER`];
    const repo = process.env[`${plat.toUpperCase()}_REPO`];
    if (owner && repo) repos[plat] = { owner, repo };
  }
  return repos;
}

// ──────────────────────────────────────────────────────────────
// HTTP 辅助
// ──────────────────────────────────────────────────────────────

async function httpJson(method, url, { headers = {}, body, token, tokenIn, query } = {}) {
  const h = { Accept: "application/json", ...headers };
  const init = { method, headers: h };

  if (token) {
    if (tokenIn === "bearer") h.Authorization = `Bearer ${token}`;
    else if (tokenIn === "query") {
      const u = new URL(url);
      u.searchParams.set("access_token", token);
      url = u.toString();
    }
  }
  if (query) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    url = u.toString();
  }
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (!h["Content-Type"]) h["Content-Type"] = "application/json";
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { ok: res.ok, status: res.status, text, json, headers: res.headers };
}

/** multipart 上传（Gitee attach_files 用） */
async function uploadMultipart(url, fields, filePath, fileName) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const buf = fs.readFileSync(filePath);
  form.append(
    "file",
    new Blob([buf], { type: "application/octet-stream" }),
    fileName
  );
  const res = await fetch(url, { method: "POST", body: form });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { ok: res.ok, status: res.status, text, json };
}

// ──────────────────────────────────────────────────────────────
// 平台适配器
// ──────────────────────────────────────────────────────────────
// 每个适配器实现：
//   findRelease(repo, tag)  → 已有发行版对象或 null
//   createRelease(repo, spec) → 创建发行版
//   uploadAsset(repo, rel, filePath, fileName) → 上传附件
//   listAssets(release) → 已有附件名集合

const PLATFORMS = {
  github: {
    label: "GitHub",
    tokenEnv: ["GITHUB_TOKEN", "GH_TOKEN"],
    apiBase: process.env.GITHUB_API_BASE || "https://api.github.com",
    uploadBase: process.env.GITHUB_UPLOAD_BASE || "https://uploads.github.com",
    async findRelease(repo, tag) {
      const r = await httpJson("GET", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases/tags/${encodeURIComponent(tag)}`, {
        token: this.token, tokenIn: "bearer",
      });
      return r.ok ? r.json : null;
    },
    async createRelease(repo, spec) {
      const body = {
        tag_name: spec.tag,
        name: spec.name,
        body: spec.body,
      };
      if (spec.targetCommitish) body.target_commitish = spec.targetCommitish;
      const r = await httpJson("POST", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases`, {
        token: this.token, tokenIn: "bearer", body,
      });
      if (!r.ok) throw new Error(`创建发行版失败 HTTP ${r.status}：${r.text.slice(0, 400)}`);
      return r.json;
    },
    async uploadAsset(repo, rel, filePath, fileName) {
      const buf = fs.readFileSync(filePath);
      const url = `${this.uploadBase}/repos/${repo.owner}/${repo.repo}/releases/${rel.id}/assets?name=${encodeURIComponent(fileName)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/octet-stream",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: buf,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`上传附件失败 HTTP ${res.status}：${text.slice(0, 400)}`);
      return text;
    },
    listAssets(rel) {
      return new Set((rel.assets || []).map((a) => a.name));
    },
  },

  gitee: {
    label: "Gitee",
    tokenEnv: ["GITEE_TOKEN"],
    apiBase: process.env.GITEE_API_BASE || "https://gitee.com/api/v5",
    async findRelease(repo, tag) {
      const r = await httpJson("GET", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases/tags/${encodeURIComponent(tag)}`, {
        token: this.token, tokenIn: "query",
      });
      if (r.ok) return r.json;
      // 回退：列表里按 tag_name 匹配
      const l = await httpJson("GET", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases`, {
        token: this.token, tokenIn: "query",
      });
      if (l.ok && Array.isArray(l.json)) {
        return l.json.find((x) => x.tag_name === tag) || null;
      }
      return null;
    },
    async createRelease(repo, spec) {
      const body = {
        tag_name: spec.tag,
        name: spec.name,
        body: spec.body,
        prerelease: false,
      };
      // tag 不存在时，平台用 target_commitish 新建 tag
      if (spec.targetCommitish) body.target_commitish = spec.targetCommitish;
      const r = await httpJson("POST", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases`, {
        token: this.token, tokenIn: "query", body,
      });
      if (!r.ok) throw new Error(`创建发行版失败 HTTP ${r.status}：${r.text.slice(0, 400)}`);
      return r.json;
    },
    async uploadAsset(repo, rel, filePath, fileName) {
      const r = await uploadMultipart(
        `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases/${rel.id}/attach_files`,
        { access_token: this.token },
        filePath,
        fileName
      );
      if (!r.ok) throw new Error(`上传附件失败 HTTP ${r.status}：${r.text.slice(0, 400)}`);
      return r.text;
    },
    listAssets(rel) {
      return new Set((rel.assets || []).map((a) => a.name));
    },
  },

  gitcode: {
    label: "GitCode / AtomGit",
    tokenEnv: ["GITCODE_TOKEN"],
    apiBase: process.env.GITCODE_API_BASE || "https://api.gitcode.com/api/v5",
    async findRelease(repo, tag) {
      const r = await httpJson("GET", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases/tags/${encodeURIComponent(tag)}`, {
        token: this.token, tokenIn: "query",
      });
      return r.ok ? r.json : null;
    },
    async createRelease(repo, spec) {
      const body = {
        tag_name: spec.tag,
        name: spec.name,
        body: spec.body,
        release_status: "latest",
      };
      // 官方文档：target_commitish 为「分支名或 commit SHA，tag 不存在需新建时传它」
      if (spec.targetCommitish) body.target_commitish = spec.targetCommitish;
      const r = await httpJson("POST", `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases`, {
        token: this.token, tokenIn: "query", body,
      });
      if (!r.ok) throw new Error(`创建发行版失败 HTTP ${r.status}：${r.text.slice(0, 400)}`);
      return r.json;
    },
    async uploadAsset(repo, rel, filePath, fileName) {
      // 两段式：先取预签名上传地址，再 PUT 二进制
      // file_name 是必填 query 参数 —— 少了它平台返回 400「参数 file_name 不能为空」
      const up = await httpJson(
        "GET",
        `${this.apiBase}/repos/${repo.owner}/${repo.repo}/releases/${encodeURIComponent(rel.tag_name)}/upload_url`,
        { token: this.token, tokenIn: "query", query: { file_name: fileName } }
      );
      if (!up.ok) throw new Error(`获取上传地址失败 HTTP ${up.status}：${up.text.slice(0, 400)}`);
      const url = up.json.url;
      const headers = { ...(up.json.headers || {}) };
      // file_name 是必填 query 参数
      const u = new URL(url);
      const res = await fetch(u, {
        method: "PUT",
        headers: { ...headers, "Content-Type": headers["Content-Type"] || "application/octet-stream" },
        body: fs.readFileSync(filePath),
      });
      if (!res.ok) {
        const t = await res.text();
        throw new Error(`上传附件失败 HTTP ${res.status}：${t.slice(0, 400)}`);
      }
      return `已上传 ${fileName}`;
    },
    listAssets(rel) {
      return new Set((rel.assets || []).map((a) => a.name));
    },
  },
};

// ──────────────────────────────────────────────────────────────
// 补推缺失的 tag
// ──────────────────────────────────────────────────────────────

/**
 * 解析要发布的提交（target_commitish）。
 *
 * 三个平台在创建发行版时都支持 target_commitish：tag 不存在就用它新建 tag。
 * 三平台都支持 target_commitish（tag 不存在时按它新建），
 * 所以只要 Gitee/GitCode 上有那个提交，就能直接建发行版，不必先推 tag。
 */
function resolveTargetCommitish(repoRoot, tag) {
  try {
    const sha = execFileSync("git", ["-C", repoRoot, "rev-list", "-n", "1", tag], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha) return sha;
  } catch { /* 本地没有该 tag */ }
  try {
    const sha = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha) return sha;
  } catch { /* 不是 git 仓库 */ }
  return null;
}

/**
 * 确保目标平台有这个 tag。
 *
 * 发行版依附于 tag。Gitee / GitCode 上未必已有该 tag ——
 * 但推 tag 会自动带上提交对象
 * （已用本地裸仓库实测：远端无任何分支时，推 tag 后远端有了完整提交），
 * 所以用令牌把 tag 推过去即可，无需先推分支。
 *
 * 已有该 tag 则跳过（幂等）。
 */
async function ensureTagOnPlatform(platKey, plat, repo, tag, repoRoot, dryRun) {
  // 用 API 查：tag 对应的发行版是否存在（发行版不存在不代表 tag 不存在，
  // 但这里只关心「远端有没有这个 tag」——用 ls-remote 更直接）
  // 注意：这里必须按平台 key 判断，不能拿适配器对象比字符串
  // （对象 !== "gitee" 恒成立，会静默落到 github.com —— 真实踩过的坑）
  const host =
    platKey === "gitee" ? "gitee.com"
    : platKey === "gitcode" ? "gitcode.com"
    : "github.com";

  const tokenUrl = `https://x-access-token:${encodeURIComponent(plat.token)}@${host}/${repo.owner}/${repo.repo}.git`;

  // 先看远端有没有这个 tag
  let hasTag = false;
  if (process.env.PUBLISH_SKIP_TAG_PUSH === "1") {
    // 自测/离线模式：跳过真实远端探测与推送
    hasTag = true;
  } else {
    try {
      const out = execFileSync("git", ["ls-remote", "--tags", tokenUrl, `refs/tags/${tag}`], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      });
      hasTag = Boolean(out && out.trim());
    } catch {
      /*
       * 令牌 URL 探测失败不等于「远端没有 tag」：Gitee 要求 `<用户名>:<令牌>`，
       * 用 `x-access-token:<令牌>` 会直接 403（实测报 "The token username invalid"），
       * 于是把「已存在的 tag」误判成缺失，再拿同一套凭证去补推也必然 403，
       * 整个平台发布就被判失败。这里回退到项目已配置的 SSH 远端（同名 remote）再探一次。
       */
      try {
        const out2 = execFileSync("git", ["-C", repoRoot, "ls-remote", platKey, `refs/tags/${tag}`], {
          encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        });
        hasTag = Boolean(out2 && out2.trim());
      } catch { /* 仍然查不到才当作没有 */ }
    }
  }

  if (hasTag) return { ok: true, alreadyThere: true };

  if (dryRun) {
    warn(`[dry-run] ${plat.label} 缺 tag ${tag}，真实运行时将用令牌补推`);
    return { ok: true, dryRun: true };
  }

  try {
    execFileSync("git", ["-C", repoRoot, "push", tokenUrl, `refs/tags/${tag}:refs/tags/${tag}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    log(`   ↗ 已补推 tag ${tag} 到 ${plat.label}`);
    return { ok: true, alreadyThere: false };
  } catch (e) {
    const msg = (e.stderr || e.stdout || e.message || "").toString().slice(0, 300);
    return { ok: false, reason: `补推 tag 失败：${msg}` };
  }
}

// ──────────────────────────────────────────────────────────────
// 主流程
// ──────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    log(HELP);
    return 0;
  }

  const repoRoot = path.resolve(args.repoRoot || findRepoRoot(SCRIPT_DIR));
  log(`📦 仓库根：${repoRoot}`);

  // 1) 应用信息
  const manifestPath = findAppManifest(repoRoot);
  const mf = parseManifest(manifestPath);
  const appVersion = mf.version;
  if (!appVersion) throw new Error(`manifest 里没有 version 字段：${manifestPath}`);
  const appName = mf.appname || path.basename(repoRoot);
  const displayName = mf.display_name || appName;
  log(`📋 应用：${displayName}（${appName}）v${appVersion}`);
  log(`   manifest：${path.relative(repoRoot, manifestPath)}`);

  // 2) tag
  const tag = args.tag || `v${appVersion}`;
  log(`🏷️  发行版 tag：${tag}`);

  // 3) 附件
  const pluginVersions = findPluginVersions(repoRoot);
  if (pluginVersions.length) log(`🧩 插件版本：${pluginVersions.join(", ")}`);

  let assetNames;
  if (args.assets) {
    assetNames = args.assets;
    log(`📎 附件（手动指定）：${assetNames.join(", ")}`);
  } else {
    const inferred = inferAssets(repoRoot, appVersion, pluginVersions);
    assetNames = [...inferred.fpks, ...inferred.zips];
    log(`📎 附件推断：${inferred.fpks.length} 个 fpk / ${inferred.zips.length} 个插件 zip`);
    for (const f of assetNames) log(`   - ${f}`);
  }

  const assetPaths = assetNames.map((n) => path.join(repoRoot, "releases", path.basename(n)));
  const missing = assetPaths.filter((p) => !fs.existsSync(p));
  if (missing.length) {
    err(`以下附件在 releases/ 下不存在：${missing.map((m) => path.basename(m)).join(", ")}`);
    err("   （若该文件未入库，发行版会缺附件 —— 检查 .gitignore 是否放行了 releases/ 下的该类文件）");
    return 2;
  }

  // 3b) 附件体积校验 —— 平台限制（来源：Gitee 帮助中心「创建发行版」、GitHub Release 文档）
  //   Gitee：单附件 ≤ 100MB（GVP 200MB），仓库附件总量 ≤ 1GB（GVP 20GB）
  //   GitHub：单附件 ≤ 2GiB，release 总量无限制
  //   超限时在发布前就报出来，而不是等上传到一半才失败。
  const GITHUB_MAX = 2 * 1024 * 1024 * 1024;
  const GITEE_MAX = 100 * 1024 * 1024;
  const oversized = [];
  let totalBytes = 0;
  for (const p of assetPaths) {
    const sz = fs.statSync(p).size;
    totalBytes += sz;
    if (sz > GITEE_MAX) {
      oversized.push(`${path.basename(p)}（${(sz / 1048576).toFixed(1)}MB > Gitee 单附件上限 100MB）`);
    }
  }
  if (oversized.length) {
    err("附件超出 Gitee 单附件上限（100MB）：");
    for (const o of oversized) err(`   - ${o}`);
    err("   Gitee 放不下的包，请让用户从 GitHub 发行版下载，或改用分卷。");
    return 2;
  }
  log(`📦 附件合计 ${(totalBytes / 1048576).toFixed(1)}MB（GitHub 上限 2GiB/件，Gitee 上限 100MB/件）`);

  // 4) 发行版标题与说明
  // 插件单发（tag 是插件版本）时用 --name / --body 覆盖，避免标题写成应用版本、
  // 说明只剩应用更新日志 —— 发行版页面与附件必须对得上。
  const changelog = extractChangelogForVersion(mf.changelog, appVersion);
  const releaseName = args.name || `${displayName} v${appVersion}`;
  const releaseBody = args.body || changelog || `版本 ${appVersion}`;
  log(`📝 发行版标题：${releaseName}`);
  log(`📄 发行版说明（取本版本段）：${releaseBody.slice(0, 120)}${releaseBody.length > 120 ? "…" : ""}`);

  // 4b) 目标提交 —— 平台在 tag 不存在时用它新建 tag
  const targetCommitish = resolveTargetCommitish(repoRoot, tag);
  log(`🎯 目标提交：${targetCommitish || "（取不到，交给平台默认分支）"}`);

  // 5) 平台
  const repos = resolveRepos(repoRoot);
  const wanted = args.platform === "all"
    ? ["github", "gitee", "gitcode"]
    : [args.platform];

  const results = {};
  let failed = false;

  for (const key of wanted) {
    const plat = PLATFORMS[key];
    if (!plat) { err(`未知平台：${key}`); return 2; }

    const repo = repos[key];
    if (!repo) {
      warn(`跳过 ${plat.label}：未能从 git remote 解析出 owner/repo`);
      results[key] = { status: "skipped", reason: "未配置远端" };
      if (args.strict) failed = true;
      continue;
    }

    // 令牌来源：环境变量优先，其次用户级令牌文件
    // （本地一键发布走 release.mjs → 本脚本，令牌在文件里而非环境变量）
    const tok = getToken(key);
    if (!tok.value) {
      warn(`跳过 ${plat.label}：缺少令牌（环境变量 ${plat.tokenEnv.join(" / ")} 或用户级令牌文件都没有）`);
      results[key] = { status: "skipped", reason: "缺少令牌" };
      if (args.strict) failed = true;
      continue;
    }
    plat.token = tok.value;

    log(`\n━━ ${plat.label} ━━ ${repo.owner}/${repo.repo}`);

    // 5.1 幂等：发行版已存在就复用
    let rel = await plat.findRelease(repo, tag);
    if (rel) {
      // GitCode 的发行版对象没有 id 字段（只有 tag_name），所以用 tag 标识
      const relId = rel.id != null ? `id=${rel.id}` : `tag=${rel.tag_name}`;
      log(`   ↺ 发行版已存在（${relId}），复用并补齐缺失附件`);
    } else {
      if (args.dryRun) {
        log(`   [dry-run] 将创建发行版 tag=${tag} name=${releaseName}`);
        results[key] = { status: "dry-run" };
        continue;
      }
      // 发行版必须依附于 tag —— 平台没有就先用令牌补推
      const tagState = await ensureTagOnPlatform(key, plat, repo, tag, repoRoot, args.dryRun);
      if (!tagState.ok) {
        err(`${plat.label}：${tagState.reason}`);
        results[key] = { status: "failed", reason: tagState.reason };
        failed = true;
        continue;
      }
      try {
        rel = await plat.createRelease(repo, {
          tag, name: releaseName, body: releaseBody,
          targetCommitish,
        });
        const newId = rel.id != null ? `id=${rel.id}` : `tag=${rel.tag_name}`;
        log(`   ✔ 已创建发行版（${newId}）`);
      } catch (e) {
        err(`${plat.label}：${e.message}`);
        // GitCode 的 API 令牌与 git 令牌是两套 —— 拿到 git 能用的令牌
        // 在 API 层会 401。这是最容易踩的坑，给出明确指引。
        if (key === "gitcode" && /401|Unauthorized/i.test(e.message)) {
          err("   GitCode 提示：git 用的个人访问令牌与 API 用的 AtomGit 用户访问令牌是两种凭证。");
          err("   请到 https://atomgit.com/setting/token-classic 重新创建带仓库权限的令牌，");
          err("   然后执行：node scripts/release.mjs --set-token gitcode <新令牌>");
        }
        results[key] = { status: "failed", reason: e.message };
        failed = true;
        continue;
      }
    }

    // 5.2 上传附件（同名跳过 —— 不覆盖已有附件）
    const existing = plat.listAssets(rel);
    let uploaded = 0;
    for (const filePath of assetPaths) {
      const fileName = path.basename(filePath);
      if (existing.has(fileName)) {
        log(`   ⏭ 已存在同名附件，跳过：${fileName}`);
        continue;
      }
      if (args.dryRun) {
        log(`   [dry-run] 将上传：${fileName}`);
        continue;
      }
      try {
        await plat.uploadAsset(repo, rel, filePath, fileName);
        log(`   ⬆ 已上传：${fileName}`);
        uploaded++;
      } catch (e) {
        err(`${plat.label} 上传 ${fileName} 失败：${e.message}`);
        results[key] = { status: "failed", reason: e.message };
        failed = true;
        break;
      }
    }
    if (args.dryRun) {
      results[key] = { status: "dry-run" };
    } else {
      results[key] = { status: uploaded > 0 ? "ok" : "ok(已有)", uploaded };
      log(`   → ${plat.label} 完成`);
    }
  }

  // 6) 汇总
  log("\n━━ 汇总 ━━");
  for (const [k, v] of Object.entries(results)) {
    log(`   ${PLATFORMS[k].label}: ${v.status}${v.reason ? `（${v.reason}）` : ""}`);
  }
  if (args.dryRun) log("   （dry-run，未调用任何 API）");

  // 全部平台都被跳过时必须明确报出来 —— 不能让调用方误以为发布成功了。
  // 退出码 3 = 一个平台都没发（区别于 1 = 有平台失败）。
  const vals = Object.values(results);
  const allSkipped = vals.length > 0 && vals.every((v) => v.status === "skipped");
  if (allSkipped) {
    err("所有平台都未发布（缺少令牌）—— 本次没有创建任何发行版");
    return 3;
  }

  return failed ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    err(e.message || String(e));
    process.exit(2);
  });

#!/usr/bin/env node
/**
 * release.mjs —— 本地一键发三平台发行版
 *
 * 一条命令完成发版的全部收尾动作：
 *   1. 读 manifest 版本，推算 tag（v<version>）
 *   2. 检查工作区状态与 tag 冲突
 *   3. 提交变更（可选，默认提交 releases/ 与本次改动）
 *   4. 打注解 tag 并推送到所有远端
 *   5. 调用 publish-release.mjs 把产物发到 GitHub / Gitee / GitCode 三平台「发行版」
 *   6. 推 Docker Hub 镜像（铁律 0-K；双架构 amd64+arm64，失败即中断，--no-image 可跳过）
 *
 * 用法：
 *   node scripts/release.mjs                 # 完整流程（提交 + 推 tag + 发三平台）
 *   node scripts/release.mjs --dry-run       # 预演，不做任何实际改动
 *   node scripts/release.mjs --no-commit     # 不自动提交（自己先提交好）
 *   node scripts/release.mjs --no-push       # 不推 tag（只本地打 tag）
 *   node scripts/release.mjs --no-publish    # 只做提交与推 tag，不发发行版
 *   node scripts/release.mjs --tag v1.2.8    # 指定 tag（默认按 manifest 版本推算）
 *   node scripts/release.mjs --platform gitee # 只发一个平台
 *   node scripts/release.mjs --yes           # 跳过交互确认
 *
 * 令牌：优先读环境变量，其次读用户级令牌文件
 *   ~/.workbuddy/credentials/fpk-release/tokens.enc（Windows DPAPI 加密）
 *   （用 `node scripts/release.mjs --set-token gitee <令牌>` 写入，详见 --help）
 *
 * 幂等：重跑安全 —— 已有 tag 不重复打、已有发行版复用、同名附件跳过。
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getToken, setToken, tokenStatus, TOKEN_FILE_PATH, PLATFORM_LABEL,
} from "./release-tokens.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// 铁律 0-K：镜像发布脚本（相对仓库根，默认双架构）
const IMAGE_SCRIPT = "tools/publish-image.sh";

// ── 参数 ──────────────────────────────────────────────────────

function parseArgs(argv) {
  const a = {
    tag: null, dryRun: false, noCommit: false, noPush: false, noPublish: false,
    noPrune: false, noImage: false,
    platform: "all", yes: false, setToken: null, tokenValue: null,
    showTokens: false, help: false, message: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${k} 缺少取值`);
      return v;
    };
    switch (k) {
      case "--tag": a.tag = next(); break;
      case "--platform": a.platform = next(); break;
      case "--message": case "-m": a.message = next(); break;
      case "--set-token":
        a.setToken = next();
        // 紧接着的下一个参数（若不以 -- 开头）就是令牌值
        if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
          a.tokenValue = argv[++i];
        }
        break;
      case "--dry-run": a.dryRun = true; break;
      case "--no-commit": a.noCommit = true; break;
      case "--no-push": a.noPush = true; break;
      case "--no-publish": a.noPublish = true; break;
      case "--no-prune": a.noPrune = true; break;
      case "--no-image": a.noImage = true; break;
      case "--yes": case "-y": a.yes = true; break;
      case "--show-tokens": a.showTokens = true; break;
      case "--help": case "-h": a.help = true; break;
      default: throw new Error(`未知参数：${k}`);
    }
  }
  return a;
}

const HELP = `
release.mjs —— 本地一键发三平台发行版

  --tag <tag>        指定 tag（默认按 manifest 版本推算 v<version>）
  --platform <p>     all | github | gitee | gitcode（默认 all）
  --message <msg>    提交信息（默认 "release: <tag>"）
  --dry-run          预演，不做任何实际改动
  --no-commit        不自动提交
  --no-push          不推 tag 到远端
  --no-publish       只提交与推 tag，不发发行版
  --no-prune         发布后不清理 releases/ 旧版本包（默认会清理）
  --no-image         不推 Docker Hub 镜像（默认发版后同步 amd64+arm64）
  --yes / -y         跳过交互确认
  --set-token <平台> <令牌>   把令牌写入用户级令牌文件
  --show-tokens      查看各平台令牌是否就绪（不显示内容）
  --help / -h        显示本帮助

令牌存放：${TOKEN_FILE_PATH}
读取优先级：环境变量 > 令牌文件
`;

// ── 工具 ──────────────────────────────────────────────────────

const log = (...a) => console.log(...a);
const warn = (...a) => console.warn("⚠️ ", ...a);
const err = (...a) => console.error("❌ ", ...a);

function repoRoot() {
  let dir = SCRIPT_DIR;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.join(SCRIPT_DIR, ".."));
}

function git(args, cwd, opts = {}) {
  try {
    return execFileSync("git", args, {
      cwd, encoding: "utf8",
      stdio: ["ignore", "pipe", opts.allowFail ? "pipe" : "pipe"],
      ...opts,
    }).trim();
  } catch (e) {
    if (opts.allowFail) return "";
    throw new Error(
      `git ${args.join(" ")} 失败：${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`
    );
  }
}

function parseManifest(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * 找可用的 bash 解释器。
 * Windows 上 PATH 里的 `bash` 往往是 system32 的 WSL 壳（本机实测直接报
 * "execvpe(/bin/bash) failed"），不是 Git Bash。所以优先按 git 的 exec-path
 * 反推 <git-root>/bin/bash.exe；找不到才回退到 PATH 上的 bash。
 */
function findBash() {
  const cand = process.env.BASH_EXE;
  if (cand && fs.existsSync(cand)) return cand;
  try {
    const gp = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    const gitRoot = path.resolve(gp, "..", "..", "..");
    for (const rel of ["bin/bash.exe", "usr/bin/bash.exe", "bin/bash"]) {
      const p = path.join(gitRoot, rel);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* 回退到 PATH */ }
  return "bash";
}

/** 找应用 manifest */
function findManifest(root) {
  const p = path.join(root, "manifest");
  if (fs.existsSync(p)) return p;
  const EXCLUDE = new Set([
    "releases", "extension", "plugins", "node_modules", "tools", "scripts",
    "docs", "dist", "build", ".git", ".github", ".tools", "shared",
  ]);
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || EXCLUDE.has(e.name)) continue;
    const c = path.join(root, e.name, "manifest");
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * 确保仓库有可用的提交身份。
 * 注解 tag（git tag -a）需要 committer 的 name/email；缺失时 git 直接报错。
 * 这里只在**本仓库**补一个兜底身份，不动全局配置。
 */
function ensureGitIdentity(root) {
  const name = git(["config", "user.name"], root, { allowFail: true });
  const email = git(["config", "user.email"], root, { allowFail: true });
  if (!name) {
    git(["config", "user.name", "kwink"], root, { allowFail: true });
    warn("本仓库未配置 git user.name，已临时设为 kwink（仅本仓库，不动全局）");
  }
  if (!email) {
    git(["config", "user.email", "kwink@kwink.cn"], root, { allowFail: true });
    warn("本仓库未配置 git user.email，已临时设为 kwink@kwink.cn（仅本仓库，不动全局）");
  }
}

/** 交互确认（--yes 时跳过） */
function confirm(question) {
  if (!process.stdin.isTTY) {
    warn("非交互环境，跳过确认（加 --yes 可明确跳过）");
    return true;
  }
  process.stdout.write(`${question} [y/N] `);
  const buf = Buffer.alloc(1);
  try {
    const n = fs.readSyncSync(0, buf, 0, 1, null);
    const c = buf.toString("utf8").trim().toLowerCase();
    return c === "y" || c === "yes";
  } catch {
    return false;
  }
}

// ── 主流程 ────────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) { log(HELP); return 0; }

  // 子命令：配置令牌 / 查看令牌
  if (args.setToken) {
    if (!args.tokenValue) {
      err(`--set-token 需要令牌值。示例：node scripts/release.mjs --set-token gitee <令牌>`);
      return 2;
    }
    const r = setToken(args.setToken, args.tokenValue);
    log(`✓ ${PLATFORM_LABEL[args.setToken]} 令牌已写入 ${r.path}（长度 ${r.length}）`);
    log("  该文件在用户目录，项目内不可能被 git 收进去。");
    return 0;
  }

  if (args.showTokens) {
    log(`令牌文件：${TOKEN_FILE_PATH}`);
    const st = tokenStatus();
    for (const [plat, s] of Object.entries(st)) {
      log(
        `  ${PLATFORM_LABEL[plat].padEnd(8)} ${
          s.ready ? `✓ 已配置（来源 ${s.source}，长度 ${s.length}）` : "✗ 未配置"
        }`
      );
    }
    return 0;
  }

  const root = repoRoot();
  log(`📦 仓库：${root}`);

  // 1) 读 manifest 推算 tag
  const mfPath = findManifest(root);
  if (!mfPath) {
    err("找不到 manifest 文件");
    return 2;
  }
  const mf = parseManifest(mfPath);
  const version = mf.version;
  if (!version) {
    err(`manifest 里没有 version 字段：${mfPath}`);
    return 2;
  }
  const tag = args.tag || `v${version}`;
  const appName = mf.appname || path.basename(root);
  log(`🏷️  发布 ${appName} v${version} → tag ${tag}`);

  // 2) 检查 tag 是否已存在
  const tagExists = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], root, { allowFail: true });
  if (tagExists) {
    warn(`tag ${tag} 已存在（${tagExists.slice(0, 8)}）——将复用它，不重复打 tag`);
  }

  // 3) 工作区状态
  const status = git(["status", "--porcelain"], root, { allowFail: true });
  const changed = status ? status.split(/\r?\n/).filter(Boolean) : [];
  if (changed.length) {
    log(`\n📋 待提交变更（${changed.length} 项）:`);
    for (const c of changed.slice(0, 15)) log(`   ${c}`);
    if (changed.length > 15) log(`   … 还有 ${changed.length - 15} 项`);
  } else {
    log("\n📋 工作区干净");
  }

  // 4) 令牌状态
  const st = tokenStatus();
  log(`\n🔑 令牌状态:`);
  for (const [plat, s] of Object.entries(st)) {
    log(`   ${PLATFORM_LABEL[plat].padEnd(8)} ${s.ready ? "✓ 已就绪" : "✗ 未配置（该平台会被跳过）"}`);
  }
  const noToken = !st.gitee.ready && !st.gitcode.ready && !st.github.ready;
  if (noToken) {
    warn("三个平台的令牌都没配置 —— 本次无法发发行版");
    log(`   先配置：node scripts/release.mjs --set-token gitee <令牌>`);
    log("   （提交与打 tag 不受影响，仍会正常执行）");
  }

  if (args.dryRun) {
    log(`\n━━ dry-run 预演结束（未做任何实际改动）━━`);
    log(`   接下来会：${args.noCommit ? "跳过提交" : "提交变更"} → ` +
        `${args.noPush ? "跳过推 tag" : "打 tag 并推所有远端"} → ` +
        `${args.noPublish ? "跳过发发行版" : "发三平台发行版"}` +
        `${args.noPrune ? " → 跳过清理旧包" : " → 发布后清理 releases/ 旧版本包"}` +
        `${args.noImage ? " → 跳过 Docker Hub 镜像" : " → 推 Docker Hub 镜像（amd64+arm64）"}`);
    if (noToken) log("   ⚠️ 令牌未配置，发发行版那一步会失败");
    return 0;
  }

  // 5) 确认
  if (!args.yes) {
    const ok = confirm(`\n确认发布 ${appName} ${tag}？`);
    if (!ok) {
      log("已取消");
      return 0;
    }
  }

  const msg = args.message || `release: ${tag}`;

  // 6) 提交
  if (!args.noCommit && changed.length) {
    log(`\n━━ 提交 ━━`);
    ensureGitIdentity(root);

    // 安全护栏：工作区里若存在「删除」状态的文件，那是别的流程留下的、
    // 用户尚未拍板的删除意图。git add -A 会把它们一并提交 ——
    // 提交即从 Git 历史移除，且未必有备份。绝不能顺手带上。
    // 做法：把这类删除从本次提交中排除，并明确告知用户。
    // porcelain 状态：XY 两字符。
    //   " D" = 工作区已删除（未暂存）—— 正是要防的那类
    //   "D " = 已暂存删除
    //   " M"/"M "/"??" = 修改/新增 —— 不算删除
    const deletions = changed.filter((c) => {
      if (c.length < 4) return false;
      const x = c[0];
      const y = c[1];
      return x === "D" || y === "D";
    });
    let staged = null;
    if (deletions.length) {
      warn(`工作区有 ${deletions.length} 项「文件被删除」状态 —— 那是别的流程留下的删除意图，`);
      warn("本次发布**不会**把它们一起提交（提交即从 Git 历史移除，且未必有备份）。");
      warn("如确认要删，请单独处理；如要保留，先 restore 这些文件。");

      // 做法：只 add 非删除项，删除项完全不进暂存区。
      //   注意不能用「先 add -A 再 reset 路径」—— reset 撤的是「暂存的修改」，
      //   对已暂存的删除不起作用（实测：删除照样被提交）。
      const paths = deletions
        .map((c) => c.slice(3).trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
      // 非删除项：逐个 add（不用 -A，避免把删除带进来）
      const deletionsSet = new Set(paths);
      for (const c of changed) {
        const p = c.slice(3).trim().replace(/^"|"$/g, "");
        if (!p || deletionsSet.has(p)) continue;
        git(["add", "--", p], root, { allowFail: true });
      }
      // 删除项：从索引移除，并从工作区恢复文件本身
      for (const p of paths) {
        git(["rm", "--cached", "-q", "--ignore-unmatch", "--", p], root, { allowFail: true });
        git(["checkout", "--", p], root, { allowFail: true });
      }
      staged = paths;
    } else {
      git(["add", "-A"], root);
    }

    // 暂存区若为空（只有删除项），则跳过提交
    const stagedCount = git(["diff", "--cached", "--name-only"], root, { allowFail: true })
      .split(/\r?\n/).filter(Boolean).length;
    if (!stagedCount) {
      log("   暂存区为空（仅有被排除的删除项）—— 跳过提交");
      if (staged && staged.length) {
        log(`   已排除 ${staged.length} 项删除；它们仍留在工作区，未被提交`);
      }
    } else {
      git(["commit", "-m", msg], root);
      log(`   ✓ 已提交：${msg}（${stagedCount} 个文件）`);
      if (staged && staged.length) {
        log(`   已排除 ${staged.length} 项删除（仍留在工作区，未提交）`);
      }
    }
  } else if (args.noCommit) {
    log(`\n━━ 提交 ━━ 跳过（--no-commit）`);
  }

  // 7) 打 tag + 推所有远端
  if (!tagExists) {
    log(`\n━━ 打 tag ━━`);
    // 注解 tag 需要 committer 身份。仓库未配 user.name/user.email 时
    // git tag -a 会直接失败（"Committer identity unknown"）——
    // 那是环境问题，不是发布流程该中断的地方，这里给个兜底身份。
    ensureGitIdentity(root);
    git(["tag", "-a", tag, "-m", `release ${tag}`], root);
    log(`   ✓ 已打注解 tag ${tag}`);
  } else {
    log(`\n━━ 打 tag ━━ 跳过（已存在）`);
  }

  if (!args.noPush) {
    log(`\n━━ 推送 tag ━━`);
    const remotes = git(["remote"], root, { allowFail: true })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!remotes.length) {
      err("没有配置任何远端");
      return 1;
    }
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], root, { allowFail: true }) || "main";
    for (const r of remotes) {
      try {
        git(["push", r, branch, "--tags"], root);
        log(`   ✓ ${r}`);
      } catch (e) {
        err(`${r} 推送失败：${e.message}`);
        err(`   继续其他远端；该平台的发版可能因缺 tag 而失败`);
      }
    }
  } else {
    log(`\n━━ 推送 tag ━━ 跳过（--no-push）`);
  }

  // 8) 发发行版
  if (!args.noPublish && noToken) {
    err("没有可用令牌 —— 无法发发行版");
    log(`   先配置：node scripts/release.mjs --set-token gitee <令牌>`);
    log("   （提交与推 tag 已完成，可稍后补发：node scripts/release.mjs --no-commit --no-push）");
    return 1;
  }
  if (!args.noPublish) {
    log(`\n━━ 发布发行版 ━━`);
    const pubArgs = ["scripts/publish-release.mjs", "--tag", tag, "--platform", args.platform];
    // 用 pipe 捕获输出，以便判断「是否真的发布了」—— 不能只看退出码，
    // 也不能在全部平台被跳过时还打「发布完成」。
    // 必须用 process.execPath：本机 node 可能不在 PATH 上（便携版），
    // 直接 spawn "node" 会 ENOENT，表现为「退出码 null」的莫名失败。
    const r = spawnSync(process.execPath, pubArgs, {
      cwd: root, encoding: "utf8", shell: false,
    });
    const out = (r.stdout || "") + (r.stderr || "");
    if (out.trim()) process.stdout.write(out);
    if (r.status !== 0) {
      err(`发布发行版失败（退出码 ${r.status}）`);
      return 1;
    }
    // 退出码 3 = 子进程一个平台都没发（缺少令牌），1 = 有平台失败，0 = 成功
    if (r.status === 3) {
      err("没有创建任何发行版（所有平台都缺少令牌）");
      log("   提交与推 tag 已完成，可稍后补发：node scripts/release.mjs --no-commit --no-push");
      return 1;
    }
    log(`\n✅ 发布完成：${appName} ${tag}`);

    // 9) 发布成功后清理 releases/ 旧版本包（铁律 0-I：只保留每个应用/插件的最新版本）。
    //    必须在发布成功之后做 —— 发行版附件依赖最新包，且此时平台侧已存好副本。
    //    用独立提交（不走上面的「删除项护栏」）—— 这里的删除是发版流程明确产生的、
    //    只针对 releases/ 下解析得出的旧版本，且 prune 脚本每个分组必保留 1 个文件。
    if (!args.noPrune && !args.noCommit && !args.noPush) {
      log(`\n━━ 清理 releases/ 旧版本包 ━━`);
      const pr = spawnSync(process.execPath, ["scripts/prune-releases.mjs", "--apply"], {
        cwd: root, encoding: "utf8", shell: false,
      });
      const pout = (pr.stdout || "") + (pr.stderr || "");
      if (pout.trim()) process.stdout.write(pout);
      if (pr.status !== 0) {
        warn("清理旧版本包失败 —— 不影响已创建的发行版，可稍后手动运行：node scripts/prune-releases.mjs --apply");
      } else {
        const stagedAfter = git(["diff", "--cached", "--name-only"], root, { allowFail: true })
          .split(/\r?\n/).filter(Boolean);
        if (stagedAfter.length) {
          git(["commit", "-m", `chore: 清理 releases/ 旧版本包（保留 ${tag} 最新）`], root);
          log(`   ✓ 已提交清理（${stagedAfter.length} 项）`);
          const pruneRemotes = git(["remote"], root, { allowFail: true })
            .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const pruneBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], root, { allowFail: true }) || "main";
          for (const r of pruneRemotes) {
            try {
              git(["push", r, pruneBranch], root);
              log(`   ✓ 清理已推送 ${r}`);
            } catch (e) {
              warn(`清理推送 ${r} 失败：${e.message}`);
            }
          }
        } else {
          log("   无旧版本包需要清理");
        }
      }
    }
  } else {
    log(`\n━━ 发布发行版 ━━ 跳过（--no-publish）`);
  }

  // 10) 同步 Docker Hub 镜像（铁律 0-K）
  //     镜像和发行版一样是交付物。脚本默认双架构构建 + 推 <版本> 与 latest，
  //     内置回读校验；这里只看退出码——非零即中断，绝不把「没推/单架构」当成功。
  if (args.noImage) {
    log(`\n━━ 发布 Docker Hub 镜像 ━━ 跳过（--no-image）`);
  } else if (!fs.existsSync(path.join(root, IMAGE_SCRIPT))) {
    // 不静默：明确告警。产镜像的项目必须补齐该脚本（铁律 0-K）。
    warn(`未找到镜像发布脚本 ${IMAGE_SCRIPT} —— 本次跳过镜像推送`);
  } else {
    log(`\n━━ 发布 Docker Hub 镜像 ━━`);
    const bash = findBash();
    log(`   脚本：${IMAGE_SCRIPT}  版本：${version}（取自 manifest）`);
    const ir = spawnSync(bash, [IMAGE_SCRIPT, "--tag", version], {
      cwd: root, encoding: "utf8", shell: false,
    });
    const iout = (ir.stdout || "") + (ir.stderr || "");
    if (iout.trim()) process.stdout.write(iout);
    if (ir.error) {
      err(`镜像发布无法启动：${ir.error.message}`);
      return 1;
    }
    if (ir.status !== 0) {
      err(`镜像发布失败（退出码 ${ir.status}）—— 本次发版不算完成：发行版已建，但镜像未同步（铁律 0-K）`);
      return 1;
    }
    log("   ✓ 镜像已发布并回读校验通过");
  }

  return 0;
}

try {
  process.exit(main());
} catch (e) {
  err(e.message || String(e));
  process.exit(2);
}

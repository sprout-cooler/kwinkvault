/**
 * release.mjs（本地一键发布）的自测。
 *
 * 覆盖三条关键路径：
 *   1. 令牌存储：写入 / 读取 / 优先级（环境变量 > 文件）
 *   2. 安全护栏：工作区的「文件被删除」状态不得被自动提交带走
 *   3. 幂等：已有 tag 不重复打
 *
 * 用法：node scripts/test-release.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELEASE = path.join(HERE, "release.mjs");
const TOKENS = path.join(HERE, "release-tokens.mjs");

let failed = 0;
function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else { console.error(`  ✗ ${msg}`); failed++; }
}

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

/** 造一个最小可发布的仓库副本 */
function makeProbe() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rel-test-"));
  fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "releases"), { recursive: true });
  fs.mkdirSync(path.join(tmp, ".workbuddy", "memory"), { recursive: true });
  for (const f of ["release.mjs", "release-tokens.mjs", "publish-release.mjs"]) {
    fs.copyFileSync(path.join(HERE, f), path.join(tmp, "scripts", f));
  }
  fs.writeFileSync(path.join(tmp, "manifest"), "appname=probe\nversion=1.0.0\ndisplay_name=探针\n");
  fs.writeFileSync(path.join(tmp, "README.md"), "readme\n");
  fs.writeFileSync(path.join(tmp, ".workbuddy", "memory", "old.md"), "memory\n");
  fs.writeFileSync(path.join(tmp, "releases", "probe_1.0.0_all_20261209.fpk"), "fpk\n");
  git(["init", "-q"], tmp);
  git(["add", "-A"], tmp);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"], tmp);
  // 显式清掉本仓库的身份配置 —— 让「无 git 身份」场景可复现，
  // 同时验证 release.mjs 的身份兜底能生效
  git(["config", "--unset", "user.name"], tmp);
  git(["config", "--unset", "user.email"], tmp);
  return tmp;
}

function run(tmp, args, env = {}) {
  return spawnSync("node", [path.join(tmp, "scripts", "release.mjs"), ...args], {
    cwd: tmp, encoding: "utf8", env: { ...process.env, ...env },
  });
}

console.log("══ 1. 令牌存储 ══");
{
  const tmp = makeProbe();
  // 用独立的 HOME 隔离令牌文件，避免污染真实凭据
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rel-home-"));
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };

  const r1 = run(tmp, ["--set-token", "gitee", "TESTTOKEN_ABC123"], env);
  assert(r1.status === 0, "--set-token 退出码为 0");

  const r2 = run(tmp, ["--show-tokens"], env);
  assert(r2.stdout.includes("Gitee") && r2.stdout.includes("已配置"),
    "--show-tokens 显示 Gitee 已配置");
  assert(!r2.stdout.includes("TESTTOKEN_ABC123"),
    "--show-tokens 不显示令牌内容（只显示来源与长度）");

  // 令牌文件应落在隔离的 HOME 下，且以 DPAPI 密文落盘
  const credDir = path.join(fakeHome, ".workbuddy", "credentials", "fpk-release");
  const tokenPath = path.join(credDir, "tokens.enc");
  assert(fs.existsSync(tokenPath), "加密令牌文件写入用户级目录");
  assert(!fs.existsSync(path.join(credDir, "tokens.json")), "明文令牌文件已删除");
  assert(!fs.readFileSync(tokenPath, "utf8").includes("TESTTOKEN_ABC123"), "磁盘密文不含令牌明文");
  assert(!fs.existsSync(path.join(tmp, "tokens.enc")), "令牌文件不在项目目录内");

  // 环境变量优先于文件
  const r3 = run(tmp, ["--show-tokens"], { ...env, GITEE_TOKEN: "FROM_ENV" });
  assert(r3.stdout.includes("env:GITEE_TOKEN"),
    "环境变量优先于令牌文件（source 显示 env:）");

  // 未知平台要报错
  const r4 = run(tmp, ["--set-token", "nope", "x"], env);
  assert(r4.status !== 0, "未知平台被拒绝（退出码非 0）");

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(fakeHome, { recursive: true, force: true });
}

console.log("\n══ 2. 安全护栏：删除项不得被自动提交带走 ══");
{
  const tmp = makeProbe();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rel-home-"));
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };

  // 制造一个「工作区已删除」状态（未暂存）
  fs.rmSync(path.join(tmp, ".workbuddy", "memory", "old.md"));
  const st = git(["status", "--porcelain"], tmp).stdout;
  assert(st.includes(" D"), "探针状态含「工作区已删除」项");

  // 加一个正常新增，模拟真实发版场景
  fs.writeFileSync(path.join(tmp, "newfile.txt"), "new\n");
  git(["add", "newfile.txt"], tmp);

  const r = run(tmp, ["--no-push", "--no-publish", "--yes"], env);
  // 护栏的警告走 stderr（warn），普通输出走 stdout —— 断言要合并两者
  const out = (r.stdout || "") + (r.stderr || "");

  // 提示是分行打印的，按「包含关键片段」判定而非单行正则
  assert(out.includes("不会") && out.includes("一起提交") && out.includes("删除"),
    "护栏给出了明确提示（不会把删除一起提交）");
  assert(out.includes("已排除"), "护栏报告了排除项数");

  // 关键断言：删除的文件不得出现在提交里，且仍被 git 跟踪
  const committed = git(["show", "--name-only", "--format=", "HEAD"], tmp).stdout;
  assert(!committed.includes("old.md"), "删除的文件未出现在提交内容中");
  const tracked = git(["ls-files"], tmp).stdout;
  assert(tracked.includes("old.md"), "该文件仍被 git 跟踪（删除未被提交）");
  assert(committed.includes("newfile.txt"), "正常新增的文件被提交了");

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(fakeHome, { recursive: true, force: true });
}

console.log("\n══ 3. 幂等：已有 tag 不重复打 ══");
{
  const tmp = makeProbe();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rel-home-"));
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };

  // 第一次：打 tag
  const r1 = run(tmp, ["--no-push", "--no-publish", "--yes"], env);
  assert(r1.stdout.includes("已打注解 tag v1.0.0"), "首次运行打上了 tag v1.0.0");

  // 第二次：应复用
  const r2 = run(tmp, ["--no-push", "--no-publish", "--yes"], env);
  assert(r2.stdout.includes("已存在"), "第二次运行识别出 tag 已存在");
  assert(!r2.stdout.includes("已打注解 tag"), "第二次运行没有重复打 tag");

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(fakeHome, { recursive: true, force: true });
}

console.log("\n══ 4. 令牌缺失时的行为 ══");
{
  const tmp = makeProbe();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "rel-home-"));
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };
  for (const k of ["GITHUB_TOKEN", "GH_TOKEN", "GITEE_TOKEN", "GITCODE_TOKEN"]) delete env[k];

  const r = run(tmp, ["--dry-run"], env);
  assert(r.status === 0, "无令牌时 --dry-run 仍能预演（便于先看计划）");
  assert(r.stdout.includes("未配置"), "预演输出提示令牌未配置");

  // 提交与打 tag 不该被令牌缺失拦住 —— 令牌只影响「发发行版」那一步
  const r2 = run(tmp, ["--no-push", "--no-publish", "--yes"], env);
  assert(r2.status === 0, "无令牌时提交与打 tag 仍正常完成（令牌只影响发版那步）");
  assert(r2.stdout.includes("已打注解 tag"), "无令牌时也打上了 tag");
  const tagged = git(["tag", "--list"], tmp).stdout;
  assert(tagged.includes("v1.0.0"), "tag 确实落在仓库里");

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(fakeHome, { recursive: true, force: true });
}

console.log(failed ? `\n❌ ${failed} 项断言失败` : "\n✅ 全部断言通过");
process.exit(failed ? 1 : 0);

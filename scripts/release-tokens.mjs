/**
 * release-tokens.mjs —— 发行版发布令牌的存储与读取
 *
 * 存储形态：Windows DPAPI（CurrentUser）加密后的 base64，落在用户目录：
 *   ~/.workbuddy/credentials/fpk-release/tokens.enc
 * 旧版明文 tokens.json 只在迁移时读取，成功写入加密文件后立即删除。
 *
 * 为什么加密：
 *   · 令牌等同于账号密码；明文落盘后，任何能读文件的进程都能拿走。
 *   · DPAPI 把解密权限绑定到当前 Windows 用户，密钥由 Windows 管理，
 *     不需要自己保存口令，也不需要额外密钥文件。
 *   · 加密只保护「本机静态文件」；已经出现在聊天/日志里的明文无法被加密撤销，
 *     那种情况仍应在平台吊销轮换。
 *
 * 读取优先级：
 *   1. 环境变量 GITHUB_TOKEN / GH_TOKEN、GITEE_TOKEN、GITCODE_TOKEN
 *   2. 加密令牌文件 tokens.enc
 *   3. 旧版明文 tokens.json（仅迁移用）
 *
 * 安全约定：
 *   · 加密/解密由 powershell.exe 调用 System.Security.Cryptography.ProtectedData 完成，
 *     令牌只经 stdin 传递，不进命令行参数、不打印到日志。
 *   · 文件权限 0600（Windows 上由 ACL 继承）。
 *   · tokenStatus() 只显示「已配置 / 未配置 / 长度」，不显示令牌内容。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CRED_DIR = path.join(os.homedir(), ".workbuddy", "credentials", "fpk-release");
const TOKEN_FILE = path.join(CRED_DIR, "tokens.enc");
const LEGACY_TOKEN_FILE = path.join(CRED_DIR, "tokens.json");

/** 各平台的环境变量名（与 publish-release.mjs 保持一致） */
export const TOKEN_ENV = {
  github: ["GITHUB_TOKEN", "GH_TOKEN"],
  gitee: ["GITEE_TOKEN"],
  gitcode: ["GITCODE_TOKEN"],
};

export const PLATFORM_LABEL = {
  github: "GitHub",
  gitee: "Gitee",
  gitcode: "GitCode",
};

const PS_PROTECT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$data=[Console]::In.ReadToEnd()",
  "$bytes=[Text.Encoding]::UTF8.GetBytes($data)",
  "$enc=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Convert]::ToBase64String($enc)",
].join("; ");

const PS_UNPROTECT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b64=[Console]::In.ReadToEnd().Trim()",
  "$bytes=[Convert]::FromBase64String($b64)",
  "$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Text.Encoding]::UTF8.GetString($plain)",
].join("; ");

function powershell(script, input) {
  if (process.platform !== "win32") {
    throw new Error("令牌加密仅支持 Windows DPAPI（当前平台：" + process.platform + "）");
  }
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
}

function dpapiProtect(plain) {
  return powershell(PS_PROTECT, plain).replace(/^\uFEFF/, "").trim();
}

function dpapiUnprotect(b64) {
  return powershell(PS_UNPROTECT, b64).replace(/^\uFEFF/, "");
}

/** 读取令牌文件；不存在返回 {}；解密失败则明确报错，不静默降级 */
function readTokenFile() {
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const b64 = fs.readFileSync(TOKEN_FILE, "utf8").trim();
      if (!b64) return {};
      const obj = JSON.parse(dpapiUnprotect(b64));
      return obj && typeof obj === "object" ? obj : {};
    }
    if (fs.existsSync(LEGACY_TOKEN_FILE)) {
      const obj = JSON.parse(fs.readFileSync(LEGACY_TOKEN_FILE, "utf8"));
      return obj && typeof obj === "object" ? obj : {};
    }
    return {};
  } catch (e) {
    throw new Error("读取令牌文件失败（加密文件损坏或当前账户无权解密）：" + e.message);
  }
}

function writeTokenFile(obj) {
  const plain = JSON.stringify(obj, null, 2) + "\n";
  const b64 = dpapiProtect(plain);
  fs.mkdirSync(CRED_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, b64 + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch { /* 平台不支持则忽略 */ }
  // 迁移完成：删掉旧明文文件（仅删这一个由本脚本生成的文件）
  if (fs.existsSync(LEGACY_TOKEN_FILE)) fs.unlinkSync(LEGACY_TOKEN_FILE);
}

/** 取某平台的令牌 */
export function getToken(platform) {
  const envNames = TOKEN_ENV[platform] || [];
  for (const name of envNames) {
    const v = process.env[name];
    if (v && v.trim()) return { value: v.trim(), source: `env:${name}` };
  }
  const file = readTokenFile();
  const v = file[platform];
  if (typeof v === "string" && v.trim()) {
    return { value: v.trim(), source: "file" };
  }
  return { value: null, source: "none" };
}

/** 各平台令牌是否已就绪（不暴露内容） */
export function tokenStatus() {
  const out = {};
  for (const plat of Object.keys(TOKEN_ENV)) {
    const t = getToken(plat);
    out[plat] = {
      ready: Boolean(t.value),
      source: t.source,
      length: t.value ? t.value.length : 0,
    };
  }
  return out;
}

/** 写入令牌（落盘即加密） */
export function setToken(platform, token) {
  if (!TOKEN_ENV[platform]) {
    throw new Error(`未知平台：${platform}（可选：${Object.keys(TOKEN_ENV).join(" / ")}）`);
  }
  const t = String(token || "").trim();
  if (!t) throw new Error("令牌为空");

  const file = readTokenFile();
  file[platform] = t;
  file[`${platform}_updated_at`] = new Date().toISOString();
  writeTokenFile(file);

  return { path: TOKEN_FILE, platform, length: t.length };
}

/** 删除某平台令牌 */
export function removeToken(platform) {
  const file = readTokenFile();
  if (!(platform in file)) return { removed: false };
  delete file[platform];
  delete file[`${platform}_updated_at`];
  writeTokenFile(file);
  return { removed: true };
}

export const TOKEN_FILE_PATH = TOKEN_FILE;
export const LEGACY_TOKEN_FILE_PATH = LEGACY_TOKEN_FILE;

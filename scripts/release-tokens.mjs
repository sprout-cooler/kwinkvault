/**
 * release-tokens.mjs —— 发行版发布令牌的存储与读取
 *
 * 为什么放用户目录而不是项目里：
 *   令牌是**账号级**的（同一个 Gitee 账号管 6 个项目），不是项目级的。
 *   放项目里会有两个坏处：① 每个项目都要配一遍；② 一旦误提交就泄露。
 *   放 ~/.workbuddy/credentials/ 下（与既有凭据同目录），项目内不可能收进 git。
 *
 * 读取优先级（后者覆盖前者）：
 *   1. 环境变量 GITHUB_TOKEN / GITEE_TOKEN / GITCODE_TOKEN —— CI 用这个
 *   2. 本模块的令牌文件 —— 本地一键发布用这个
 *
 * 令牌文件格式（JSON）：
 *   { "gitee": "<token>", "gitcode": "<token>", "github": "<token>" }
 *
 * 安全约定：
 *   · 文件权限设为 0600（仅本人可读，Windows 上由 ACL 继承）
 *   · 读取与写入都不打印令牌内容，只显示「已配置 / 未配置 / 长度」
 *   · 令牌文件路径在项目外，不受任何项目的 .gitignore 影响
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CRED_DIR = path.join(os.homedir(), ".workbuddy", "credentials", "fpk-release");
const TOKEN_FILE = path.join(CRED_DIR, "tokens.json");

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

/** 读取令牌文件（不存在返回 {}） */
function readTokenFile() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return {};
    const raw = fs.readFileSync(TOKEN_FILE, "utf8");
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};
  }
}

/**
 * 取某平台的令牌。
 * @returns {{ value: string|null, source: string }}
 *   source 形如 "env:GITEE_TOKEN" / "file" / "none"
 */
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

/**
 * 写入令牌到令牌文件。
 * @param {string} platform  gitee / gitcode / github
 * @param {string} token
 */
export function setToken(platform, token) {
  if (!TOKEN_ENV[platform]) {
    throw new Error(`未知平台：${platform}（可选：${Object.keys(TOKEN_ENV).join(" / ")}）`);
  }
  const t = String(token || "").trim();
  if (!t) throw new Error("令牌为空");

  fs.mkdirSync(CRED_DIR, { recursive: true });
  const file = readTokenFile();
  file[platform] = t;
  file[`${platform}_updated_at`] = new Date().toISOString();

  fs.writeFileSync(TOKEN_FILE, JSON.stringify(file, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  // 显式 chmod（Windows 上是 no-op，POSIX 上确保 0600）
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch { /* 平台不支持则忽略 */ }

  return { path: TOKEN_FILE, platform, length: t.length };
}

/** 删除某平台令牌 */
export function removeToken(platform) {
  const file = readTokenFile();
  if (!(platform in file)) return { removed: false };
  delete file[platform];
  delete file[`${platform}_updated_at`];
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(file, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  return { removed: true };
}

export const TOKEN_FILE_PATH = TOKEN_FILE;

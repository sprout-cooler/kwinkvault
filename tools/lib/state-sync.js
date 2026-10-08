/**
 * 共享的「唯一事实来源 → 产物」同步逻辑。
 *
 * 解决的是同一件事的两个坑：
 *
 * 1. **忘同步**：shared/vault-crypto.js 改完没拷到 app/server/public/lib/crypto.js
 *    或插件 dist/，装机才发现行为不一致。构建脚本一律走本模块，禁止手抄。
 *
 * 2. **纯 JS 加密内核要跟着走**：vault-crypto.js 里有一行占位注释
 *      /* @@INLINE:subtle-shim.js@@ *\/
 *    构建时把 shared/subtle-shim.js 的内容替换进去，产出一个**自包含单文件**。
 *    为什么不把 shim 单独拷一份、在 HTML 里多引一个 <script>：
 *      - 插件 MV3 的 service worker 对外部脚本加载有限制，CSP 更严；
 *      - 多一个文件就多一次「漏拷」的机会（本项目已有前车之鉴）；
 *      - 单文件也让「浏览器 + Node 双端加载同一份源码」变得简单。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SHARED_CRYPTO = "vault-crypto.js";
const SHARED_SHIM = "subtle-shim.js";
const INLINE_MARKER = /^[ \t]*\/\* @@INLINE:subtle-shim\.js@@ \*\/[ \t]*$/m;

/**
 * 读取 shared/ 下的源文件，把 @@INLINE:subtle-shim.js@@ 占位替换为 shim 源码。
 * @param {string} sharedDir  shared 目录绝对路径
 * @returns {Buffer} 可直接写盘的 UTF-8 内容（无 BOM、LF 结尾由调用方保证）
 */
function buildCryptoBundle(sharedDir) {
  const cryptoPath = path.join(sharedDir, SHARED_CRYPTO);
  const shimPath = path.join(sharedDir, SHARED_SHIM);

  if (!fs.existsSync(cryptoPath)) throw new Error(`缺少 ${SHARED_CRYPTO}：${cryptoPath}`);
  if (!fs.existsSync(shimPath)) throw new Error(`缺少 ${SHARED_SHIM}：${shimPath}`);

  let crypto = fs.readFileSync(cryptoPath, "utf8");
  const shim = fs.readFileSync(shimPath, "utf8");

  if (!INLINE_MARKER.test(crypto)) {
    throw new Error(
      `${SHARED_CRYPTO} 里找不到 /* @@INLINE:subtle-shim.js@@ */ 占位行 —— ` +
        `没有它就无法把纯 JS 加密内核打进去，非安全上下文下 WebCrypto 缺失会导致整库不可用。`,
    );
  }

  // 用函数式替换：避免 shim 源码里的 $& / $1 等被当作替换模式解释
  const bundled = crypto.replace(INLINE_MARKER, () => {
    return [
      "/* ── 以下为 shared/subtle-shim.js 的内联副本（构建时自动生成，请勿手改） ── */",
      shim.trim(),
      "/* ── 内联副本结束 ── */",
    ].join("\n");
  });

  assertNoTopLevelCollision(crypto, shim);

  // 统一为 UTF-8 无 BOM + LF（Linux 侧 fpk 包内文件必须如此）
  const normalized = bundled.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  return Buffer.from(normalized, "utf8");
}

/**
 * 内联后两个文件处于**同一个顶层作用域**，重名会互相覆盖 —— 这正是本项目
 * 反复踩到的那一类坑（lib/api.js 与 app.js 撞名导致整页 SyntaxError）。
 *
 * 具体危害：shim 声明 `function hkdf(...)`，vault-crypto 也声明 `hkdf(...)`，
 * 后者覆盖前者 → shim 内部调用自己的 hkdf 时进到 vault-crypto 的实现 →
 * 互相递归 → 创建/解锁保险库时报 "Maximum call stack size exceeded"。
 * 而且**只在浏览器里发作**：Node 单独加载两个文件时作用域是分开的，测不出来。
 *
 * 所以这里硬性拦截。命名约定：shim 侧加 `_` 前缀或语义化前缀（sha256 / aesGcmEncrypt…），
 * vault-crypto 侧对自己的封装用独立名字（hkdfEncKey / hkdfSha256…）。
 */
function assertNoTopLevelCollision(crypto, shim) {
  const collect = (src) => {
    const names = new Set();
    // 只取行首（无缩进）的顶层声明，函数体内的声明不会命中
    const re = /^(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;
    for (const m of src.matchAll(re)) names.add(m[1]);
    return names;
  };
  const a = collect(crypto);
  const b = collect(shim);
  const dup = [...a].filter((n) => b.has(n));
  if (dup.length) {
    throw new Error(
      `shared/vault-crypto.js 与 shared/subtle-shim.js 存在顶层重名，内联后会互相覆盖：${dup.join(", ")}\n` +
        `请给其中一方改名（shim 侧通常加 _ 前缀，或 vault-crypto 侧用更具描述性的名字）。`,
    );
  }
}

/**
 * 把打包好的 crypto bundle 写到目标路径；内容一致时跳过写入并返回 false。
 * @returns {boolean} 是否发生了写入
 */
function syncCryptoBundle(sharedDir, destPath) {
  const buf = buildCryptoBundle(sharedDir);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath) && fs.readFileSync(destPath).equals(buf)) return false;
  fs.writeFileSync(destPath, buf);
  return true;
}

module.exports = { buildCryptoBundle, syncCryptoBundle, SHARED_CRYPTO, SHARED_SHIM, INLINE_MARKER };

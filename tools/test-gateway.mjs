/**
 * 统一网关链路测试 —— 防止「HTML 能开、样式脚本全 404」这类只在真机上暴露的问题复发。
 *
 * 事故回顾（1.0.0）：
 *   app/ui/config 的入口 url 是 `/app/kwinkvault`（官方文档形态，不带尾斜杠）。
 *   index.html 里写的是相对路径 `styles.css` / `lib/api.js`，浏览器以文档所在目录为基准解析，
 *   得到 `/styles.css` / `/lib/api.js` —— 这些请求由飞牛主站接收、不会转发到应用 socket，全部 404。
 *   结果：HTML 显示出来了，但没样式、没脚本，页面只剩一行裸文字和一个「–」占位符。
 *
 *   本地直连测不出来，因为服务端同时接受裸路径（两条都能 200）。所以本测试刻意**按浏览器规则
 *   解析相对 URL**，再断言解析结果必须落在网关前缀内 —— 不依赖真实浏览器，也不起子进程。
 *
 * 用法：
 *   node tools/test-gateway.mjs                                       # 静态检查（始终可跑）
 *   node tools/test-gateway.mjs http://127.0.0.1:8787/app/kwinkvault   # 追加活体端到端检查
 *   node tools/test-gateway.mjs http://127.0.0.1:8899/app/kwinkvault   # 走 fake-gateway 更接近真机
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const UI_CONFIG = path.join(ROOT, "kwinkvault", "app", "ui", "config");
const PUBLIC_DIR = path.join(ROOT, "kwinkvault", "app", "server", "public");
const INDEX = path.join(PUBLIC_DIR, "index.html");

const LIVE_BASE = process.argv[2] || "";
const SITE = "http://nas.local"; // 站点根，用于模拟浏览器相对路径解析

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${extra !== undefined ? " —— " + JSON.stringify(extra).slice(0, 400) : ""}`);
  }
}
function skip(name, why) {
  skipped++;
  console.log(`  ⏭️  ${name}（${why}）`);
}

/* ---------- 事实来源：app/ui/config 的 gatewayPrefix ---------- */

const uiConfig = JSON.parse(fs.readFileSync(UI_CONFIG, "utf8"));
const entryId = Object.keys(uiConfig[".url"])[0];
const entry = uiConfig[".url"][entryId];
const PREFIX = String(entry.gatewayPrefix).replace(/\/+$/, "");
const ENTRY_URL = String(entry.url);
const indexHtml = fs.readFileSync(INDEX, "utf8");

/** 抹掉 <base> 标签本身，避免它被当成待抓取的资源 */
function stripBaseTag(html) {
  return html.replace(/<base\s+href="[^"]*"\s*\/?>/i, "");
}

/** 抽取 HTML 中的外部引用；跳过锚点、外链与 data: */
function extractRefs(html) {
  const out = [];
  const re = /\b(?:src|href)\s*=\s*"([^"]*)"/gi;
  let m;
  while ((m = re.exec(stripBaseTag(html)))) {
    const v = m[1].trim();
    if (!v || v.startsWith("#")) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(v)) continue; // http:// 或 //
    if (/^(?:data|mailto|javascript|blob):/i.test(v)) continue;
    out.push(v);
  }
  return out;
}

/* ---------- 按浏览器规则解析（含 <base> 语义） ---------- */

const baseMatch = indexHtml.match(/<base\s+href="([^"]*)"\s*\/?>/i);
const baseHref = baseMatch ? baseMatch[1] : "";
const DOC_URL = new URL(SITE + ENTRY_URL); // 飞牛 iframe 的真实文档地址（无尾斜杠）

/** 复刻浏览器：先拿 <base href> 对文档 URL 求绝对地址，再用它解析相对引用 */
function browserResolve(ref, base) {
  const effective = base ? base : DOC_URL;
  return new URL(ref, effective);
}
const EFFECTIVE_BASE = baseHref ? new URL(baseHref, DOC_URL) : DOC_URL;

/** 解析结果 -> 本地磁盘文件；不在应用前缀内或越界返回 null */
function toDiskFile(absPathname) {
  if (!absPathname.startsWith(PREFIX + "/")) return null;
  const rel = absPathname.slice(PREFIX.length + 1);
  const abs = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!abs.startsWith(path.normalize(PUBLIC_DIR + path.sep))) return null;
  return abs;
}

const MIME_BY_EXT = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

/* ================= 阶段 1：静态检查 ================= */

console.log(`\n【阶段 1】静态检查`);
console.log(`  事实来源 app/ui/config：entryId=${entryId} gatewayPrefix=${PREFIX} url=${ENTRY_URL}`);

check("入口 ID 以应用名开头", entryId.startsWith("kwinkvault."), entryId);
check("入口 url 与 gatewayPrefix 一致", ENTRY_URL === PREFIX, { ENTRY_URL, PREFIX });

check("index.html 声明了 <base href>", !!baseMatch, { baseHref });
check("base href 以 / 结尾（否则相对路径会少一层）", baseHref.endsWith("/"), baseHref);
check("base href 与 app/ui/config 的 gatewayPrefix 一致", baseHref === PREFIX + "/", {
  baseHref,
  expect: PREFIX + "/",
});

// <base> 只对文档中位于它之后的 URL 生效，顺序错了等于没写
const baseAt = indexHtml.search(/<base\s/i);
const firstUrlAttr = indexHtml.search(/\b(?:src|href)\s*=\s*"/i);
check("<base> 出现在第一个 URL 属性之前", baseAt !== -1 && baseAt < firstUrlAttr, { baseAt, firstUrlAttr });

const refs = extractRefs(indexHtml);
check("解析到外部引用", refs.length > 0, { count: refs.length });

const escaped = [];
const missing = [];
for (const ref of refs) {
  const abs = browserResolve(ref, EFFECTIVE_BASE);
  const disk = toDiskFile(abs.pathname);
  if (!disk) escaped.push({ ref, resolved: abs.pathname });
  else if (!fs.existsSync(disk)) missing.push({ ref, resolved: abs.pathname });
}
check(`全部 ${refs.length} 个引用按浏览器规则解析后落在 ${PREFIX}/ 内`, escaped.length === 0, escaped);
check("引用对应的文件在 public/ 下真实存在", missing.length === 0, missing);

// 自检：确认本测试抓得到「相对路径逃出前缀」这类问题
const usesAbsoluteRefs = refs.every((r) => new URL(r, DOC_URL).pathname.startsWith(PREFIX + "/"));
if (usesAbsoluteRefs) {
  console.log("  ℹ️  引用本身已是绝对前缀路径，<base> 作为第二道防线保留");
} else {
  const wouldEscape = refs
    .map((r) => browserResolve(r, DOC_URL).pathname)
    .filter((p) => !p.startsWith(PREFIX + "/"));
  check(
    `自检：若无 <base>，${wouldEscape.length} 个引用会逃出前缀（证明该防线必需）`,
    wouldEscape.length > 0,
    wouldEscape,
  );
}

// 样式表内部 url() 同样不能逃出前缀
const cssPath = path.join(PUBLIC_DIR, "styles.css");
if (fs.existsSync(cssPath)) {
  const css = fs.readFileSync(cssPath, "utf8");
  const cssRefs = [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)]
    .map((m) => m[1].trim())
    .filter((v) => v && !/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(v) && !/^data:/i.test(v));
  const bad = cssRefs.filter(
    (r) => !new URL(r, new URL(SITE + PREFIX + "/styles.css")).pathname.startsWith(PREFIX + "/"),
  );
  check(`styles.css 内 ${cssRefs.length} 个 url() 均在前缀内`, bad.length === 0, bad);
} else {
  skip("styles.css url() 检查", "文件不存在");
}

/* ================= 阶段 1b：前端脚本全局作用域检查 ================= */

// 本页用的是「多个经典 <script>」而不是 ES Module，所有脚本共享同一个全局词法作用域。
// 于是某个 lib 里顶层的 `function api` 会和 app.js 顶层的 `const { api } = ...` 撞名，
// 浏览器在**解析阶段**就抛 SyntaxError: Identifier 'api' has already been declared，
// app.js 整体不执行，页面只剩一个带样式的空壳（资源全 200，看不出问题）。
//
// 检查办法：按 index.html 的加载顺序把脚本拼成一份，交给 vm 只做编译、不执行。
// 编译期就能报出重名，既不需要 DOM 桩，也不受 app.js 里大量 $("#x").addEventListener 影响。

console.log(`\n【阶段 1b】前端脚本全局作用域检查`);

const scriptSrcs = [...indexHtml.matchAll(/<script\s+src="([^"]+)"/gi)].map((m) => m[1]);
check("index.html 引用了脚本", scriptSrcs.length > 0, { scriptSrcs });

const scriptBodies = [];
let readFailed = null;
for (const rel of scriptSrcs) {
  const file = path.join(PUBLIC_DIR, rel);
  if (!fs.existsSync(file)) {
    readFailed = { rel, reason: "文件不存在" };
    break;
  }
  scriptBodies.push(fs.readFileSync(file, "utf8"));
}
check("全部脚本文件可读", readFailed === null, readFailed);

if (readFailed === null) {
  let syntaxError = null;
  try {
    // 拼接后用 ; 分隔，避免上一个文件末尾缺分号把下一个文件吞掉
    new vm.Script(scriptBodies.join("\n;\n"), { filename: "combined-web-scripts.js" });
  } catch (e) {
    syntaxError = `${e.name}: ${e.message}`;
  }
  check("合并后无全局重名 / 语法错误（等价于浏览器能否跑起来）", syntaxError === null, syntaxError);
}



/* ================= 阶段 2：活体检查（可选） ================= */

console.log(`\n【阶段 2】活体检查${LIVE_BASE ? "（" + LIVE_BASE + "）" : ""}`);

const GW_HEADERS = {
  "X-Trim-Userid": "1000",
  "X-Trim-Username": "admin",
  "X-Trim-Isadmin": "true",
};

async function get(url) {
  const res = await fetch(url, { headers: GW_HEADERS, redirect: "manual" });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: String(res.headers.get("content-type") || ""), buf };
}

if (!LIVE_BASE) {
  skip(
    "活体检查",
    "未提供 baseUrl；先起服务再运行：node tools/test-gateway.mjs http://127.0.0.1:8787/app/kwinkvault",
  );
} else {
  try {
    const base = new URL(LIVE_BASE);
    const livePrefix = base.pathname.replace(/\/+$/, "");
    const apiRoot = base.origin + livePrefix;

    const page = await get(base.href);
    check("入口 URL 返回 200", page.status === 200, { status: page.status });
    check("入口返回 HTML", page.type.includes("text/html"), page.type);

    const liveHtml = page.buf.toString("utf8");
    const liveBase = (liveHtml.match(/<base\s+href="([^"]*)"/i) || [])[1] || "";
    check(`服务端注入的 <base href> == ${livePrefix}/`, liveBase === livePrefix + "/", {
      liveBase,
      expect: livePrefix + "/",
    });

    const liveBaseUrl = liveBase ? new URL(liveBase, base) : base;
    const liveRefs = extractRefs(liveHtml);
    const bad = [];
    for (const ref of liveRefs) {
      const abs = new URL(ref, liveBaseUrl);
      const r = await get(abs.href);
      const want = MIME_BY_EXT[path.extname(abs.pathname).toLowerCase()] || "";
      if (r.status !== 200) bad.push({ ref, path: abs.pathname, status: r.status });
      else if (want && !r.type.includes(want)) bad.push({ ref, path: abs.pathname, type: r.type, want });
    }
    check(`全部 ${liveRefs.length} 个资源经网关可取（状态码 + Content-Type）`, bad.length === 0, bad);

    // 内容与磁盘逐字节比对：确认没有任何一个请求被 SPA 兜底成 index.html
    const contentBad = [];
    for (const ref of liveRefs) {
      const abs = new URL(ref, liveBaseUrl);
      const rel = abs.pathname.slice(livePrefix.length + 1);
      const disk = path.join(PUBLIC_DIR, rel);
      if (!fs.existsSync(disk)) continue;
      const r = await get(abs.href);
      const a = fs.readFileSync(disk);
      const b = r.buf;
      if (a.length !== b.length || !a.equals(b)) contentBad.push(ref);
    }
    check(`全部资源内容与磁盘逐字节一致（无兜底页冒充）`, contentBad.length === 0, contentBad);

    const health = await get(apiRoot + "/api/health");
    let healthJson = null;
    try {
      healthJson = JSON.parse(health.buf.toString("utf8"));
    } catch (e) {
      /* ignore */
    }
    check(
      "GET /api/health 经网关返回 JSON",
      health.status === 200 && health.type.includes("application/json"),
      { status: health.status, type: health.type },
    );
    check("/api/health 带 version 字段", !!(healthJson && healthJson.version), healthJson);

    const nope = await get(apiRoot + "/api/definitely-not-a-route");
    check(
      "未知 API 返回 JSON 404（不是 HTML 兜底）",
      nope.status === 404 && nope.type.includes("application/json"),
      { status: nope.status, type: nope.type },
    );

    // 裸路径（不带前缀）在与应用直连时可用；若前面还架着网关，网关会先把它 404 掉，属正常
    const bare = await get(base.origin + "/api/health");
    if (bare.status === 200) {
      check("裸 /api/health（不带前缀）同样可用", bare.type.includes("application/json"), { type: bare.type });
    } else {
      skip(
        "裸 /api/health（不带前缀）",
        `baseUrl 前面有网关（返回 ${bare.status}），裸路径不归应用处理；直连应用时运行本项才有意义`,
      );
    }
  } catch (e) {
    failed++;
    console.log(`  ❌ 活体检查异常：${e.message}`);
  }
}

console.log(`\n网关链路测试：${passed} 通过 / ${failed} 失败 / ${skipped} 跳过`);
process.exit(failed === 0 ? 0 : 1);

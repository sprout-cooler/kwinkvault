/**
 * 浏览器插件「检查更新」E2E —— 真实 Chromium 加载插件解包目录，实测：
 *   1. 后台确实注册了扩展图标右键「检查更新」并注册了点击处理
 *   2. 一次真实的检查流程（runUpdateCheck）会打开扩展内结果页，并把状态带过去
 *   3. 网络失败 / 非 2xx / 非 JSON / 404 / 无插件包 五种降级都折叠成 ok:false + 仓库地址
 *   4. 结果页三态文案与「复制地址」反馈
 *
 * 用法：node tools/test-extension-update.mjs
 * 与 tools/verify-extension-zip.mjs 的分工：那个校验「包里有什么」，这个校验「装上后真的能用」。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "extension", "dist", "chrome");

let passed = 0;
let failed = 0;
const ok = (m) => { passed++; console.log("  ✅ " + m); };
const bad = (m) => { failed++; console.log("  ❌ " + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_ENTRY,
    path.join(os.homedir(), ".workbuddy", "binaries", "node", "workspace", "browser-test", "node_modules", "playwright", "index.mjs"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      return await import("file://" + c.replace(/\\/g, "/"));
    } catch (e) {
      /* 试下一个 */
    }
  }
  try {
    return await import("playwright");
  } catch (e) {
    console.error("未找到 playwright。请设置 PLAYWRIGHT_ENTRY=<...>/playwright/index.mjs");
    process.exit(2);
  }
}

/** 定位已下载的完整 Chromium（headless shell 不加载扩展，必须用完整二进制 + 新 headless） */
function findChromium() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const root = path.join(process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), "AppData", "Local", "ms-playwright"));
  if (!fs.existsSync(root)) return undefined;
  for (const d of fs.readdirSync(root).filter((x) => x.startsWith("chromium-")).sort().reverse()) {
    for (const rel of ["chrome-win64/chrome.exe", "chrome-win/chrome.exe", "chrome-linux/chrome"]) {
      const p = path.join(root, d, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

if (!fs.existsSync(path.join(DIST, "manifest.json"))) {
  console.error(`缺少解包目录：${DIST}，请先运行 node extension/build.js`);
  process.exit(2);
}

const pw = await loadPlaywright();
const { chromium } = pw;
const executablePath = findChromium();
if (!executablePath) {
  console.error("未找到完整 Chromium（headless shell 不支持扩展）");
  process.exit(2);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-upd-"));
const context = await chromium.launchPersistentContext(userDataDir, {
  headless: true,
  executablePath,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--no-first-run", "--no-sandbox"],
});

try {
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  console.log(`扩展已加载：${extId}\n`);

  /* ── 1. 背景侧接线 ── */
  console.log("== 后台接线 ==");
  const bg = await sw.evaluate(() => ({
    version: chrome.runtime.getManifest().version,
    hasUpdateApi: typeof self.VaultUpdate === "object" && typeof self.VaultUpdate.runUpdateCheck === "function",
    hasMenus: !!chrome.contextMenus && typeof chrome.contextMenus.onClicked?.addListener === "function",
    permissions: chrome.runtime.getManifest().permissions || [],
  }));
  check(bg.version === "1.3.8", `manifest 版本为 ${bg.version}`);
  check(bg.hasUpdateApi, "SW 内可访问 self.VaultUpdate.runUpdateCheck");
  check(bg.hasMenus, "SW 内 contextMenus.onClicked 可用（右键入口前置条件）");
  check(bg.permissions.includes("contextMenus"), "manifest 声明 contextMenus");

  /* ── 2. 版本比较与附件名规则（与档案库同一条实现） ── */
  console.log("\n== 版本比较规则 ==");
  const rules = await sw.evaluate(() => {
    const u = self.VaultUpdate;
    return {
      cases: [["1.0.10", "1.0.9", 1], ["1.3.8", "1.3.8", 0], ["1.2.13", "1.3.8", -1], [" v1.3.8 ", "1.3.8", 0], ["V2.0.0", "1.9.9", 1]]
        .map(([a, b, want]) => ({ a, b, want, got: u.compareVersion(a, b) })),
      asset: u.pluginVersionOfAsset("kwinkvault-chrome-1.3.7_20261218.zip"),
      fpk: u.pluginVersionOfAsset("kwinkvault_1.2.13_all_20261218_1.fpk"),
    };
  });
  const badCases = rules.cases.filter((c) => c.got !== c.want);
  check(badCases.length === 0, `5 组版本比较边界全部符合服务端同一规则${badCases.length ? "：" + JSON.stringify(badCases) : ""}`);
  check(rules.asset === "1.3.7", "从附件名取插件版本");
  check(rules.fpk === "", "应用 fpk 附件名不被当成插件版本");

  /* ── 3. 五种降级分支 ── */
  console.log("\n== 网络降级 ==");
  const degrade = await sw.evaluate(async () => {
    const u = self.VaultUpdate;
    const orig = self.fetch;
    const run = async (fake) => {
      self.fetch = fake;
      try { return await u.checkLatest("1.3.8"); } finally { self.fetch = orig; }
    };
    const out = {};
    out.networkErr = await run(() => Promise.reject(new Error("network down")));
    out.status500 = await run(() => Promise.resolve(new Response("oops", { status: 500 })));
    out.notJson = await run(() => Promise.resolve(new Response("<html>not json</html>", { status: 200 })));
    out.notFound = await run(() => Promise.resolve(new Response("{}", { status: 404 })));
    out.noAsset = await run(() => Promise.resolve(new Response(JSON.stringify({ tag_name: "v9.9.9", assets: [] }), { status: 200 })));
    return out;
  });
  check(degrade.networkErr.ok === false && degrade.networkErr.reason === "network", "网络不可达 → ok:false / reason=network");
  check(degrade.status500.ok === false, "非 2xx（500）→ 降级为 ok:false");
  check(degrade.notJson.ok === false, "非 JSON 响应 → 降级为 ok:false");
  check(degrade.notFound.reason === "no-release", "404 → reason=no-release");
  check(degrade.noAsset.reason === "no-asset", "最新发行版没有插件包 → reason=no-asset");
  check(
    [degrade.networkErr, degrade.status500, degrade.notJson, degrade.notFound, degrade.noAsset].every((r) => /gitee\.com/.test(r.releaseUrl || "")),
    "五种降级都带可跳转的仓库地址",
  );

  /* ── 4. 一次真实检查 → 打开结果页 ── */
  console.log("\n== 真实检查 → 结果页 ==");
  const pagePromise = context.waitForEvent("page", { timeout: 20000 });
  await sw.evaluate(() => self.VaultUpdate.runUpdateCheck());
  const page = await pagePromise;
  await page.waitForLoadState("domcontentloaded");
  const pageUrl = page.url();
  check(/update\/index\.html\?state=/.test(pageUrl), `检查后打开扩展内结果页（${pageUrl.replace(extId, "<id>").slice(0, 90)}…）`);
  const stateText = await page.textContent("#state");
  check(/已是最新版本|发现新版本 v/.test(stateText), `结果页给出明确结论（${stateText.trim()}）`);
  check((await page.textContent("#cur2")).startsWith("v1.3.8"), "结果页显示当前版本 v1.3.8");
  check(/gitee\.com/.test(await page.textContent("#url")), "结果页给出可去的仓库地址");
  await page.click("#copy");
  await page.waitForTimeout(400);
  const copyText = (await page.textContent("#copy")).trim();
  check(/已复制|复制失败/.test(copyText), `复制地址有明确反馈（${copyText}）`);

  /* ── 5. 结果页三态（含降级态） ── */
  console.log("\n== 结果页三态 ==");
  const base = `chrome-extension://${extId}/update/index.html`;
  await page.goto(`${base}?state=available&current=1.3.7&latest=1.3.8&url=${encodeURIComponent("https://gitee.com/x/y/releases")}`);
  check(/发现新版本 v1\.3\.8/.test(await page.textContent("#state")), "available：发现新版本");
  check((await page.textContent("#latest")) === "v1.3.8", "available：最新版本显示正确");

  await page.goto(`${base}?state=failed&current=1.3.8&reason=network&message=${encodeURIComponent("无法连接更新服务（boom）。")}`);
  check((await page.textContent("#state")).includes("暂时无法检查更新，可直接去仓库查看"), "failed：给出降级文案");
  check((await page.textContent("#latest")) === "—", "failed：最新版本显示为 —，不编造版本号");
  check((await page.textContent("#tip")).includes("无法连接更新服务"), "failed：如实展示失败原因");
  check((await page.textContent("#url")).includes("gitee.com"), "failed：仍给出可去的仓库地址");

  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.waitForTimeout(200);
  check(errs.length === 0, errs.length ? `结果页 JS 异常：${errs.join(" | ")}` : "无页面 JS 异常");
} finally {
  await context.close();
}

console.log(`\n${failed ? "❌" : "✅"} 检查更新 E2E：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);

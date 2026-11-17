/**
 * 真实浏览器渲染验证 —— 经 fake-gateway 打开应用，确认样式与脚本真的加载并执行。
 *
 * 用法（需先起服务与假网关）：
 *   node tools/browser-verify.mjs [url] [截图输出路径]
 * 默认 url = http://127.0.0.1:8899/app/kwinkvault
 *
 * ═══════════ 必须同时跑「回环地址」和「局域网 IP」两遍 ═══════════
 *
 * 这不是可选的加严，而是本项目踩过的最大盲区：
 *
 *   `crypto.subtle` 与 `crypto.randomUUID` 都只在**安全上下文**存在。
 *   浏览器把 `localhost` / `127.0.0.1` 当作可信来源 —— 即使走 HTTP 也有这两个 API。
 *   所以只测回环地址时，「加密内核缺失」这类问题永远测不出来。
 *
 *   而飞牛桌面是用 iframe 打开的，入口是 `http://<NAS-IP>:5666/app/kwinkvault`：
 *   非 HTTPS、非回环 → isSecureContext=false → crypto.subtle=undefined
 *   → 一点「创建保险库」就抛 Cannot read properties of undefined (reading 'importKey')
 *
 * 复现真机的起法：
 *   node kwinkvault/app/server/server.js            （加 HOST=0.0.0.0）
 *   node tools/fake-gateway.mjs --host=0.0.0.0
 *   node tools/browser-verify.mjs http://<局域网IP>:8899/app/kwinkvault
 *
 * 与 tools/test-gateway.mjs 的区别：那个按浏览器规则做静态解析，快且零依赖；
 * 这个真的跑一次 Chromium，能抓到「资源 200 了但 JS 运行时抛错」这类问题。
 * 需要 playwright（不在项目依赖内，属开发期可选工具）：
 *   cd <任意目录> && npm i playwright && npx playwright install chromium
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const URL_ARG = process.argv[2] || "http://127.0.0.1:8899/app/kwinkvault";
const SHOT = process.argv[3] || path.join(HERE, "..", "docs", "ui-verify.png");

/** 当前访问的是不是非安全上下文（需要跑纯 JS 加密内核） */
const TARGET_HOST = (() => {
  try {
    return new URL(URL_ARG).hostname;
  } catch (e) {
    return "";
  }
})();
const IS_LOOPBACK = TARGET_HOST === "127.0.0.1" || TARGET_HOST === "localhost" || TARGET_HOST === "::1";

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${extra !== undefined ? " —— " + JSON.stringify(extra).slice(0, 400) : ""}`);
  }
}

/**
 * 解析 playwright 模块位置。
 * 项目本身零依赖，playwright 只作为开发期可选工具装在项目之外，
 * 所以不能靠 NODE_PATH（ESM 不认），这里显式列候选路径。
 * 也可以直接用环境变量指定：PLAYWRIGHT_ENTRY=<...>/playwright/index.mjs
 */
async function loadPlaywright() {
  const os = await import("node:os");
  const { pathToFileURL } = await import("node:url");
  const candidates = [
    process.env.PLAYWRIGHT_ENTRY || "",
    path.join(os.homedir(), ".workbuddy", "binaries", "node", "workspace", "browser-test", "node_modules", "playwright", "index.mjs"),
  ].filter(Boolean);

  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      return await import(pathToFileURL(c).href);
    } catch (e) {
      /* 继续试下一个 */
    }
  }
  try {
    return await import("playwright");
  } catch (e) {
    return null;
  }
}

const pw = await loadPlaywright();
if (!pw) {
  console.error("未找到 playwright。请先：npm i playwright && npx playwright install chromium");
  console.error("或用 PLAYWRIGHT_ENTRY=<...>/playwright/index.mjs 指定路径");
  process.exit(2);
}
const { chromium } = pw;

console.log(`\n【浏览器验证】${URL_ARG}`);
if (IS_LOOPBACK) {
  console.log(
    "  ⚠️ 目标为回环地址：crypto.subtle 一定存在，**测不到装机后的非安全上下文问题**。\n" +
      "     请另跑一遍局域网地址（需 server 与 fake-gateway 加 --host=0.0.0.0）：\n" +
      "       node tools/browser-verify.mjs http://<本机局域网IP>:8899/app/kwinkvault",
  );
}

const browser = await chromium.launch({ args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1180, height: 780 }, ignoreHTTPSErrors: true });
const page = await ctx.newPage();

/** 当前没有被 hidden 的视图 id 列表 */
async function currentViews(p) {
  return p.evaluate(() =>
    ["view-noauth", "view-setup", "view-unlock", "view-recover", "view-vault", "view-settings"].filter(
      (id) => document.getElementById(id) && !document.getElementById(id).hasAttribute("hidden"),
    ),
  );
}

const consoleErrors = [];
const failedRequests = [];
const badResponses = [];
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
});
page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
page.on("requestfailed", (r) => failedRequests.push({ url: r.url(), err: r.failure() && r.failure().errorText }));
page.on("response", (r) => {
  if (r.status() >= 400) badResponses.push({ url: r.url(), status: r.status() });
});

await page.goto(URL_ARG, { waitUntil: "networkidle", timeout: 30000 });

const title = await page.title();
check("页面标题正确", title.includes("密码保险库"), title);

/* --- 安全上下文与加密后端 ---
   这是最关键的一组断言：装机后 crypto.subtle / crypto.randomUUID 可能不存在，
   必须确认加密内核自动降级、且页面如实反映了当前后端。 */
const secCtx = await page.evaluate(() => ({
  isSecureContext: window.isSecureContext,
  hasSubtle: !!(window.crypto && window.crypto.subtle),
  hasRandomUUID: !!(window.crypto && typeof window.crypto.randomUUID === "function"),
  hasVC: !!window.VaultCrypto,
  vcHasNative: window.VaultCrypto ? window.VaultCrypto.hasNative : null,
  vcUsingFallback: window.VaultCrypto ? window.VaultCrypto.usingFallback : null,
  backendName: window.VaultCrypto ? window.VaultCrypto.backendName : null,
}));
console.log(
  `  ℹ️  安全上下文：isSecureContext=${secCtx.isSecureContext} ` +
    `subtle=${secCtx.hasSubtle} randomUUID=${secCtx.hasRandomUUID} ` +
    `后端=${secCtx.backendName}`,
);

check("加密模块已加载", secCtx.hasVC);
check(
  "加密后端与安全上下文匹配（安全上下文走原生，否则走纯 JS 兜底）",
  secCtx.hasVC && secCtx.vcHasNative === secCtx.hasSubtle,
  secCtx,
);
if (IS_LOOPBACK) {
  check("回环地址应处于安全上下文（crypto.subtle 可用）", secCtx.hasSubtle, secCtx);
} else {
  check(
    "非回环 HTTP 下已自动启用纯 JS 加密内核（这正是装机时的真实场景）",
    secCtx.hasVC && secCtx.vcUsingFallback === !secCtx.hasSubtle,
    secCtx,
  );
}

/* --- 资源加载 --- */
check("没有加载失败的请求", failedRequests.length === 0, failedRequests);
check("没有任何 4xx/5xx 响应", badResponses.length === 0, badResponses);

/* --- CSS 真的生效（裸 HTML 时 header 不会带 padding / 图标不会带尺寸约束） --- */
const brandCss = await page.evaluate(() => {
  const el = document.querySelector(".brand");
  if (!el) return null;
  const s = getComputedStyle(el);
  return {
    display: s.display,
    gap: s.gap,
    bg: getComputedStyle(document.body).backgroundColor,
    bgImage: s.backgroundImage,
  };
});
check(".brand 存在且样式已应用（display:flex）", !!(brandCss && brandCss.display === "flex"), brandCss);

const pillCss = await page.evaluate(() => {
  const el = document.getElementById("sync-status");
  if (!el) return null;
  const s = getComputedStyle(el);
  return { borderRadius: s.borderRadius, padding: s.padding, cls: el.className };
});
check(
  "#sync-status 拿到 .pill 样式（圆角 > 0）",
  !!(pillCss && pillCss.borderRadius && pillCss.borderRadius !== "0px"),
  pillCss,
);

/* --- 图片真的解码成功（破图时 naturalWidth 为 0） --- */
const imgOk = await page.evaluate(() => {
  const imgs = [...document.querySelectorAll("img")];
  return imgs.map((i) => ({ src: i.getAttribute("src"), complete: i.complete, naturalWidth: i.naturalWidth }));
});
check(
  "页面图片全部解码成功（无破图）",
  imgOk.length > 0 && imgOk.every((i) => i.naturalWidth > 0),
  imgOk,
);

/* --- JS 真的执行到渲染视图（裸 HTML 时所有 section 都是 hidden） --- */
const visible = await page.evaluate(() => {
  const ids = ["view-noauth", "view-setup", "view-unlock", "view-recover", "view-vault", "view-settings"];
  return ids
    .map((id) => {
      const el = document.getElementById(id);
      if (!el) return { id, exists: false, hidden: null };
      return { id, exists: true, hidden: el.hasAttribute("hidden") };
    })
    .filter((v) => v.exists);
});
const shown = visible.filter((v) => !v.hidden).map((v) => v.id);check("至少有一个视图被显示出来（说明 app.js 已执行）", shown.length >= 1, { visible, shown });

/* --- hidden 必须真的不渲染，也不能挡住点击 ---
   踩过的坑：#modal-root 在 CSS 里设了 display:grid，盖掉了默认样式表的 [hidden]{display:none}，
   于是那层空遮罩铺满视口、吃掉全部点击 —— 页面看着正常但点哪儿都没反应。 */
const hiddenLeaks = await page.evaluate(() => {
  return [...document.querySelectorAll("[hidden]")]
    .map((el) => ({
      sel: el.id ? "#" + el.id : el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ")[0] : ""),
      display: getComputedStyle(el).display,
      box: el.getBoundingClientRect().height,
    }))
    .filter((v) => v.display !== "none");
});
check("所有 [hidden] 元素计算样式均为 display:none", hiddenLeaks.length === 0, hiddenLeaks);

// 逐一点击可见的按钮，确认没有透明层拦截（Playwright 会因拦截而超时）
const clickBlocked = [];
for (const sel of ["#btn-retry", "#su-create", "#un-go"]) {
  const el = page.locator(sel);
  if (!(await el.count())) continue;
  const box = await el.boundingBox();
  if (!box) continue; // 不可见，跳过
  const top = await page.evaluate(
    ({ x, y, s }) => {
      const hit = document.elementFromPoint(x, y);
      return { tag: hit && hit.tagName, id: hit && hit.id, self: !!(hit && hit.closest(s)) };
    },
    { x: box.x + box.width / 2, y: box.y + box.height / 2, s: sel },
  );
  if (!top.self) clickBlocked.push({ sel, top });
}
check("可见按钮的命中测试全部落在自身（无遮罩拦截）", clickBlocked.length === 0, clickBlocked);

check("无控制台报错", consoleErrors.length === 0, consoleErrors);

/* --- 截图 --- */
fs.mkdirSync(path.dirname(SHOT), { recursive: true });
await page.screenshot({ path: SHOT, fullPage: false });
console.log(`  📸 截图已保存：${SHOT}`);

/* --- 附：走一遍真实交互，确认前端不是「只是能渲染」--- */
const TEST_PW = process.env.VAULT_TEST_PASSWORD || "Correct-Horse-Battery-9!";
const shownNow = await currentViews(page);
let mode = null;
if (shownNow.includes("view-setup")) mode = "fresh";
else if (shownNow.includes("view-unlock")) mode = "existing";

if (mode === "fresh" || mode === "existing") {
  console.log(`\n【交互冒烟】${mode === "fresh" ? "创建保险库 → 保存恢复码" : "解锁既有保险库"} → 新建条目 → 刷新`);

  if (mode === "fresh") {
    await page.fill("#su-pw", TEST_PW);
    await page.fill("#su-pw2", TEST_PW);
    await page.check("#su-ack");
    await page.click("#su-create");

    // 1) 恢复码弹窗：必须出现，且要先逼用户确认才能进保险库
    let recoveryOk = false;
    try {
      await page.waitForSelector("#rk-code", { state: "visible", timeout: 90000 });
      recoveryOk = true;
    } catch (e) {
      /* 下面统一断言 */
    }
    check("创建后先弹出恢复码（PBKDF2 310k 派生 + 入库完成）", recoveryOk, await page.textContent("#su-err"));

    if (recoveryOk) {
      const code = (await page.textContent("#rk-code")).trim();
      check(
        "恢复码格式为 8 组 4 字符（Crockford Base32）",
        /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/.test(code),
        code,
      );
      check("未确认前「继续」按钮为禁用态（强制用户先保存）", await page.isDisabled("#rk-done"));
      await page.screenshot({ path: SHOT.replace(/\.png$/, "-recovery.png") });

      await page.check("#rk-ack");
      await page.click("#rk-done");
    }
  } else {
    await page.fill("#un-pw", TEST_PW);
    await page.click("#un-go");
  }

  // 2) 进入保险库
  let inVault = false;
  try {
    await page.waitForSelector("#view-vault", { state: "visible", timeout: 60000 });
    inVault = true;
  } catch (e) {
    /* 下面统一断言 */
  }
  check("进入保险库视图", inVault, {
    err: await page.textContent(mode === "fresh" ? "#su-err" : "#un-err").catch(() => ""),
  });

  if (inVault) {
    check("#modal-root 已关闭（不再挡点击）", (await page.getAttribute("#modal-root", "hidden")) !== null);
    check("顶部出现「锁定」按钮", await page.isVisible("#btn-lock"));

    const countBefore = Number(((await page.textContent("#list-foot")) || "").match(/共\s*(\d+)\s*条/)?.[1] || 0);

    // 3) 新建一条记录
    await page.click("#btn-new");
    await page.waitForSelector("#e-title", { state: "visible", timeout: 10000 });
    const title = "示例站点-" + Date.now().toString(36);
    await page.fill("#e-title", title);
    await page.fill("#e-user", "alice@example.com");
    if (await page.locator("#e-pass").count()) await page.fill("#e-pass", "S3cret-Pa55!");
    await page.fill("#e-url", "https://example.com/login");
    await page.click("#e-save");

    let listed = false;
    try {
      await page.waitForFunction((t) => document.querySelector("#list")?.textContent.includes(t), title, {
        timeout: 20000,
      });
      listed = true;
    } catch (e) {
      /* 下面统一断言 */
    }
    check("新建的记录出现在左侧列表", listed, (await page.textContent("#list"))?.slice(0, 200));
    const footAfter = (await page.textContent("#list-foot")) || "";
    const countAfter = Number(footAfter.match(/共\s*(\d+)\s*条/)?.[1] || 0);
    check(`底部计数从 ${countBefore} 增至 ${countBefore + 1}`, countAfter === countBefore + 1, footAfter);

    await page.screenshot({ path: SHOT.replace(/\.png$/, "-vault.png") });

    // 4) 刷新后的行为：设计上是 sessionStorage 缓存 vaultKey、15 分钟内免解锁（不是明文落盘）
    await page.reload({ waitUntil: "networkidle" });
    const afterReload = await currentViews(page);
    check(
      "刷新后仍在保险库（sessionStorage 15 分钟免解锁，设计如此）",
      afterReload.includes("view-vault"),
      { afterReload },
    );
    const cachedAfterReload = await page.evaluate(() => !!sessionStorage.getItem("kwinkvault.vk"));
    check("免解锁靠 sessionStorage 的 vaultKey，而非落盘明文", cachedAfterReload);

    // 5) 锁定必须真的清掉缓存密钥 —— 这是安全关键路径
    if (afterReload.includes("view-vault")) {
      await page.click("#btn-lock");
      await page.waitForSelector("#view-unlock", { state: "visible", timeout: 10000 }).catch(() => {});
      const afterLock = await currentViews(page);
      check("点「锁定」后回到解锁界面", afterLock.includes("view-unlock"), { afterLock });
      const cachedAfterLock = await page.evaluate(() => sessionStorage.getItem("kwinkvault.vk"));
      check("锁定后 sessionStorage 中的 vaultKey 已被清除", cachedAfterLock === null, { cachedAfterLock });

      await page.reload({ waitUntil: "networkidle" });
      const afterLockReload = await currentViews(page);
      check("锁定后刷新仍停在解锁界面", afterLockReload.includes("view-unlock"), { afterLockReload });
      await page.screenshot({ path: SHOT.replace(/\.png$/, "-unlock.png") });
    }
  }
} else {
  console.log(`\n【交互冒烟】跳过：当前视图为 ${shownNow.join(",") || "无"}（既不是创建页也不是解锁页）`);
}

await browser.close();

console.log(`\n浏览器验证：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);

/**
 * 浏览器插件端 E2E —— 真实 Chromium 加载插件解包目录，实测两个新能力：
 *   1. 编辑器内新建模板 / 新建分类（1.3.5）
 *   2. 接管浏览器内置密码管理器（privacy.services.passwordSavingEnabled）
 *
 * 用法：
 *   node tools/test-extension-popup.mjs [服务基址]
 * 默认基址 http://127.0.0.1:18110（需先起独立模式服务并完成建库）
 *
 * 与 tools/verify-extension-zip.mjs 的分工：那个校验「包里有什么」，
 * 这个校验「装上后真的能用」。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "extension", "dist", "chrome");
const BASE = (process.argv[2] || "http://127.0.0.1:18110").replace(/\/+$/, "");

let passed = 0;
let failed = 0;
const ok = (m) => { passed++; console.log("  ✅ " + m); };
const bad = (m) => { failed++; console.log("  ❌ " + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

/** 解析 playwright 模块位置（项目零依赖，playwright 装在项目之外） */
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

if (!fs.existsSync(path.join(DIST, "manifest.json"))) {
  console.error(`缺少解包目录：${DIST}，请先运行 node extension/build.js`);
  process.exit(2);
}

const pw = await loadPlaywright();
const { chromium } = pw;

// 扩展要真正加载并读到 ID，两个要点（都是实测踩出来的）：
//   1. 必须用持久化上下文（launchPersistentContext）：隔离上下文里扩展不加载；
//   2. 必须 headless:false —— 旧版 headless 模式**不加载扩展**，实测 serviceWorkers 为空；
//      新 headless（--headless=new）才支持，playwright 的 headless:true 走的是旧模式。
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-e2e-"));
const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
});
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE }).catch(() => {});

// 取扩展 ID：MV3 的 service worker 是惰性的（没消息就不启动），
// 但持久化上下文启动后扩展会自己拉起后台，等 serviceworker 事件即可。
let sw = context.serviceWorkers()[0];
if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 15000 });
const extId = new URL(sw.url()).host;
console.log(`扩展已加载：${extId}`);

const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});

const popupUrl = `chrome-extension://${extId}/popup/index.html`;
await page.goto(popupUrl);
await page.waitForTimeout(800);

/* ── 1. privacy API 抹平与接管状态 ── */
console.log("\n== 接管浏览器密码管理器 ==");
const priv = await page.evaluate(() => {
  const api = window.ExtApi && window.ExtApi.privacy;
  if (!api) return { supported: false };
  return { supported: true, hasGet: typeof api.getPasswordSaving === "function", hasSet: typeof api.setPasswordSaving === "function" };
});
check(priv.supported, "browser-api.js 暴露了 ExtApi.privacy");
check(priv.hasGet && priv.hasSet, "privacy API 提供 get/setPasswordSaving");

// 真调一次浏览器设置：关掉「保存密码？」提示，再读回确认
const takeover = await page.evaluate(async () => {
  const api = window.ExtApi.privacy;
  const before = await api.getPasswordSaving();
  const set = await api.setPasswordSaving(false); // false = 接管（不让浏览器提示保存）
  const after = await api.getPasswordSaving();
  return { before: before.value, set, after: after.value, loc: after.levelOfControl };
});
check(takeover.set.ok, `接管设置生效（levelOfControl=${takeover.loc}）`);
check(takeover.after === false, `浏览器「保存密码？」提示已关闭（读回 ${takeover.after}）`);

// 复位，别把浏览器状态留在关的状态
await page.evaluate(async () => {
  await window.ExtApi.privacy.setPasswordSaving(true);
});
const restored = await page.evaluate(async () => (await window.ExtApi.privacy.getPasswordSaving()).value);
check(restored === true, "可复位回浏览器默认（读回 true）");

/* ── 2. 编辑器内新建模板 / 新建分类 ── */
console.log("\n== 编辑器内新建模板 / 新建分类 ==");

// 用 mock 的后台消息把 popup 推进到「已解锁 + 有保险库」状态。
// 必须用 addInitScript：popup 在页面脚本执行时就 boot() 了一次，
// 事后注入的 mock 赶不上首屏渲染（实测编辑器入口渲染不出来）。
// mock 后台消息：把 popup 推进到「已解锁 + 有保险库」状态。
//
// 时序坑（实测踩过）：browser-api.js 与 popup.js 是普通 <script>，
// addInitScript 先于它们执行；popup.js 一加载就 boot() 了一次。
// 所以必须「先装 mock → 再手动 boot()」，
// 否则首屏拿的是真实后台状态（未解锁），点 #f-add 只会走 boot() 而进不了编辑器。
await page.addInitScript((base) => {
  window.__sent = [];
  window.__savedExtras = null;
  const install = () => {
    if (!window.ExtApi || !window.ExtApi.sendMessage) return false;
    if (window.__mocked) return true;
    window.__mocked = true;
    const real = window.ExtApi.sendMessage;
    window.ExtApi.sendMessage = async (msg) => {
      window.__sent.push(msg);
      switch (msg.type) {
        case "STATUS":
          return {
            configured: true, unlocked: true, itemCount: 1, pending: 0, lastSyncAt: null, lastError: null,
            config: { nasOrigin: base, appPath: "", gatewayBase: base, deviceName: "E2E", token: "t",
              rememberKey: true, syncIntervalMinutes: 5, autoFillEnabled: true, captureEnabled: true,
              takeoverPasswordManager: true },
            takeoverSupported: true, pageContext: null, version: "1.3.5",
          };
        case "GET_EXTRAS":
          return { extras: { templates: [], categories: [] } };
        case "SAVE_EXTRAS":
          window.__savedExtras = msg.extras;
          return { ok: true };
        case "GET_PENDING_SAVE":
          return { found: false };
        case "SEARCH":
          return { items: [{ id: "item-1", title: "旧记录", username: "", password: "", url: "", notes: "", totp: "",
            custom: [{ name: "绑定手机", value: "" }, { name: "备用邮箱", value: "" }],
            category: "", favorite: false }] };
        case "GET_ITEM":
          // 带一条已有自定义字段的记录：验证新建模板时字段名按当前记录预填
          return { item: { title: "旧记录", username: "", password: "", url: "", notes: "", totp: "",
            custom: [{ name: "绑定手机", value: "" }, { name: "备用邮箱", value: "" }],
            category: "", favorite: false } };
        default:
          return real(msg);
      }
    };
    return true;
  };
  // browser-api.js 加载晚于本脚本 —— 轮询等它出现再替换
  const t = setInterval(() => { if (install()) clearInterval(t); }, 10);
  setTimeout(() => clearInterval(t), 5000);
}, BASE);

await page.reload();
await page.waitForTimeout(700);

// mock 装好后重新 boot，让 popup 进入「已解锁」视图（首屏那次 boot 用的是真实状态）
const mocked = await page.evaluate(async () => {
  if (!window.ExtApi || !window.ExtApi.sendMessage) return false;
  const ok = await new Promise((res) => {
    let n = 0;
    const t = setInterval(() => {
      if (window.__mocked || ++n > 100) { clearInterval(t); res(!!window.__mocked); }
    }, 20);
  });
  if (!ok) return false;
  // popup.js 是经典脚本（非 ES module），顶层函数声明在全局作用域，可直接调用 boot()
  if (typeof window.boot === "function") await window.boot();
  return true;
});
await page.waitForTimeout(700);

// 进入编辑器（点工具栏的「＋ 添加」，ID 是 f-add）
const addBtn = await page.locator("#f-add").count();
check(addBtn === 1, "工具栏有「＋ 添加」按钮");
await page.click("#f-add");
await page.waitForTimeout(500);

const hasNewTpl = await page.locator("#e-new-tpl").count();
const hasNewCat = await page.locator("#e-new-cat").count();
check(hasNewTpl === 1, "编辑器内有「＋ 新建模板」入口");
check(hasNewCat === 1, "编辑器内有「＋ 新建分类」入口");

// 展开新建分类表单
await page.click("#e-new-cat");
await page.waitForTimeout(200);
const catVisible = await page.locator("#e-cat-new").isVisible();
check(catVisible, "「＋ 新建分类」就地展开表单（未叠弹窗，编辑器未消失）");
const editorStillThere = await page.locator("#e-title").count();
check(editorStillThere === 1, "展开后编辑器仍在（标题输入框未丢失）");

// 建分类
await page.fill("#e-cat-name", "E2E 插件分类");
await page.click("#e-cat-save");
await page.waitForTimeout(300);
const catSaved = await page.evaluate(() => {
  const s = window.__savedExtras;
  return s ? { cats: s.categories, sel: document.querySelector("#e-category") ? document.querySelector("#e-category").value : null } : null;
});
check(catSaved && catSaved.cats.includes("E2E 插件分类"), "分类已通过 SAVE_EXTRAS 落库");
check(catSaved && catSaved.sel === "E2E 插件分类", "新建后分类自动选中");

// 展开新建模板表单
await page.click("#e-new-tpl");
await page.waitForTimeout(200);
const tplVisible = await page.locator("#e-tpl-new").isVisible();
check(tplVisible, "「＋ 新建模板」就地展开表单");
const tplFieldCount = await page.locator("#e-tpl-fields input").count();
check(tplFieldCount === 0, `新建记录时无既有字段可预填（实际 ${tplFieldCount} 个输入框）`);

// 字段为空就保存 → 应给出明确报错（不静默失败）
await page.fill("#e-tpl-name", "E2E 插件模板");
await page.click("#e-tpl-save");
await page.waitForTimeout(200);
const emptyErr = await page.evaluate(() => {
  const e = document.getElementById("e-tpl-err");
  return e ? e.textContent : "";
});
check(/至少需要 1 个字段名/.test(emptyErr), `字段为空时给出明确报错（实际「${emptyErr}」）`);
// 注意：__savedExtras 里存的是「最后一次 SAVE_EXTRAS 的内容」，
// 上一步建分类已写过 —— 这里要比对的是「模板没被写进去」。
const noTplYet = await page.evaluate(() => {
  const s = window.__savedExtras;
  return !s || !(s.templates || []).some((t) => t.name === "E2E 插件模板");
});
check(noTplYet, "校验不通过时模板未被写入");

// 补一个字段再保存
await page.click("#e-tpl-addf");
await page.waitForTimeout(150);
await page.fill("#e-tpl-fields input", "绑定手机");
await page.click("#e-tpl-save");
await page.waitForTimeout(300);
const tplSaved = await page.evaluate(() => {
  const s = window.__savedExtras;
  const sel = document.querySelector("#e-template");
  return s ? { templates: s.templates, sel: sel ? sel.value : null, customRows: document.querySelectorAll("#e-custom [data-fn]").length } : null;
});
check(
  tplSaved && tplSaved.templates.some((t) => t.name === "E2E 插件模板" && t.fields.includes("绑定手机")),
  "模板已通过 SAVE_EXTRAS 落库（含字段名）",
);
check(tplSaved && tplSaved.sel === "0", "新建后模板自动选中");
check(tplSaved && tplSaved.customRows >= 1, "模板已自动套用到本条记录（自定义字段行已增加）");

/* ── 3. 编辑已有记录时，字段名按该记录预填 ── */
console.log("\n== 编辑已有记录时的字段预填 ==");

// 列表里点一条记录进入编辑（GET_ITEM 返回带 custom 的记录）
const editBtn = await page.evaluate(() => {
  const item = document.querySelector("#list .item");
  if (item) { item.click(); return true; }
  return false;
});
if (!editBtn) {
  // 列表为空（mock 的 SEARCH 返回空数组）—— 直接构造一条记录再点
  await page.evaluate(() => {
    document.querySelector("#f-add").click();
  });
  await page.waitForTimeout(300);
}
await page.waitForTimeout(400);
const inEditor = await page.locator("#e-title").count();
check(inEditor === 1, "进入编辑态");

// 若是从新建进来的，改为走「编辑已有记录」路径：构造列表项并点击
if (inEditor === 1) {
  await page.evaluate(() => {
    const back = document.getElementById("e-cancel");
    if (back) back.click();
  });
  await page.waitForTimeout(400);
}
// 直接把 GET_ITEM 的记录塞进去：走 popup 的编辑入口
const edited = await page.evaluate(async () => {
  // popup 内部 renderEditor(id) 由列表点击触发，这里手动调用等价路径：
  // 先让 SEARCH 返回一条记录，再点它
  window.__mockSearchItem = { id: "item-1", title: "旧记录", username: "", password: "", url: "", notes: "", totp: "", custom: [{ name: "绑定手机", value: "" }, { name: "备用邮箱", value: "" }], category: "", favorite: false };
  return true;
});
await page.reload();
await page.waitForTimeout(700);
await page.evaluate(async () => {
  if (typeof window.boot === "function") await window.boot();
});
await page.waitForTimeout(600);
// SEARCH 需要返回带 id 的条目才能点进编辑
const listHasItem = await page.locator("#list .item").count();
check(listHasItem >= 1, "列表渲染出条目（可进入编辑）");
if (listHasItem >= 1) {
  // 进入编辑是点条目上的「编辑」按钮（data-a="edit"）。
  // 操作区默认收起，点条目本身只是展开它 —— 所以先点条目展开，再点编辑。
  await page.click("#list .item");
  await page.waitForTimeout(200);
  await page.click('#list .item [data-a="edit"]', { force: true });
  await page.waitForTimeout(500);
  const isEdit = await page.locator("#e-title").count();
  check(isEdit === 1, "点「编辑」按钮进入编辑态");
  await page.click("#e-new-tpl");
  await page.waitForTimeout(250);
  const vals = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#e-tpl-fields input")).map((i) => i.value),
  );
  check(
    vals.includes("绑定手机") && vals.includes("备用邮箱"),
    `编辑态下字段名按该记录预填（实际 ${JSON.stringify(vals)}）`,
  );
}

/* ── 4. 设置页的接管开关 ── */
console.log("\n== 设置页接管开关 ==");

// 注意：popup 页签在扩展里可能被新页签挤掉（实测新开 options 页后 popup 页失效），
// 所以设置页的验证放在最后，且不再回头操作 popup 页。
const optPage = await context.newPage();
await optPage.addInitScript(() => {
  window.__sent = [];
  const install = () => {
    if (!window.ExtApi || !window.ExtApi.sendMessage) return false;
    if (window.__mocked2) return true;
    window.__mocked2 = true;
    const real = window.ExtApi.sendMessage;
    window.ExtApi.sendMessage = async (msg) => {
      window.__sent.push(msg);
      if (msg.type === "STATUS")
        return { configured: true, unlocked: true, itemCount: 0, pending: 0, lastSyncAt: null, lastError: null,
          config: { nasOrigin: "http://x", appPath: "", gatewayBase: "http://x", deviceName: "E", token: "t",
            rememberKey: true, syncIntervalMinutes: 5, autoFillEnabled: true, captureEnabled: true,
            takeoverPasswordManager: true },
          takeoverSupported: true, pageContext: null, version: "1.3.5" };
      if (msg.type === "TAKEOVER_STATUS")
        return { supported: true, enabled: true, browserSavesPasswords: false, levelOfControl: "controlled_by_this_extension" };
      if (msg.type === "SET_TAKEOVER") return { ok: true, enabled: msg.enable, supported: true };
      return real(msg);
    };
    return true;
  };
  const t = setInterval(() => { if (install()) clearInterval(t); }, 10);
  setTimeout(() => clearInterval(t), 5000);
});
await optPage.goto(`chrome-extension://${extId}/options/index.html`);
await optPage.waitForTimeout(1200);

const optHasSwitch = await optPage.locator("#p-takeover").count();
check(optHasSwitch === 1, "设置页有「接管浏览器密码管理器」开关");
const optChecked = await optPage.evaluate(() => {
  const el = document.getElementById("p-takeover");
  return el ? el.checked : null;
});
check(optChecked === true, `开关默认勾选（读回 ${optChecked}）`);

// 点开关 → 应发出 SET_TAKEOVER
await optPage.click("#p-takeover");
await optPage.waitForTimeout(500);
const sentTypes = await optPage.evaluate(() => (window.__sent || []).map((m) => m.type));
check(sentTypes.includes("SET_TAKEOVER"), "切换开关会向后台发 SET_TAKEOVER");
const msgText = await optPage.evaluate(() => {
  const el = document.getElementById("p-msg");
  return el ? el.textContent : "";
});
check(/已交还浏览器密码管理器|接管浏览器密码管理器/.test(msgText), `操作结果有反馈（实际「${msgText}」）`);

// 真实生效路径：在设置页上下文里做一次读写闭环（与后台 SET_TAKEOVER 同一套 API）
const realSet = await optPage.evaluate(async () => {
  const r = await window.ExtApi.privacy.setPasswordSaving(false);
  const v = await window.ExtApi.privacy.getPasswordSaving();
  return { ok: r.ok, value: v.value };
});
check(realSet.ok && realSet.value === false, "底层设置可真正关闭浏览器保存提示");
await optPage.evaluate(async () => { await window.ExtApi.privacy.setPasswordSaving(true); });

await optPage.close();

/* ── 5. 无 JS 运行时错误 ── */
console.log("\n== 运行时错误 ==");
const realErrors = errors.filter((e) => !/favicon|net::ERR_FILE_NOT_FOUND/.test(e));
check(realErrors.length === 0, realErrors.length ? "有运行时错误：" + realErrors.slice(0, 3).join(" | ") : "无 JS 运行时错误");

await context.close();
fs.rmSync(userDataDir, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);

/**
 * 插件后台（Chrome MV3 service worker / Firefox background scripts）。
 *
 * MV3 关键约束（务必遵守）：
 *  - SW 空闲 ~30s 被休眠：状态一律走 chrome.storage.local，不用全局变量存关键数据；
 *  - 定时用 chrome.alarms，不用 setInterval；
 *  - WebSocket 长连接会被休眠打断，因此采用「alarms 轮询增量 + 变更时立即补拉」。
 */

"use strict";

// Firefox 以 background.scripts 数组加载，库已在全局；Chrome SW 需要手动引入
if (typeof self.ExtApi === "undefined" && typeof importScripts === "function") {
  importScripts("lib/browser-api.js", "lib/crypto.js", "lib/nas-client.js", "lib/vault-store.js", "lib/sync-engine.js", "lib/update-check.js");
}

const ALARM_SYNC = "kwinkvault-sync-pull";
const SYNC_MINUTES = [1, 5, 15, 30, 60];

/* ---------- 页面上下文（仅内存，SW 休眠后丢失也无妨） ---------- */
let lastPageContext = null;

/* ---------- 待保存凭据快照（1.2.5 暂存化 / 1.2.6 提示迁移到工具栏角标 + 弹窗卡片） ---------- */
/*
 * 根因回顾：1.2.4 及更早版本在 submit 后延时 250ms 才往页面 DOM 里弹「保存？」
 * 面板，表单提交立刻导航，页面文档连同定时器/响应/面板一起销毁——提示消失在
 * 用户确认之前。1.2.5 改为「新页面重新弹出」，但页面内提示能否重现仍受页面时序
 * 影响（用户反馈依旧不可靠）。
 * 1.2.6 最终形态（对齐 Chrome 自带保存气泡的思路）：提示 UI 完全移出页面——
 *   1. content script 在登录动作瞬间【同步】把凭据快照发给后台（CAPTURE_SUBMIT）；
 *   2. 后台暂存到 chrome.storage.session（只存内存、不落盘、浏览器关闭即清），
 *      并在提交所在标签页的工具栏图标上亮「1」角标；
 *   3. 用户点开插件弹窗，popup 用 GET_PENDING_SAVE 取回快照渲染「保存登录信息？」
 *      卡片（锁定时先解锁再出卡片）；保存（SAVE_CREDENTIAL）或忽略
 *      （RESOLVE_PENDING_SAVE）后清快照、清角标。
 * 页面刷新/跳转/关闭都不影响角标与快照。快照 TTL 5 分钟、单槽位（新提交覆盖）。
 * Firefox 115+ / Chromium 102+ 均支持 storage.session；异常缺失时退回
 * storage.local（可能落盘），由 onStartup 兜底清理，TTL 检查同样生效。
 * 1.3.1：在角标+弹窗卡片之外恢复「页内气泡」作为主提示通道——SPA 场景
 * CAPTURE_SUBMIT 响应原路返回立即弹面板；发生导航则新页面经 GET_PENDING_SAVE
 * 重现（仅本标签页）；并新增「一律不」站点黑名单（SAVE_BLOCKLIST_KEY）。
 */
const PENDING_SAVE_KEY = "pendingSaveCapture";
const PENDING_SAVE_TTL_MS = 5 * 60 * 1000;
const sessionStore =
  (ExtApi.raw.storage && (ExtApi.raw.storage.session || ExtApi.raw.storage.local)) || ExtApi.storage;

function senderTabId(sender) {
  return sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
}

/**
 * 消息是否来自本扩展自己的页面（popup / options）。
 * content script 注入在每一个 http(s) 页面上，它的 sender.url 是页面地址；
 * 只有扩展页面（chrome-extension:// / moz-extension://）才会命中这个前缀。
 */
function isExtensionPageSender(sender) {
  try {
    const base = String(ExtApi.raw.runtime.getURL ? ExtApi.raw.runtime.getURL("") : "");
    return !!(sender && base && String(sender.url || "").startsWith(base));
  } catch (e) {
    return false;
  }
}

async function setPendingSave(rec) {
  try {
    await sessionStore.set({ [PENDING_SAVE_KEY]: rec });
  } catch (e) {
    /* 存储不可用只影响「待保存提示」，静默降级 */
  }
}

async function clearPendingSave() {
  try {
    await sessionStore.remove(PENDING_SAVE_KEY);
  } catch (e) {
    /* ignore */
  }
}

async function readPendingSave(tabId) {
  let rec = null;
  try {
    const o = await sessionStore.get(PENDING_SAVE_KEY);
    rec = o && o[PENDING_SAVE_KEY];
  } catch (e) {
    return null;
  }
  if (!rec || !rec.at || Date.now() - rec.at > PENDING_SAVE_TTL_MS) {
    // 过期作废：连角标一起清掉（tabId 取自快照本身）
    if (rec && rec.tabId != null) await clearSaveBadge(rec.tabId);
    await clearPendingSave();
    return null;
  }
  // tabId 传 null（popup 查询）不过滤；content script 传自身 tabId，只认本标签页的快照
  if (tabId != null && rec.tabId !== tabId) return null;
  return rec;
}

/* ---------- 工具栏角标（「有登录信息待保存」的可见信号） ---------- */

function actionApi() {
  return ExtApi.raw.action || ExtApi.raw.browserAction || null;
}

async function setSaveBadge(tabId) {
  const a = actionApi();
  if (!a || tabId == null) return;
  try {
    await a.setBadgeBackgroundColor({ color: "#2f6bed" });
    await a.setBadgeText({ tabId, text: "1" });
    await a.setTitle({ tabId, title: "KwinkVault：有登录信息待保存，点开图标处理" });
  } catch (e) {
    /* 个别浏览器不支持按标签页设置角标时静默降级（快照仍在，弹窗里照样能保存） */
  }
}

async function clearSaveBadge(tabId) {
  const a = actionApi();
  if (!a || tabId == null) return;
  try {
    await a.setBadgeText({ tabId, text: "" });
    await a.setTitle({ tabId, title: "KwinkVault" });
  } catch (e) {
    /* ignore */
  }
}

/** 快照作废：清角标 + 清快照（rec 可为 null，表示本来就 nothing） */
async function discardPendingSave(rec) {
  if (rec && rec.tabId != null) await clearSaveBadge(rec.tabId);
  await clearPendingSave();
}

function pendingSavePayload(rec) {
  return { url: rec.url, username: rec.username, password: rec.password, title: rec.title };
}

/* ---------- 「一律不」站点黑名单（1.3.1，对齐 Chrome「一律不」语义） ----------
 * 用户对某站点了「一律不」后，该站点（host+端口）之后的登录捕获不再提示。
 * 需要持久化（storage.local），重启浏览器后依然生效；上限 500 条防膨胀。
 * 解除方式：设置页提供清空入口（本期先留存储接口，UI 后续跟进）。
 */
const SAVE_BLOCKLIST_KEY = "kwinkvault.saveBlocklist";

function siteKeyOf(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.port ? ":" + u.port : "");
  } catch (e) {
    return "";
  }
}

async function readSaveBlocklist() {
  try {
    const o = await ExtApi.storage.get(SAVE_BLOCKLIST_KEY);
    const v = o && o[SAVE_BLOCKLIST_KEY];
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
}

async function isSaveBlocked(url) {
  const key = siteKeyOf(url);
  if (!key) return false;
  return (await readSaveBlocklist()).includes(key);
}

async function addSaveBlocklist(url) {
  const key = siteKeyOf(url);
  if (!key) return;
  try {
    const list = await readSaveBlocklist();
    if (!list.includes(key)) {
      list.push(key);
      await ExtApi.storage.set({ [SAVE_BLOCKLIST_KEY]: list.slice(-500) });
    }
  } catch (e) {
    /* 存储失败只影响拉黑记忆，不影响本次「忽略」 */
  }
}

async function setupAlarm(minutes) {
  const m = SYNC_MINUTES.includes(Number(minutes)) ? Number(minutes) : 5;
  await ExtApi.alarms.clear(ALARM_SYNC);
  await ExtApi.alarms.create(ALARM_SYNC, { periodInMinutes: m });
}

/* ---------- 接管浏览器内置密码管理器（1.3.5） ---------- */
/*
 * 用 privacy.services.passwordSavingEnabled 关掉浏览器自带的「保存密码？」提示，
 * 让凭据捕获只走本插件这一条路（页内气泡 + 弹窗卡片），与 Vaultwarden 等的做法一致。
 *
 * 边界（不可越界承诺）：
 *   - 只关「是否提示保存」，**读不到**浏览器里已存的密码（chrome.passwords 只能删不能读）；
 *   - 不影响浏览器自动填充下拉里已有的旧条目；
 *   - Safari 无此 API —— 直接如实报告不支持，不静默失败。
 */
async function applyPasswordManagerTakeover(enable) {
  if (!ExtApi.privacy) {
    return { ok: false, reason: "unsupported", message: "当前浏览器不支持接管密码管理器（Safari 无此 API）" };
  }
  try {
    const r = await ExtApi.privacy.setPasswordSaving(enable);
    if (!r.ok) {
      const msg =
        r.reason === "other_extension"
          ? "已被其他扩展接管，无法修改（如已安装其它密码管理器）"
          : "当前设置不可被本扩展修改（可能被企业策略锁定）";
      return { ok: false, reason: r.reason, message: msg };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: "error", message: e && e.message ? e.message : String(e) };
  }
}

/** 按配置把接管状态落到浏览器（开关状态是配置，浏览器状态可能被别人改过，故每次都对齐） */
async function syncTakeoverState() {
  const s = await VaultStore.readState();
  const want = s.config.takeoverPasswordManager !== false; // 默认接管
  const r = await applyPasswordManagerTakeover(want);
  return { enabled: want, applied: r.ok, reason: r.reason || "", message: r.message || "" };
}

/**
 * 「不记住保险库密钥」的落盘收敛（1.3.7）。
 *
 * 背景：rememberKey=false 时解锁不写 vaultKeyB64，但解密后的明文（plain）与
 * 模板/分类明文仍会被写进 storage.local，且只在用户手动「锁定」时才清。
 * 浏览器重启后这些明文会长期留在磁盘上，与「每次用主密码解锁」的语义相反。
 * 因此启动/升级时若配置为该模式且当前没有可用密钥，就按锁定处理（清 plain 与 extras）。
 * 需要的用户可感知变化：设置页「记录数」由 N 变 0，与手动锁定后的表现一致。
 */
async function enforceRememberKeyPolicy(s) {
  const st = s || (await VaultStore.readState());
  if (st.config.rememberKey !== false) return false;
  if (st.vaultKeyB64 || VaultStore.sessionKeyB64()) return false; // 本次会话仍持有密钥
  const hasPlain =
    Object.keys(st.plain || {}).length ||
    (st.extras && ((st.extras.templates || []).length || (st.extras.categories || []).length));
  if (!hasPlain) return false;
  await VaultStore.lock();
  return true;
}

ExtApi.runtime.onInstalled.addListener(async (details) => {
  const s = await VaultStore.readState();
  await enforceRememberKeyPolicy(s); // 升级/安装时先按配置清掉不该长期留存的明文
  if (!s.config.deviceId) {
    await VaultStore.patchConfig({
      deviceId: "ext-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      deviceName: (s.config.deviceName || "浏览器插件") + " " + new Date().toISOString().slice(0, 10),
    });
  }
  await setupAlarm(s.config.syncIntervalMinutes);
  // 装上即接管浏览器密码管理器（默认开启，可在设置页关掉）
  await syncTakeoverState();
  setupUpdateMenu();
  if (details.reason === "install") ExtApi.runtime.openOptionsPage();
});

ExtApi.runtime.onStartup.addListener(async () => {
  await clearPendingSave(); // storage.local 兜底路径的残留清理（session 存储重启即空）
  const s = await VaultStore.readState();
  await enforceRememberKeyPolicy(s); // 「不记住密钥」模式：重启后不留明文在磁盘上
  await setupAlarm(s.config.syncIntervalMinutes);
  await syncTakeoverState();
  setupUpdateMenu();
});

/* ---------- 扩展图标右键「检查更新」 ---------- */
/*
 * 入口只放在扩展图标（contexts: ["action"]）上，不往页面右键菜单里塞条目。
 * 先 remove 再 create：扩展更新时 onInstalled 会重跑，同名 id 重复创建浏览器会直接报错。
 * 注意两种形态：Chromium 的 remove 走回调（不存在的 id 只置 lastError），
 * Firefox 的 remove 返回 Promise 且忽略回调 —— 两条都要接，否则 Firefox 上菜单建不出来。
 */
const UPDATE_MENU_ID = "kwinkvault-update-check";

function setupUpdateMenu() {
  const menus = ExtApi.raw.contextMenus;
  if (!menus || !menus.create) return;
  let done = false;
  const create = () => {
    if (done) return;
    done = true;
    try {
      menus.create({ id: UPDATE_MENU_ID, title: "检查更新", contexts: ["action"] });
    } catch (e) {
      /* 已存在（或浏览器不支持该上下文）时忽略，不影响其他功能 */
    }
  };
  try {
    const ret = menus.remove(UPDATE_MENU_ID, () => {
      void ExtApi.raw.runtime.lastError; // remove 不存在的 id 会置 lastError，读掉它
      create();
    });
    if (ret && typeof ret.then === "function") ret.then(create, create);
  } catch (e) {
    create();
  }
}

try {
  const menus = ExtApi.raw.contextMenus;
  menus?.onClicked.addListener((info) => {
    if (!info || info.menuItemId !== UPDATE_MENU_ID) return;
    // 检查本身不阻塞菜单回调；失败已在 lib/update-check.js 里折叠成降级页面
    self.VaultUpdate.runUpdateCheck().catch(() => {});
  });
} catch (e) {
  /* 背景上下文拿不到 contextMenus 时静默：其余同步/填充功能不受影响 */
}

ExtApi.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_SYNC) return;
  const s = await VaultStore.readState();
  if (!s.config.token) return;
  // 周期任务里不弹窗打扰：失败只落 lastError
  await SyncEngine.syncOnce("alarm");
});

/* ---------- 消息路由（popup / options / content-script） ---------- */

/* ---------- 品牌迁移（1.3.0：fnOS Vault → KwinkVault） ---------- */
/*
 * 存储键与闹钟名里的旧品牌字样换成新品牌。老用户升级后：
 *   - 旧 storage 键 fnosvault.state 的数据整体搬到 kwinkvault.state
 *     （配对信息 / 解锁态 / 明文缓存 / 修改历史全部保留，无需重新配对）；
 *   - 旧闹钟 fnosvault-sync-pull 清除（新闹钟由 setupAlarm 按新名字重建）。
 * 幂等：新键已存在时不覆盖；迁移失败不阻塞启动，最坏情况是重新配对一次。
 */
const BRAND_NEW_STATE_KEY = "kwinkvault.state";
const BRAND_LEGACY_STATE_KEY = "fnosvault.state";
const BRAND_LEGACY_ALARM = "fnosvault-sync-pull";
const brandMigration = (async () => {
  try {
    const hasNew = await ExtApi.storage.get(BRAND_NEW_STATE_KEY);
    if (!hasNew || !hasNew[BRAND_NEW_STATE_KEY]) {
      const old = await ExtApi.storage.get(BRAND_LEGACY_STATE_KEY);
      if (old && old[BRAND_LEGACY_STATE_KEY]) {
        await ExtApi.storage.set({ [BRAND_NEW_STATE_KEY]: old[BRAND_LEGACY_STATE_KEY] });
      }
    }
    await ExtApi.storage.remove(BRAND_LEGACY_STATE_KEY);
    try {
      await ExtApi.raw.alarms.clear(BRAND_LEGACY_ALARM);
    } catch (e) {
      /* 旧闹钟不存在属正常 */
    }
  } catch (e) {
    /* 静默：迁移失败时按全新安装处理 */
  }
})();

async function handleMessage(msg, sender) {
  if (!msg || typeof msg.type !== "string") return { error: "BAD_MESSAGE" };
  // 纵深防御（1.3.6）：只接受本扩展自己上下文的消息。页面 JS 本身无法直达
  // runtime.onMessage（manifest 未声明 externally_connectable / onMessageExternal），
  // 这里再显式挡一道，避免将来加了外部通道后所有 handlers 一起暴露。
  const selfId = ExtApi.raw.runtime && ExtApi.raw.runtime.id;
  if (selfId && sender && sender.id && sender.id !== selfId) return { error: "BAD_SENDER" };
  await brandMigration; // 任何消息处理前先完成旧键搬迁，避免读到空状态
  const s = await VaultStore.readState();

  switch (msg.type) {
    case "PAGE_CONTEXT": {
      lastPageContext = { url: String(msg.url || "").slice(0, 512), hasLoginForm: !!msg.hasLoginForm, at: Date.now() };
      return { ok: true };
    }

    case "STATUS": {
      return {
        configured: !!s.config.token && !!s.vaultMeta,
        unlocked: VaultStore.isUnlocked(s),
        itemCount: Object.keys(s.plain || {}).length,
        pending: s.pending.length,
        lastSyncAt: s.lastSyncAt,
        lastError: s.lastError,
        config: {
          nasOrigin: s.config.nasOrigin,
          appPath: s.config.appPath,
          gatewayBase: s.config.gatewayBase,
          deviceName: s.config.deviceName,
          // 设备令牌只回给扩展自己的页面（1.3.6）：content script 注入在每一个
          // http(s) 页面上，它一处都用不到令牌，没必要把凭证下发到页面侧上下文。
          token: isExtensionPageSender(sender) ? s.config.token : "",
          rememberKey: s.config.rememberKey,
          syncIntervalMinutes: s.config.syncIntervalMinutes,
          autoFillEnabled: s.config.autoFillEnabled,
          captureEnabled: s.config.captureEnabled,
          takeoverPasswordManager: s.config.takeoverPasswordManager !== false,
        },
        takeoverSupported: !!ExtApi.privacy,
        pageContext: lastPageContext,
        version: ExtApi.runtime.getManifest().version,
      };
    }

    case "SET_TAKEOVER": {
      // 开关改动后立刻落到浏览器，并把结果如实回传给设置页
      const enable = !!msg.enable;
      await VaultStore.patchConfig({ takeoverPasswordManager: enable });
      const r = await applyPasswordManagerTakeover(enable);
      return {
        ok: r.ok,
        enabled: enable,
        reason: r.reason || "",
        message: r.message || "",
        supported: !!ExtApi.privacy,
      };
    }

    case "TAKEOVER_STATUS": {
      const s2 = await VaultStore.readState();
      const enabled = s2.config.takeoverPasswordManager !== false;
      let browserValue = null;
      let levelOfControl = "";
      if (ExtApi.privacy) {
        try {
          const g = await ExtApi.privacy.getPasswordSaving();
          browserValue = g.value;
          levelOfControl = g.levelOfControl;
        } catch (e) {
          /* 读不到就留空，由设置页如实显示未知 */
        }
      }
      return {
        supported: !!ExtApi.privacy,
        enabled,
        browserSavesPasswords: browserValue,
        levelOfControl,
      };
    }

    case "UNLOCK": {
      try {
        if (!s.config.token || !s.vaultMeta) return { error: "尚未连接保险库，请先在设置中配对" };
        const pw = String(msg.password || "");
        let keys;
        let metaRefreshed = false;

        try {
          keys = await VaultStore.unlockWithPassword(s, pw);
        } catch (e) {
          if (e.message !== "BAD_PASSWORD") throw e;
          /*
           * 主密码可能在 Web 端改过：本地 vaultMeta 还停在旧 kdf，
           * 拿新密码配旧盐必然失败。先拉一次服务端最新元数据再试一次，
           * 否则用户只会看到「主密码错误」，永远找不到真正原因。
           */
          const fresh = await NasClient.vault(s.config);
          if (!fresh || !fresh.configured) throw e;
          const sameMeta =
            s.vaultMeta.kdf &&
            fresh.kdf &&
            s.vaultMeta.kdf.salt === fresh.kdf.salt &&
            s.vaultMeta.kdf.iterations === fresh.kdf.iterations;
          if (sameMeta) throw e; // 元数据没变，那就是真的密码错了
          await VaultStore.writeState({
            vaultMeta: { kdf: fresh.kdf, protectedVaultKey: fresh.protectedVaultKey, verifier: fresh.verifier },
          });
          keys = await VaultStore.unlockWithPassword(await VaultStore.readState(), pw);
          metaRefreshed = true;
        }

        const r = await SyncEngine.fullReload(await VaultStore.readState(), keys);
        await SyncEngine.syncOnce("unlock");
        return { ok: true, itemCount: r.itemCount, metaRefreshed };
      } catch (e) {
        if (e.code === "UNAUTHORIZED" || e.status === 401) {
          return { error: "设备令牌已失效，请在设置里重新配对", needsRepair: true };
        }
        return { error: e.message === "BAD_PASSWORD" ? "主密码错误" : e.message };
      }
    }

    case "LOCK": {
      await VaultStore.lock();
      return { ok: true };
    }

    case "SYNC_NOW": {
      const r = await SyncEngine.syncOnce("manual");
      return r.error ? { error: r.error } : { ok: true, ...r };
    }

    /*
     * popup 右上角「⟳ 刷新」（1.2.7）：先验证设备令牌并同步；令牌失效（401）时
     * 自动重走 grant.html 授权窗口（NAS 账号授权，不消耗一次性配对码），成功后
     * 恢复同步状态。需要 config.gatewayBase（首次用 NAS 账号授权时已保存）才能拼出
     * 授权页地址；当初用配对码连接的没有这个地址 → needsOptions，popup 打开设置页兜底。
     * 注意：授权窗口弹出后 popup 可能因失焦关闭，但本 handler 在 SW 里继续执行完，
     * 用户重新打开 popup 时 boot() 会读到已恢复的状态。
     */
    case "REPAIR_SYNC": {
      const cfg = s.config;
      if (!cfg.nasOrigin && !cfg.gatewayBase) return { error: "尚未连接保险库" };
      // 1) 用轻量的 vault 元数据接口验证令牌；有效则顺手刷新元数据并同步
      try {
        const meta = await NasClient.vault(cfg);
        if (meta && meta.configured) {
          await VaultStore.writeState({
            vaultMeta: { kdf: meta.kdf, protectedVaultKey: meta.protectedVaultKey, verifier: meta.verifier },
          });
          const r = await SyncEngine.syncOnce("repair");
          return r.error ? { error: r.error } : { ok: true, reauthorized: false };
        }
        return { error: "已连接 NAS，但保险库尚未创建，请先在 Web 端完成创建" };
      } catch (e) {
        if (e.code !== "UNAUTHORIZED" && e.status !== 401) return { error: e.message };
        // 401：令牌失效，走下面的重新授权
      }
      // 2) 令牌失效 → 重新授权
      const gwBase = String(cfg.gatewayBase || "").replace(/\/+$/, "");
      if (!gwBase || !ExtApi.identity) return { needsOptions: true };
      try {
        const redirectUri = ExtApi.identity.getRedirectURL();
        const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
          x.toString(16).padStart(2, "0"),
        ).join("");
        const qs = new URLSearchParams({
          device_id: cfg.deviceId || "",
          device_name: cfg.deviceName || "浏览器插件",
          platform: repairPlatform(),
          redirect_uri: redirectUri,
          state,
        });
        const finalUrl = await ExtApi.identity.launchWebAuthFlow({
          url: `${gwBase}/grant.html?${qs}`,
          interactive: true,
        });
        if (!finalUrl) return { error: "授权窗口被关闭，未完成授权" };
        // 回调参数在 fragment（#后），不会进服务端日志
        const resp = new URLSearchParams(String(finalUrl).replace(/^[^#]*#?/, ""));
        if (resp.get("error") === "access_denied") return { error: "你在授权页选择了「拒绝」" };
        if (resp.get("state") !== state) return { error: "授权回调 state 校验失败，请重试" };
        const token = resp.get("access_token") || "";
        if (!token) return { error: "授权回调中没有设备令牌，请重试" };
        // 只换令牌，直连地址等其余配置保持不变
        await VaultStore.patchConfig({ token });
        // 重新验证并刷新保险库元数据，然后同步
        const cfg2 = (await VaultStore.readState()).config;
        const meta = await NasClient.vault(cfg2);
        if (!meta || !meta.configured) {
          return { ok: true, reauthorized: true, warn: "已重新授权，但保险库尚未创建" };
        }
        await VaultStore.writeState({
          vaultMeta: { kdf: meta.kdf, protectedVaultKey: meta.protectedVaultKey, verifier: meta.verifier },
        });
        const r = await SyncEngine.syncOnce("repair");
        return r.error ? { error: r.error, reauthorized: true } : { ok: true, reauthorized: true };
      } catch (e) {
        return { error: "重新授权失败：" + e.message };
      }
    }

    case "CREDENTIALS_FOR": {
      // 三态显式区分，content script 据此决定：
      // 未配对 → 引导去设置；关闭填充 → 不打扰；已锁定 → 页面内浮层输入主密码解锁
      if (!s.config.token || !s.vaultMeta) return { items: [], unconfigured: true };
      if (!s.config.autoFillEnabled) return { items: [], disabled: true };
      if (!VaultStore.isUnlocked(s)) return { items: [], locked: true };
      const url = msg.url || (lastPageContext && lastPageContext.url) || "";
      return { items: VaultStore.matchCredentials(s, url) };
    }

    // 填充面板输入关键词后的全库搜索：与 CREDENTIALS_FOR 的区别是
    // 不限当前站点、不限 8 条，直接查整库；跨站结果带 sameSite:false 由 UI 标注
    case "FILL_SEARCH": {
      if (!VaultStore.isUnlocked(s)) return { items: [], locked: true };
      if (!s.config.autoFillEnabled) return { items: [], disabled: true };
      const url = msg.url || (lastPageContext && lastPageContext.url) || "";
      return VaultStore.searchAllForFill(s, String(msg.query || ""), url);
    }

    case "CAPTURE_SUBMIT": {
      // 提交瞬间同步送来的凭据快照。页面可能马上导航，但消息已入队，本 handler
      // 在后台照常执行完；暂存与角标都不受导航影响。
      // 1.3.1 起响应带回 show/save/isUpdate：页面没导航（SPA）时 content script
      // 原地弹页内气泡；导航则响应自然丢弃，新页面经 GET_PENDING_SAVE 重现。
      if (!s.config.token || !s.vaultMeta) return { badge: false }; // 未配对：无处可存
      if (!s.config.captureEnabled) return { badge: false }; // 用户关闭了捕获功能
      const url = stripHash(String(msg.url || ""));
      if (!url || !msg.password) return { badge: false };
      // 「一律不」过的站点不再提示（快照也不暂存）
      if (await isSaveBlocked(url)) return { badge: false, blocked: true };
      const unlocked = VaultStore.isUnlocked(s);
      // 已解锁才做意图判定；锁定时先暂存（弹窗解锁后再判定），
      // 覆盖「登录时保险库恰好锁着」的场景
      const intent = unlocked ? VaultStore.saveIntent(s, url, msg.username, msg.password) : null;
      if (intent && !intent.needSave) {
        // 新提交判定为无需保存：顺带清掉旧快照与角标
        await discardPendingSave(await readPendingSave(null));
        return { badge: false };
      }
      const rec = {
        url,
        username: String(msg.username || ""),
        password: String(msg.password || ""),
        title: String(msg.title || ""),
        tabId: senderTabId(sender),
        at: Date.now(),
      };
      await setPendingSave(rec);
      await setSaveBadge(rec.tabId);
      if (unlocked) {
        return {
          badge: true,
          locked: false,
          show: true,
          isUpdate: intent.isUpdate,
          save: pendingSavePayload(rec),
        };
      }
      return { badge: true, locked: true };
    }

    // popup / 新页面 content script 取回快照：popup 用它渲染卡片，
    // content script（1.3.1）用它在新页面重现页内气泡。sender 为 popup 时
    // 没有 tabId → 任意标签页的快照都能取到；content script 带自身 tabId。
    case "GET_PENDING_SAVE": {
      const rec = await readPendingSave(senderTabId(sender));
      if (!rec) return { found: false };
      if (!s.config.captureEnabled) {
        await discardPendingSave(rec);
        return { found: false };
      }
      // 「一律不」过的站点：快照静默作废
      if (await isSaveBlocked(rec.url)) {
        await discardPendingSave(rec);
        return { found: false };
      }
      if (!VaultStore.isUnlocked(s)) return { found: true, locked: true, save: pendingSavePayload(rec) };
      const intent = VaultStore.saveIntent(s, rec.url, rec.username, rec.password);
      if (!intent.needSave) {
        await discardPendingSave(rec); // 期间凭据已被保存（同步/手工），快照作废
        return { found: false };
      }
      // 存在「同用户名+同密码」的既有条目：卡片会提供「并入该条目」选项（1.2.8），
      // 把本站网址加进它的多网址列表而不是新建——从源头避免重复条目
      const same = VaultStore.findSameCredEntry(s, rec.username, rec.password);
      return {
        found: true,
        locked: false,
        isUpdate: intent.isUpdate,
        save: pendingSavePayload(rec),
        sameCred: same ? { id: same.id, title: same.p.title || "", url: same.p.url || "" } : undefined,
      };
    }

    // 用户点了「忽略」/ Escape（快照+角标清除）或「一律不」（额外把站点拉黑，
    // 之后的登录捕获不再提示；block=true 由调用方传入）
    case "RESOLVE_PENDING_SAVE": {
      const rec = await readPendingSave(null);
      if (msg.block && rec && rec.url) await addSaveBlocklist(rec.url);
      await discardPendingSave(rec);
      return { ok: true };
    }

    case "SAVE_CREDENTIAL": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        // 「并入已有条目」（1.2.8）：popup 检测到同账密条目时，把本次站点网址
        // 加进它的多网址列表，而不是新建重复记录
        if (msg.mergeInto && s.plain[msg.mergeInto] && !s.plain[msg.mergeInto].deleted) {
          const p = s.plain[msg.mergeInto];
          const newUrl = stripHash(String(msg.url || ""));
          const all = VaultStore.itemUrls(p);
          const urls = Array.isArray(p.urls) ? p.urls.slice() : [];
          let url = p.url || "";
          let added = false;
          try {
            const nu = new URL(newUrl);
            // 该「host+端口」已在条目的任一网址里 → 无需并入，只当确认保存
            // （1.3.0 起站点粒度精确到端口：同一主机的不同端口是不同服务）
            const exists = all.some((su) => {
              try {
                const u2 = new URL(su);
                return u2.hostname === nu.hostname && (u2.port || "") === (nu.port || "");
              } catch (e) {
                return false;
              }
            });
            if (!exists && newUrl) {
              if (!url) url = newUrl;
              else if (!urls.includes(newUrl)) urls.push(newUrl);
              added = true;
            }
          } catch (e) {
            /* newUrl 非法：不并入网址，仅确认 */
          }
          const payload = {
            ...p,
            password: String(msg.password || p.password || ""),
            url,
            urls,
            source: "capture",
            updatedAtClient: new Date().toISOString(),
          };
          const r = await SyncEngine.upsertItem(
            msg.mergeInto,
            payload,
            s.items[msg.mergeInto] ? s.items[msg.mergeInto].rev : 0,
          );
          await discardPendingSave(await readPendingSave(null));
          return { ok: true, merged: true, added, ...r };
        }
        // 同「站点(host+端口)+用户名」已存在 -> 更新该条；否则新建。
        // 站点匹配遍历条目的全部网址（1.2.7 起支持一个账密配多个网址；
        // 1.3.0 起站点粒度精确到 (域名/IP)+端口，同一主机的不同端口各自保存）
        let targetId = null;
        let baseRev;
        let existingTitle = "";
        let existingUrls = [];
        try {
          const nu = new URL(msg.url);
          for (const [id, p] of Object.entries(s.plain)) {
            if (!p || p.deleted) continue;
            let hit = false;
            for (const su of VaultStore.itemUrls(p)) {
              try {
                const u2 = new URL(su);
                if (u2.hostname === nu.hostname && (u2.port || "") === (nu.port || "")) {
                  hit = true;
                  break;
                }
              } catch (e) {
                /* 非法网址跳过 */
              }
            }
            if (!hit) continue;
            if (String(p.username || "") !== String(msg.username || "")) continue;
            targetId = id;
            existingTitle = p.title;
            existingUrls = Array.isArray(p.urls) ? p.urls : [];
            baseRev = s.items[id] ? s.items[id].rev : 0;
            break;
          }
        } catch (e) {
          /* url 非法则当作新建 */
        }
        const payload = {
          v: 1,
          title: msg.title || existingTitle || safeOrigin(msg.url) || "网页登录",
          username: msg.username || "",
          password: msg.password || "",
          url: stripHash(msg.url),
          urls: existingUrls, // 更新已有条目时保留其附加网址，不能抹掉
          notes: "",
          totp: "",
          custom: [],
          source: "capture",
          updatedAtClient: new Date().toISOString(),
        };
        const r = targetId
          ? await SyncEngine.upsertItem(targetId, payload, baseRev)
          : await SyncEngine.createItem(payload);
        // 已保存：清掉待保存快照与角标，之后不再重复提示
        await discardPendingSave(await readPendingSave(null));
        return { ok: true, updated: !!targetId, ...r };
      } catch (e) {
        return { error: e.message };
      }
    }

    // 查重合并（1.2.8）：把「用户名+密码完全相同」的重复条目并成一条，网址归拢。
    // 空用户名或空密码不参与自动归组，避免不同站点的空记录被误合并
    case "FIND_DUPLICATES": {
      if (!VaultStore.isUnlocked(s)) return { groups: [], locked: true };
      const map = new Map();
      for (const [id, p] of Object.entries(s.plain)) {
        if (!p || p.deleted) continue;
        const u = String(p.username || "").trim();
        const pw = String(p.password || "");
        if (!u || !pw) continue;
        const key = u + "\n" + pw;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push({
          id,
          title: p.title || "",
          username: p.username || "",
          url: p.url || "",
          urls: Array.isArray(p.urls) ? p.urls : [],
          favorite: !!p.favorite,
          hasTotp: !!p.totp,
        });
      }
      return { groups: [...map.values()].filter((g) => g.length > 1) };
    }

    case "MERGE_GROUP": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
        if (ids.length < 2) return { error: "至少选择两条记录" };
        const members = ids.map((id) => ({ id, p: s.plain[id] })).filter((m) => m.p && !m.p.deleted);
        if (members.length < 2) return { error: "部分记录已不存在，请返回后重试" };
        // 执行前再校验一次账密确实相同，防止界面数据过期导致误合并
        const u0 = String(members[0].p.username || "").trim();
        const p0 = String(members[0].p.password || "");
        for (const m of members) {
          if (String(m.p.username || "").trim() !== u0 || String(m.p.password || "") !== p0) {
            return { error: "存在用户名或密码不一致的记录，已取消合并" };
          }
        }
        // 保留最早创建（updatedAtClient 最早）的一条
        members.sort(
          (a, b) =>
            String(a.p.updatedAtClient || "").localeCompare(String(b.p.updatedAtClient || "")) ||
            a.id.localeCompare(b.id),
        );
        const keepId = members[0].id;
        const payload = buildMergedPayload(members);
        await SyncEngine.upsertItem(keepId, payload);
        let merged = 0;
        for (const m of members.slice(1)) {
          await SyncEngine.deleteItem(m.id);
          merged += 1;
        }
        return { ok: true, kept: keepId, merged };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "SEARCH": {
      if (!VaultStore.isUnlocked(s)) return { items: [], locked: true };
      const q = String(msg.query || "").trim().toLowerCase();
      let list = Object.entries(s.plain).map(([id, p]) => ({
        id,
        title: p.title,
        username: p.username,
        url: p.url,
        urls: Array.isArray(p.urls) ? p.urls : [],
        hasTotp: !!p.totp,
        favorite: !!p.favorite,
        category: String(p.category || ""),
      }));
      if (q) {
        // 搜索范围覆盖全部网址（主网址 + 附加网址）与分类
        list = list.filter((it) =>
          [it.title, it.username, it.url, ...it.urls, it.category].some((x) =>
            String(x || "").toLowerCase().includes(q),
          ),
        );
      }
      if (msg.category) list = list.filter((it) => it.category === String(msg.category));
      // 本站置顶（1.2.9；1.3.0 加端口粒度）：popup 传入当前标签页 URL，
      // 同注册域（含 www/子域变体）的条目排最前，其中 host+端口完全一致的再靠前；
      // 拿不到 pageUrl 时行为与旧版一致
      let pageHost = "";
      let pagePort = "";
      try {
        const pu = new URL(String(msg.pageUrl || ""));
        pageHost = pu.hostname;
        pagePort = pu.port || "";
      } catch (e) {
        pageHost = "";
      }
      if (pageHost) {
        for (const it of list) {
          it.sameSite = false;
          it.samePort = false;
          for (const su of VaultStore.itemUrls({ url: it.url, urls: it.urls })) {
            let h = "";
            let pt = "";
            try {
              const su2 = new URL(su);
              h = su2.hostname;
              pt = su2.port || "";
            } catch (e) {
              continue;
            }
            if (h === pageHost || VaultStore.sameRegistrableDomain(h, pageHost)) {
              it.sameSite = true;
              if (h === pageHost && pt === pagePort) it.samePort = true;
            }
          }
        }
        list.sort(
          (a, b) =>
            (b.sameSite ? 1 : 0) - (a.sameSite ? 1 : 0) ||
            (b.samePort ? 1 : 0) - (a.samePort ? 1 : 0) ||
            Number(b.favorite) - Number(a.favorite) ||
            String(a.title || "").localeCompare(String(b.title || "")),
        );
      }
      return { items: list.slice(0, 100) };
    }

    case "GET_EXTRAS": {
      return { extras: s.extras || { templates: [], categories: [] } };
    }

    case "SAVE_EXTRAS": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        const keys = await VaultStore.restoreKeys(s);
        const raw = msg.extras && typeof msg.extras === "object" ? msg.extras : {};
        const clean = {
          templates: Array.isArray(raw.templates) ? raw.templates : [],
          categories: Array.isArray(raw.categories) ? raw.categories : [],
        };
        const ct = await VaultCrypto.sealString(keys.vaultKeyCrypto, JSON.stringify(clean), "kwinkvault-extras");
        const r = await NasClient.saveExtras(s.config, ct);
        await VaultStore.writeState({ extrasCt: r.extras || ct, extras: clean });
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "GET_ITEM": {
      const p = s.plain[msg.id];
      return p ? { item: p } : { error: "记录不存在" };
    }

    case "SAVE_ITEM": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        const payload = { ...msg.payload, source: "manual", updatedAtClient: new Date().toISOString() };
        const r = msg.id
          ? await SyncEngine.upsertItem(msg.id, payload, s.items[msg.id] ? s.items[msg.id].rev : 0)
          : await SyncEngine.createItem(payload);
        // createItem 返回 {id, result}，upsertItem 返回同步结果；统一把 id 带回去
        return { ok: true, id: msg.id || r.id };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "DELETE_ITEM": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        await SyncEngine.deleteItem(msg.id);
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "GET_HISTORY": {
      if (!VaultStore.isUnlocked(s)) return { items: [], locked: true };
      const keys = await VaultStore.restoreKeys(s);
      const items = await VaultStore.listHistory(String(msg.id || ""), keys);
      return { items };
    }

    case "RESTORE_HISTORY": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        const keys = await VaultStore.restoreKeys(s);
        const versions = await VaultStore.listHistory(String(msg.id || ""), keys);
        const target = versions.find((v) => v.hid === msg.hid && v.payload);
        if (!target) return { error: "历史版本不存在或无法解密" };
        if (!s.plain[msg.id]) return { error: "当前条目已不存在，无法直接恢复" };
        // 恢复本身也是一次普通编辑：当前版本会自动先进历史，再提交旧版内容
        const payload = {
          ...target.payload,
          source: "manual",
          restoredFrom: target.savedAt || null,
          updatedAtClient: new Date().toISOString(),
        };
        const baseRev = s.items[msg.id] ? s.items[msg.id].rev : 0;
        await SyncEngine.upsertItem(msg.id, payload, baseRev);
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "GENERATE_PASSWORD": {
      return { password: VaultCrypto.generatePassword(Number(msg.length) || 20) };
    }

    case "SET_PREFERENCES": {
      await VaultStore.patchConfig(msg.patch || {});
      const ns = await VaultStore.readState();
      if (msg.patch && msg.patch.syncIntervalMinutes) await setupAlarm(ns.config.syncIntervalMinutes);
      if (msg.patch && msg.patch.rememberKey === false) await VaultStore.lock();
      return { ok: true, config: ns.config };
    }

    case "CONFIG_UPDATED": {
      const ns = await VaultStore.readState();
      await setupAlarm(ns.config.syncIntervalMinutes);
      if (ns.config.token && ns.vaultMeta) SyncEngine.syncOnce("config").catch(() => {});
      return { ok: true };
    }

    case "DISCONNECT": {
      await VaultStore.clearVaultData(true);
      return { ok: true };
    }

    case "FORGET_VAULT": {
      await VaultStore.clearVaultData(false);
      return { ok: true };
    }

    default:
      return { error: "UNKNOWN_TYPE: " + msg.type };
  }
}

// 异步响应必须保持消息通道打开（否则 sendResponse 会在 SW 侧提前失效）
ExtApi.raw.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
  return true;
});

/* ---------- 工具 ---------- */

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch (e) {
    return "";
  }
}

/**
 * 合并一组「用户名+密码完全相同」的条目（1.2.8 查重合并）：
 * 保留 updatedAtClient 最早的一条，其余成员的网址与可用字段并入后删除。
 * @param {Array<{id:string,p:object}>} members 已按保留优先级排序的成员
 */
function buildMergedPayload(members) {
  // 网址归拢：主网址优先，逐条去重（VaultStore.itemUrls = url + urls）
  const urls = [];
  for (const m of members) {
    for (const u of VaultStore.itemUrls(m.p)) {
      if (!urls.includes(u)) urls.push(u);
    }
  }
  const first = members[0].p;
  // 字段补齐：keep 条目优先，为空时取组内第一个非空成员的值
  const pick = (field) => {
    for (const m of members) {
      const v = m.p[field];
      if (v !== undefined && v !== null && String(v).trim() !== "") return v;
    }
    return field === "favorite" ? false : "";
  };
  // 自定义字段按名称去重合并，先出现者优先
  const customMap = new Map();
  for (const m of members) {
    for (const c of Array.isArray(m.p.custom) ? m.p.custom : []) {
      const name = String((c && c.name) || "").trim();
      if (!name) continue;
      if (!customMap.has(name)) customMap.set(name, { name, value: String((c && c.value) || "") });
    }
  }
  return {
    v: 1,
    title: String(pick("title") || "未命名"),
    username: String(first.username || ""),
    password: String(first.password || ""),
    url: urls[0] || "",
    urls: urls.slice(1),
    notes: String(pick("notes") || ""),
    totp: String(pick("totp") || "").replace(/[\s-]/g, "").toUpperCase(),
    custom: [...customMap.values()],
    category: pick("category"),
    favorite: members.some((m) => !!m.p.favorite),
    source: "manual",
    updatedAtClient: new Date().toISOString(),
  };
}

/** REPAIR_SYNC 授权参数里的 platform 标识（与设置页 platformName 口径一致） */
function repairPlatform() {
  if (ExtApi.isFirefox) return "firefox";
  const brands = (self.navigator && self.navigator.userAgentData && self.navigator.userAgentData.brands) || [];
  if (/\bEdg\//.test((self.navigator && self.navigator.userAgent) || "") || brands.some((b) => /edge/i.test(b.brand || ""))) {
    return "edge";
  }
  return "chrome";
}

function stripHash(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch (e) {
    return url;
  }
}

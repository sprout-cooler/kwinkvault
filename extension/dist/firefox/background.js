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
  importScripts("lib/browser-api.js", "lib/crypto.js", "lib/nas-client.js", "lib/vault-store.js", "lib/sync-engine.js");
}

const ALARM_SYNC = "fnosvault-sync-pull";
const SYNC_MINUTES = [1, 5, 15, 30, 60];

/* ---------- 页面上下文（仅内存，SW 休眠后丢失也无妨） ---------- */
let lastPageContext = null;

async function setupAlarm(minutes) {
  const m = SYNC_MINUTES.includes(Number(minutes)) ? Number(minutes) : 5;
  await ExtApi.alarms.clear(ALARM_SYNC);
  await ExtApi.alarms.create(ALARM_SYNC, { periodInMinutes: m });
}

ExtApi.runtime.onInstalled.addListener(async (details) => {
  const s = await VaultStore.readState();
  if (!s.config.deviceId) {
    await VaultStore.patchConfig({
      deviceId: "ext-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      deviceName: (s.config.deviceName || "浏览器插件") + " " + new Date().toISOString().slice(0, 10),
    });
  }
  await setupAlarm(s.config.syncIntervalMinutes);
  if (details.reason === "install") ExtApi.runtime.openOptionsPage();
});

ExtApi.runtime.onStartup.addListener(async () => {
  const s = await VaultStore.readState();
  await setupAlarm(s.config.syncIntervalMinutes);
});

ExtApi.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_SYNC) return;
  const s = await VaultStore.readState();
  if (!s.config.token) return;
  // 周期任务里不弹窗打扰：失败只落 lastError
  await SyncEngine.syncOnce("alarm");
});

/* ---------- 消息路由（popup / options / content-script） ---------- */

async function handleMessage(msg) {
  if (!msg || typeof msg.type !== "string") return { error: "BAD_MESSAGE" };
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
          token: s.config.token,
          rememberKey: s.config.rememberKey,
          syncIntervalMinutes: s.config.syncIntervalMinutes,
          autoFillEnabled: s.config.autoFillEnabled,
          captureEnabled: s.config.captureEnabled,
        },
        pageContext: lastPageContext,
        version: ExtApi.runtime.getManifest().version,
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

    case "CHECK_SAVE": {
      if (!VaultStore.isUnlocked(s)) return { needSave: false, locked: true };
      if (!s.config.captureEnabled) return { needSave: false, disabled: true };
      return {
        needSave: VaultStore.needsSave(s, msg.url, msg.username, msg.password),
        origin: safeOrigin(msg.url),
      };
    }

    case "SAVE_CREDENTIAL": {
      try {
        if (!VaultStore.isUnlocked(s)) return { error: "保险库未解锁" };
        // 同站点同用户名已存在 -> 更新该条；否则新建
        let targetId = null;
        let baseRev;
        let existingTitle = "";
        try {
          const host = new URL(msg.url).hostname;
          for (const [id, p] of Object.entries(s.plain)) {
            if (!p || p.deleted || !p.url) continue;
            if (new URL(p.url).hostname !== host) continue;
            if (String(p.username || "") !== String(msg.username || "")) continue;
            targetId = id;
            existingTitle = p.title;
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
          notes: "",
          totp: "",
          custom: [],
          source: "capture",
          updatedAtClient: new Date().toISOString(),
        };
        const r = targetId
          ? await SyncEngine.upsertItem(targetId, payload, baseRev)
          : await SyncEngine.createItem(payload);
        return { ok: true, updated: !!targetId, ...r };
      } catch (e) {
        return { error: e.message };
      }
    }

    case "SEARCH": {
      if (!VaultStore.isUnlocked(s)) return { items: [], locked: true };
      const q = String(msg.query || "").trim().toLowerCase();
      let list = Object.entries(s.plain).map(([id, p]) => ({ id, title: p.title, username: p.username, url: p.url, hasTotp: !!p.totp, favorite: !!p.favorite }));
      if (q) {
        list = list.filter((it) =>
          [it.title, it.username, it.url].some((x) => String(x || "").toLowerCase().includes(q)),
        );
      }
      return { items: list.slice(0, 100) };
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
  handleMessage(msg)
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

function stripHash(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch (e) {
    return url;
  }
}

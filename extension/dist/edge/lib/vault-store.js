/**
 * 本地保险库存储（插件端）。
 *
 * 持久化在 chrome.storage.local（MV3 service worker 随时可能被休眠，状态必须落盘）：
 *   config     NAS 地址 / 令牌 / 偏好
 *   vaultMeta  服务端返回的 kdf / protectedVaultKey / verifier（用主密码解锁用）
 *   vaultKeyB64 已解锁的保险库密钥（可选缓存；「锁定」即清除）
 *   items      同步元数据 + 密文
 *   plain      解密后的明文（仅解锁期间存在）
 *   cursor     增量游标
 *   pending    待提交队列（离线优先）
 *
 * ⚠️ 安全说明：vaultKeyB64 与 plain 都存在本机扩展存储里，这和所有密码管理器插件一样，
 *   能防「远程网页」读取，防不了能直接读本机浏览器 profile 的攻击者。
 *   可在设置里关闭「记住保险库密钥」，改为每次用主密码解锁。
 */

"use strict";

(function () {
  const KEY_STATE = "fnosvault.state";

  const DEFAULT_CONFIG = {
    nasOrigin: "",
    // 空 = 设备直连端口（http://NAS-IP:39231，API 在根路径）；
    // 仅当手动改走统一网关时才填 /app/fnosvault
    appPath: "",
    // 「用 NAS 账号授权」时使用的网关网页基地址（仅用于下次自动填充，不参与同步请求）
    gatewayBase: "",
    deviceId: "",
    deviceName: "",
    token: "",
    rememberKey: true,
    syncIntervalMinutes: 5,
    autoFillEnabled: true,
    autoSubmitEnabled: false,
    captureEnabled: true,
    platform: "extension",
  };

  /** 排序完成后移除内部排序键，避免把 _pos 发回 UI */
  function stripSortKey({ _pos, ...rest }) {
    return rest;
  }

  const VaultStore = {
    DEFAULT_CONFIG,
    HISTORY_LIMIT: 10, // 每条凭据本地保留的历史版本数

    async readState() {
      const r = await ExtApi.storage.get([KEY_STATE]);
      const s = r[KEY_STATE] || {};
      return {
        config: { ...DEFAULT_CONFIG, ...(s.config || {}) },
        vaultMeta: s.vaultMeta || null,
        vaultKeyB64: s.vaultKeyB64 || null,
        items: s.items || {},
        plain: s.plain || {},
        // 修改历史（1.2.4）：{ [id]: [{hid,savedAt,by,ct:{iv,ct}}] }，ct 用保险库密钥加密，
        // 锁定后没有 vaultKeyB64 无法解密，与明文缓存同生命周期管理
        history: s.history || {},
        cursor: typeof s.cursor === "number" ? s.cursor : 0,
        pending: s.pending || [],
        lastSyncAt: s.lastSyncAt || null,
        lastError: s.lastError || null,
      };
    },

    async writeState(patch) {
      const r = await ExtApi.storage.get([KEY_STATE]);
      const cur = r[KEY_STATE] || {};
      await ExtApi.storage.set({ [KEY_STATE]: { ...cur, ...patch } });
    },

    async patchConfig(patch) {
      const s = await this.readState();
      const config = { ...s.config, ...patch };
      await this.writeState({ config });
      return config;
    },

    async clearVaultData(keepConfig) {
      const s = await this.readState();
      await this.writeState({
        vaultKeyB64: null,
        vaultMeta: null,
        items: {},
        plain: {},
        history: {},
        cursor: 0,
        pending: [],
        lastSyncAt: null,
        lastError: null,
        config: keepConfig ? s.config : { ...DEFAULT_CONFIG },
      });
    },

    async lock() {
      const s = await this.readState();
      await this.writeState({ vaultKeyB64: null, plain: {} });
      return s;
    },

    isUnlocked(s) {
      return !!(s && s.vaultKeyB64 && s.vaultMeta);
    },

    /** 用缓存的 vaultKey 恢复工作密钥 */
    async restoreKeys(s) {
      const { vaultKeyCrypto, hashKey } = await VaultCrypto.restoreFromVaultKeyB64(s.vaultKeyB64);
      return { vaultKeyCrypto, hashKey };
    },

    async unlockWithPassword(s, password) {
      const meta = s.vaultMeta;
      if (!meta) throw new Error("尚未连接保险库");
      const { vaultKeyCrypto, hashKey } = await VaultCrypto.unlockVault(
        password,
        meta.kdf,
        meta.protectedVaultKey,
        meta.verifier,
      );
      const vaultKeyB64 = await VaultCrypto.exportKeyB64(vaultKeyCrypto);
      await this.writeState({ vaultKeyB64: s.config.rememberKey === false ? null : vaultKeyB64 });
      return { vaultKeyCrypto, hashKey, vaultKeyB64 };
    },

    /* ---------- 明文缓存 ---------- */

    async putPlain(id, payload) {
      const s = await this.readState();
      s.plain[id] = payload;
      await this.writeState({ plain: s.plain });
    },

    async dropPlain(id) {
      const s = await this.readState();
      delete s.plain[id];
      await this.writeState({ plain: s.plain });
    },

    /* ---------- 修改历史（本地加密留存，1.2.4） ---------- */

    /**
     * 把一条旧版明文加密后压入该条目的历史（最新在前，最多 HISTORY_LIMIT 版）。
     * 必须在解锁状态下调用（keys 由调用方从 restoreKeys 取得）。
     */
    async pushHistory(id, oldPayload, keys, by) {
      const s = await this.readState();
      const ct = await VaultCrypto.sealString(keys.vaultKeyCrypto, JSON.stringify(oldPayload), "hist:" + id);
      const entry = {
        hid: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        savedAt: new Date().toISOString(),
        by: String(by || "manual").slice(0, 32),
        ct,
      };
      const list = [entry, ...(s.history[id] || [])].slice(0, VaultStore.HISTORY_LIMIT);
      const history = { ...s.history, [id]: list };
      await this.writeState({ history });
      return entry;
    },

    /** 解密读取某条目的历史（最新在前）；单条解密失败不影响其他版本 */
    async listHistory(id, keys) {
      const s = await this.readState();
      const out = [];
      for (const e of s.history[id] || []) {
        try {
          const payload = JSON.parse(await VaultCrypto.openString(keys.vaultKeyCrypto, e.ct, "hist:" + id));
          out.push({ hid: e.hid, savedAt: e.savedAt, by: e.by, payload });
        } catch (err) {
          out.push({ hid: e.hid, savedAt: e.savedAt, by: e.by, payload: null, error: "UNREADABLE" });
        }
      }
      return out;
    },

    async dropHistory(id) {
      const s = await this.readState();
      if (!s.history[id]) return;
      const history = { ...s.history };
      delete history[id];
      await this.writeState({ history });
    },

    /* ---------- 待提交队列 ---------- */

    async enqueue(op) {
      const s = await this.readState();
      s.pending.push(op);
      await this.writeState({ pending: s.pending });
      return s.pending.length;
    },

    async setPending(pending) {
      await this.writeState({ pending });
    },

    /* ---------- 匹配 ---------- */

    /** 按当前页面 URL 挑出可填充的凭据 */
    matchCredentials(s, pageUrl) {
      let host = "";
      let path = "";
      try {
        const u = new URL(pageUrl);
        host = u.hostname;
        path = u.pathname;
      } catch (e) {
        return [];
      }
      const out = [];
      for (const [id, p] of Object.entries(s.plain || {})) {
        if (!p || p.deleted) continue;
        if (!p.url) continue;
        let u2;
        try {
          u2 = new URL(p.url);
        } catch (e) {
          continue;
        }
        if (u2.hostname !== host) continue;
        // 同域：子域也算；路径前缀匹配加一点权重
        const sameHost = u2.hostname === host;
        const pathPrefix = path && u2.pathname !== "/" && path.startsWith(u2.pathname);
        out.push({
          id,
          title: p.title || p.url,
          username: p.username || "",
          password: p.password || "",
          totp: p.totp || "",
          score: (sameHost ? 2 : 0) + (pathPrefix ? 1 : 0),
        });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, 8);
    },

    /**
     * 填充面板的全库搜索（1.2.2）：
     * 与 matchCredentials 的关键区别——不限当前站点、不限 8 条，
     * 直接在整库明文里查，保证搜索结果完整；跨站结果带 sameSite:false，
     * 由 UI 明确标注，由用户显式选择后才填充。
     *
     * @param {string} query 原始输入；空白分隔的多个关键词按 AND 匹配
     * @param {string} pageUrl 当前页面 URL（用于同站排序与标记）
     * @returns {{items:Array, total:number, truncated:boolean}}
     */
    searchAllForFill(s, query, pageUrl) {
      const FILL_SEARCH_LIMIT = 50;
      let host = "";
      try {
        host = new URL(pageUrl || "").hostname;
      } catch (e) {
        host = "";
      }
      const terms = String(query || "")
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (!terms.length) return { items: [], total: 0, truncated: false };

      const hits = [];
      for (const [id, p] of Object.entries(s.plain || {})) {
        if (!p || p.deleted) continue;
        const title = String(p.title || "");
        const username = String(p.username || "");
        const url = String(p.url || "");
        const hay = (title + "\n" + username + "\n" + url).toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
        let recHost = "";
        if (url) {
          try {
            recHost = new URL(url).hostname;
          } catch (e) {
            recHost = "";
          }
        }
        // 排序键：① 同站优先 ② 任一关键词在标题中的最早位置（前缀/靠前优先）
        const tLower = title.toLowerCase();
        let pos = -1;
        for (const t of terms) {
          const i = tLower.indexOf(t);
          if (i !== -1) pos = pos === -1 ? i : Math.min(pos, i);
        }
        hits.push({
          id,
          title: title || recHost || "(无标题)",
          username,
          password: String(p.password || ""),
          totp: String(p.totp || ""),
          url,
          host: recHost,
          sameSite: !!host && !!recHost && recHost === host,
          _pos: pos === -1 ? 1e9 : pos,
        });
      }
      hits.sort((a, b) =>
        (b.sameSite ? 1 : 0) - (a.sameSite ? 1 : 0)
        || a._pos - b._pos
        || a.title.localeCompare(b.title),
      );
      const total = hits.length;
      return { items: hits.slice(0, FILL_SEARCH_LIMIT).map(stripSortKey), total, truncated: total > FILL_SEARCH_LIMIT };
    },

    /** 判断是否需要询问保存（不存在同账号，或密码变了） */
    needsSave(s, pageUrl, username, password) {
      let host = "";
      try {
        host = new URL(pageUrl).hostname;
      } catch (e) {
        return false;
      }
      for (const p of Object.values(s.plain || {})) {
        if (!p || p.deleted || !p.url) continue;
        try {
          if (new URL(p.url).hostname !== host) continue;
        } catch (e) {
          continue;
        }
        if (String(p.username || "") !== String(username || "")) continue;
        if (String(p.password || "") === String(password || "")) return false; // 完全相同，无需保存
      }
      return true;
    },
  };

  self.VaultStore = VaultStore;
})();

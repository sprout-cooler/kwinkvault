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
  const KEY_STATE = "kwinkvault.state";

  /**
   * 「不记住保险库密钥」模式的会话内密钥（1.3.7）。
   *
   * 该模式下密钥不得落盘（这正是开关的语义），但必须留在 service worker 内存里，
   * 否则 isUnlocked()/restoreKeys() 一律判为未解锁 —— 用户输完主密码又被弹回锁定页，
   * 陷入死循环（1.3.6 及更早：unlockWithPassword 直接写 vaultKeyB64=null 即如此）。
   * SW 被回收 = 本次会话结束，符合「每次用主密码解锁」的预期。
   */
  let memVaultKeyB64 = null;

  const DEFAULT_CONFIG = {
    nasOrigin: "",
    // 空 = 设备直连端口（http://NAS-IP:39231，API 在根路径）；
    // 仅当手动改走统一网关时才填 /app/kwinkvault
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
    // 接管浏览器内置密码管理器（1.3.5）：默认接管，关掉浏览器的「保存密码？」提示
    takeoverPasswordManager: true,
    platform: "extension",
  };

  /** 排序完成后移除内部排序键，避免把 _pos 发回 UI */
  function stripSortKey({ _pos, _ms, ...rest }) {
    return rest;
  }

  /* ---------- 站点匹配分级（1.2.9） ---------- */

  // 常见二级后缀近似表：取「注册域」时避免把 com.cn / co.uk 这类当成一级后缀拆错。
  // 刻意不引入完整 Public Suffix 列表（体积与维护成本高），覆盖常见场景即可。
  const SECOND_LEVEL_SUFFIXES = new Set([
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
    "co.jp", "ne.jp", "or.jp",
    "com.hk", "org.hk", "edu.hk", "gov.hk",
    "com.tw", "org.tw", "edu.tw", "gov.tw",
    "com.au", "net.au", "org.au",
    "co.kr", "or.kr",
    "com.sg", "com.my", "com.tr", "co.in", "co.nz", "co.za", "com.br", "com.mx",
  ]);

  /** 取主机名的「注册域」近似值（eTLD+1）：a.example.com → example.com */
  function registrableDomain(hostname) {
    const h = String(hostname || "").toLowerCase();
    // IPv4：整体即站点标识，绝不按「最后两段」拆（192.168.1.10 vs 172.16.1.10 的
    // 末两段都是 "1.10"，按域名规则拆会误判成同站）
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h;
    // IPv6（URL.hostname 形如 [::1]）：同理整体匹配
    if (h.startsWith("[")) return h;
    const parts = h.split(".").filter(Boolean);
    if (parts.length <= 2) return parts.join(".");
    const last2 = parts.slice(-2).join(".");
    if (SECOND_LEVEL_SUFFIXES.has(last2)) return parts.slice(-3).join(".");
    return last2;
  }

  function stripWww(hostname) {
    return hostname.startsWith("www.") ? hostname.slice(4) : hostname;
  }

  /** 展示用「主机标签」：非默认端口时带端口号（与 location.host 同格式） */
  function hostOfUrl(u) {
    try {
      const x = new URL(u);
      return x.port ? x.hostname + ":" + x.port : x.hostname;
    } catch (e) {
      return "";
    }
  }

  /**
   * 计算一条记录网址与当前页面的匹配等级（1.3.0：精确到 (域名/IP)+端口 组合）。
   * 返回 0（不匹配）或正分值，分值越大匹配越精确，排序时高者在前：
   *   400  精确 host + 同端口 + 记录路径是当前路径的前缀
   *   300  精确 host + 同端口
   *   240  精确 host，端口不同（同一台主机的另一个服务，可匹配但排后面）
   *   220  仅 www 差异 + 同端口（example.com vs www.example.com，浏览器惯例视作同站）
   *   200  同注册域的其他子域 + 同端口（login.example.com vs example.com）
   *   170  域名亲和（www/子域）但端口不同
   * 端口比较基于 URL 规范化：默认端口（http:80 / https:443）在 URL.port 里本就是
   * 空串，天然相等，无需特判。IP 地址没有 www/子域概念，registrableDomain 已整体化。
   */
  function siteMatchScore(recUrl, pageHost, pagePort, pagePath) {
    let u;
    try {
      u = new URL(recUrl);
    } catch (e) {
      return 0;
    }
    if (!u.hostname || !pageHost) return 0;
    const recPort = u.port || "";
    const hostEq = u.hostname === pageHost;
    const portEq = recPort === pagePort;
    if (hostEq) {
      if (!portEq) return 240;
      return 300 + (pagePath && u.pathname !== "/" && pagePath.startsWith(u.pathname) ? 100 : 0);
    }
    if (registrableDomain(u.hostname) !== registrableDomain(pageHost)) return 0;
    if (!portEq) return 170;
    if (stripWww(u.hostname) === stripWww(pageHost)) return 220;
    return 200;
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
        // 模板与分类定义：extrasCt 为服务端原样保存的密文，extras 为解锁后的明文结构
        extrasCt: s.extrasCt || null,
        extras: s.extras || { templates: [], categories: [] },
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
      memVaultKeyB64 = null;
      await this.writeState({
        vaultKeyB64: null,
        vaultMeta: null,
        items: {},
        plain: {},
        extrasCt: null,
        extras: { templates: [], categories: [] },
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
      memVaultKeyB64 = null;
      await this.writeState({ vaultKeyB64: null, plain: {}, extras: { templates: [], categories: [] } });
      return s;
    },

    isUnlocked(s) {
      return !!(s && s.vaultMeta && (s.vaultKeyB64 || memVaultKeyB64));
    },

    /** 当前会话内的内存密钥（rememberKey=false 时唯一可用来源；没有则为 null） */
    sessionKeyB64() {
      return memVaultKeyB64;
    },

    /** 用缓存的 vaultKey 恢复工作密钥 */
    async restoreKeys(s) {
      const b64 = (s && s.vaultKeyB64) || memVaultKeyB64;
      if (!b64) throw new Error("保险库未解锁");
      const { vaultKeyCrypto, hashKey } = await VaultCrypto.restoreFromVaultKeyB64(b64);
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
      if (s.config.rememberKey === false) {
        // 不落盘：只放内存供本次会话使用（见文件顶部注释）
        memVaultKeyB64 = vaultKeyB64;
        await this.writeState({ vaultKeyB64: null });
      } else {
        memVaultKeyB64 = null;
        await this.writeState({ vaultKeyB64 });
      }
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

    /**
     * 条目关联的全部网址：主网址 url + 附加网址数组 urls（1.2.7 起，同一账密可配多个网址）。
     * 旧版本条目没有 urls 字段，自动退化为单网址。
     */
    itemUrls(p) {
      const extra = Array.isArray(p && p.urls) ? p.urls : [];
      return [p && p.url, ...extra].filter((u) => typeof u === "string" && u.trim());
    },

    /** 两个主机名是否属于同一注册域（eTLD+1 近似；www 差异也算同站） */
    sameRegistrableDomain(h1, h2) {
      const a = registrableDomain(h1);
      const b = registrableDomain(h2);
      return !!a && !!b && a === b;
    },

    /** 按当前页面 URL 挑出可填充的凭据（1.2.9 分级匹配；1.3.0 精确到端口） */
    matchCredentials(s, pageUrl) {
      let pageHost = "";
      let pagePath = "";
      let pagePort = "";
      try {
        const u = new URL(pageUrl);
        pageHost = u.hostname;
        pagePath = u.pathname;
        pagePort = u.port || "";
      } catch (e) {
        return [];
      }
      const out = [];
      for (const [id, p] of Object.entries(s.plain || {})) {
        if (!p || p.deleted) continue;
        // 遍历该条目的所有网址，取与当前页面匹配等级最高的一条
        let bestScore = 0;
        let bestUrl = "";
        let bestHost = "";
        for (const su of this.itemUrls(p)) {
          const sc = siteMatchScore(su, pageHost, pagePort, pagePath);
          if (sc > bestScore) {
            bestScore = sc;
            bestUrl = su;
            bestHost = hostOfUrl(su);
          }
        }
        if (!bestScore) continue;
        out.push({
          id,
          title: p.title || bestUrl || p.url,
          username: p.username || "",
          password: p.password || "",
          totp: p.totp || "",
          url: bestUrl,
          host: bestHost,
          favorite: !!p.favorite,
          updatedAtClient: String(p.updatedAtClient || ""),
          score: bestScore,
        });
      }
      // ① 匹配等级（精确 host > www 等价 > 同注册域子域，路径前缀在同 host 内加成）
      // ② 收藏  ③ 最近更新  ④ 标题：同级内给出稳定且符合直觉的顺序
      return out
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(b.favorite) - Number(a.favorite) ||
            b.updatedAtClient.localeCompare(a.updatedAtClient) ||
            String(a.title).localeCompare(String(b.title)),
        )
        .slice(0, 8)
        .map(({ score, updatedAtClient, ...rest }) => rest);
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
      let pageHost = "";
      let pagePort = "";
      try {
        const u = new URL(pageUrl || "");
        pageHost = u.hostname;
        pagePort = u.port || "";
      } catch (e) {
        pageHost = "";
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
        const urls = this.itemUrls(p);
        const hay = (title + "\n" + username + "\n" + urls.join("\n")).toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
        // 任一网址与当前页面的最高匹配等级决定展示网址与同站判定（1.2.9：
        // 同注册域即算同站，www/子域差异不再被误标成「其他站点」）
        let matchScore = 0;
        let displayUrl = urls[0] || "";
        let recHost = hostOfUrl(displayUrl);
        for (const su of urls) {
          const sc = siteMatchScore(su, pageHost, pagePort, "");
          if (sc > matchScore) {
            matchScore = sc;
            displayUrl = su;
            recHost = hostOfUrl(su);
          }
        }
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
          url: displayUrl,
          host: recHost,
          sameSite: matchScore > 0,
          favorite: !!p.favorite,
          _pos: pos === -1 ? 1e9 : pos,
          _ms: matchScore,
        });
      }
      // ① 同站（同注册域）优先 ② 同站内按匹配精确度（精确 host > www 等价 > 子域）
      // ③ 收藏 ④ 关键词在标题中的最早位置（前缀/靠前优先） ⑤ 标题
      hits.sort(
        (a, b) =>
          (b.sameSite ? 1 : 0) - (a.sameSite ? 1 : 0) ||
          b._ms - a._ms ||
          Number(b.favorite) - Number(a.favorite) ||
          a._pos - b._pos ||
          a.title.localeCompare(b.title),
      );
      const total = hits.length;
      return { items: hits.slice(0, FILL_SEARCH_LIMIT).map(stripSortKey), total, truncated: total > FILL_SEARCH_LIMIT };
    },

    /**
     * 找到与给定账密完全相同的既有条目（1.2.8）。
     * 用途：登录捕获时若「同用户名+同密码」的条目已存在（只是本站网址不在其列表里），
     * 提示用户「并入该条目」而不是新建——从源头避免合并工具要处理的重复数据。
     */
    findSameCredEntry(s, username, password) {
      const u = String(username || "");
      const pw = String(password || "");
      if (!pw) return null;
      for (const [id, p] of Object.entries(s.plain || {})) {
        if (!p || p.deleted) continue;
        if (String(p.username || "") !== u) continue;
        if (String(p.password || "") !== pw) continue;
        return { id, p };
      }
      return null;
    },

    /**
     * 保存提示的意图判定（1.3.1）：在 needsSave 的基础上进一步区分两种场景，
     * 页内气泡与弹窗卡片据此显示不同的标题与主按钮：
     *   - needSave=false                  同站同账号同密码已存在，无需提示；
     *   - needSave=true + isUpdate=true   同站同账号已存在但密码不同（改密）→「更新登录信息？」
     *   - needSave=true + isUpdate=false  全新凭据 →「保存登录信息？」
     * 「同站」粒度与填充匹配一致（1.3.0 起）：(域名/IP)+端口 完全一致。
     */
    saveIntent(s, pageUrl, username, password) {
      let pageHost = "";
      let pagePort = "";
      try {
        const u = new URL(pageUrl);
        pageHost = u.hostname;
        pagePort = u.port || "";
      } catch (e) {
        return { needSave: false, isUpdate: false };
      }
      let isUpdate = false;
      for (const p of Object.values(s.plain || {})) {
        if (!p || p.deleted) continue;
        // 同一账密可配多个网址（urls）：任一网址与当前页面「host+端口」完全一致即视为同站
        let sameSite = false;
        for (const su of this.itemUrls(p)) {
          try {
            const u2 = new URL(su);
            if (u2.hostname === pageHost && (u2.port || "") === pagePort) {
              sameSite = true;
              break;
            }
          } catch (e) {
            /* 非法网址跳过 */
          }
        }
        if (!sameSite) continue;
        if (String(p.username || "") !== String(username || "")) continue;
        if (String(p.password || "") === String(password || "")) return { needSave: false, isUpdate: false };
        isUpdate = true; // 同站同账号但密码不同：改密场景（继续扫完，若另有完全相同的会提前返回）
      }
      return { needSave: true, isUpdate };
    },

    /** 判断是否需要询问保存（同站同账号且密码相同则不提示）。
     * 1.3.0 起「同站」精确到 (域名/IP)+端口：同一主机的不同端口视为不同服务，
     * 各自保存、各自提示，与填充匹配的粒度保持一致。1.3.1 起委托 saveIntent。 */
    needsSave(s, pageUrl, username, password) {
      return this.saveIntent(s, pageUrl, username, password).needSave;
    },
  };

  self.VaultStore = VaultStore;
})();

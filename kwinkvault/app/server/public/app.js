/**
 * KwinkVault —— Web 保险库逻辑（无框架，原生 JS）。
 *
 * 安全基线：
 *  - 主密码只在本机派生密钥，不发往服务端；
 *  - 明文条目只存在内存（S.plain），锁定/刷新即丢弃；
 *  - sessionStorage 不缓存主密码，仅缓存 vaultKey（B64）供 15 分钟内刷新免解锁；
 *  - 自动锁定：15 分钟无操作。
 */

"use strict";

const VC = window.VaultCrypto;
const { api, wsUrl, deviceId } = window.FnosApi;

/**
 * 把内部错误码翻成用户能看懂、且能据此行动的话。
 *
 * 起因：飞牛桌面用 HTTP 打开应用时没有 crypto.subtle，创建保险库会直接抛
 *   TypeError: Cannot read properties of undefined (reading 'importKey')
 * 这种英文内部报错对用户毫无意义。现在加密内核自带纯 JS 兜底，正常不会
 * 再出现这条路径，但保留映射用于兜底内核缺失等极端情况。
 */
function friendlyError(e) {
  const code = e && e.code;
  const msg = String((e && e.message) || "");
  if (code === "NETWORK") return msg;
  if (code === "BAD_PASSWORD" || msg === "BAD_PASSWORD") return "主密码错误";
  if (code === "BAD_VAULT" || msg === "BAD_VAULT") return "保险库数据异常，无法解开密钥";
  if (code === "UNSUPPORTED_KDF") return "该保险库使用了本版本不支持的密钥派生算法";
  if (code === "NO_RECOVERY") return "这个保险库没有配置恢复码，无法用恢复码重置";
  if (code === "BAD_RECOVERY_CODE") return "恢复码不正确，请核对后重试";
  if (code === "BAD_RECOVERY_BLOB") return "恢复码数据已损坏，无法解出密钥";
  if (code === "NO_CRYPTO_BACKEND") {
    return "当前浏览器环境缺少加密能力（WebCrypto 与内置兜底均不可用），请更换较新的浏览器";
  }
  if (/(subtle|importKey|getRandomValues)/i.test(msg) && /undefined/i.test(msg)) {
    return "当前页面缺少 WebCrypto（非 HTTPS 且非 localhost），且内置加密兜底未加载，请重新安装应用";
  }
  return msg || "操作失败";
}

/* ───────────── 全局状态 ───────────── */

const S = {
  session: null,
  vault: null, // 服务端返回的保险库元数据
  vaultKey: null, // CryptoKey
  hashKey: null, // CryptoKey
  items: new Map(), // id -> 服务端记录（密文 + 同步元数据）
  plain: new Map(), // id -> 解密后的 payload
  // 加密的模板与分类定义：extrasCt 是服务端原样保存的密文，extras 是解锁后的结构
  extrasCt: null,
  extras: { templates: [], categories: [] },
  cursor: 0,
  selectedId: null,
  ws: null,
  wsRetry: 0,
  localSeq: Number(sessionStorage.getItem("kwinkvault.localSeq") || 0),
  unlocked: false,
  syncing: false,
};

const LOCK_AFTER_MS = 15 * 60 * 1000;
let lastActivity = Date.now();

const $ = (sel) => document.querySelector(sel);
const VIEWS = ["view-noauth", "view-setup", "view-unlock", "view-recover", "view-vault", "view-settings"];

function show(id) {
  for (const v of VIEWS) $("#" + v).hidden = v !== id;
  $("#btn-settings").hidden = id !== "view-vault";
  $("#btn-lock").hidden = !S.unlocked;
  $("#btn-settings").textContent = id === "view-settings" ? "← 返回保险库" : "设置";
  // 独立部署（Docker）：管理会话可主动退出；fnOS 形态由统一网关管登录态，不显示
  const logoutBtn = $("#btn-logout");
  if (logoutBtn) logoutBtn.hidden = !(S.session && S.session.standalone) || id === "view-noauth";
}

function toast(msg, bad) {
  const el = document.createElement("div");
  el.className = "toast" + (bad ? " bad" : "");
  el.textContent = msg;
  $("#toast").appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function setSync(text, cls) {
  const el = $("#sync-status");
  el.textContent = text;
  el.className = "pill" + (cls ? " " + cls : "");
}

function touchActivity() {
  lastActivity = Date.now();
}
["click", "keydown", "pointerdown", "scroll"].forEach((ev) => document.addEventListener(ev, touchActivity, true));

/* ───────────── 启动 ───────────── */

async function boot() {
  // 顶栏版本号：/health 是公开接口，未登录/锁定/异常状态下都能显示（与插件端统一为 12px 灰色小字）
  api("GET", "/health")
    .then((h) => {
      const el = document.getElementById("app-ver");
      if (el && h.version) el.textContent = "v" + h.version;
    })
    .catch(() => {});

  // 加密内核自检：纯 JS 兜底在非安全上下文（HTTP + 非 localhost）下自动接管。
  // 这不是异常情况 —— 飞牛桌面就是这么打开应用的 —— 但要如实告诉用户，
  // 并说明代价（派生会慢一些），避免他以为卡死了。
  if (!VC) {
    $("#noauth-msg").textContent = "加密模块未加载，请重新安装应用。";
    show("view-noauth");
    return;
  }
  if (VC.usingFallback) {
    console.info("[kwinkvault] 当前为非安全上下文（HTTP 且非 localhost），已启用纯 JS 加密内核");
  }

  try {
    S.session = await api("GET", "/session");
  } catch (e) {
    $("#noauth-msg").textContent =
      e.code === "NETWORK" ? e.message : "请从飞牛 fnOS 桌面打开本应用（需要登录态）。(" + e.code + ")";
    show("view-noauth");
    return;
  }

  let vault;
  try {
    vault = await api("GET", "/vault");
  } catch (e) {
    $("#noauth-msg").textContent = "读取保险库失败：" + e.message;
    show("view-noauth");
    return;
  }
  S.vault = vault;
  $("#un-hint").textContent = `用户 ${S.session.username || S.session.uid} · 共 ${vault.itemCount} 条记录`;

  if (!vault.configured) {
    show("view-setup");
    return;
  }

  // 15 分钟内刷新页面可用 sessionStorage 里的 vaultKey 免解锁
  const cached = sessionStorage.getItem("kwinkvault.vk");
  if (cached) {
    try {
      const { vaultKeyCrypto, hashKey } = await VC.restoreFromVaultKeyB64(cached);
      await enterVault(vaultKeyCrypto, hashKey, false);
      return;
    } catch (e) {
      sessionStorage.removeItem("kwinkvault.vk");
    }
  }
  show("view-unlock");
  $("#un-pw").focus();
}

/* ───────────── 创建 / 解锁 ───────────── */

function pwStrength(pw) {
  let score = 0;
  if (pw.length >= 10) score++;
  if (pw.length >= 16) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  return Math.min(score, 5);
}

$("#su-pw").addEventListener("input", (e) => {
  const s = pwStrength(e.target.value);
  const bar = $("#su-strength");
  bar.innerHTML = `<i style="width:${s * 20}%;background:${s < 3 ? "var(--danger)" : s < 4 ? "var(--warn)" : "var(--ok)"}"></i>`;
});

$("#su-create").addEventListener("click", async () => {
  const pw = $("#su-pw").value;
  const pw2 = $("#su-pw2").value;
  const err = $("#su-err");
  err.textContent = "";
  if (pw.length < 8) return (err.textContent = "主密码至少 8 位");
  if (pw !== pw2) return (err.textContent = "两次输入不一致");
  if (!$("#su-ack").checked) return (err.textContent = "请先确认你已了解主密码无法找回");

  const btn = $("#su-create");
  btn.disabled = true;
  btn.textContent = "正在派生密钥…";
  try {
    // 纯 JS 兜底（HTTP 非安全上下文）下 PBKDF2 是同步计算，
    // 会让出一次事件循环之外全程阻塞主线程。先重绘一次按钮文字，
    // 让用户看到「正在派生」再去算，否则页面会像卡死。
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const created = await VC.createVault(pw, Number($("#su-iter").value));
    const payload = {
      kdf: created.kdf,
      protectedVaultKey: created.protectedVaultKey,
      verifier: created.verifier,
      recovery: created.recovery,
    };
    S.vault = await api("POST", "/vault/init", payload);
    // 恢复码只在创建这一刻存在，必须先逼用户保存，再让他进保险库
    await showRecoveryCode(created.recoveryCode);
    await enterVault(created.vaultKeyCrypto, created.hashKey, true);
    toast("保险库已创建");
  } catch (e) {
    err.textContent = friendlyError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "创建保险库";
  }
});

async function doUnlock() {
  const pw = $("#un-pw").value;
  const err = $("#un-err");
  err.textContent = "";
  if (!pw) return;
  const btn = $("#un-go");
  btn.disabled = true;
  btn.textContent = "正在派生密钥…";
  try {
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const { vaultKeyCrypto, hashKey } = await VC.unlockVault(
      pw,
      S.vault.kdf,
      S.vault.protectedVaultKey,
      S.vault.verifier,
    );
    await enterVault(vaultKeyCrypto, hashKey, true);
  } catch (e) {
    err.textContent = e.code === "BAD_PASSWORD" ? "主密码错误" : "解锁失败：" + friendlyError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "解锁";
    $("#un-pw").value = "";
  }
}
$("#un-go").addEventListener("click", doUnlock);
$("#un-pw").addEventListener("keydown", (e) => e.key === "Enter" && doUnlock());

/* ───────────── 恢复码 ───────────── */

/**
 * 展示恢复码并强制确认已保存。必须勾选才能关闭 —— 否则等于没给退路。
 * @returns {Promise<void>} 用户确认后 resolve
 */
function showRecoveryCode(code) {
  return new Promise((resolve) => {
    // 传进来的是归一化后的 32 位裸码（参与 KDF 的形态），展示/复制/下载统一用 4 字符分组版，
    // 否则界面上是一长串没有分隔的字符，与输入框的 XXXX-XXXX-… 提示自相矛盾，也很容易抄错
    const shown = VC.formatRecoveryCode ? VC.formatRecoveryCode(code) : code;
    const m = openModal(`
      <h3>保存你的恢复码</h3>
      <p class="muted">
        这是忘记主密码时<b>唯一</b>的退路。它<b>不会再次显示</b>，服务端也没有它的明文，
        丢了就真的找不回来了 —— 请现在就抄下来或存进另一个地方。
      </p>
      <div class="code" id="rk-code">${escapeHtml(shown)}</div>
      <div class="row">
        <button class="btn sm" id="rk-copy">复制</button>
        <button class="btn sm" id="rk-download">下载为 txt</button>
      </div>
      <label class="check"><input type="checkbox" id="rk-ack" /> 我已离线保存这枚恢复码</label>
      <div class="modal-actions">
        <button class="btn primary" id="rk-done" disabled>确认，继续</button>
      </div>`);

    m.querySelector("#rk-copy").addEventListener("click", async () => {
      const ok = await copyOrFallback(code, "恢复码");
      if (!ok) {
        // 弹窗也被拦截：选中文本让用户手动复制
        const range = document.createRange();
        range.selectNodeContents(m.querySelector("#rk-code"));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        toast("已选中，请按 Ctrl+C 复制");
      }
    });

    m.querySelector("#rk-download").addEventListener("click", () => {
      download(
        `kwinkvault-recovery-code-${new Date().toISOString().slice(0, 10)}.txt`,
        `KwinkVault 恢复码\n生成时间：${new Date().toISOString()}\n\n${code}\n\n` +
          `· 这是忘记主密码时唯一能重新打开保险库的方式\n` +
          `· 请离线保存（打印 / 存入另一个密码库），不要只留在本机\n` +
          `· 重新生成恢复码会让这一枚立即作废\n`,
        "text/plain",
      );
      toast("已下载");
    });

    const done = m.querySelector("#rk-done");
    m.querySelector("#rk-ack").addEventListener("change", (e) => (done.disabled = !e.target.checked));
    done.addEventListener("click", () => {
      closeModal();
      resolve();
    });
  });
}

/* 用恢复码重置主密码 */
$("#un-recover").addEventListener("click", () => {
  if (!S.vault || !S.vault.recovery) {
    toast("这个保险库没有设置恢复码，只能用主密码解锁", true);
    return;
  }
  $("#rc-err").textContent = "";
  show("view-recover");
  $("#rc-code").focus();
});
$("#rc-cancel").addEventListener("click", () => {
  $("#rc-code").value = $("#rc-pw").value = $("#rc-pw2").value = "";
  show("view-unlock");
});

async function doRecover() {
  const code = $("#rc-code").value.trim();
  const pw = $("#rc-pw").value;
  const pw2 = $("#rc-pw2").value;
  const err = $("#rc-err");
  err.textContent = "";
  if (!code) return (err.textContent = "请输入恢复码");
  if (pw.length < 8) return (err.textContent = "新主密码至少 8 位");
  if (pw !== pw2) return (err.textContent = "两次输入不一致");
  if (!S.vault || !S.vault.recovery) return (err.textContent = "此保险库未设置恢复码，无法重置");

  const btn = $("#rc-go");
  btn.disabled = true;
  btn.textContent = "正在验证恢复码…";
  try {
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const { vaultKeyCrypto } = await VC.recoverVaultKey(code, S.vault.recovery);
    btn.textContent = "正在重新包装密钥…";
    // 旧恢复码用过即废：连同新主密码一起换发一枚新的
    const wrapped = await VC.rewrapVault(pw, S.vault.kdf, vaultKeyCrypto);
    const freshRecovery = await VC.createRecoveryWrap(vaultKeyCrypto);
    S.vault = await api("POST", "/vault/rotate", { ...wrapped, recovery: freshRecovery.blob });
    $("#rc-code").value = $("#rc-pw").value = $("#rc-pw2").value = "";
    await showRecoveryCode(freshRecovery.code);
    await enterVault(vaultKeyCrypto, await VC.deriveHashKey(vaultKeyCrypto), true);
    toast("主密码已重置");
  } catch (e) {
    err.textContent =
      e.message === "BAD_RECOVERY_CODE" ? "恢复码不正确" : "重置失败：" + friendlyError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "验证并设置新主密码";
  }
}
$("#rc-go").addEventListener("click", doRecover);

/* ───────────── 进入保险库 ───────────── */

async function enterVault(vaultKeyCrypto, hashKey, cache) {
  S.vaultKey = vaultKeyCrypto;
  S.hashKey = hashKey;
  S.unlocked = true;
  $("#un-pw").value = "";

  if (cache) {
    try {
      sessionStorage.setItem("kwinkvault.vk", await VC.exportKeyB64(vaultKeyCrypto));
    } catch (e) {
      /* 某些环境禁止导出，忽略 */
    }
  }

  show("view-vault");
  setSync("同步中…");
  try {
    await fullReload();
    setSync(`已同步 · ${S.plain.size} 条`);
  } catch (e) {
    setSync("同步失败", "bad");
    toast("拉取保险库失败：" + e.message, true);
  }
  connectWs();
}

/* ───────────── 模板与分类定义（加密随库同步） ───────────── */

const EXTRAS_AAD = "kwinkvault-extras";

function emptyExtras() {
  return { templates: [], categories: [] };
}

function normalizeExtras(raw) {
  const e = raw && typeof raw === "object" ? raw : {};
  return {
    templates: Array.isArray(e.templates)
      ? e.templates.filter((t) => t && typeof t === "object").map((t) => ({
          name: String(t.name || "未命名模板").slice(0, 60),
          fields: Array.isArray(t.fields)
            ? t.fields.map((f) => String(f || "").slice(0, 60)).filter((s) => s.trim()).slice(0, 30)
            : [],
        }))
      : [],
    categories: Array.isArray(e.categories)
      ? e.categories.map((c) => String(c || "").trim()).filter((s) => s).slice(0, 60)
      : [],
  };
}

async function decryptExtras(ct) {
  if (!ct || !ct.iv || !ct.ct) return emptyExtras();
  try {
    const json = await VC.openString(S.vaultKey, ct, EXTRAS_AAD);
    return normalizeExtras(JSON.parse(json));
  } catch (e) {
    console.warn("模板与分类定义解密失败，按空处理", e.message);
    return emptyExtras();
  }
}

async function applyExtrasRecord(ct) {
  S.extrasCt = ct || null;
  S.extras = await decryptExtras(S.extrasCt);
  renderCategoryFilter();
  renderList();
}

async function reloadExtras() {
  if (!S.unlocked) return;
  try {
    const r = await api("GET", "/extras");
    await applyExtrasRecord(r.extras);
  } catch (e) {
    console.warn("读取模板与分类失败", e.message);
  }
}

async function saveExtras() {
  if (!S.unlocked) throw new Error("请先解锁保险库");
  S.extras = normalizeExtras(S.extras);
  const ct = await VC.sealString(S.vaultKey, JSON.stringify(S.extras), EXTRAS_AAD);
  const r = await api("POST", "/extras", { extras: ct });
  S.extrasCt = r.extras || null;
  renderCategoryFilter();
  renderList();
  if (!$("#view-settings").hidden) renderTemplateSettings();
}

function renderCategoryFilter() {
  const sel = $("#cat-filter");
  if (!sel) return;
  const old = sel.value || "";
  sel.innerHTML =
    '<option value="">全部分类</option>' +
    S.extras.categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  sel.value = S.extras.categories.includes(old) ? old : "";
}

async function fullReload() {
  const v = await api("GET", "/vault");
  S.vault = v;
  await applyExtrasRecord(v.extras);
  S.cursor = v.seq || 0;
  S.items.clear();
  S.plain.clear();
  for (const it of v.items || []) {
    S.items.set(it.id, it);
    if (!it.deleted && it.ct) {
      try {
        S.plain.set(it.id, JSON.parse(await VC.openString(S.vaultKey, it.ct, it.id)));
      } catch (e) {
        console.warn("解密失败", it.id, e.message);
      }
    }
  }
  renderList();
  if (S.selectedId && !S.items.has(S.selectedId)) S.selectedId = null;
  renderDetail();
}

/* ───────────── 同步 ───────────── */

async function pullChanges() {
  if (!S.unlocked || S.syncing) return;
  S.syncing = true;
  try {
    const r = await api("GET", `/sync/changes?cursor=${encodeURIComponent(S.cursor)}&limit=200`);
    if (r.resync) {
      await fullReload();
    } else {
      for (const ch of r.changes || []) {
        const it = ch.item;
        if (!it) continue;
        S.items.set(it.id, it);
        if (it.deleted || !it.ct) {
          S.plain.delete(it.id);
          if (S.selectedId === it.id) S.selectedId = null;
        } else {
          try {
            S.plain.set(it.id, JSON.parse(await VC.openString(S.vaultKey, it.ct, it.id)));
          } catch (e) {
            console.warn("解密失败", it.id, e.message);
          }
        }
      }
      S.cursor = r.nextCursor;
      renderList();
      renderDetail();
    }
    setSync(`已同步 · ${S.plain.size} 条`);
  } catch (e) {
    setSync("同步失败", "bad");
  } finally {
    S.syncing = false;
  }
}

/* ───────────── 本地加密修改历史（1.1.2） ─────────────
 * 历史不随同步走，仅存在当前浏览器 localStorage，整体用保险库密钥 AES-GCM 加密；
 * 锁定后密钥只在内存中、无法解密。每条凭据最多保留 HIST_LIMIT 个旧版本。
 */
const HIST_LIMIT = 10;

function histStorageKey() {
  const uid = (S.session && (S.session.uid || S.session.username)) || "default";
  return `kwinkvault.hist.${uid}`;
}

async function loadHist() {
  try {
    let raw = localStorage.getItem(histStorageKey());
    if (!raw) {
      // 品牌更名（1.2.0）前历史数据存在旧键名下：读一次并搬到新键（幂等）
      const legacyKey = histStorageKey().replace(/^kwinkvault\.hist\./, "fnosvault.hist.");
      raw = legacyKey !== histStorageKey() ? localStorage.getItem(legacyKey) : null;
      if (raw) {
        try {
          localStorage.setItem(histStorageKey(), raw);
          localStorage.removeItem(legacyKey);
        } catch (e) {
          /* 配额不足等情况放弃搬迁，本次仍可读旧键 */
        }
      }
    }
    if (!raw) return { items: {} };
    const sealed = JSON.parse(raw);
    const json = await VC.openString(S.vaultKey, sealed, "fnosvault-hist");
    const obj = JSON.parse(json);
    return obj && obj.items ? obj : { items: {} };
  } catch (e) {
    // 更换主密码/换浏览器后旧密文解不开：视为空，下次保存时覆盖，不阻塞编辑
    return { items: {} };
  }
}

async function saveHist(hist) {
  const sealed = await VC.sealString(S.vaultKey, JSON.stringify(hist), "fnosvault-hist");
  localStorage.setItem(histStorageKey(), JSON.stringify(sealed));
}

async function recordHistory(id, oldPayload, by) {
  if (!oldPayload || !S.vaultKey) return;
  const hist = await loadHist();
  const list = hist.items[id] || [];
  list.unshift({
    hid: VC.newUuid(),
    savedAt: new Date().toISOString(),
    by: String(by || "manual").slice(0, 32),
    payload: oldPayload,
  });
  hist.items[id] = list.slice(0, HIST_LIMIT);
  await saveHist(hist);
}

async function dropHist(id) {
  const hist = await loadHist();
  if (!hist.items[id]) return;
  delete hist.items[id];
  await saveHist(hist);
}

/** 提交一批变更；返回 {applied, conflicts} */
async function pushOps(ops) {
  const r = await api("POST", "/sync/push", { deviceId: deviceId(), ops });
  for (const a of r.applied || []) {
    if (a.item) {
      S.items.set(a.id, a.item);
      S.cursor = Math.max(S.cursor, 0);
    }
  }
  return r;
}

async function saveItem(id, payload, baseRev) {
  // 先快照旧版本：只有本次对 id 的修改真正落库，才会写入本地修改历史
  const previous = S.plain.get(id) ? JSON.parse(JSON.stringify(S.plain.get(id))) : null;
  const ct = await VC.sealString(S.vaultKey, JSON.stringify(payload), id);
  const contentHash = await VC.contentHash(S.hashKey, payload);
  S.localSeq += 1;
  sessionStorage.setItem("kwinkvault.localSeq", String(S.localSeq));
  const ops = [
    {
      idempotencyKey: `${deviceId()}:${S.localSeq}`,
      baseRev: baseRev === undefined ? (S.items.get(id) ? S.items.get(id).rev : 0) : baseRev,
      item: { id, ct, contentHash, deleted: false, origin: deviceId() },
    },
  ];

  let r = await pushOps(ops);
  let round = 0;
  while ((r.conflicts || []).length && round < 3) {
    const c = r.conflicts[0];
    const serverItem = c.server;
    let serverPayload = null;
    if (serverItem && serverItem.ct) {
      try {
        serverPayload = JSON.parse(await VC.openString(S.vaultKey, serverItem.ct, id));
      } catch (e) {
        serverPayload = null;
      }
    }

    if (serverPayload && String(serverPayload.updatedAtClient || "") > String(payload.updatedAtClient || "")) {
      // 服务器版本更新：接受它，把本次改动另存为「冲突副本」，绝不静默丢弃
      const copyId = VC.newUuid();
      const copyPayload = {
        ...payload,
        title: (payload.title || "未命名") + "（冲突副本）",
        updatedAtClient: new Date().toISOString(),
      };
      const ct2 = await VC.sealString(S.vaultKey, JSON.stringify(copyPayload), copyId);
      const hash2 = await VC.contentHash(S.hashKey, copyPayload);
      S.localSeq += 1;
      r = await pushOps([
        {
          idempotencyKey: `${deviceId()}:${S.localSeq}`,
          baseRev: 0,
          item: { id: copyId, ct: ct2, contentHash: hash2, deleted: false, origin: deviceId() },
        },
      ]);
      toast("该条目在其他设备被更新，本次改动已保存为冲突副本", true);
      S.selectedId = copyId;
      break;
    } else {
      // 本地更新：以服务器当前 rev 为基准覆盖
      const base = serverItem ? serverItem.rev : 0;
      r = await pushOps([{ ...ops[0], baseRev: base }]);
    }
    round++;
  }
  if ((r.conflicts || []).length) toast("同步冲突未能自动解决，请稍后重试", true);

  // 仅当 id 本身产生了新版本（非 unchanged/duplicate，且不是转成冲突副本）才记历史
  const appliedOk = (r.applied || []).some((a) => a.id === id && !a.unchanged && !a.duplicate);
  if (previous && appliedOk) await recordHistory(id, previous, payload.source || "manual");

  await pullChanges();
  renderList();
  renderDetail();
  return r;
}

async function deleteItem(id) {
  const baseRev = S.items.get(id) ? S.items.get(id).rev : 0;
  S.localSeq += 1;
  await pushOps([
    {
      idempotencyKey: `${deviceId()}:d${S.localSeq}`,
      baseRev,
      item: { id, deleted: true, origin: deviceId() },
    },
  ]);
  S.plain.delete(id);
  await dropHist(id); // 条目删除，本地历史一并清除
  if (S.selectedId === id) S.selectedId = null;
  await pullChanges();
  renderList();
  renderDetail();
  toast("已删除（其他设备同步后同样删除）");
}

function connectWs() {
  if (S.ws) {
    try {
      S.ws.close();
    } catch (e) {
      /* ignore */
    }
    S.ws = null;
  }
  try {
    const ws = new WebSocket(wsUrl());
    S.ws = ws;
    ws.onopen = () => {
      S.wsRetry = 0;
    };
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.type === "changed") {
          pullChanges();
          reloadExtras();
        }
      } catch (e) {
        /* ignore */
      }
    };
    ws.onclose = () => {
      if (!S.unlocked) return;
      S.wsRetry = Math.min(S.wsRetry + 1, 6);
      setTimeout(connectWs, 1000 * 2 ** S.wsRetry); // 指数退避重连
    };
    ws.onerror = () => ws.close();
  } catch (e) {
    /* WebSocket 不可用时依赖手动同步 */
  }
}

setInterval(() => {
  if (S.unlocked && Date.now() - lastActivity > LOCK_AFTER_MS) lockNow();
}, 20000);

function lockNow() {
  S.vaultKey = null;
  S.hashKey = null;
  S.unlocked = false;
  S.plain.clear();
  S.items.clear();
  S.selectedId = null;
  sessionStorage.removeItem("kwinkvault.vk");
  if (S.ws) {
    try {
      S.ws.close();
    } catch (e) {
      /* ignore */
    }
    S.ws = null;
  }
  setSync("已锁定", "off");
  show("view-unlock");
  $("#un-pw").focus();
}

/* ───────────── 列表与详情 ───────────── */

function filtered() {
  const q = $("#q").value.trim().toLowerCase();
  const cat = $("#cat-filter") ? $("#cat-filter").value : "";
  const arr = [...S.plain.entries()].map(([id, p]) => ({ id, p }));
  const byText = q
    ? arr.filter(({ p }) =>
        [p.title, p.username, p.url, ...(Array.isArray(p.urls) ? p.urls : []), p.notes, p.category].some((x) =>
          String(x || "").toLowerCase().includes(q),
        ),
      )
    : arr;
  const hit = cat ? byText.filter(({ p }) => String(p.category || "") === cat) : byText;
  // 收藏置顶，其余按标题排序
  return hit.sort(
    (a, b) =>
      Number(!!b.p.favorite) - Number(!!a.p.favorite) ||
      String(a.p.title || "").localeCompare(String(b.p.title || ""), "zh-CN"),
  );
}

function renderList() {
  const list = $("#list");
  const rows = filtered();
  list.innerHTML = "";
  for (const { id, p } of rows) {
    const el = document.createElement("div");
    el.className = "item" + (id === S.selectedId ? " active" : "");
    const title = p.title || "未命名";
    el.innerHTML = `<div class="avatar">${escapeHtml(title.slice(0, 1).toUpperCase())}</div>
      <div class="meta"><div class="title"></div><div class="sub"></div></div>
      ${p.favorite ? '<span class="fav-star" title="已收藏">★</span>' : ""}
      ${p.category ? `<span class="badge cat">${escapeHtml(p.category)}</span>` : ""}
      ${p.totp ? '<span class="badge">TOTP</span>' : ""}`;
    el.querySelector(".title").textContent = title;
    el.querySelector(".sub").textContent = p.username || p.url || "";
    el.addEventListener("click", () => {
      S.selectedId = id;
      renderList();
      renderDetail();
    });
    list.appendChild(el);
  }
  $("#list-foot").textContent = `共 ${S.plain.size} 条${rows.length !== S.plain.size ? ` · 匹配 ${rows.length} 条` : ""}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ───────────── 剪贴板桥接 ─────────────
 *
 * 背景（真实踩坑）：飞牛桌面用 HTTP + 局域网 IP 在跨源 iframe 里打开本应用：
 *  ① 非安全上下文 → navigator.clipboard 不存在（点「复制配对码」毫无反应）；
 *  ② 跨源 iframe 没有 allow="clipboard-write" → document.execCommand("copy")
 *     在新版 Chromium 里也可能返回 false。
 * 三条路依次降级：Clipboard API → execCommand → 顶层新窗口里一键复制。
 */

/**
 * 统一剪贴板写入。
 * @returns {Promise<{ok:boolean, via?:string, reason?:string}>}
 */
async function copyToClipboard(text) {
  const value = String(text == null ? "" : text);

  // 路径 1：异步 Clipboard API（仅安全上下文）
  if (window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return { ok: true, via: "clipboard-api" };
    } catch (e) {
      /* 被权限策略拒绝等：继续降级 */
    }
  }

  // 路径 2：临时 textarea + execCommand（必须在用户点击的同步调用链里）
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand("copy");
    ta.remove();
    if (ok) return { ok: true, via: "execCommand" };
  } catch (e) {
    /* 继续降级 */
  }

  return { ok: false, reason: "COPY_BLOCKED" };
}

/**
 * 路径 3：顶层窗口兜底。跨源 iframe 里剪贴板被 Permissions Policy 拒绝时，
 * 打开一个自包含的 blob 页面（无第三方来源、不经过任何网络），页面会先自动尝试
 * 复制，失败也有一个真实用户手势的「复制」按钮。
 * @returns {Window | null} 返回 null 表示弹窗也被拦截
 */
function openCopyWindow(text, title) {
  // 注入文本时把 < 转成 unicode 转义，从根上杜绝把 </script> 注入内联脚本的可能
  const textJson = JSON.stringify(String(text == null ? "" : text)).replace(/</g, "\\u003c");
  const titleJson = JSON.stringify(String(title || "复制内容")).replace(/</g, "\\u003c");
  const html =
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/>" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>" +
    "<title>复制内容</title><style>" +
    "body{font-family:system-ui,'Microsoft YaHei',sans-serif;margin:0;background:#f6f8fb;color:#1f2937;padding:24px}" +
    ".box{max-width:640px;margin:40px auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;box-shadow:0 8px 30px rgba(0,0,0,.08)}" +
    "h2{margin:0 0 8px;font-size:18px}p{color:#6b7280;font-size:14px;line-height:1.6}" +
    "textarea{width:100%;box-sizing:border-box;min-height:96px;margin:12px 0;padding:10px;border:1px solid #d1d5db;border-radius:8px;font:13px/1.5 ui-monospace,Consolas,monospace;resize:vertical;word-break:break-all}" +
    "button{appearance:none;border:0;border-radius:8px;background:#2f6bff;color:#fff;font-size:15px;padding:10px 22px;cursor:pointer}" +
    "button:active{transform:translateY(1px)}.ok{color:#0a7d3a;font-weight:600;margin-left:12px}" +
    "</style></head><body><div class=\"box\"><h2 id=\"t\"></h2>" +
    "<p>浏览器禁止了保险库页面（iframe）直接写剪贴板，请在本窗口点「复制」；也可以手动全选下方内容按 Ctrl+C。</p>" +
    "<textarea id=\"box\" readonly></textarea><div><button id=\"btn\">复 制</button><span id=\"m\" class=\"ok\"></span></div>" +
    "<p>复制完成后即可关闭本窗口。</p></div><script>" +
    "var TEXT=" + textJson + ",TITLE=" + titleJson + ";" +
    "document.getElementById('t').textContent=TITLE;" +
    "var box=document.getElementById('box'),m=document.getElementById('m');" +
    "box.value=TEXT;function doCopy(){box.focus();box.select();box.setSelectionRange(0,box.value.length);" +
    "var ok=false;try{ok=document.execCommand('copy')}catch(e){ok=false}" +
    "if(ok){m.textContent='已复制 ✓';return true}" +
    "if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(box.value).then(function(){m.textContent='已复制 ✓'}).catch(function(){});return true}" +
    "m.textContent='请手动 Ctrl+C';return false}" +
    "document.getElementById('btn').addEventListener('click',doCopy);" +
    "window.addEventListener('load',function(){doCopy()});" +
    "<\/script></body></html>";

  try {
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const win = window.open(url, "_blank", "noopener=false");
    // blob 不再需要长期保留；窗口已加载，稍后回收
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return win;
  } catch (e) {
    return null;
  }
}

/**
 * 业务层统一入口：先就地写剪贴板；被 iframe 策略拒绝则开顶层窗口兜底。
 * @returns {Promise<boolean>}
 */
async function copyOrFallback(text, label) {
  const r = await copyToClipboard(text);
  if (r.ok) {
    toast("✅ " + (label || "内容") + "已复制");
    return true;
  }
  if (openCopyWindow(text, label || "复制内容")) {
    toast("页面内复制被浏览器拦截，已在新窗口打开，请点「复制」", false);
    return true;
  }
  toast("复制失败：弹窗被拦截，请手动选择内容后 Ctrl+C", true);
  return false;
}

function copyText(text, label) {
  copyOrFallback(text, label || "内容").then((ok) => {
    // 仅在确实经过 Clipboard API 写入时尝试 30 秒后清理（execCommand 路径无法读剪贴板）
    if (!ok || !window.isSecureContext || !navigator.clipboard) return;
    setTimeout(() => {
      navigator.clipboard.readText().then((t) => {
        if (t === text) navigator.clipboard.writeText("");
      }).catch(() => {});
    }, 30000);
  });
}

function renderDetail() {
  const box = $("#detail");
  const id = S.selectedId;
  const p = id ? S.plain.get(id) : null;
  if (!id || !p) {
    box.innerHTML = '<div class="empty-hint">从左侧选择一条记录，或点击「＋ 新建」</div>';
    return;
  }
  const rec = S.items.get(id) || {};
  const title = p.title || "未命名";
  box.innerHTML = `
    <div class="detail-head">
      <div class="avatar">${escapeHtml(title.slice(0, 1).toUpperCase())}</div>
      <h2></h2>
    </div>
    ${p.category ? `<div class="field"><div class="k">分类</div><div class="v plain-text">${escapeHtml(p.category)}</div></div>` : ""}
    <div class="field"><div class="k">用户名</div><div class="v" id="d-user"></div>
      <button class="mini" data-act="copy-user">复制</button></div>
    <div class="field"><div class="k">密码</div><div class="v blurred" id="d-pass"></div>
      <button class="mini" data-act="show">显示</button><button class="mini" data-act="copy-pass">复制</button></div>
    ${p.totp ? `<div class="field"><div class="k">动态码</div><div class="v" id="d-totp">······</div>
      <button class="mini" data-act="copy-totp">复制</button></div>` : ""}
    ${p.url ? `<div class="field"><div class="k">网址</div><div class="v plain-text" id="d-url"></div>
      <button class="mini" data-act="open">打开</button></div>` : ""}
    ${(p.urls || []).map((u, i) => `<div class="field"><div class="k">网址 ${i + 2}</div><div class="v plain-text" id="d-u${i}"></div>
      <button class="mini" data-act="open-u${i}">打开</button></div>`).join("")}
    ${p.notes ? `<div class="field"><div class="k">备注</div><div class="v plain-text" id="d-notes"></div></div>` : ""}
    ${(p.custom || []).map((c, i) => `<div class="field"><div class="k">${escapeHtml(c.name || "字段")}</div>
      <div class="v plain-text" id="d-c${i}"></div><button class="mini" data-act="copy-c${i}">复制</button></div>`).join("")}
    <p class="muted" style="margin-top:14px">版本 rev ${rec.rev || 0} · 更新于 ${(rec.updatedAt || "").replace("T", " ").slice(0, 19)}</p>
    <div class="detail-actions">
      <button class="btn" data-act="edit">编辑</button>
      <button class="btn" data-act="hist">修改历史</button>
      <button class="btn" data-act="dup">复制为副本</button>
      <button class="btn danger" data-act="del">删除</button>
    </div>`;

  box.querySelector("h2").textContent = (p.favorite ? "★ " : "") + title;
  $("#d-user").textContent = p.username || "–";
  $("#d-pass").textContent = p.password || "";
  if (p.url) $("#d-url").textContent = p.url;
  (p.urls || []).forEach((u, i) => {
    const el = $("#d-u" + i);
    if (el) el.textContent = u || "";
  });
  if (p.notes) $("#d-notes").textContent = p.notes;
  (p.custom || []).forEach((c, i) => {
    const el = $("#d-c" + i);
    if (el) el.textContent = c.value || "";
  });

  let totpTimer = null;
  if (p.totp) {
    const render = async () => {
      try {
        const code = await VC.totp(p.totp);
        const left = 30 - (Math.floor(Date.now() / 1000) % 30);
        const el = $("#d-totp");
        if (el) el.textContent = `${code.slice(0, 3)} ${code.slice(3)} · ${left}s`;
      } catch (e) {
        const el = $("#d-totp");
        if (el) el.textContent = "TOTP 密钥无效";
      }
    };
    render();
    totpTimer = setInterval(render, 1000);
  }
  box._totpTimer && clearInterval(box._totpTimer);
  box._totpTimer = totpTimer;

  box.querySelectorAll("[data-act]").forEach((b) => {
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      if (act === "copy-user") return copyText(p.username || "", "用户名");
      if (act === "copy-pass") return copyText(p.password || "", "密码");
      if (act === "copy-totp") return copyText(await VC.totp(p.totp), "动态码");
      if (act.startsWith("copy-c")) return copyText((p.custom || [])[Number(act.slice(6))]?.value || "", "字段");
      if (act === "open" || act.startsWith("open-u")) {
        const u = act === "open" ? p.url : (p.urls || [])[Number(act.slice(6))];
        return window.open(u, "_blank", "noopener");
      }
      if (act === "show") {
        const v = $("#d-pass");
        v.classList.toggle("blurred");
        b.textContent = v.classList.contains("blurred") ? "显示" : "隐藏";
        return;
      }
      if (act === "edit") return openEditor(id, p);
      if (act === "hist") return openHistory(id);
      if (act === "dup") {
        const copy = { ...p, title: (p.title || "未命名") + " 副本", updatedAtClient: new Date().toISOString() };
        return openEditor(VC.newUuid(), copy, true);
      }
      if (act === "del") {
        if (confirm(`删除「${title}」？删除会同步到所有设备。`)) deleteItem(id);
      }
    });
  });
}

/* ───────────── 修改历史弹窗 ───────────── */

async function openHistory(id) {
  const cur = S.plain.get(id);
  if (!cur) return;
  const m = openModal(`
    <h3>修改历史</h3>
    <p class="hint" style="margin:0 0 10px">历史仅加密保存在当前浏览器（最多 ${HIST_LIMIT} 版），不随设备同步；删除条目时一并清除。</p>
    <div id="hist-list" class="hist-list">加载中…</div>
    <div class="modal-actions">
      <button class="btn" id="h-close">关闭</button>
    </div>`);
  m.querySelector("#h-close").addEventListener("click", closeModal);

  const hist = await loadHist();
  const versions = hist.items[id] || [];
  const box = m.querySelector("#hist-list");
  if (!versions.length) {
    box.innerHTML = `<div class="muted" style="padding:10px 2px">还没有历史版本。每次保存修改前，旧版本会自动保存在这里。</div>`;
    return;
  }
  box.innerHTML = "";
  versions.forEach((v) => {
    const p = v.payload || {};
    const row = document.createElement("div");
    row.className = "hist-row";
    const head = document.createElement("div");
    head.className = "hist-time muted";
    head.textContent = `${String(v.savedAt || "").replace("T", " ").slice(0, 19)} · ${v.by === "capture" ? "登录捕获" : "手动编辑"}`;
    const sum = document.createElement("div");
    sum.className = "hist-sum";
    sum.textContent = `${p.title || "(无标题)"} · ${p.username || "(无用户名)"}${p.url ? " · " + p.url : ""}`;
    row.appendChild(head);
    row.appendChild(sum);

    const detail = document.createElement("pre");
    detail.className = "hist-detail";
    detail.hidden = true;
    detail.textContent =
      `标题：${p.title || ""}\n用户名：${p.username || ""}\n密码：${p.password || ""}\n` +
      `网址：${[p.url, ...(Array.isArray(p.urls) ? p.urls : [])].filter(Boolean).join("\n     ")}\nTOTP：${p.totp || ""}\n备注：${p.notes || ""}` +
      (p.custom && p.custom.length ? "\n" + p.custom.map((c) => `${c.name || "字段"}：${c.value || ""}`).join("\n") : "");
    row.appendChild(detail);

    const btns = document.createElement("div");
    btns.className = "hist-btns";
    const viewBtn = document.createElement("button");
    viewBtn.className = "mini";
    viewBtn.textContent = "查看";
    viewBtn.addEventListener("click", () => {
      detail.hidden = !detail.hidden;
      viewBtn.textContent = detail.hidden ? "查看" : "收起";
    });
    const restoreBtn = document.createElement("button");
    restoreBtn.className = "mini";
    restoreBtn.textContent = "恢复此版本";
    restoreBtn.addEventListener("click", async () => {
      // 恢复是破坏性覆盖：强制确认；当前版本会由 saveItem 自动存入历史
      if (!confirm("将用该历史版本覆盖当前内容。\n当前版本会先自动存入历史，可随时再恢复。确定继续？")) return;
      restoreBtn.disabled = true;
      restoreBtn.textContent = "恢复中…";
      try {
        const payload = {
          ...p,
          source: "manual",
          restoredFrom: v.savedAt || null,
          updatedAtClient: new Date().toISOString(),
        };
        await saveItem(id, payload);
        closeModal();
        toast("已恢复为历史版本并加入同步");
      } catch (e) {
        restoreBtn.disabled = false;
        restoreBtn.textContent = "恢复此版本";
        alert("恢复失败：" + e.message);
      }
    });
    btns.appendChild(viewBtn);
    btns.appendChild(restoreBtn);
    row.appendChild(btns);
    box.appendChild(row);
  });
}

/* ───────────── 编辑弹窗 ───────────── */

/* 编辑器脏改动标记：关闭弹窗的所有路径（取消/点遮罩/Esc/生成器子弹层）都汇聚到 closeModal */
let editorDirty = false;

function openModal(html) {
  const root = $("#modal-root");
  root.hidden = false;
  root.innerHTML = `<div class="modal">${html}</div>`;
  root.querySelector(".modal").addEventListener("click", (e) => e.stopPropagation());
  root.onclick = () => closeModal();
  return root.querySelector(".modal");
}
function closeModal() {
  const root = $("#modal-root");
  // 编辑器内展开的新建表单：Escape 优先收起它，别把整个编辑器连同已填内容一起关掉
  const inline = root.querySelector("#e-tpl-new:not([hidden]), #e-cat-new:not([hidden])");
  if (inline) {
    inline.hidden = true;
    return;
  }
  // 仅当待关闭的是编辑器本身（#e-title 还在）且有未保存改动时拦截；
  // 生成器子弹层里没有 #e-title，关闭它不会误触发确认
  if (editorDirty && root.querySelector("#e-title") && !confirm("有未保存的修改，确定放弃并关闭？")) return;
  editorDirty = false;
  root.hidden = true;
  root.innerHTML = "";
}
document.addEventListener("keydown", (e) => e.key === "Escape" && closeModal());

/**
 * 把模板的字段名并入条目的自定义字段：只补齐缺失项，同名字段不覆盖已填值。
 * 返回新增字段数。编辑器内「套用字段」与「新建模板后套用」共用这一份逻辑。
 */
function applyTemplateToCustom(tpl, custom) {
  const list = custom || [];
  const existing = new Set(list.map((c) => String(c.name || "").trim()).filter(Boolean));
  let added = 0;
  for (const name of tpl.fields || []) {
    const n = String(name || "").trim();
    if (!n || existing.has(n)) continue;
    list.push({ name: n, value: "" });
    existing.add(n);
    added++;
  }
  return added;
}

function openEditor(id, payload, isNew) {
  const p = payload || { title: "", username: "", password: "", url: "", urls: [], notes: "", totp: "", custom: [], category: "" };
  const m = openModal(`
    <h3>${isNew ? "新建记录" : "编辑记录"}</h3>
    <div class="row wrap" style="gap:8px;align-items:flex-end;margin-bottom:8px">
      <label style="flex:1;min-width:180px;margin:0">套用模板
        <select id="e-template"><option value="">选择模板…</option>${S.extras.templates
          .map((t, i) => `<option value="${i}">${escapeHtml(t.name)}</option>`)
          .join("")}</select>
      </label>
      <button class="btn sm" id="e-apply-tpl" type="button">套用字段</button>
      <button class="btn sm" id="e-new-tpl" type="button">＋ 新建模板</button>
    </div>
    <div id="e-tpl-new" hidden style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:0 0 10px">
      <div class="row" style="gap:8px;align-items:flex-end;margin:0 0 6px">
        <label style="flex:1;min-width:160px;margin:0">模板名称<input id="e-tpl-name" placeholder="如：手机号 + 备用邮箱" /></label>
        <button class="btn sm" id="e-tpl-save" type="button">创建并套用</button>
        <button class="btn sm" id="e-tpl-cancel" type="button">取消</button>
      </div>
      <div class="hint" style="margin:0 0 4px">字段名（已按当前条目的自定义字段预填，可增删改）</div>
      <div id="e-tpl-fields"></div>
      <button class="btn sm" id="e-tpl-addf" type="button">＋ 添加字段</button>
      <div class="err" id="e-tpl-err"></div>
    </div>
    <label>分类
      <div class="row" style="gap:8px;align-items:flex-end;margin:4px 0 0">
        <select id="e-category" style="flex:1"><option value="">未分类</option>${S.extras.categories
          .map((c) => `<option value="${escapeHtml(c)}" ${p.category === c ? "selected" : ""}>${escapeHtml(c)}</option>`)
          .join("")}</select>
        <button class="btn sm" id="e-new-cat" type="button">＋ 新建分类</button>
      </div>
    </label>
    <div id="e-cat-new" hidden style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:0 0 10px">
      <div class="row" style="gap:8px;align-items:flex-end;margin:0">
        <label style="flex:1;min-width:160px;margin:0">新分类名称<input id="e-cat-name" placeholder="如：工作 / 财务 / 设备" /></label>
        <button class="btn sm" id="e-cat-save" type="button">创建并使用</button>
        <button class="btn sm" id="e-cat-cancel" type="button">取消</button>
      </div>
      <div class="err" id="e-cat-err"></div>
    </div>
    <label>标题<input id="e-title" value="${escapeHtml(p.title || "")}" /></label>
    <label>用户名 / 邮箱<input id="e-user" value="${escapeHtml(p.username || "")}" autocomplete="off" /></label>
    <label>密码
      <div class="row" style="margin:4px 0 0">
        <input id="e-pass" type="password" value="${escapeHtml(p.password || "")}" autocomplete="off" style="flex:1" />
        <button class="mini" id="e-gen">生成</button>
        <button class="mini" id="e-eye">显示</button>
      </div>
    </label>
    <label>网址<input id="e-url" value="${escapeHtml(p.url || "")}" placeholder="https://example.com" /></label>
    <div id="e-urls"></div>
    <button class="btn sm" id="e-addurl" type="button">＋ 添加网址</button>
    <div class="hint">同一账密适用于多个站点时可添加多个网址，浏览器插件的填充与保存提示会按这些网址匹配。</div>
    <label>动态口令密钥（TOTP）
      <div class="row" style="margin:4px 0 0">
        <input id="e-totp" value="${escapeHtml(p.totp || "")}" placeholder="JBSWY3DPEHPK3PXP 或粘贴 otpauth:// 链接" style="flex:1" autocomplete="off" />
      </div>
      <div class="hint" id="e-totp-hint">可直接粘贴二维码内容 <code>otpauth://totp/...</code>，会自动提取密钥</div>
    </label>
    <label>备注<textarea id="e-notes" rows="3">${escapeHtml(p.notes || "")}</textarea></label>
    <label class="row" style="gap:8px;justify-content:flex-start;margin:2px 0 8px">
      <input type="checkbox" id="e-fav" style="width:auto;margin:0" ${p.favorite ? "checked" : ""} /> 收藏（列表置顶并显示星标）
    </label>
    <div id="e-custom"></div>
    <button class="btn sm" id="e-addf">＋ 自定义字段</button>
    <div class="modal-actions">
      <button class="btn" id="e-cancel">取消</button>
      <button class="btn primary" id="e-save">保存</button>
    </div>
    <div class="err" id="e-err"></div>`);

  const custom = [...(p.custom || [])];
  const renderCustom = () => {
    const box = m.querySelector("#e-custom");
    box.innerHTML = custom
      .map(
        (c, i) => `<div class="row"><label style="flex:0 0 130px">字段名<input data-fn="${i}" value="${escapeHtml(c.name || "")}"/></label>
        <label style="flex:1">值<input data-fv="${i}" value="${escapeHtml(c.value || "")}"/></label>
        <button class="mini" data-fx="${i}">移除</button></div>`,
      )
      .join("");
    box.querySelectorAll("[data-fn]").forEach((el) =>
      el.addEventListener("input", () => (custom[Number(el.dataset.fn)].name = el.value)),
    );
    box.querySelectorAll("[data-fv]").forEach((el) =>
      el.addEventListener("input", () => (custom[Number(el.dataset.fv)].value = el.value)),
    );
    box.querySelectorAll("[data-fx]").forEach((el) =>
      el.addEventListener("click", () => {
        custom.splice(Number(el.dataset.fx), 1);
        renderCustom();
      }),
    );
  };
  renderCustom();
  m.querySelector("#e-addf").addEventListener("click", () => {
    custom.push({ name: "", value: "" });
    renderCustom();
  });
  m.querySelector("#e-apply-tpl").addEventListener("click", () => {
    const raw = m.querySelector("#e-template").value;
    if (raw === "") return toast("请先选择一个模板", true);
    const tpl = S.extras.templates[Number(raw)];
    if (!tpl) return toast("请先选择一个模板", true);
    const added = applyTemplateToCustom(tpl, custom);
    renderCustom();
    editorDirty = true;
    toast(added ? `已套用「${tpl.name}」，新增 ${added} 个字段` : "模板字段都已存在，未重复添加");
  });

  /* ── 编辑器内新建模板（1.2.7）：内联展开，不用弹窗，避免冲掉已填内容 ── */
  const tplFields = custom.map((c) => String(c.name || "").trim()).filter(Boolean);
  const renderTplFields = () => {
    const box = m.querySelector("#e-tpl-fields");
    box.innerHTML = tplFields
      .map(
        (f, i) => `<div class="row" style="margin:4px 0"><label style="flex:1;margin:0">字段名 ${i + 1}<input data-tf="${i}" value="${escapeHtml(f)}" /></label><button class="mini" data-tfx="${i}" type="button">移除</button></div>`,
      )
      .join("");
    box.querySelectorAll("[data-tf]").forEach((el) =>
      el.addEventListener("input", () => (tplFields[Number(el.dataset.tf)] = el.value)),
    );
    box.querySelectorAll("[data-tfx]").forEach((el) =>
      el.addEventListener("click", () => {
        tplFields.splice(Number(el.dataset.tfx), 1);
        renderTplFields();
      }),
    );
  };
  const tplBox = m.querySelector("#e-tpl-new");
  m.querySelector("#e-new-tpl").addEventListener("click", () => {
    const hidden = tplBox.hidden;
    tplBox.hidden = !hidden;
    if (hidden) {
      // 字段名按当前条目已填的自定义字段预填：手边就有现成结构，不必重敲
      if (!tplFields.length) {
        for (const c of custom) {
          const n = String(c.name || "").trim();
          if (n && !tplFields.includes(n)) tplFields.push(n);
        }
      }
      renderTplFields();
      m.querySelector("#e-tpl-name").focus();
    }
  });
  m.querySelector("#e-tpl-cancel").addEventListener("click", () => {
    tplBox.hidden = true;
  });
  m.querySelector("#e-tpl-addf").addEventListener("click", () => {
    tplFields.push("");
    renderTplFields();
  });
  m.querySelector("#e-tpl-save").addEventListener("click", async () => {
    const err = m.querySelector("#e-tpl-err");
    err.textContent = "";
    const name = m.querySelector("#e-tpl-name").value.trim();
    if (!name) return (err.textContent = "请填写模板名称");
    const clean = tplFields.map((f) => String(f || "").trim()).filter(Boolean);
    if (!clean.length) return (err.textContent = "模板至少需要 1 个字段名");
    const btn = m.querySelector("#e-tpl-save");
    btn.disabled = true;
    try {
      S.extras.templates.push({ name, fields: clean });
      await saveExtras();
      // 新建后刷新下拉并选中，让用户立刻看到结果
      const sel = m.querySelector("#e-template");
      sel.innerHTML =
        `<option value="">选择模板…</option>` +
        S.extras.templates.map((t, i) => `<option value="${i}">${escapeHtml(t.name)}</option>`).join("");
      sel.value = String(S.extras.templates.length - 1);
      tplBox.hidden = true;
      const added = applyTemplateToCustom(S.extras.templates[S.extras.templates.length - 1], custom);
      renderCustom();
      editorDirty = true;
      toast(`模板「${name}」已创建并套用${added ? `，新增 ${added} 个字段` : ""}`);
    } catch (e) {
      err.textContent = "保存失败：" + e.message;
      btn.disabled = false;
    }
  });

  /* ── 编辑器内新建分类（1.2.7） ── */
  const catBox = m.querySelector("#e-cat-new");
  m.querySelector("#e-new-cat").addEventListener("click", () => {
    catBox.hidden = !catBox.hidden;
    if (!catBox.hidden) m.querySelector("#e-cat-name").focus();
  });
  m.querySelector("#e-cat-cancel").addEventListener("click", () => {
    catBox.hidden = true;
  });
  m.querySelector("#e-cat-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      m.querySelector("#e-cat-save").click();
    }
  });
  m.querySelector("#e-cat-save").addEventListener("click", async () => {
    const err = m.querySelector("#e-cat-err");
    err.textContent = "";
    const name = m.querySelector("#e-cat-name").value.trim();
    if (!name) return (err.textContent = "请填写分类名称");
    if (S.extras.categories.includes(name)) return (err.textContent = "该分类已存在");
    const btn = m.querySelector("#e-cat-save");
    btn.disabled = true;
    try {
      S.extras.categories.push(name);
      await saveExtras();
      const sel = m.querySelector("#e-category");
      sel.innerHTML =
        `<option value="">未分类</option>` +
        S.extras.categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
      sel.value = name;
      m.querySelector("#e-cat-name").value = "";
      catBox.hidden = true;
      toast(`分类「${name}」已创建并选中`);
    } catch (e) {
      err.textContent = "保存失败：" + e.message;
      btn.disabled = false;
    }
  });
  // 附加网址（1.1.5）：与主网址一起构成该条目的全部可匹配站点，随密文同步
  const extraUrls = [...(Array.isArray(p.urls) ? p.urls : [])];
  const renderUrls = () => {
    const box = m.querySelector("#e-urls");
    box.innerHTML = extraUrls
      .map(
        (u, i) => `<div class="row"><label style="flex:1">网址 ${i + 2}<input data-eu="${i}" value="${escapeHtml(u || "")}" placeholder="https://example.com" /></label>
        <button class="mini" data-eux="${i}">移除</button></div>`,
      )
      .join("");
    box.querySelectorAll("[data-eu]").forEach((el) =>
      el.addEventListener("input", () => (extraUrls[Number(el.dataset.eu)] = el.value)),
    );
    box.querySelectorAll("[data-eux]").forEach((el) =>
      el.addEventListener("click", () => {
        extraUrls.splice(Number(el.dataset.eux), 1);
        renderUrls();
      }),
    );
  };
  renderUrls();
  m.querySelector("#e-addurl").addEventListener("click", () => {
    extraUrls.push("");
    renderUrls();
    const inputs = m.querySelectorAll("#e-urls [data-eu]");
    if (inputs.length) inputs[inputs.length - 1].focus();
  });
  m.querySelector("#e-cancel").addEventListener("click", closeModal);
  // 脏改动跟踪（生成器写回密码也算改动）；保存成功后复位
  editorDirty = false;
  m.addEventListener(
    "input",
    () => {
      editorDirty = true;
    },
    true,
  );
  m.querySelector("#e-eye").addEventListener("click", () => {
    const inp = m.querySelector("#e-pass");
    inp.type = inp.type === "password" ? "text" : "password";
  });
  // TOTP：粘贴 otpauth:// 链接时自动提取 secret，省得手抄 32 位 Base32
  const totpHint = m.querySelector("#e-totp-hint");
  m.querySelector("#e-totp").addEventListener("input", (e) => {
    const v = e.target.value.trim();
    const parsed = v.startsWith("otpauth://") ? VC.parseOtpauth(v) : null;
    if (parsed) {
      e.target.value = parsed.secret;
      totpHint.innerHTML = `✅ 已从链接提取密钥${parsed.issuer ? `（${escapeHtml(parsed.issuer)}）` : ""}`;
      if (parsed.issuer && !m.querySelector("#e-title").value.trim()) {
        m.querySelector("#e-title").value = parsed.issuer;
      }
    } else if (!v) {
      totpHint.textContent = "可直接粘贴二维码内容 otpauth://totp/...，会自动提取密钥";
    }
  });

  // 密码生成器：作为编辑器内的子弹层打开（旧实现用 openModal 会把编辑器 DOM 整个冲掉，
  // 导致「使用」写不回密码框）；长度 + 字符集可调，默认满足"字母+数字+符号"的站点策略
  m.querySelector("#e-gen").addEventListener("click", () => {
    const back = document.createElement("div");
    back.style.cssText =
      "position:fixed;inset:0;background:rgba(20,28,46,.45);z-index:30;" +
      "display:flex;align-items:center;justify-content:center;padding:16px";
    const box = document.createElement("div");
    box.className = "modal";
    box.style.position = "relative";
    back.appendChild(box);
    m.appendChild(back);
    const closeGen = () => back.remove();
    // 子弹层打开期间，Esc 只关生成器而不是整个编辑器
    const escGuard = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeGen();
        document.removeEventListener("keydown", escGuard, true);
      }
    };
    document.addEventListener("keydown", escGuard, true);
    box.innerHTML = `
      <h3>生成密码</h3>
      <label>长度 <span id="g-len-v">20</span>
        <input type="range" id="g-len" min="8" max="64" value="20" style="width:100%" />
      </label>
      <div id="g-opts">
        <label class="row"><input type="checkbox" id="g-lower" checked /> 小写字母</label>
        <label class="row"><input type="checkbox" id="g-upper" checked /> 大写字母</label>
        <label class="row"><input type="checkbox" id="g-digit" checked /> 数字</label>
        <label class="row"><input type="checkbox" id="g-symbol" checked /> 符号</label>
      </div>
      <label>结果
        <input id="g-out" readonly style="width:100%;font-family:monospace" />
      </label>
      <div class="modal-actions">
        <button class="btn" id="g-regen">换一个</button>
        <button class="btn" id="g-cancel">取消</button>
        <button class="btn primary" id="g-use">使用</button>
      </div>`;
    const gen = () => {
      const opts = {
        lower: box.querySelector("#g-lower").checked,
        upper: box.querySelector("#g-upper").checked,
        digit: box.querySelector("#g-digit").checked,
        symbol: box.querySelector("#g-symbol").checked,
      };
      // 全不选时至少留一类，否则生成空串
      if (!opts.lower && !opts.upper && !opts.digit && !opts.symbol) opts.lower = true;
      box.querySelector("#g-out").value = VC.generatePassword(Number(box.querySelector("#g-len").value), opts);
    };
    box.querySelector("#g-len").addEventListener("input", (e) => {
      box.querySelector("#g-len-v").textContent = e.target.value;
      gen();
    });
    box.querySelectorAll("#g-opts input").forEach((el) => el.addEventListener("change", gen));
    box.querySelector("#g-regen").addEventListener("click", gen);
    box.querySelector("#g-cancel").addEventListener("click", closeGen);
    box.querySelector("#g-use").addEventListener("click", () => {
      const pw = m.querySelector("#e-pass");
      pw.value = box.querySelector("#g-out").value;
      pw.type = "text";
      m.querySelector("#e-eye").textContent = "隐藏";
      editorDirty = true;
      closeGen();
    });
    gen();
  });
  m.querySelector("#e-save").addEventListener("click", async () => {
    // 收集主网址 + 附加网址（1.1.5）：逐个规范化（补协议头）、去空、去重；
    // 第一个作为主网址 url，其余进 urls 数组，旧版本客户端会自动忽略 urls
    const allUrls = [m.querySelector("#e-url").value.trim(), ...extraUrls.map((u) => String(u || "").trim())]
      .filter(Boolean)
      .map((u) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : "https://" + u))
      .filter((u, i, arr) => arr.indexOf(u) === i);
    const next = {
      v: 1,
      title: m.querySelector("#e-title").value.trim() || "未命名",
      username: m.querySelector("#e-user").value,
      password: m.querySelector("#e-pass").value,
      url: allUrls[0] || "",
      urls: allUrls.slice(1),
      notes: m.querySelector("#e-notes").value,
      totp: m.querySelector("#e-totp").value.replace(/[\s-]/g, "").toUpperCase(),
      custom: custom.filter((c) => c.name || c.value),
      category: m.querySelector("#e-category").value,
      favorite: m.querySelector("#e-fav").checked,
      updatedAtClient: new Date().toISOString(),
    };
    const btn = m.querySelector("#e-save");
    btn.disabled = true;
    try {
      const r = await saveItem(id, next);
      // 自动合并 3 轮后仍冲突：不关弹窗，保留输入让用户重试（saveItem 内已 toast）
      if ((r.conflicts || []).some((c) => c.id === id)) {
        m.querySelector("#e-err").textContent = "该条目刚在其他设备被修改，请确认后重试（你的输入已保留）";
        btn.disabled = false;
        return;
      }
      editorDirty = false;
      closeModal();
      toast(isNew ? "已新建并同步" : "已保存并同步，旧版本已存入修改历史");
    } catch (e) {
      m.querySelector("#e-err").textContent = "保存失败：" + e.message;
      btn.disabled = false;
    }
  });
}

/* ───────────── 查重合并（1.1.6） ─────────────
 *
 * 「用户名+密码完全相同」的条目归为一组（空用户名/空密码不参与，避免误合并），
 * 一键把所有网址归拢进保留条目（最早创建的那条）并删除其余成员。
 * 与浏览器插件端的 MERGE_GROUP 规则保持一致：title/totp/notes 等字段
 * 为空时取组内第一个非空成员的值，收藏任一即保留，自定义字段按名称去重。
 */

function findDupGroups() {
  const groups = new Map();
  for (const [id, p] of S.plain.entries()) {
    if (!p || p.deleted) continue;
    const u = String(p.username || "").trim();
    const pw = String(p.password || "");
    if (!u || !pw) continue;
    const key = u + "\n" + pw;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id, p });
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

function buildMergedPayload(members) {
  const urls = [];
  for (const m of members) {
    for (const u of [m.p.url, ...(Array.isArray(m.p.urls) ? m.p.urls : [])]) {
      const s = String(u || "").trim();
      if (s && !urls.includes(s)) urls.push(s);
    }
  }
  const first = members[0].p;
  const pick = (field) => {
    for (const m of members) {
      const v = m.p[field];
      if (v !== undefined && v !== null && String(v).trim() !== "") return v;
    }
    return field === "favorite" ? false : "";
  };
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

function openMergeModal() {
  const groups = findDupGroups();
  const m = openModal(`
    <h3>重复账密合并</h3>
    <p class="hint" style="margin:0 0 10px">用户名和密码完全相同的条目归为一组；合并后所有网址并入保留的那条（最早创建的），其余条目删除（其他设备同步后同样删除，内容可在其修改历史中找回）。</p>
    <div id="merge-list"></div>
    <div class="modal-actions"><button class="btn" id="mg-close">关闭</button></div>`);
  m.querySelector("#mg-close").addEventListener("click", closeModal);
  const box = m.querySelector("#merge-list");
  if (!groups.length) {
    box.innerHTML = `<div class="muted" style="padding:10px 2px">✅ 没有发现重复账密（只有用户名和密码都完全相同的条目才会归为一组）。</div>`;
    return;
  }
  for (const g of groups) {
    const card = document.createElement("div");
    card.style.cssText = "border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;margin-bottom:10px";
    const head = document.createElement("div");
    head.style.cssText = "font-weight:600;margin-bottom:6px";
    head.textContent = `${g[0].p.username || "(空用户名)"} · ${g.length} 条重复`;
    card.appendChild(head);
    for (const { p } of g) {
      const line = document.createElement("div");
      line.className = "muted";
      line.style.cssText = "font-size:12.5px;line-height:1.8";
      let host = "";
      try {
        host = p.url ? new URL(p.url).hostname : "";
      } catch (e) {
        host = "";
      }
      line.textContent =
        `${p.favorite ? "★ " : ""}${p.title || "(无标题)"}${host ? " · " + host : ""}` +
        `${(p.urls || []).length ? " · +" + p.urls.length + " 附加网址" : ""}${p.totp ? " · TOTP" : ""}`;
      card.appendChild(line);
    }
    const act = document.createElement("div");
    act.style.cssText = "margin-top:8px";
    const go = document.createElement("button");
    go.className = "btn sm";
    go.textContent = "合并为一条";
    go.addEventListener("click", async () => {
      if (
        !confirm(`将把 ${g.length} 条合并为一条：网址全部并入保留条目，其余 ${g.length - 1} 条删除。确定合并？`)
      )
        return;
      go.disabled = true;
      go.textContent = "合并中…";
      try {
        // 与插件端一致：保留最早创建的条目
        const sorted = g
          .slice()
          .sort(
            (a, b) =>
              String(a.p.updatedAtClient || "").localeCompare(String(b.p.updatedAtClient || "")) ||
              a.id.localeCompare(b.id),
          );
        const keepId = sorted[0].id;
        const keepTitle = sorted[0].p.title || "(无标题)";
        await saveItem(keepId, buildMergedPayload(sorted));
        for (const x of sorted.slice(1)) await deleteItem(x.id);
        toast(`已合并 ${g.length} 条为一条（保留「${keepTitle}」），网址已归拢`);
        closeModal();
        renderList();
        renderDetail();
      } catch (e) {
        go.disabled = false;
        go.textContent = "合并为一条";
        toast("合并失败：" + e.message, true);
      }
    });
    act.appendChild(go);
    card.appendChild(act);
    box.appendChild(card);
  }
}

/* ───────────── 设置页：模板与分类 ───────────── */

/** 分类改名或删除时，同步改写已使用该分类的条目；每条仍走正常加密与同步链路。 */
async function rewriteCategory(oldValue, newValue) {
  let count = 0;
  for (const [id, p] of [...S.plain.entries()]) {
    if (String(p.category || "") !== oldValue) continue;
    const next = { ...p, category: newValue || "", source: "category-change", updatedAtClient: new Date().toISOString() };
    await saveItem(id, next);
    count++;
  }
  return count;
}

function renderTemplateSettings() {
  const box = $("#tpl-list");
  if (!box) return;
  box.innerHTML = S.extras.templates
    .map(
      (t, i) => `<span class="def-chip"><button type="button" data-tpl-edit="${i}" title="编辑模板">${escapeHtml(t.name)} · ${t.fields.length} 字段</button><button type="button" data-tpl-del="${i}" title="删除模板">×</button></span>`,
    )
    .join("");
  box.querySelectorAll("[data-tpl-edit]").forEach((b) =>
    b.addEventListener("click", () => openTemplateEditor(Number(b.dataset.tplEdit))),
  );
  box.querySelectorAll("[data-tpl-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      const i = Number(b.dataset.tplDel);
      if (!confirm(`删除模板「${S.extras.templates[i].name}」？已套用字段的条目不受影响。`)) return;
      S.extras.templates.splice(i, 1);
      await saveExtras();
      toast("模板已删除");
    }),
  );
}

function openTemplateEditor(idx) {
  const isNew = idx < 0;
  const t = isNew ? { name: "", fields: [] } : S.extras.templates[idx];
  const fields = [...t.fields];
  const m = openModal(`
    <h3>${isNew ? "新建" : "编辑"}字段模板</h3>
    <label>模板名称<input id="tf-name" value="${escapeHtml(t.name)}" /></label>
    <div id="tf-fields"></div>
    <button class="btn sm" id="tf-add" type="button">＋ 添加字段</button>
    <div class="modal-actions">
      <button class="btn" id="tf-cancel" type="button">取消</button>
      <button class="btn primary" id="tf-save" type="button">保存</button>
    </div>
    <div class="err" id="tf-err"></div>`);
  const renderFields = () => {
    m.querySelector("#tf-fields").innerHTML = fields
      .map(
        (f, i) => `<div class="row"><label style="flex:1;margin:0">字段名 ${i + 1}<input data-tf="${i}" value="${escapeHtml(f)}" /></label><button class="mini" data-tfx="${i}" type="button">移除</button></div>`,
      )
      .join("");
    m.querySelectorAll("[data-tf]").forEach((el) =>
      el.addEventListener("input", () => (fields[Number(el.dataset.tf)] = el.value)),
    );
    m.querySelectorAll("[data-tfx]").forEach((el) =>
      el.addEventListener("click", () => {
        fields.splice(Number(el.dataset.tfx), 1);
        renderFields();
      }),
    );
  };
  renderFields();
  m.querySelector("#tf-add").addEventListener("click", () => {
    fields.push("");
    renderFields();
  });
  m.querySelector("#tf-cancel").addEventListener("click", closeModal);
  m.querySelector("#tf-save").addEventListener("click", async () => {
    const name = m.querySelector("#tf-name").value.trim() || "未命名模板";
    const clean = fields.map((f) => String(f || "").trim()).filter(Boolean);
    const err = m.querySelector("#tf-err");
    if (!clean.length) {
      err.textContent = "模板至少需要 1 个字段名";
      return;
    }
    const btn = m.querySelector("#tf-save");
    btn.disabled = true;
    try {
      if (isNew) S.extras.templates.push({ name, fields: clean });
      else S.extras.templates[idx] = { name, fields: clean };
      await saveExtras();
      closeModal();
      toast("模板已保存并同步");
    } catch (e) {
      err.textContent = "保存失败：" + e.message;
      btn.disabled = false;
    }
  });
}

function renderCategorySettings() {
  const box = $("#cat-list");
  if (!box) return;
  box.innerHTML = S.extras.categories
    .map(
      (c, i) => `<span class="def-chip"><button type="button" data-cat-edit="${i}" title="重命名">${escapeHtml(c)}</button><button type="button" data-cat-del="${i}" title="删除">×</button></span>`,
    )
    .join("");
  box.querySelectorAll("[data-cat-edit]").forEach((b) =>
    b.addEventListener("click", () => openCategoryEditor(Number(b.dataset.catEdit))),
  );
  box.querySelectorAll("[data-cat-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      const i = Number(b.dataset.catDel);
      const old = S.extras.categories[i];
      if (!confirm(`删除分类「${old}」？使用该分类的条目会变为未分类，条目本身不会被删除。`)) return;
      S.extras.categories.splice(i, 1);
      await saveExtras();
      const n = await rewriteCategory(old, "");
      renderCategorySettings();
      toast(`分类已删除，${n} 条记录已变为未分类`);
    }),
  );
}

function openCategoryEditor(idx) {
  const old = S.extras.categories[idx];
  const m = openModal(`
    <h3>重命名分类</h3>
    <label>分类名称<input id="cf-name" value="${escapeHtml(old)}" /></label>
    <div class="modal-actions">
      <button class="btn" id="cf-cancel" type="button">取消</button>
      <button class="btn primary" id="cf-save" type="button">保存</button>
    </div>
    <div class="err" id="cf-err"></div>`);
  m.querySelector("#cf-cancel").addEventListener("click", closeModal);
  m.querySelector("#cf-save").addEventListener("click", async () => {
    const next = m.querySelector("#cf-name").value.trim();
    if (!next) return (m.querySelector("#cf-err").textContent = "分类名称不能为空");
    if (next !== old && S.extras.categories.includes(next)) {
      return (m.querySelector("#cf-err").textContent = "该分类已存在");
    }
    S.extras.categories[idx] = next;
    await saveExtras();
    const n = await rewriteCategory(old, next);
    renderCategorySettings();
    closeModal();
    toast(`分类已重命名，${n} 条记录已更新`);
  });
}

$("#tpl-create").addEventListener("click", () => openTemplateEditor(-1));
$("#cat-create").addEventListener("click", async () => {
  const input = $("#cat-name");
  const name = input.value.trim();
  if (!name) return toast("请先填写分类名称", true);
  if (S.extras.categories.includes(name)) return toast("该分类已存在", true);
  S.extras.categories.push(name);
  input.value = "";
  await saveExtras();
  renderCategorySettings();
  toast("分类已新增并同步");
});
$("#cat-filter").addEventListener("change", renderList);

/* ───────────── 设置页 ───────────── */

$("#btn-new").addEventListener("click", () => openEditor(VC.newUuid(), null, true));
$("#btn-merge").addEventListener("click", openMergeModal);
$("#q").addEventListener("input", renderList);
$("#btn-lock").addEventListener("click", lockNow);
$("#btn-retry").addEventListener("click", () => location.reload());
$("#btn-settings").addEventListener("click", () => {
  const goingBack = !$("#view-settings").hidden;
  if (goingBack) show("view-vault");
  else {
    show("view-settings");
    loadDevices();
    refreshRecoveryState();
    renderTemplateSettings();
    renderCategorySettings();
  }
});
$("#btn-back").addEventListener("click", () => show("view-vault"));

/* 恢复码状态与换发 */
function refreshRecoveryState() {
  const el = $("#rcy-state");
  if (!el) return;
  const has = !!(S.vault && S.vault.recovery);
  el.textContent = has ? "已设置恢复码" : "未设置恢复码";
  el.className = "pill" + (has ? " ok" : " warn");
}

$("#rcy-new").addEventListener("click", async () => {
  if (!S.unlocked || !S.vaultKey) return toast("请先解锁保险库", true);
  if (!confirm("重新生成恢复码？旧的那枚会立即作废，请确保能保存新码。")) return;
  const btn = $("#rcy-new");
  btn.disabled = true;
  try {
    // 只换恢复码包裹：主密码的 kdf / protectedVaultKey / verifier 原样回传
    const fresh = await VC.createRecoveryWrap(S.vaultKey);
    S.vault = await api("POST", "/vault/rotate", {
      kdf: S.vault.kdf,
      protectedVaultKey: S.vault.protectedVaultKey,
      verifier: S.vault.verifier,
      recovery: fresh.blob,
    });
    await showRecoveryCode(fresh.code);
    refreshRecoveryState();
    toast("已换发新的恢复码");
  } catch (e) {
    toast("生成失败：" + e.message, true);
  } finally {
    btn.disabled = false;
  }
});

/* 配对 */
let lastPairString = "";
$("#pair-create").addEventListener("click", async () => {
  try {
    const r = await api("POST", "/pair/create", { deviceName: $("#pair-name").value });
    $("#pair-result").hidden = false;
    $("#pair-code").textContent = r.code;
    $("#pair-hint").textContent = "有效期 10 分钟，只能使用一次";

    // 插件直连地址：与当前页面同主机，走应用声明的设备端口（service_port）。
    // 配对串把地址 + 配对码打包，插件粘贴后无需再手填，避免误填成网关地址而被登录页拦截。
    const baseEl = $("#pair-base");
    const btnString = $("#pair-copy-string");
    lastPairString = "";
    if (r.devicePort) {
      const deviceBase = `${location.protocol}//${location.hostname}:${r.devicePort}`;
      baseEl.textContent = deviceBase;
      lastPairString =
        `kwinkvault://pair?base=${encodeURIComponent(deviceBase)}` +
        `&code=${encodeURIComponent(r.code)}`;
      btnString.disabled = false;
      btnString.title = "";
    } else {
      baseEl.textContent = "当前服务版本未返回设备端口，请升级应用后重试";
      btnString.disabled = true;
      btnString.title = "需要应用 1.0.3 或更高版本";
    }

    const poll = setInterval(async () => {
      try {
        const st = await api("GET", `/pair/status?sessionId=${encodeURIComponent(r.sessionId)}`);
        if (st.status === "redeemed") {
          clearInterval(poll);
          $("#pair-hint").textContent = `✅ 已与「${st.deviceName || "设备"}」完成配对`;
          toast("插件配对成功");
          loadDevices();
        } else if (st.status === "unknown") {
          clearInterval(poll);
        }
      } catch (e) {
        clearInterval(poll);
      }
    }, 2500);
  } catch (e) {
    toast("生成配对码失败：" + e.message, true);
  }
});
$("#pair-copy").addEventListener("click", () => copyOrFallback($("#pair-code").textContent, "配对码"));
$("#pair-copy-string").addEventListener("click", () => {
  if (lastPairString) copyOrFallback(lastPairString, "配对串");
});

async function loadDevices() {
  try {
    const r = await api("GET", "/devices");
    const box = $("#device-list");
    box.innerHTML = r.devices.length
      ? r.devices
          .map(
            (d) => `<div class="device ${d.revoked ? "revoked" : ""}">
        <div class="grow"><div class="nm">${escapeHtml(d.name)}</div>
        <div class="sub">${escapeHtml(d.platform || "")} · 配对于 ${(d.pairedAt || "").slice(0, 10)}
        ${d.revoked ? " · 已吊销" : ""}</div></div>
        ${d.revoked ? "" : `<button class="mini" data-revoke="${escapeHtml(d.id)}">吊销</button>`}
      </div>`,
          )
          .join("")
      : '<p class="muted">还没有配对任何设备。</p>';
    box.querySelectorAll("[data-revoke]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm("吊销该设备？其令牌立即失效。")) return;
        await api("POST", "/devices/revoke", { deviceId: b.dataset.revoke });
        toast("已吊销");
        loadDevices();
      }),
    );
  } catch (e) {
    $("#device-list").innerHTML = `<p class="muted">读取设备列表失败：${escapeHtml(e.message)}</p>`;
  }
}

/* 修改主密码 */
$("#rp-go").addEventListener("click", async () => {
  const msg = $("#rp-msg");
  msg.className = "msg";
  const pw = $("#rp-pw").value;
  const pw2 = $("#rp-pw2").value;
  if (pw.length < 8) return ((msg.className = "msg bad"), (msg.textContent = "新主密码至少 8 位"));
  if (pw !== pw2) return ((msg.className = "msg bad"), (msg.textContent = "两次输入不一致"));
  try {
    const wrapped = await VC.rewrapVault(pw, S.vault.kdf, S.vaultKey);
    S.vault = await api("POST", "/vault/rotate", wrapped);
    sessionStorage.setItem("kwinkvault.vk", await VC.exportKeyB64(S.vaultKey));
    $("#rp-pw").value = $("#rp-pw2").value = "";
    msg.textContent = "✅ 主密码已更新，本会话保持解锁状态";
    toast("主密码已更新");
  } catch (e) {
    msg.className = "msg bad";
    msg.textContent = "修改失败：" + e.message;
  }
});

/* 摧毁 */
$("#ds-go").addEventListener("click", async () => {
  if ($("#ds-confirm").value.trim().toUpperCase() !== "DESTROY") return toast('请输入 DESTROY 确认', true);
  if (!confirm("确定摧毁保险库？服务端全部密文将被删除，不可恢复。")) return;
  try {
    await api("POST", "/vault/destroy", { confirm: "DESTROY" });
    location.reload();
  } catch (e) {
    toast("操作失败：" + e.message, true);
  }
});

/* 备份 */
function download(name, text, mime) {
  const blob = new Blob([text], { type: mime || "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

$("#bk-cipher").addEventListener("click", async () => {
  const v = await api("GET", "/vault");
  download(
    `kwinkvault-cipher-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ kind: "kwinkvault-cipher-backup", exportedAt: new Date().toISOString(), vault: v }, null, 2),
  );
  toast("已导出密文备份（不含明文）");
});

$("#bk-plain").addEventListener("click", () => {
  if (!confirm("导出包含全部明文密码的 CSV？请确认存放位置安全。")) return;
  const rows = [["title", "username", "password", "url", "totp", "notes", "category"]];
  for (const p of S.plain.values()) {
    // url 列包含全部网址（主网址在前，附加网址用 "; " 连接），导入回读时取第一个也能用
    const allUrls = [p.url, ...(Array.isArray(p.urls) ? p.urls : [])].filter(Boolean).join("; ");
    rows.push([p.title, p.username, p.password, allUrls, p.totp, p.notes, p.category].map((x) => `"${String(x || "").replace(/"/g, '""')}"`));
  }
  download(`kwinkvault-plain-${new Date().toISOString().slice(0, 10)}.csv`, "\ufeff" + rows.map((r) => r.join(",")).join("\r\n"), "text/csv");
  toast("明文 CSV 已导出，请立即妥善保管", true);
});

$("#bk-import").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const msg = $("#bk-msg");
  msg.className = "msg";
  try {
    const data = JSON.parse(await file.text());
    // kind 兼容品牌更名（1.2.0）前导出的旧备份文件（fnosvault-cipher-backup）
    if (
      (data.kind !== "kwinkvault-cipher-backup" && data.kind !== "fnosvault-cipher-backup") ||
      !data.vault ||
      !Array.isArray(data.vault.items)
    ) {
      throw new Error("文件格式不是 KwinkVault 密文备份");
    }
    const ops = [];
    for (const it of data.vault.items) {
      if (!it || it.deleted || !it.ct) continue;
      S.localSeq += 1;
      ops.push({
        idempotencyKey: `${deviceId()}:i${S.localSeq}`,
        baseRev: S.items.get(it.id) ? S.items.get(it.id).rev : 0,
        item: { id: it.id, ct: it.ct, contentHash: it.contentHash, deleted: false, origin: deviceId() },
      });
    }
    for (let i = 0; i < ops.length; i += 100) {
      await pushOps(ops.slice(i, i + 100));
    }
    // 模板与分类定义也随密文备份一起恢复；旧备份没有这个字段时保持现状
    if (data.vault.extras) await api("POST", "/extras", { extras: data.vault.extras });
    await fullReload();
    msg.textContent = `✅ 已导入 ${ops.length} 条记录（内容相同的记录会自动去重）`;
  } catch (e) {
    msg.className = "msg bad";
    msg.textContent = "导入失败：" + e.message;
  } finally {
    ev.target.value = "";
  }
});

/* ───────────── 迁移：Bitwarden / Chrome CSV ───────────── */

/** 把一批明文条目加密后批量推送（与单条 saveItem 走同一条同步链路） */
async function importPlainItems(items) {
  const ops = [];
  for (const payload of items) {
    const id = VC.newUuid();
    const ct = await VC.sealString(S.vaultKey, JSON.stringify(payload), id);
    const contentHash = await VC.contentHash(S.hashKey, payload);
    S.localSeq += 1;
    ops.push({
      idempotencyKey: `${deviceId()}:m${S.localSeq}`,
      baseRev: 0,
      item: { id, ct, contentHash, deleted: false, origin: deviceId() },
    });
  }
  sessionStorage.setItem("kwinkvault.localSeq", String(S.localSeq));
  // 分批推送，避免一次几万条把请求体撑爆
  for (let i = 0; i < ops.length; i += 100) await pushOps(ops.slice(i, i + 100));
  return ops.length;
}

$("#mi-export").addEventListener("click", () => {
  const fmt = $("#mi-export-fmt").value;
  if (!confirm("导出包含全部明文密码的 CSV？请确认存放位置安全。")) return;
  const text = Csv.exportCsv([...S.plain.values()], fmt);
  const label = Csv.FORMATS[fmt].label;
  // BOM：没有它 Excel 打开中文会是乱码
  download(`kwinkvault-${fmt}-${new Date().toISOString().slice(0, 10)}.csv`, "\ufeff" + text, "text/csv");
  toast(`已按「${label}」格式导出`, true);
});

$("#mi-file").addEventListener("change", async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  const msg = $("#mi-msg");
  msg.className = "msg";
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = Csv.importCsv(text);
    if (!parsed.ok) throw new Error(parsed.error);
    if (!parsed.items.length) throw new Error("没有解析出任何条目");

    // 先预览再写入：CSV 列错位这类问题只有让人看一眼才能发现
    const preview = parsed.items
      .slice(0, 8)
      .map(
        (it) =>
          `<div class="row"><span class="grow">${escapeHtml(it.title)}</span><code>${escapeHtml(it.username || "—")}</code></div>`,
      )
      .join("");
    const box = openModal(`
      <h3>确认导入</h3>
      <p class="muted">识别格式：<b>${escapeHtml(parsed.label)}</b></p>
      <p>共解析出 <b>${parsed.items.length}</b> 条记录${parsed.skipped ? `（跳过 ${parsed.skipped} 条不完整记录）` : ""}。</p>
      <div style="max-height:220px;overflow:auto">${preview}</div>
      ${parsed.items.length > 8 ? '<p class="muted">仅显示前 8 条…</p>' : ""}
      <div class="modal-actions">
        <button class="btn" id="mi-cancel">取消</button>
        <button class="btn primary" id="mi-go">导入 ${parsed.items.length} 条</button>
      </div>`);
    box.querySelector("#mi-cancel").addEventListener("click", closeModal);
    box.querySelector("#mi-go").addEventListener("click", async () => {
      const btn = box.querySelector("#mi-go");
      btn.disabled = true;
      btn.textContent = "导入中…";
      try {
        const n = await importPlainItems(parsed.items);
        await fullReload();
        closeModal();
        msg.textContent = `✅ 已导入 ${n} 条记录`;
        toast(`已导入 ${n} 条`);
      } catch (e) {
        closeModal();
        msg.className = "msg bad";
        msg.textContent = "导入失败：" + e.message;
      }
    });
  } catch (e) {
    msg.className = "msg bad";
    msg.textContent = "解析失败：" + e.message;
  } finally {
    ev.target.value = "";
  }
});

/* ───────────── 独立部署：退出管理会话 ───────────── */
const logoutBtn = $("#btn-logout");
if (logoutBtn) {
  logoutBtn.addEventListener("click", async () => {
    try {
      await api("POST", "/standalone/logout", {});
    } catch (e) {
      /* 即使服务端已重启、会话本就失效，也照常回登录页 */
    }
    location.href = new URL("login.html", document.baseURI).href;
  });
}

/* ───────────── 启动 ───────────── */

boot();

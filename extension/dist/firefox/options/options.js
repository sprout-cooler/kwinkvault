/**
 * 插件设置页：配对、解锁、偏好。
 * 网络请求在本页发起（需要 host permission），存储统一走后台消息 / storage.local。
 */

"use strict";

const $ = (sel) => document.querySelector(sel);
// 标题旁的版本号（与弹窗样式统一：12px 灰色小字）
$("#opt-ver").textContent = "v" + ExtApi.runtime.getManifest().version;
const msg = (sel, text, bad) => {
  const el = $(sel);
  el.textContent = text || "";
  el.className = "msg" + (bad ? " bad" : "");
};

async function send(m) {
  try {
    return await ExtApi.sendMessage(m);
  } catch (e) {
    return { error: e.message };
  }
}

/* ---------- 状态 ---------- */

async function refreshStatus() {
  const st = await send({ type: "STATUS" });
  if (!st || st.error) return;

  $("#c-origin").value = st.config.nasOrigin || "";
  $("#c-app").value = st.config.appPath || "";
  if (!$("#c-gw").value) $("#c-gw").value = st.config.gatewayBase || "";
  $("#c-name").value = st.config.deviceName || "";
  $("#p-fill").checked = !!st.config.autoFillEnabled;
  $("#p-capture").checked = !!st.config.captureEnabled;
  $("#p-takeover").checked = st.config.takeoverPasswordManager !== false;
  $("#p-remember").checked = st.config.rememberKey !== false;
  $("#p-interval").value = String(st.config.syncIntervalMinutes || 5);

  const lines = [
    `插件版本: ${st.version}`,
    `已连接: ${st.configured ? "是" : "否"}`,
    `已解锁: ${st.unlocked ? "是" : "否"}`,
    `记录数: ${st.itemCount}`,
    `待提交: ${st.pending}`,
    `上次同步: ${st.lastSyncAt ? st.lastSyncAt.replace("T", " ").slice(0, 19) : "从未"}`,
    st.lastError ? `最近错误: ${st.lastError}` : "",
  ].filter(Boolean);
  $("#st-box").innerHTML = lines.map((l) => `<div>${l.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</div>`).join("");

  // 已拿到设备令牌但保险库元数据还没拿到（保险库尚未在 Web 端创建，或上次读取失败）：
  // 配对关系保留，给「重新检查保险库」入口，不用浪费一枚一次性配对码
  const pairedNoVault = !!st.config.token && !st.configured;
  $("#c-recheck").hidden = !pairedNoVault;

  renderUnlockBox(st);
  // 接管状态要向浏览器侧核对（可能被别的扩展或企业策略改过），故单独拉一次
  refreshTakeoverHint();
}

function renderUnlockBox(st) {
  const box = $("#un-box");
  if (!st.configured) {
    box.innerHTML = st.config.token
      ? `<p class="hint">已与 NAS 配对，但保险库还没创建（或读取失败）。请先在飞牛 fnOS 桌面打开「密码保险库」完成创建，然后点上方「重新检查保险库」。</p>`
      : `<p class="hint">尚未连接保险库。粘贴 Web 端生成的「一键配对串」即可完成配对。</p>`;
    return;
  }
  if (st.unlocked) {
    box.innerHTML = `<p>保险库已解锁，共 ${st.itemCount} 条记录。</p>
      <div class="row"><button id="un-lock">锁定</button><button id="un-sync">立即同步</button></div>`;
    $("#un-lock").addEventListener("click", async () => {
      await send({ type: "LOCK" });
      refreshStatus();
    });
    $("#un-sync").addEventListener("click", async () => {
      msg("#p-msg", "同步中…");
      const r = await send({ type: "SYNC_NOW" });
      msg("#p-msg", r && r.error ? "同步失败：" + r.error : "✅ 同步完成", !!(r && r.error));
      refreshStatus();
    });
    return;
  }
  box.innerHTML = `
    <p class="hint">输入主密码解锁本设备（主密码不会保存）。</p>
    <div class="unrow">
      <input type="password" id="un-pw" placeholder="主密码" autocomplete="current-password" />
      <button id="un-go" class="primary">解锁</button>
    </div>
    <div class="msg" id="un-msg"></div>`;
  $("#un-go").addEventListener("click", async () => {
    msg("#un-msg", "解锁中…");
    const r = await send({ type: "UNLOCK", password: $("#un-pw").value });
    if (r && r.error) return msg("#un-msg", r.error, true);
    msg("#un-msg", "✅ 已解锁");
    refreshStatus();
  });
  $("#un-pw").addEventListener("keydown", (e) => e.key === "Enter" && $("#un-go").click());
}

/* ---------- 配对 ---------- */

/**
 * 解析配对输入：
 *  - 一键配对串：kwinkvault://pair?base=http%3A%2F%2F192.168.1.10%3A39231&code=XXXX-XXXX-XXXX
 *    （Web 端「复制配对串」生成；base 是插件直连地址，不含 /app 前缀）
 *  - 纯配对码：XXXX-XXXX-XXXX（地址取手动填写的字段）
 * @returns {{code:string, base?:string}|null}
 */
function parsePairInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^kwinkvault:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const base = u.searchParams.get("base") || "";
      const code = u.searchParams.get("code") || "";
      if (!code) return null;
      return base ? { code, base } : { code };
    } catch (e) {
      return null;
    }
  }
  return { code: s };
}

/** 把配对串里的 base 拆成 origin / appPath */
function splitBase(base) {
  const u = new URL(base);
  const app = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return { origin: u.origin, appPath: app };
}

/* ---------- 方式一：用 NAS 账号授权（chrome.identity OAuth 风格） ---------- */

function platformName() {
  if (ExtApi.isFirefox) return "firefox";
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  if (/\bEdg\//.test(navigator.userAgent || "") || brands.some((b) => /edge/i.test(b.brand || ""))) return "edge";
  return "chrome";
}

/** 把用户输入的 NAS 网页地址归一化成「网关应用基地址」，如 http://192.168.1.10/app/kwinkvault */
function normalizeGatewayBase(raw) {
  let s = String(raw || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  const p = u.pathname.replace(/\/+$/, "");
  // 只给了 origin：补应用前缀；已带 /app/<name> 或自定义路径则原样使用
  const appPath = p === "" ? "/app/kwinkvault" : p;
  return { origin: u.origin, proto: u.protocol, host: u.hostname, appBase: u.origin + appPath };
}

function randomState() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function friendlyAuthError(message) {
  const s = String(message || "");
  if (/cancel|denied|did not approve|拒绝|取消/i.test(s)) return "你取消了授权";
  if (/load|page|network|connect|请求|网页/i.test(s)) return "无法打开授权页：请确认 NAS 网页地址正确，且当前浏览器能登录飞牛 fnOS";
  return s;
}

/** 候选直连地址：优先手动填写，其次「网关同主机 + 设备端口」（内网典型形态） */
function buildDeviceCandidates(gw, devicePort) {
  const list = [];
  const manual = normalizeOrigin($("#c-origin").value);
  if (manual) list.push({ origin: manual, appPath: normalizePath($("#c-app").value), tag: "manual" });
  if (gw && devicePort) list.push({ origin: `${gw.proto}//${gw.host}:${devicePort}`, appPath: "", tag: "derived" });
  return list;
}

/** 对候选地址逐个申请权限并探测 health，返回第一个可达的 */
async function probeCandidates(list) {
  for (const c of list) {
    let granted = true;
    try {
      granted = await ExtApi.permissions.request({ origins: [`${c.origin}/*`] });
    } catch (e) {
      granted = false;
    }
    if (!granted) continue;
    try {
      const res = await fetch(`${c.origin}${c.appPath}/api/health`);
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) return c;
    } catch (e) {
      /* 地址不可达，试下一个 */
    }
  }
  return null;
}

$("#c-auth").addEventListener("click", async () => {
  if (!ExtApi.identity) {
    return msg("#c-msg", "❌ 当前浏览器不支持扩展授权窗口，请改用配对码方式", true);
  }
  const gw = normalizeGatewayBase($("#c-gw").value);
  if (!gw) return msg("#c-msg", "❌ 请填写正确的 NAS 网页地址（如 http://192.168.1.10 或 https://nas.你的域名.com）", true);

  const btn = $("#c-auth");
  btn.disabled = true;
  try {
    // 设备端口是 manifest 固定值（TRIM_SERVICE_PORT 注入），先用 39231 预申请候选地址权限：
    // permissions.request 必须在用户手势内调用，授权窗口返回后手势可能已失效
    const preCandidates = buildDeviceCandidates(gw, 39231);
    for (const c of preCandidates) {
      try {
        await ExtApi.permissions.request({ origins: [`${c.origin}/*`] });
      } catch (e) { /* 用户拒绝某个候选不阻断授权本身，后面还能手动填 */ }
    }

    const redirectUri = ExtApi.identity.getRedirectURL();
    const state = randomState();
    const devId = await deviceId();
    const deviceName = $("#c-name").value.trim() || "浏览器插件";
    const qs = new URLSearchParams({
      device_id: devId,
      device_name: deviceName,
      platform: platformName(),
      redirect_uri: redirectUri,
      state,
    });
    const authUrl = `${gw.appBase}/grant.html?${qs}`;

    msg("#c-msg", "请在弹出的窗口中登录 NAS 并点击「授权」…");
    let finalUrl = "";
    try {
      finalUrl = await ExtApi.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
    } catch (e) {
      return msg("#c-msg", "❌ 授权未完成：" + friendlyAuthError(e.message), true);
    }
    if (!finalUrl) return msg("#c-msg", "❌ 授权窗口被关闭，未完成授权", true);

    // 回调参数在 fragment（#后），不会进服务端日志
    const resp = new URLSearchParams(String(finalUrl).replace(/^[^#]*#?/, ""));
    if (resp.get("error") === "access_denied") return msg("#c-msg", "❌ 你在授权页选择了「拒绝」", true);
    if (resp.get("state") !== state) return msg("#c-msg", "❌ 授权回调 state 校验失败，请重试（可能是伪造或过期的回调）", true);
    const token = resp.get("access_token") || "";
    if (!token) return msg("#c-msg", "❌ 授权回调中没有设备令牌，请重试", true);

    // 令牌先落盘（只出现这一次）；地址探测失败也不清令牌
    const devicePort = Number(resp.get("device_port")) || 39231;
    const candidates = buildDeviceCandidates(gw, devicePort);
    const picked = await probeCandidates(candidates);
    await VaultStore.patchConfig({
      nasOrigin: picked ? picked.origin : "",
      appPath: picked ? picked.appPath : "",
      gatewayBase: gw.appBase,
      deviceId: resp.get("device_id") || devId,
      deviceName: resp.get("device_name") || deviceName,
      token,
    });
    if (picked) {
      $("#c-origin").value = picked.origin;
      $("#c-app").value = picked.appPath;
      await finishPairing();
    } else {
      $("#c-recheck").hidden = false;
      msg(
        "#c-msg",
        "✅ NAS 账号已授权成功，但暂时连不上插件直连地址。请展开「手动填写地址」填入 39231 直连地址（或 Lucky 反代域名 + 路径），再点「重新检查保险库」",
        true,
      );
    }
  } finally {
    btn.disabled = false;
  }
});

$("#c-test").addEventListener("click", async () => {
  const parsed = parsePairInput($("#c-code").value);
  let origin = normalizeOrigin($("#c-origin").value);
  let appPath = normalizePath($("#c-app").value);
  if (parsed && parsed.base) ({ origin, appPath } = splitBase(parsed.base));
  if (!origin) return msg("#c-msg", "请先填写 NAS 地址，或粘贴含地址的一键配对串", true);
  try {
    const res = await fetch(`${origin}${appPath}/api/health`);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      return msg("#c-msg", `❌ 该地址没有正常响应（HTTP ${res.status}），请确认是插件直连地址（39231 端口）`, true);
    }
    msg("#c-msg", `✅ 服务可达 · 版本 ${data.version || "?"}`, false);
  } catch (e) {
    msg("#c-msg", "❌ 无法连接：" + e.message, true);
  }
});

$("#c-connect").addEventListener("click", async () => {
  const parsed = parsePairInput($("#c-code").value);
  let origin = normalizeOrigin($("#c-origin").value);
  let appPath = normalizePath($("#c-app").value);
  if (parsed && parsed.base) {
    try {
      ({ origin, appPath } = splitBase(parsed.base));
    } catch (e) {
      return msg("#c-msg", "❌ 配对串里的地址无法识别：" + parsed.base, true);
    }
  }
  const code = parsed ? parsed.code.trim() : "";
  const deviceName = $("#c-name").value.trim() || "浏览器插件";
  msg("#c-msg", "");
  if (!origin) return msg("#c-msg", "请填写 NAS 地址，或直接粘贴 Web 端生成的「一键配对串」", true);
  if (!code) return msg("#c-msg", "请填写一次性配对码或一键配对串", true);

  // 1) 申请对该 NAS 的跨域权限（插件页面发请求需要）
  let granted = true;
  try {
    granted = await ExtApi.permissions.request({ origins: [`${origin}/*`] });
  } catch (e) {
    granted = false;
  }
  if (!granted) return msg("#c-msg", "未授予对该地址的访问权限，无法连接", true);

  // 2) 用配对码换取设备令牌（一次性：成功后配对码即作废，所以令牌必须保存好）
  msg("#c-msg", "正在配对…");
  let r;
  try {
    r = await NasClient.redeem({ nasOrigin: origin, appPath }, { code, deviceId: await deviceId(), deviceName, platform: ExtApi.isFirefox ? "firefox" : "chrome" });
  } catch (e) {
    return msg("#c-msg", "❌ 配对失败：" + e.message, true);
  }
  if (!r || !r.token) return msg("#c-msg", "❌ 配对响应异常，请重试或重新生成配对码", true);

  // 3) 先落配置（令牌只出现这一次）；读取保险库失败也绝不清空，避免白白作废一枚配对码
  await VaultStore.patchConfig({
    nasOrigin: origin,
    appPath,
    deviceId: r.deviceId,
    deviceName: r.deviceName,
    token: r.token,
  });
  $("#c-origin").value = origin;
  $("#c-app").value = appPath;

  await finishPairing();
});

/**
 * 配对后读取保险库元数据。单独成函数：
 * 保险库尚未在 Web 端创建时（vault.configured=false）保留「已配对」状态，
 * 用户去 Web 建库后点「重新检查保险库」即可继续，不用重新配对（配对码一次性）。
 */
async function finishPairing() {
  const cfg = (await VaultStore.readState()).config;
  msg("#c-msg", "正在读取保险库信息…");
  let meta;
  try {
    meta = await NasClient.vault(cfg);
  } catch (e) {
    if (e && e.code === "UNAUTHORIZED") {
      return msg("#c-msg", "❌ 设备令牌被拒绝，请解除配对后重新生成配对码", true);
    }
    // 其他失败（网络/BAD_RESPONSE）：令牌保留，给「重新检查」机会
    $("#c-recheck").hidden = false;
    return msg("#c-msg", "⚠️ 已配对，但读取保险库失败：" + e.message + "。可检查地址后点「重新检查保险库」", true);
  }
  if (!meta || typeof meta !== "object") {
    $("#c-recheck").hidden = false;
    return msg("#c-msg", "⚠️ 已配对，但 NAS 返回内容异常。请确认地址是插件直连地址后点「重新检查保险库」", true);
  }
  if (!meta.configured) {
    $("#c-recheck").hidden = false;
    return msg(
      "#c-msg",
      "✅ 已与 NAS 配对成功，但保险库还没创建。请先在飞牛 fnOS 桌面打开「密码保险库」完成创建，然后回来点「重新检查保险库」",
      false,
    );
  }
  await VaultStore.writeState({
    vaultMeta: { kdf: meta.kdf, protectedVaultKey: meta.protectedVaultKey, verifier: meta.verifier },
  });
  $("#c-recheck").hidden = true;
  await send({ type: "CONFIG_UPDATED" });
  msg("#c-msg", "✅ 配对成功，请在下方输入主密码解锁");
  $("#c-code").value = "";
  refreshStatus();
}

$("#c-recheck").addEventListener("click", async () => {
  // 授权后探测失败的场景：用户在「手动填写地址」里补了直连地址，先合并进配置再检查
  const o = normalizeOrigin($("#c-origin").value);
  if (o) {
    await VaultStore.patchConfig({ nasOrigin: o, appPath: normalizePath($("#c-app").value) });
    await send({ type: "CONFIG_UPDATED" });
  }
  msg("#c-msg", "正在重新检查…");
  await finishPairing();
});

$("#c-disconnect").addEventListener("click", async () => {
  if (!confirm("解除与 NAS 的配对？本机缓存的密文与密钥都会清除。")) return;
  await send({ type: "DISCONNECT" });
  $("#c-recheck").hidden = true;
  msg("#c-msg", "已解除配对");
  refreshStatus();
});

/* ---------- 偏好 ---------- */

$("#p-fill").addEventListener("change", savePrefs);
$("#p-capture").addEventListener("change", savePrefs);
$("#p-remember").addEventListener("change", savePrefs);
$("#p-interval").addEventListener("change", savePrefs);

// 接管浏览器密码管理器：单独走 SET_TAKEOVER —— 它要落到浏览器设置上，
// 不能只存本地配置，否则开关显示「已关」但浏览器仍在弹保存提示。
$("#p-takeover").addEventListener("change", async () => {
  const enable = $("#p-takeover").checked;
  const r = await send({ type: "SET_TAKEOVER", enable });
  if (r && r.error) {
    $("#p-takeover").checked = !enable;
    msg("#p-msg", "❌ " + r.error, true);
    return;
  }
  if (r && r.ok === false) {
    // 没生效就如实回滚开关，别让界面显示与浏览器实际状态不一致
    $("#p-takeover").checked = !enable;
    msg("#p-msg", "❌ " + (r.message || "设置未生效"), true);
    await refreshTakeoverHint();
    return;
  }
  msg("#p-msg", enable ? "✅ 已接管浏览器密码管理器" : "✅ 已交还浏览器密码管理器");
  await refreshTakeoverHint();
});

/** 如实展示浏览器侧的实际接管状态（浏览器设置可能被别的扩展或企业策略改动） */
async function refreshTakeoverHint() {
  const hint = $("#p-takeover-hint");
  const r = await send({ type: "TAKEOVER_STATUS" });
  if (!r) return;
  if (!r.supported) {
    hint.hidden = false;
    hint.textContent = "当前浏览器不支持接管密码管理器（Safari 无此 API），该开关无效。";
    $("#p-takeover").disabled = true;
    return;
  }
  $("#p-takeover").disabled = false;
  if (r.levelOfControl === "controlled_by_other_extensions") {
    hint.hidden = false;
    hint.textContent = "浏览器密码管理器当前由其它扩展接管，本插件无法修改（不影响本插件自身的捕获与填充）。";
    return;
  }
  if (r.enabled && r.browserSavesPasswords === true) {
    hint.hidden = false;
    hint.textContent = "浏览器仍在提示保存密码（可能被浏览器设置或企业策略覆盖），本插件的捕获提示会与它同时出现。";
    return;
  }
  hint.hidden = true;
}

async function savePrefs() {
  const r = await send({
    type: "SET_PREFERENCES",
    patch: {
      autoFillEnabled: $("#p-fill").checked,
      captureEnabled: $("#p-capture").checked,
      rememberKey: $("#p-remember").checked,
      syncIntervalMinutes: Number($("#p-interval").value) || 5,
    },
  });
  if (r && r.config) $("#c-name").value = r.config.deviceName || $("#c-name").value;
  msg("#p-msg", "✅ 已保存");
  refreshStatus();
}

/* ---------- 工具 ---------- */

function normalizeOrigin(v) {
  const s = String(v || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  return /^https?:\/\//.test(s) ? s : "https://" + s;
}

function normalizePath(v) {
  // 空字符串即「设备直连端口，API 在根路径」；只有显式填写时才归一化
  const s = String(v == null ? "" : v).trim();
  if (!s) return "";
  return s.startsWith("/") ? s.replace(/\/+$/, "") : "/" + s.replace(/\/+$/, "");
}

async function deviceId() {
  const s = await VaultStore.readState();
  if (s.config.deviceId) return s.config.deviceId;
  const id = "ext-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  await VaultStore.patchConfig({ deviceId: id });
  return id;
}

refreshStatus();

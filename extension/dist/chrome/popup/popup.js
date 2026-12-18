/**
 * 插件 popup：状态总览、解锁、检索、复制、新增。
 */

"use strict";

const view = document.getElementById("view");
const statusEl = document.getElementById("status");
// 标题旁的版本号（与设置页样式统一：12px 灰色小字）
document.getElementById("brand-ver").textContent = "v" + ExtApi.runtime.getManifest().version;
const $ = (sel, root) => (root || view).querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let S = null;
let totpTimer = null;
// 到期复位按钮文案的定时器（1.3.6）：必须单独持有，否则旧的复位定时器会把
// 新点开的动态码倒计时一起 clearInterval 掉，表现为第二个按钮的秒数卡住不动。
let totpStopTimer = null;

async function send(msg) {
  try {
    return await ExtApi.sendMessage(msg);
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * 把模板的字段名并入条目的自定义字段：只补齐缺失项，同名字段不覆盖已填值。
 * 返回新增字段数。与 Web 端 app.js 的同名函数语义一致。
 */
function applyTemplateToCustom(tpl, custom) {
  const list = custom || [];
  const existing = new Set(list.map((c) => String(c.name || "").trim()).filter(Boolean));
  let added = 0;
  for (const name of (tpl && tpl.fields) || []) {
    const n = String(name || "").trim();
    if (!n || existing.has(n)) continue;
    list.push({ name: n, value: "" });
    existing.add(n);
    added++;
  }
  return added;
}

/** 顶部横幅提示（解锁后的"主密码已更新"之类，比 alert 不打断） */
function flash(msg, bad) {
  let el = document.getElementById("flash");
  if (!el) {
    el = document.createElement("div");
    el.id = "flash";
    statusEl.parentNode.insertBefore(el, statusEl.nextSibling);
  }
  el.className = "flash" + (bad ? " bad" : "");
  el.textContent = msg;
  clearTimeout(flash._t);
  flash._t = setTimeout(() => el.remove(), 6000);
}

function setStatus(st) {
  let text;
  let cls = "";
  if (!st.configured) {
    text = "未连接";
    cls = "off";
  } else if (!st.unlocked) {
    // 锁定但同步有错误也要可见，否则授权失效在锁定状态下毫无察觉
    text = st.lastError ? "同步异常" : "已锁定";
    cls = st.lastError ? "bad" : "off";
  } else {
    text = `已解锁 · ${st.itemCount} 条`;
    if (st.lastError) {
      text = "同步异常";
      cls = "bad";
    }
  }
  statusEl.textContent = text;
  statusEl.className = "status " + cls;
  // 悬停可见详情：上次同步时间 / 最近错误
  statusEl.title = st.lastError
    ? "最近错误：" + st.lastError
    : st.lastSyncAt
      ? "上次同步：" + String(st.lastSyncAt).replace("T", " ").slice(0, 19)
      : "尚未同步";
}

/* ---------- 视图 ---------- */

function renderConnect() {
  view.innerHTML = `
    <div class="center">
      <p><b>还没有连接保险库</b></p>
      <p class="hint">在 fnOS 的「密码保险库 → 设置 → 浏览器插件配对」生成一次性配对码，然后在设置页完成配对。</p>
      <button class="btn" id="go-opt">去配对</button>
    </div>`;
  $("#go-opt").addEventListener("click", () => ExtApi.openOptionsPage());
}

function renderLocked(st, pending) {
  view.innerHTML = `
    <p class="hint">NAS 地址：${esc(st.config.nasOrigin || "未设置")}</p>
    ${
      pending
        ? '<p class="hint save-hint">有一份刚登录的账号密码待保存，解锁后即可处理。</p>'
        : ""
    }
    <label>主密码</label>
    <input type="password" id="pw" autocomplete="current-password" />
    <button class="btn" id="un">解锁</button>
    <div class="err" id="err"></div>
    <p class="hint center">端到端加密：主密码只在本机派生密钥，不会上传。</p>`;
  const pw = $("#pw");
  pw.focus();
  pw.addEventListener("keydown", (e) => e.key === "Enter" && doUnlock());
  $("#un").addEventListener("click", doUnlock);

  async function doUnlock() {
    const btn = $("#un");
    btn.disabled = true;
    btn.textContent = "解锁中…";
    const r = await send({ type: "UNLOCK", password: pw.value });
    if (r && r.error) {
      // 令牌失效不是输错密码，给一条能直接跳去重新配对的出路
      if (r.needsRepair) {
        view.innerHTML = `
          <div class="center">
            <p><b>${esc(r.error)}</b></p>
            <p class="hint">可能是在 NAS 上吊销了这台设备。重新配对后数据会自动同步回来。</p>
            <button class="btn" id="go-opt2">去重新配对</button>
          </div>`;
        $("#go-opt2").addEventListener("click", () => ExtApi.openOptionsPage());
        return;
      }
      $("#err").textContent = r.error;
      btn.disabled = false;
      btn.textContent = "解锁";
      return;
    }
    if (r.metaRefreshed) flash("主密码已在本机更新为服务端最新版本");
    boot();
  }
}

function renderVault(st, pending) {
  view.innerHTML = `
    <div id="save-slot"></div>
    <div class="searchrow"><input type="search" id="q" placeholder="搜索标题 / 用户名 / 网址 / 分类…" autocomplete="off" /></div>
    <select id="cat-filter" aria-label="按分类筛选"><option value="">全部分类</option></select>
    <div id="list"></div>
    <div class="meta" id="meta"></div>`;

  // 待保存登录信息卡片（1.2.6：保存提示从页面 DOM 迁到弹窗，不受页面跳转影响）
  if (pending) renderPendingSaveCard(pending);
  else {
    const slot = document.getElementById("save-slot");
    if (slot) slot.innerHTML = "";
  }

  const list = $("#list");
  const q = $("#q");
  const catSel = $("#cat-filter");
  send({ type: "GET_EXTRAS" })
    .then((r) => {
      const cats = (r && r.extras && r.extras.categories) || [];
      catSel.innerHTML =
        '<option value="">全部分类</option>' +
        cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
      catSel.addEventListener("change", draw);
    })
    .catch(() => {});

  async function draw() {
    if (totpTimer) clearInterval(totpTimer); // 列表重绘时停掉上一个倒计时，避免定时器泄漏
    if (totpStopTimer) clearTimeout(totpStopTimer);
    totpTimer = null;
    totpStopTimer = null;
    // pageUrl：后台按「同注册域」给本站条目置顶（1.2.9），没有就退化为普通排序
    const r = await send({ type: "SEARCH", query: q.value, category: catSel.value, pageUrl: PAGE_URL });
    list.innerHTML = "";
    // 失败与「真的没有记录」必须区分（1.3.7）：原先不看 r.error，后台报错（令牌失效、
    // 消息通道断开等）会直接落进空态分支，显示成「保险库还是空的」，容易让人以为数据丢了。
    if (!r || r.error) {
      list.innerHTML = `<p class="err center">读取失败：${esc((r && r.error) || "无法连接插件后台")}</p>`;
      $("#meta").textContent = "—";
      lastResults = [];
      return;
    }
    // 本站置顶 → 同端口更靠前 → 收藏置顶（后台已按此排序；这里稳定重排兼容
    // pageUrl 拿不到的情况）
    lastResults = (r.items || [])
      .slice()
      .sort(
        (a, b) =>
          (b.sameSite ? 1 : 0) - (a.sameSite ? 1 : 0) ||
          (b.samePort ? 1 : 0) - (a.samePort ? 1 : 0) ||
          Number(!!b.favorite) - Number(!!a.favorite),
      );
    if (!r.items || !r.items.length) {
      list.innerHTML = q.value
        ? `<p class="hint center">没有匹配「${esc(q.value)}」的记录</p>`
        : `<p class="hint center">保险库还是空的。<br>在网页登录时保存密码，或点下面的「＋ 新建」。</p>`;
      $("#meta").textContent = "共 0 条";
      return;
    }
    for (const it of r.items) {
      const el = document.createElement("div");
      el.className = "item";
      el.innerHTML = `<div class="t"></div><div class="u"></div>
        <div class="acts">
          <button data-a="user">用户名</button>
          <button data-a="pass">密码</button>
          ${it.hasTotp ? '<button data-a="totp">动态码</button>' : ""}
          <button data-a="fill">填充</button>
          <button data-a="edit">编辑</button>
          <button class="danger" data-a="del">删除</button>
        </div>`;
      el.querySelector(".t").innerHTML =
        (it.favorite ? '<span class="star">★</span>' : "") +
        esc(it.title || "(无标题)") +
        (it.category ? `<span class="badge cat">${esc(it.category)}</span>` : "") +
        (it.sameSite ? '<span class="badge site">本站</span>' : "") +
        (it.hasTotp ? '<span class="badge">TOTP</span>' : "");
      el.querySelector(".u").textContent = it.username || it.url || "";
      el.addEventListener("click", (ev) => {
        if (ev.target.tagName === "BUTTON") return;
        el.classList.toggle("open");
      });
      el.querySelectorAll("[data-a]").forEach((b) =>
        b.addEventListener("click", async () => {
          const act = b.dataset.a;
          if (act === "user" || act === "pass") {
            const d = await send({ type: "GET_ITEM", id: it.id });
            if (!d || !d.item) return;
            await copy(act === "user" ? d.item.username : d.item.password, b);
            return;
          }
          if (act === "totp") {
            const d = await send({ type: "GET_ITEM", id: it.id });
            if (!d || !d.item) return;
            await copyTotp(b, d.item.totp);
            return;
          }
          if (act === "fill") return fillCurrent(it);
          if (act === "edit") return renderEditor(it.id);
          if (act === "del") {
            if (!confirm(`删除「${it.title}」？`)) return;
            await send({ type: "DELETE_ITEM", id: it.id });
            flash(`已删除「${it.title}」`);
            draw();
          }
        }),
      );
      list.appendChild(el);
    }
    $("#meta").textContent = `共 ${r.items.length} 条 · 上次同步 ${st.lastSyncAt ? st.lastSyncAt.slice(0, 19).replace("T", " ") : "从未"}`;
  }

  /*
   * 防抖：不做的话每敲一个字符就往 background 发一次消息，
   * 快速输入十几个字会产生十几次全库解密，popup 明显卡顿。
   */
  let searchTimer = null;
  q.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(draw, 150);
  });

  // 键盘：Enter 直接复制第一条的密码（最常见路径），Esc 清空搜索
  q.addEventListener("keydown", async (ev) => {
    if (ev.key === "Enter" && lastResults.length) {
      ev.preventDefault();
      const d = await send({ type: "GET_ITEM", id: lastResults[0].id });
      if (d && d.item) await copy(d.item.password, null);
    } else if (ev.key === "Escape") {
      q.value = "";
      draw();
    }
  });

  q.focus(); // 打开 popup 直接能输入，省一次点击
  draw();
}

/** 最近一次搜索结果，供键盘操作使用 */
let lastResults = [];

async function windowTotp(secret) {
  if (!secret) return "";
  if (!window.VaultCrypto) {
    // popup 不加载 crypto.js 时退化为提示
    return "";
  }
  return window.VaultCrypto.totp(secret);
}

/** 复制动态码，并在按钮上显示剩余有效秒数（30 秒窗口） */
async function copyTotp(btn, secret) {
  const code = await windowTotp(secret);
  if (!code) {
    btn.textContent = "无密钥";
    setTimeout(() => (btn.textContent = "动态码"), 1500);
    return;
  }
  try {
    await navigator.clipboard.writeText(code);
  } catch (e) {
    /* 复制失败也照样显示，用户可以手抄 */
  }
  const remain = () => 30 - Math.floor(Date.now() / 1000) % 30;
  const tick = () => (btn.textContent = `${code} · ${remain()}s`);
  tick();
  if (totpTimer) clearInterval(totpTimer);
  if (totpStopTimer) clearTimeout(totpStopTimer);
  totpTimer = setInterval(tick, 1000);
  totpStopTimer = setTimeout(() => {
    if (totpTimer) clearInterval(totpTimer);
    totpTimer = null;
    totpStopTimer = null;
    btn.textContent = "动态码";
  }, (remain() + 1) * 1000);
}

async function copy(text, btn) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  // btn 可为空（键盘触发时没有按钮可反馈），退化成顶部提示
  if (!btn) {
    flash("已复制到剪贴板");
    return;
  }
  const old = btn.textContent;
  btn.textContent = "已复制";
  setTimeout(() => (btn.textContent = old), 1200);
}

async function fillCurrent(item) {
  const d = await send({ type: "GET_ITEM", id: item.id });
  if (!d || !d.item) return;
  const [tab] = await ExtApi.raw.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  try {
    await ExtApi.raw.tabs.sendMessage(tab.id, {
      type: "KWINKVAULT_FILL",
      username: d.item.username,
      password: d.item.password,
      url: d.item.url,
    });
    window.close();
  } catch (e) {
    alert("当前页面不是普通网页，无法填充。请手动复制。");
  }
}

/**
 * 「保存登录信息？」卡片（1.2.6 引入 / 1.2.8 完善并入）。
 * 数据来自后台暂存的待保存快照（content script 在登录动作瞬间同步上报）。
 * 提示 UI 完全存在于插件进程内：页面刷新/跳转/关闭都不影响，工具栏角标
 * 提示用户点开弹窗处理。
 * 1.2.8：检测到「同用户名+同密码」的既有条目时，默认动作变为「并入该条目」
 * （网址加进它的多网址列表），避免产生重复条目；仍可「另存新条目」。
 */
function renderPendingSaveCard(pending) {
  const slot = document.getElementById("save-slot");
  if (!slot) return;
  const s = pending.save || {};
  const dup = pending.sameCred || null;
  const isUpdate = !!pending.isUpdate; // 同站同账号密码不同（改密场景）→「更新登录信息？」
  let origin = "";
  try {
    origin = new URL(s.url).origin;
  } catch (e) {
    origin = s.url || "";
  }
  const yesLabel = dup ? "另存新条目" : isUpdate ? "更新" : "保存";
  slot.innerHTML = `
    <div class="save-card">
      <div class="save-t">${dup ? "登录信息与已有条目相同" : isUpdate ? "更新登录信息？" : "保存登录信息？"}</div>
      <div class="save-u">${esc(s.username || "(空用户名)")} @ ${esc(origin)}</div>
      ${
        dup
          ? `<div class="save-dup">已有条目「${esc(dup.title || "(无标题)")}」使用了相同的账号密码。<br>「并入」会把本站网址加进该条目统一管理，不新建记录。</div>
      <div class="save-btns">
        <button class="btn" id="sv-merge" type="button">并入该条目</button>
        <button class="ghost" id="sv-yes" type="button">${yesLabel}</button>
      </div>
      <button class="ed-mini save-ignore" id="sv-no" type="button">忽略</button>
      <button class="ed-mini save-ignore" id="sv-never" type="button">一律不（本站不再提示）</button>`
          : `<div class="save-btns">
        <button class="btn" id="sv-yes" type="button">${yesLabel}</button>
        <button class="ghost" id="sv-no" type="button">忽略</button>
        <button class="ghost" id="sv-never" type="button">一律不</button>
      </div>`
      }
      <div class="err" id="sv-err"></div>
    </div>`;
  const saveNew = async () => {
    const btn = $("#sv-yes");
    btn.disabled = true;
    btn.textContent = "保存中…";
    const r = await send({
      type: "SAVE_CREDENTIAL",
      url: s.url,
      username: s.username,
      password: s.password,
      title: s.title,
    });
    if (r && r.error) {
      // 保留卡片可重试（例如同步冲突时点一次同步再试）
      $("#sv-err").textContent = "保存失败：" + r.error;
      btn.disabled = false;
      btn.textContent = yesLabel;
      return;
    }
    flash(r && r.updated ? "已更新该站点的登录信息" : "已保存到保险库");
    slot.innerHTML = "";
    boot(); // 刷新条目计数与列表
  };
  $("#sv-yes").addEventListener("click", saveNew);
  if (dup) {
    $("#sv-merge").addEventListener("click", async () => {
      const btn = $("#sv-merge");
      btn.disabled = true;
      btn.textContent = "并入中…";
      const r = await send({
        type: "SAVE_CREDENTIAL",
        url: s.url,
        username: s.username,
        password: s.password,
        title: s.title,
        mergeInto: dup.id,
      });
      if (r && r.error) {
        $("#sv-err").textContent = "并入失败：" + r.error;
        btn.disabled = false;
        btn.textContent = "并入该条目";
        return;
      }
      flash(r && r.added === false ? "该站点已在条目网址中，无需并入" : `已并入「${dup.title || "已有条目"}」的网址列表`);
      slot.innerHTML = "";
      boot();
    });
  }
  $("#sv-no").addEventListener("click", async () => {
    await send({ type: "RESOLVE_PENDING_SAVE" });
    slot.innerHTML = "";
  });
  // 「一律不」：站点（host+端口）拉黑，之后的登录捕获不再提示（1.3.1）
  const neverBtn = $("#sv-never");
  if (neverBtn) {
    neverBtn.addEventListener("click", async () => {
      await send({ type: "RESOLVE_PENDING_SAVE", block: true });
      slot.innerHTML = "";
    });
  }
}

/* ---------- 新建 / 编辑 / 历史（1.2.4） ---------- */

/**
 * 查重合并视图（1.2.8）：列出「用户名+密码完全相同」的条目组，
 * 一键把所有网址归拢进保留条目并删除其余成员。
 */
async function renderMerge() {
  view.innerHTML = `
    <h3 class="ed-title">重复账密合并</h3>
    <p class="hint">用户名和密码完全相同的条目归为一组；合并后所有网址并入保留的那条（最早创建的），其余条目删除（内容会先进各自的修改历史，可恢复）。</p>
    <div id="dup-list"><p class="hint center">检查中…</p></div>
    <button class="ghost" id="d-back">返回</button>`;
  $("#d-back").addEventListener("click", boot);

  const r = await send({ type: "FIND_DUPLICATES" });
  const box = $("#dup-list");
  if (!r || r.error || r.locked) {
    box.innerHTML = `<p class="err center">读取失败${r && r.error ? "：" + esc(r.error) : "，请解锁后重试"}</p>`;
    return;
  }
  const groups = r.groups || [];
  if (!groups.length) {
    box.innerHTML = `<p class="hint center">✅ 没有发现重复账密。<br>（只有用户名和密码都完全相同的条目才会归为一组）</p>`;
    return;
  }
  box.innerHTML = "";
  for (const g of groups) {
    const card = document.createElement("div");
    card.className = "save-card";
    const head = document.createElement("div");
    head.className = "save-t";
    head.textContent = `${g[0].username || "(空用户名)"} · ${g.length} 条重复`;
    card.appendChild(head);
    for (const m of g) {
      const line = document.createElement("div");
      line.className = "save-u";
      let host = "";
      try {
        host = m.url ? new URL(m.url).hostname : "";
      } catch (e) {
        host = "";
      }
      line.textContent =
        `${m.favorite ? "★ " : ""}${m.title || "(无标题)"}${host ? " · " + host : ""}` +
        `${(m.urls || []).length ? " · +" + m.urls.length + " 网址" : ""}${m.hasTotp ? " · TOTP" : ""}`;
      card.appendChild(line);
    }
    const btns = document.createElement("div");
    btns.className = "save-btns";
    const go = document.createElement("button");
    go.className = "btn";
    go.type = "button";
    go.textContent = "合并为一条";
    go.addEventListener("click", async () => {
      const keepTitle = g[0].title || "(无标题)";
      if (
        !confirm(
          `将把 ${g.length} 条合并为一条：网址全部并入保留条目，其余 ${g.length - 1} 条删除（可在其修改历史中恢复）。确定合并？`,
        )
      )
        return;
      go.disabled = true;
      go.textContent = "合并中…";
      const rr = await send({ type: "MERGE_GROUP", ids: g.map((m) => m.id) });
      if (rr && rr.error) {
        alert("合并失败：" + rr.error);
        go.disabled = false;
        go.textContent = "合并为一条";
        return;
      }
      flash(`已合并 ${g.length} 条为一条（保留「${keepTitle}」）`);
      renderMerge(); // 重新查重：本组消失，其他组仍在
    });
    btns.appendChild(go);
    card.appendChild(btns);
    box.appendChild(card);
  }
}

function fmtTime(iso) {
  return iso ? String(iso).replace("T", " ").slice(0, 19) : "";
}

function byLabel(by) {
  return by === "capture" ? "登录捕获" : "手动编辑";
}

/** 轻量 otpauth:// 解析（popup 未加载 crypto.js，只用 URL 解析取 secret/issuer） */
function parseOtpauth(uri) {
  try {
    const u = new URL(uri.trim());
    if (u.protocol !== "otpauth:" || u.hostname.toLowerCase() !== "totp") return null;
    const secret = (u.searchParams.get("secret") || "").replace(/[\s-]/g, "").toUpperCase();
    if (!secret) return null;
    const issuer = u.searchParams.get("issuer") || decodeURIComponent(u.pathname.replace(/^\//, "").split(":")[0] || "");
    return { secret, issuer };
  } catch (e) {
    return null;
  }
}

/**
 * 统一的新建/编辑表单。
 * @param {string|null} id 有 id 为编辑（GET_ITEM 预填），无 id 为新建
 */
async function renderEditor(id) {
  let extras = { templates: [], categories: [] };
  try {
    const r = await send({ type: "GET_EXTRAS" });
    if (r && r.extras) extras = r.extras;
  } catch (e) {
    /* 定义读取失败时编辑器退化为基础字段，不影响条目编辑 */
  }
  let p = { title: "", username: "", password: "", url: "", notes: "", totp: "", custom: [], category: "", favorite: false };
  if (id) {
    const d = await send({ type: "GET_ITEM", id });
    if (!d || !d.item) {
      view.innerHTML = `<p class="err center">记录不存在或保险库状态已变化</p><button class="ghost" id="e-back">返回</button>`;
      $("#e-back").addEventListener("click", boot);
      return;
    }
    p = { ...p, ...d.item };
  }
  const isNew = !id;
  view.innerHTML = `
    <h3 class="ed-title">${isNew ? "新建记录" : "编辑记录"}</h3>
    <label>套用模板</label>
    <div class="ed-passrow">
      <select id="e-template" style="flex:1"><option value="">选择模板…</option>${(extras.templates || [])
        .map((t, i) => `<option value="${i}">${esc(t.name)}</option>`)
        .join("")}</select>
      <button class="ed-mini" id="e-apply-tpl" type="button">套用字段</button>
      <button class="ed-mini" id="e-new-tpl" type="button">＋ 新建</button>
    </div>
    <div id="e-tpl-new" hidden class="ed-sub">
      <div class="ed-passrow">
        <input id="e-tpl-name" placeholder="模板名称，如：手机号 + 备用邮箱" style="flex:1" />
        <button class="ed-mini" id="e-tpl-save" type="button">创建并套用</button>
      </div>
      <div class="hint" style="margin:2px 0 4px">字段名（已按本条记录的自定义字段预填，可增删改）</div>
      <div id="e-tpl-fields"></div>
      <button class="ghost" id="e-tpl-addf" style="margin-top:0;font-size:12px">＋ 添加字段</button>
      <div class="err" id="e-tpl-err"></div>
    </div>
    <label>分类</label>
    <div class="ed-passrow">
      <select id="e-category" style="flex:1"><option value="">未分类</option>${(extras.categories || [])
        .map((c) => `<option value="${esc(c)}" ${p.category === c ? "selected" : ""}>${esc(c)}</option>`)
        .join("")}</select>
      <button class="ed-mini" id="e-new-cat" type="button">＋ 新建</button>
    </div>
    <div id="e-cat-new" hidden class="ed-sub">
      <div class="ed-passrow">
        <input id="e-cat-name" placeholder="分类名称，如：工作 / 财务" style="flex:1" />
        <button class="ed-mini" id="e-cat-save" type="button">创建并使用</button>
      </div>
      <div class="err" id="e-cat-err"></div>
    </div>
    <label>标题</label><input id="e-title" value="${esc(p.title || "")}" />
    <label>用户名 / 邮箱</label><input id="e-user" autocomplete="off" value="${esc(p.username || "")}" />
    <label>密码</label>
    <div class="ed-passrow">
      <input id="e-pass" type="password" autocomplete="off" style="flex:1" value="${esc(p.password || "")}" />
      <button class="ed-mini" id="e-eye" type="button">显示</button>
      <button class="ed-mini" id="e-gen" type="button">生成</button>
    </div>
    <label>网址</label><input id="e-url" placeholder="https://example.com" value="${esc(p.url || "")}" />
    <div id="e-urls"></div>
    <button class="ghost" id="e-addurl" style="margin-top:0">＋ 添加网址</button>
    <div class="hint" style="margin-top:4px">同一账密适用于多个站点时可添加多个网址，自动填充与保存提示都会按这些网址匹配。</div>
    <label>动态口令密钥（TOTP）</label>
    <input id="e-totp" autocomplete="off" placeholder="JBSWY3DPEHPK3PXP 或粘贴 otpauth:// 链接" value="${esc(p.totp || "")}" />
    <div class="hint" id="e-totp-hint">可粘贴二维码内容 otpauth://totp/…，会自动提取密钥</div>
    <label>备注</label><textarea id="e-notes" rows="2">${esc(p.notes || "")}</textarea>
    <div id="e-custom"></div>
    <button class="ghost" id="e-addf" style="margin-top:0">＋ 自定义字段</button>
    <label class="ed-fav"><input type="checkbox" id="e-fav" ${p.favorite ? "checked" : ""} /> 收藏（置顶并加星标）</label>
    ${isNew ? "" : '<button class="ghost" id="e-hist">修改历史</button>'}
    <div class="ed-actions">
      <button class="btn" id="e-cancel" style="background:#fff;color:#1c2333;border:1px solid #dfe5ef">取消</button>
      <button class="btn" id="e-save">保存</button>
    </div>
    <div class="err" id="e-err"></div>`;

  const custom = [...(p.custom || [])];
  // 附加网址（1.2.7）：与主网址一起构成该条目的全部可匹配站点
  const extraUrls = [...(Array.isArray(p.urls) ? p.urls : [])];
  const renderUrls = () => {
    const box = $("#e-urls");
    box.innerHTML = extraUrls
      .map(
        (u, i) => `<div class="ed-passrow">
          <input data-eu="${i}" placeholder="https://example.com" value="${esc(u || "")}" style="flex:1" />
          <button class="ed-mini" data-eux="${i}" type="button">移除</button>
        </div>`,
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
  $("#e-addurl").addEventListener("click", () => {
    extraUrls.push("");
    renderUrls();
    // 聚焦刚添加的输入框，省一次点击
    const inputs = document.querySelectorAll("#e-urls [data-eu]");
    if (inputs.length) inputs[inputs.length - 1].focus();
  });
  const renderCustom = () => {
    const box = $("#e-custom");
    box.innerHTML = custom
      .map(
        (c, i) => `<div class="ed-crow">
          <input data-fn="${i}" placeholder="字段名" value="${esc(c.name || "")}" style="flex:0 0 110px" />
          <input data-fv="${i}" placeholder="值" value="${esc(c.value || "")}" style="flex:1" />
          <button class="ed-mini" data-fx="${i}" type="button">移除</button>
        </div>`,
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

  /** 当前表单的序列化快照，用于脏改动检测 */
  const snapshot = () =>
    JSON.stringify([
      $("#e-title").value, $("#e-user").value, $("#e-pass").value, $("#e-url").value,
      ...extraUrls,
      $("#e-totp").value, $("#e-notes").value, $("#e-fav").checked,
      custom.map((c) => [c.name, c.value]),
    ]);
  const initial = snapshot();

  const askBack = () => {
    if (snapshot() !== initial && !confirm("有未保存的修改，确定放弃并离开？")) return false;
    boot();
    return true;
  };

  $("#e-cancel").addEventListener("click", askBack);
  $("#e-addf").addEventListener("click", () => {
    custom.push({ name: "", value: "" });
    renderCustom();
  });
  $("#e-apply-tpl").addEventListener("click", () => {
    const raw = $("#e-template").value;
    if (raw === "") return flash("请先选择一个模板");
    const tpl = (extras.templates || [])[Number(raw)];
    if (!tpl) return flash("请先选择一个模板");
    const added = applyTemplateToCustom(tpl, custom);
    renderCustom();
    flash(added ? `已套用「${tpl.name}」，新增 ${added} 个字段` : "模板字段都已存在，未重复添加");
  });

  /* ── 编辑器内新建模板（1.3.5）：内联展开，不用弹窗（popup 是单视图，叠弹窗会冲掉编辑器） ── */
  const tplFields = custom.map((c) => String(c.name || "").trim()).filter(Boolean);
  const renderTplFields = () => {
    const box = $("#e-tpl-fields");
    box.innerHTML = tplFields
      .map(
        (f, i) => `<div class="ed-passrow">
          <input data-tf="${i}" value="${esc(f)}" placeholder="字段名 ${i + 1}" style="flex:1" />
          <button class="ed-mini" data-tfx="${i}" type="button">移除</button>
        </div>`,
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
  const tplBox = $("#e-tpl-new");
  $("#e-new-tpl").addEventListener("click", () => {
    const show = tplBox.hidden;
    tplBox.hidden = !show;
    if (show) {
      // 字段名按本条记录已用的自定义字段预填：手边就有现成结构，不必重敲
      if (!tplFields.length) {
        for (const c of custom) {
          const n = String(c.name || "").trim();
          if (n && !tplFields.includes(n)) tplFields.push(n);
        }
      }
      renderTplFields();
      $("#e-tpl-name").focus();
    }
  });
  $("#e-tpl-addf").addEventListener("click", () => {
    tplFields.push("");
    renderTplFields();
  });
  $("#e-tpl-save").addEventListener("click", async () => {
    const err = $("#e-tpl-err");
    err.textContent = "";
    const name = $("#e-tpl-name").value.trim();
    if (!name) return (err.textContent = "请填写模板名称");
    const clean = tplFields.map((f) => String(f || "").trim()).filter(Boolean);
    if (!clean.length) return (err.textContent = "模板至少需要 1 个字段名");
    const next = { templates: [...(extras.templates || []), { name, fields: clean }], categories: extras.categories || [] };
    const r = await send({ type: "SAVE_EXTRAS", extras: next });
    if (r && r.error) return (err.textContent = "保存失败：" + r.error);
    extras = next;
    tplBox.hidden = true;
    const sel = $("#e-template");
    sel.innerHTML =
      `<option value="">选择模板…</option>` +
      next.templates.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join("");
    sel.value = String(next.templates.length - 1);
    const added = applyTemplateToCustom(next.templates[next.templates.length - 1], custom);
    renderCustom();
    flash(`模板「${name}」已创建并套用${added ? `，新增 ${added} 个字段` : ""}`);
  });

  /* ── 编辑器内新建分类（1.3.5） ── */
  const catBox = $("#e-cat-new");
  $("#e-new-cat").addEventListener("click", () => {
    catBox.hidden = !catBox.hidden;
    if (!catBox.hidden) $("#e-cat-name").focus();
  });
  $("#e-cat-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("#e-cat-save").click();
    }
  });
  $("#e-cat-save").addEventListener("click", async () => {
    const err = $("#e-cat-err");
    err.textContent = "";
    const name = $("#e-cat-name").value.trim();
    if (!name) return (err.textContent = "请填写分类名称");
    if ((extras.categories || []).includes(name)) return (err.textContent = "该分类已存在");
    const next = { templates: extras.templates || [], categories: [...(extras.categories || []), name] };
    const r = await send({ type: "SAVE_EXTRAS", extras: next });
    if (r && r.error) return (err.textContent = "保存失败：" + r.error);
    extras = next;
    const sel = $("#e-category");
    sel.innerHTML =
      `<option value="">未分类</option>` +
      next.categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    sel.value = name;
    $("#e-cat-name").value = "";
    catBox.hidden = true;
    flash(`分类「${name}」已创建并选中`);
  });
  $("#e-eye").addEventListener("click", () => {
    const inp = $("#e-pass");
    inp.type = inp.type === "password" ? "text" : "password";
    $("#e-eye").textContent = inp.type === "password" ? "显示" : "隐藏";
  });
  $("#e-gen").addEventListener("click", async () => {
    const r = await send({ type: "GENERATE_PASSWORD", length: 20 });
    if (r && r.password) {
      $("#e-pass").value = r.password;
      $("#e-pass").type = "text";
      $("#e-eye").textContent = "隐藏";
    }
  });
  $("#e-totp").addEventListener("input", (e) => {
    const parsed = e.target.value.trim().startsWith("otpauth://") ? parseOtpauth(e.target.value) : null;
    const hint = $("#e-totp-hint");
    if (parsed) {
      e.target.value = parsed.secret;
      hint.textContent = parsed.issuer ? `已从链接提取密钥（${parsed.issuer}）` : "已从链接提取密钥";
      if (parsed.issuer && !$("#e-title").value.trim()) $("#e-title").value = parsed.issuer;
    } else {
      hint.textContent = "可粘贴二维码内容 otpauth://totp/…，会自动提取密钥";
    }
  });
  if (!isNew) $("#e-hist").addEventListener("click", () => renderHistory(id));

  $("#e-save").addEventListener("click", async () => {
    const btn = $("#e-save");
    const errEl = $("#e-err");
    errEl.textContent = "";
    // 收集主网址 + 附加网址（1.2.7）：逐个规范化（补协议头）、去空、去重；
    // 第一个作为主网址 url，其余进 urls 数组，旧版本客户端会自动忽略 urls
    const allUrls = [$("#e-url").value.trim(), ...extraUrls.map((u) => String(u || "").trim())]
      .filter(Boolean)
      .map((u) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : "https://" + u))
      .filter((u, i, arr) => arr.indexOf(u) === i);
    const payload = {
      v: 1,
      title: $("#e-title").value.trim() || "未命名",
      username: $("#e-user").value,
      password: $("#e-pass").value,
      url: allUrls[0] || "",
      urls: allUrls.slice(1),
      notes: $("#e-notes").value,
      totp: $("#e-totp").value.replace(/[\s-]/g, "").toUpperCase(),
      custom: custom.filter((c) => c.name || c.value),
      category: $("#e-category").value,
      favorite: $("#e-fav").checked,
    };
    btn.disabled = true;
    btn.textContent = "保存中…";
    const r = await send({ type: "SAVE_ITEM", id: id || undefined, payload });
    if (r && r.error) {
      // 失败保留输入与按钮，可改可重试；冲突类错误给出明确引导
      errEl.textContent = "保存失败：" + (r.error === "REV_CONFLICT" ? "该条目刚在其他设备被修改，请返回列表重新打开后再试" : r.error);
      btn.disabled = false;
      btn.textContent = "保存";
      return;
    }
    flash(isNew ? "已新建并加入同步" : "已保存，旧版本已存入修改历史");
    boot();
  });
}

/** 某条目的本地修改历史：查看摘要 / 一键恢复（恢复前强制确认） */
async function renderHistory(id) {
  view.innerHTML = `
    <h3 class="ed-title">修改历史</h3>
    <p class="hint">仅保存在本机（加密），最多 10 版；删除条目时一并清除。</p>
    <div id="hist-list"><p class="hint center">加载中…</p></div>
    <button class="ghost" id="h-back">返回编辑</button>`;
  $("#h-back").addEventListener("click", () => renderEditor(id));

  const r = await send({ type: "GET_HISTORY", id });
  const box = $("#hist-list");
  if (r && r.error) {
    box.innerHTML = `<p class="err center">读取失败：${esc(r.error)}</p>`;
    return;
  }
  const items = (r && r.items) || [];
  if (!items.length) {
    box.innerHTML = `<p class="hint center">还没有历史版本。<br>每次保存修改前，旧版本会自动保存在这里。</p>`;
    return;
  }
  box.innerHTML = "";
  items.forEach((v) => {
    const p = v.payload;
    const card = document.createElement("div");
    card.className = "hist-card";
    card.innerHTML = `
      <div class="hist-head"></div>
      <div class="hist-body"></div>`;
    card.querySelector(".hist-head").textContent = `${fmtTime(v.savedAt)} · ${byLabel(v.by)}`;
    const body = card.querySelector(".hist-body");
    if (!p) {
      body.textContent = "该版本无法解密（可能更换过主密码）";
      body.className = "hist-body hint";
    } else {
      const line = document.createElement("div");
      line.className = "hist-sum";
      line.textContent = `${p.title || "(无标题)"} · ${p.username || "(无用户名)"}${p.url ? " · " + p.url : ""}`;
      body.appendChild(line);
      const btns = document.createElement("div");
      btns.className = "hist-btns";
      const viewBtn = document.createElement("button");
      viewBtn.className = "ed-mini";
      viewBtn.type = "button";
      viewBtn.textContent = "查看";
      const restoreBtn = document.createElement("button");
      restoreBtn.className = "ed-mini";
      restoreBtn.type = "button";
      restoreBtn.textContent = "恢复此版本";
      btns.appendChild(viewBtn);
      btns.appendChild(restoreBtn);
      body.appendChild(btns);

      viewBtn.addEventListener("click", () => {
        let detail = body.querySelector(".hist-detail");
        if (detail) {
          detail.remove();
          return;
        }
        detail = document.createElement("pre");
        detail.className = "hist-detail";
        detail.textContent =
          `标题：${p.title || ""}\n用户名：${p.username || ""}\n密码：${p.password || ""}\n` +
          `网址：${[p.url, ...(Array.isArray(p.urls) ? p.urls : [])].filter(Boolean).join("\n     ")}\nTOTP：${p.totp || ""}\n备注：${p.notes || ""}` +
          (p.custom && p.custom.length ? "\n" + p.custom.map((c) => `${c.name || "字段"}：${c.value || ""}`).join("\n") : "");
        body.appendChild(detail);
      });
      restoreBtn.addEventListener("click", async () => {
        if (!confirm("将用该历史版本覆盖当前内容。\n当前版本会先自动存入历史，可随时再恢复。确定继续？")) return;
        restoreBtn.disabled = true;
        restoreBtn.textContent = "恢复中…";
        const rr = await send({ type: "RESTORE_HISTORY", id, hid: v.hid });
        if (rr && rr.error) {
          alert("恢复失败：" + rr.error);
          restoreBtn.disabled = false;
          restoreBtn.textContent = "恢复此版本";
          return;
        }
        flash("已恢复为历史版本并加入同步");
        boot();
      });
    }
    box.appendChild(card);
  });
}

/* ---------- 启动 ---------- */

/*
 * 当前活动标签页的 URL（1.2.9）：用于列表「本站置顶」。
 * 需要 tabs 权限；拿不到（权限异常/无活动标签页）时退化为原排序，不影响使用。
 */
let PAGE_URL = "";
async function currentPageUrl() {
  try {
    const tabs = await ExtApi.raw.tabs.query({ active: true, currentWindow: true });
    return (tabs && tabs[0] && tabs[0].url) || "";
  } catch (e) {
    return "";
  }
}

async function boot() {
  const st = await send({ type: "STATUS" });
  if (!st || st.error) {
    view.innerHTML = `<p class="err">无法连接插件后台，请重试。</p>`;
    return;
  }
  S = st;
  setStatus(st);
  // 右上角「查重」入口只在保险库已解锁时显示（1.3.2 自列表底部上移固定到头部）
  document.getElementById("f-dup").hidden = !(st.configured && st.unlocked);
  PAGE_URL = await currentPageUrl();

  // 待保存登录信息快照（popup 查询不带 tabId → 任意标签页的快照都能取到）
  const pending = st.configured ? await send({ type: "GET_PENDING_SAVE" }) : null;
  const hasPending = pending && pending.found && pending.save ? pending : null;

  if (!st.configured) renderConnect();
  else if (!st.unlocked) renderLocked(st, hasPending);
  else renderVault(st, hasPending);
}

document.getElementById("f-sync").addEventListener("click", async (e) => {
  e.target.textContent = "同步中…";
  const r = await send({ type: "SYNC_NOW" });
  e.target.textContent = "同步";
  if (r && r.error) statusEl.textContent = r.error;
  boot();
});
/*
 * 右上角「查重」（1.3.2）：查重合并入口自列表底部上移，固定在头部右上角，
 * 与 ⟳ 同组；仅在保险库已解锁时显示（boot() 里控制 hidden）。
 * 合并视图中再次点击等于重新查重（本组已合并的会消失，其他组保留），无副作用。
 */
document.getElementById("f-dup").addEventListener("click", () => {
  if (!S || !S.configured || !S.unlocked) return;
  renderMerge();
});

/*
 * 右上角 ⟳（1.2.7）：验证令牌并同步；令牌失效（如 NAS 上吊销/过期）时后台会
 * 自动弹出 grant.html 授权窗口，重新授权后恢复同步。授权窗口弹出后本弹窗可能
 * 因失焦关闭——修复在后台继续完成，重新打开弹窗即可看到恢复后的状态。
 */
document.getElementById("f-refresh").addEventListener("click", async () => {
  const btn = document.getElementById("f-refresh");
  btn.disabled = true;
  btn.textContent = "…";
  statusEl.textContent = "检查中…";
  const r = await send({ type: "REPAIR_SYNC" });
  btn.disabled = false;
  btn.textContent = "⟳";
  if (r && r.needsOptions) {
    // 当初用配对码连接（没有授权页地址）：去设置页手动重新配对
    flash("令牌已失效，请到设置页重新配对或授权");
    ExtApi.openOptionsPage();
    return;
  }
  if (r && r.error) {
    flash((r.reauthorized ? "已重新授权，但同步失败：" : "刷新失败：") + r.error, true);
  } else if (r && r.ok) {
    flash(r.reauthorized ? "✅ 已重新授权，同步已恢复" : "✅ 同步完成，状态已刷新");
  }
  boot();
});
document.getElementById("f-add").addEventListener("click", () => {
  if (S && S.unlocked) renderEditor(null);
  else boot();
});
document.getElementById("f-open").addEventListener("click", async () => {
  const st = await send({ type: "STATUS" });
  const base = (st && st.config && st.config.nasOrigin) || "";
  const app = (st && st.config && st.config.appPath) || "/app/kwinkvault";
  if (base) window.open(base + app, "_blank");
});
document.getElementById("f-opt").addEventListener("click", () => ExtApi.openOptionsPage());

boot();

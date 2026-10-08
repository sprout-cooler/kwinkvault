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

async function send(msg) {
  try {
    return await ExtApi.sendMessage(msg);
  } catch (e) {
    return { error: e.message };
  }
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
    text = "已锁定";
    cls = "off";
  } else {
    text = `已解锁 · ${st.itemCount} 条`;
    if (st.lastError) {
      text = "同步异常";
      cls = "bad";
    }
  }
  statusEl.textContent = text;
  statusEl.className = "status " + cls;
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

function renderLocked(st) {
  view.innerHTML = `
    <p class="hint">NAS 地址：${esc(st.config.nasOrigin || "未设置")}</p>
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

function renderVault(st) {
  view.innerHTML = `
    <div class="searchrow"><input type="search" id="q" placeholder="搜索标题 / 用户名 / 网址…" autocomplete="off" /></div>
    <div id="list"></div>
    <div class="meta" id="meta"></div>`;

  const list = $("#list");
  const q = $("#q");

  async function draw() {
    if (totpTimer) clearInterval(totpTimer); // 列表重绘时停掉上一个倒计时，避免定时器泄漏
    const r = await send({ type: "SEARCH", query: q.value });
    list.innerHTML = "";
    // 收藏置顶（搜索结果上限 100 条内排序）
    lastResults = (r.items || []).slice().sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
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
        esc(it.title || "(无标题)") + (it.hasTotp ? '<span class="badge">TOTP</span>' : "");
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
  totpTimer = setInterval(tick, 1000);
  setTimeout(() => {
    if (totpTimer) clearInterval(totpTimer);
    totpTimer = null;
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
      type: "FNOSVAULT_FILL",
      username: d.item.username,
      password: d.item.password,
      url: d.item.url,
    });
    window.close();
  } catch (e) {
    alert("当前页面不是普通网页，无法填充。请手动复制。");
  }
}

/* ---------- 新建 / 编辑 / 历史（1.2.4） ---------- */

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
  let p = { title: "", username: "", password: "", url: "", notes: "", totp: "", custom: [], favorite: false };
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
    <label>标题</label><input id="e-title" value="${esc(p.title || "")}" />
    <label>用户名 / 邮箱</label><input id="e-user" autocomplete="off" value="${esc(p.username || "")}" />
    <label>密码</label>
    <div class="ed-passrow">
      <input id="e-pass" type="password" autocomplete="off" style="flex:1" value="${esc(p.password || "")}" />
      <button class="ed-mini" id="e-eye" type="button">显示</button>
      <button class="ed-mini" id="e-gen" type="button">生成</button>
    </div>
    <label>网址</label><input id="e-url" placeholder="https://example.com" value="${esc(p.url || "")}" />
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
    let url = $("#e-url").value.trim();
    // 非阻断式网址规范化：有内容但没协议头时补 https://，避免填了 example.com 却匹配不到站点
    if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = "https://" + url;
    const payload = {
      v: 1,
      title: $("#e-title").value.trim() || "未命名",
      username: $("#e-user").value,
      password: $("#e-pass").value,
      url,
      notes: $("#e-notes").value,
      totp: $("#e-totp").value.replace(/[\s-]/g, "").toUpperCase(),
      custom: custom.filter((c) => c.name || c.value),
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
          `网址：${p.url || ""}\nTOTP：${p.totp || ""}\n备注：${p.notes || ""}` +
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

async function boot() {
  const st = await send({ type: "STATUS" });
  if (!st || st.error) {
    view.innerHTML = `<p class="err">无法连接插件后台，请重试。</p>`;
    return;
  }
  S = st;
  setStatus(st);

  if (!st.configured) renderConnect();
  else if (!st.unlocked) renderLocked(st);
  else renderVault(st);
}

document.getElementById("f-sync").addEventListener("click", async (e) => {
  e.target.textContent = "同步中…";
  const r = await send({ type: "SYNC_NOW" });
  e.target.textContent = "同步";
  if (r && r.error) statusEl.textContent = r.error;
  boot();
});
document.getElementById("f-add").addEventListener("click", () => {
  if (S && S.unlocked) renderEditor(null);
  else boot();
});
document.getElementById("f-open").addEventListener("click", async () => {
  const st = await send({ type: "STATUS" });
  const base = (st && st.config && st.config.nasOrigin) || "";
  const app = (st && st.config && st.config.appPath) || "/app/fnosvault";
  if (base) window.open(base + app, "_blank");
});
document.getElementById("f-opt").addEventListener("click", () => ExtApi.openOptionsPage());

boot();

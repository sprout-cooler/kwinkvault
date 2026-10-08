/**
 * 内容脚本：登录表单识别 + 自动填充 + 凭据捕获。
 *
 * 与页面的隔离：content script 与页面共享 DOM 但 JS 环境隔离；
 * 面板挂在独立的 ShadowRoot 里，样式不互相污染。
 * 与后台通信全部由本脚本发起（MV3 service worker 会休眠，不能依赖后台主动推送）。
 */

"use strict";

(function () {
  if (window.__fnosvaultInjected) return;
  window.__fnosvaultInjected = true;

  const UI_ID = "__fnosvault_panel__";
  let panelHost = null;
  let panelShadow = null; // 保留 shadowRoot 引用（解锁框用 closed 模式，页面侧拿不到）
  let panelGen = 0; // 面板代数：废弃 focusout 的过期定时器，避免新面板被旧定时器关掉
  let currentFillPair = null; // {userEl, passEl}

  ExtApi.sendMessage({ type: "PAGE_CONTEXT", url: location.href, hasLoginForm: !!findLoginForms().length });

  /* ---------- 表单识别 ---------- */

  function visible(el) {
    if (!el || el.type === "hidden" || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect();
    return (el.offsetParent !== null || r.width > 0) && r.height > 0;
  }

  function findLoginForms() {
    const forms = [];
    const pwds = [...document.querySelectorAll('input[type="password"]')].filter(visible);
    for (const pwd of pwds) {
      const form = pwd.closest("form") || pwd.parentElement || document.body;
      const inputs = [...(form.querySelectorAll("input") || [])].filter(
        (i) => visible(i) && ["text", "email", "tel", "username", "password"].includes((i.type || "text").toLowerCase()),
      );
      const idx = inputs.indexOf(pwd);
      const before = inputs.slice(0, idx < 0 ? inputs.length : idx).filter((i) => i.type !== "password");
      const userEl =
        before.filter((i) => /user|email|account|login|name|phone|mobile/i.test(i.name + " " + i.id)).pop() ||
        before[before.length - 1] ||
        null;
      forms.push({ form, pwd, userEl });
    }
    return forms;
  }

  function setNativeValue(el, value) {
    if (!el) return;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function cleanUrl() {
    try {
      const u = new URL(location.href);
      u.hash = "";
      return u.toString();
    } catch (e) {
      return location.href;
    }
  }

  function guessTitle() {
    return (document.title || cleanUrl()).slice(0, 80);
  }

  /* ---------- 悬浮面板 ---------- */

  function ensureHost() {
    if (panelHost && document.contains(panelHost)) return panelHost;
    panelHost = document.createElement("div");
    panelHost.id = UI_ID;
    panelHost.style.cssText = "all:initial; position:fixed; z-index:2147483647;";
    document.documentElement.appendChild(panelHost);
    return panelHost;
  }

  function hidePanel() {
    if (panelHost) panelHost.remove();
    panelHost = null;
    panelShadow = null;
  }

  /* ---------- 填充提示框：搜索 + 高亮 + 键盘导航 ---------- */

  const SEARCH_DEBOUNCE_MS = 120;

  /**
   * 构建带搜索框的凭据选择器。
   *
   * 数据源（1.2.2 起）：
   *  - 无关键词：本站点匹配集（后台按当前域名预筛，默认不暴露其他站点凭据）；
   *  - 有关键词：直接向后台查询【全保险库】（标题/用户名/网址，多词 AND），
   *    不再受「只显示本站、最多 8 条」限制；跨站结果明确标注「其他站点 · host」，
   *    由用户显式点击才填充。大小写不敏感，原生支持中英文。
   */
  function buildFillPicker(box, siteItems, emptyHint) {
    const input = document.createElement("input");
    input.type = "search";
    input.className = "search";
    input.placeholder = "搜索全部凭据：标题 / 用户名 / 网址…";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "搜索要填充的凭据");
    box.appendChild(input);

    const list = document.createElement("div");
    list.className = "list";
    box.appendChild(list);

    let terms = [];
    let visible = [];
    let activeIdx = 0;
    let debounceTimer = 0;
    let composing = false;
    let reqSeq = 0; // 丢弃过期的搜索响应（打字快时旧响应晚到不能覆盖新结果）

    /** 关键词命中区间切分高亮，textContent 天然防注入 */
    function appendHighlighted(span, text, kwTerms) {
      span.textContent = "";
      const raw = String(text || "");
      if (!kwTerms.length) {
        span.textContent = raw;
        return;
      }
      let pos = 0;
      while (pos < raw.length) {
        let next = -1;
        let hitLen = 0;
        const lower = raw.slice(pos).toLowerCase();
        for (const t of kwTerms) {
          const i = lower.indexOf(t);
          if (i !== -1 && (next === -1 || i < next)) {
            next = i;
            hitLen = t.length;
          }
        }
        if (next === -1) break;
        if (next > 0) span.appendChild(document.createTextNode(raw.slice(pos, pos + next)));
        const mark = document.createElement("mark");
        mark.textContent = raw.slice(pos + next, pos + next + hitLen);
        span.appendChild(mark);
        pos += next + hitLen;
      }
      if (pos < raw.length) span.appendChild(document.createTextNode(raw.slice(pos)));
    }

    function render(items, kwTerms, note) {
      visible = items.slice();
      list.textContent = "";
      if (!visible.length) {
        const e = document.createElement("div");
        e.className = "empty";
        e.textContent = note || (!kwTerms.length && emptyHint) || "没有匹配的凭据";
        list.appendChild(e);
        activeIdx = -1;
        return;
      }
      activeIdx = Math.min(Math.max(activeIdx, 0), visible.length - 1);
      visible.forEach((it, i) => {
        const b = document.createElement("button");
        b.className = "row" + (i === activeIdx ? " active" : "") + (it.sameSite === false ? " other-site" : "");
        b.type = "button";

        const t = document.createElement("span");
        t.className = "t";
        appendHighlighted(t, it.title || "(无标题)", kwTerms);
        if (it.sameSite === false) {
          const tag = document.createElement("span");
          tag.className = "site-tag";
          tag.textContent = "其他站点";
          t.appendChild(tag);
        }
        const u = document.createElement("span");
        u.className = "u";
        const uname = it.username || "";
        // 跨站结果在副行带上 host，避免用户把别的站的密码填到当前站
        const sub = it.sameSite === false && it.host
          ? (uname ? uname + " · " + it.host : it.host)
          : uname;
        appendHighlighted(u, sub, kwTerms);

        b.appendChild(t);
        b.appendChild(u);
        b.addEventListener("click", () => {
          fill(it);
          hidePanel();
        });
        b.addEventListener("mousemove", () => {
          if (activeIdx !== i) {
            activeIdx = i;
            syncActive();
          }
        });
        list.appendChild(b);
      });
      if (note) {
        const e = document.createElement("div");
        e.className = "trunc-note";
        e.textContent = note;
        list.appendChild(e);
      }
    }

    function syncActive() {
      const rows = list.querySelectorAll(".row");
      rows.forEach((r, i) => r.classList.toggle("active", i === activeIdx));
      const cur = rows[activeIdx];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: "nearest" });
    }

    async function applyKeyword() {
      terms = input.value
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      activeIdx = 0;

      // 无关键词：恢复本站点初始集（原始填充逻辑，不发查询）
      if (!terms.length) {
        reqSeq++;
        render(siteItems.map((it) => ({ ...it, sameSite: true })), terms);
        return;
      }

      // 有关键词：全库查询，不被面板当前显示内容限制
      const my = ++reqSeq;
      let r;
      try {
        r = await ExtApi.sendMessage({ type: "FILL_SEARCH", query: input.value.trim(), url: cleanUrl() });
      } catch (e) {
        if (my === reqSeq) render([], terms, "搜索失败：" + (e && e.message ? e.message : e));
        return;
      }
      if (my !== reqSeq) return; // 已有更新的输入，丢弃过期响应
      if (!r || r.error) {
        render([], terms, r && r.error ? "搜索失败：" + r.error : "搜索失败，请重试");
        return;
      }
      if (r.locked) {
        render([], terms, "保险库已锁定，请先在插件中解锁");
        return;
      }
      const note = r.truncated
        ? `结果较多，仅显示前 ${r.items.length} 条（共 ${r.total} 条），请输入更具体的关键词`
        : "";
      render(r.items || [], terms, note);
    }

    input.addEventListener("compositionstart", () => {
      composing = true;
    });
    input.addEventListener("compositionend", () => {
      composing = false;
      applyKeyword();
    });
    input.addEventListener("input", () => {
      if (composing) return; // 中文输入法组词期间不查询，上屏后由 compositionend 统一触发
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(applyKeyword, SEARCH_DEBOUNCE_MS);
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        if (!visible.length) return;
        const dir = ev.key === "ArrowDown" ? 1 : -1;
        activeIdx = (activeIdx + dir + visible.length) % visible.length;
        syncActive();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        const it = visible[activeIdx];
        if (it) {
          fill(it);
          hidePanel();
        }
      }
      // Escape 由 document 级监听统一关闭面板
    });

    render(siteItems.map((it) => ({ ...it, sameSite: true })), terms);
  }

  function showPanel(anchor, items, mode) {
    hidePanel();
    const host = ensureHost();
    panelGen += 1;
    // 解锁框里要输入主密码：closed 模式让页面脚本拿不到 shadowRoot，读不到输入内容
    const shadow = host.attachShadow({ mode: mode === "unlock" ? "closed" : "open" });
    panelShadow = shadow;

    const css = `
      :host { all: initial; }
      .box {
        font: 13px/1.45 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        background: #ffffff; color: #1c2333; border: 1px solid #dbe2ee;
        border-radius: 10px; box-shadow: 0 8px 28px rgba(20,28,46,.18);
        padding: 8px; max-width: 330px; min-width: 250px;
      }
      .hd { font-size: 11px; color: #6b7590; padding: 0 4px 6px; letter-spacing: .04em; }
      .search {
        width: 100%; box-sizing: border-box; margin: 0 0 6px;
        padding: 7px 10px; border: 1px solid #dfe5ef; border-radius: 7px;
        font: inherit; color: #1c2333; background: #f7f9fd;
      }
      .search:focus { outline: none; border-color: #2f6bed; background: #fff; box-shadow: 0 0 0 3px rgba(47,107,237,.13); }
      .err { display: none; color: #d33b47; font-size: 12px; padding: 0 4px 6px; word-break: break-all; }
      .list { max-height: 246px; overflow-y: auto; margin: 0 -2px; padding: 0 2px; }
      .row {
        display: flex; flex-direction: column; align-items: stretch; gap: 1px; width: 100%;
        padding: 7px 9px; border: 0; border-radius: 7px; background: transparent;
        cursor: pointer; text-align: left; color: #1c2333;
      }
      .row:hover, .row.active { background: #dbe6ff; }
      .row.other-site .t { color: #47506a; }
      .row .t { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .row .u { color: #6b7590; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .site-tag {
        display: inline-block; margin-left: 6px; padding: 0 6px;
        font-size: 10px; font-weight: 500; line-height: 16px; vertical-align: 1px;
        color: #8a6d1f; background: #fdf0d0; border-radius: 9px; white-space: nowrap;
      }
      .row mark { background: #ffe08a; color: inherit; border-radius: 2px; padding: 0 1px; }
      .row.active mark { background: #ffd257; }
      .empty { color: #6b7590; font-size: 12px; padding: 8px 6px; }
      .trunc-note { color: #6b7590; font-size: 11px; padding: 6px 8px 2px; }
      .act { display: flex; gap: 6px; padding-top: 4px; }
      .act button {
        flex: 1; padding: 7px 8px; border: 1px solid #dbe2ee; border-radius: 7px;
        background: #fff; color: #1c2333; cursor: pointer; font: inherit; font-size: 12px;
      }
      .act button.primary { background: #2f6bed; border-color: #2f6bed; color: #fff; }
      .act button:disabled { opacity: .6; cursor: default; }
      .act button:hover { filter: brightness(.97); }
      .note { color: #6b7590; font-size: 12px; padding: 4px; }`;

    const style = document.createElement("style");
    style.textContent = css;
    shadow.appendChild(style);

    const box = document.createElement("div");
    box.className = "box";
    shadow.appendChild(box);

    if (mode === "fill") {
      const hd = document.createElement("div");
      hd.className = "hd";
      hd.textContent = "fnOS Vault · 选择要填充的凭据";
      box.appendChild(hd);

      // 即使本站无匹配也显示搜索框：可直接全库搜索（1.2.2 起 FILL_SEARCH 不限站点）
      buildFillPicker(box, items, "本站暂无匹配，输入关键词可搜索全部凭据");
    } else if (mode === "unlock") {
      buildUnlockBox(box, anchor, items && items.pair);
    } else if (mode === "unconfigured") {
      const hd = document.createElement("div");
      hd.className = "hd";
      hd.textContent = "fnOS Vault · 尚未连接保险库";
      box.appendChild(hd);
      const info = document.createElement("div");
      info.className = "note";
      info.textContent = "请先打开扩展设置页，完成 NAS 配对后才能在此处填充凭据。";
      box.appendChild(info);
      const act = document.createElement("div");
      act.className = "act";
      const no = document.createElement("button");
      no.textContent = "关闭";
      no.addEventListener("click", hidePanel);
      const yes = document.createElement("button");
      yes.className = "primary";
      yes.textContent = "打开设置";
      yes.addEventListener("click", () => {
        hidePanel();
        ExtApi.openOptionsPage();
      });
      act.appendChild(no);
      act.appendChild(yes);
      box.appendChild(act);
    } else {
      const hd = document.createElement("div");
      hd.className = "hd";
      hd.textContent = "fnOS Vault · 保存登录信息？";
      box.appendChild(hd);
      const info = document.createElement("div");
      info.className = "note";
      info.textContent = `${items.username || "(空用户名)"} @ ${safeOrigin(items.url)}`;
      box.appendChild(info);
      const act = document.createElement("div");
      act.className = "act";
      const no = document.createElement("button");
      no.textContent = "忽略";
      no.addEventListener("click", hidePanel);
      const yes = document.createElement("button");
      yes.className = "primary";
      yes.textContent = "保存";
      yes.addEventListener("click", async () => {
        yes.disabled = true;
        yes.textContent = "保存中…";
        const r = await ExtApi.sendMessage({
          type: "SAVE_CREDENTIAL",
          url: items.url,
          username: items.username,
          password: items.password,
          title: items.title,
        });
        hidePanel();
        if (r && r.error) alert("fnOS Vault 保存失败：" + r.error);
      });
      act.appendChild(no);
      act.appendChild(yes);
      box.appendChild(act);
    }

    const r = anchor.getBoundingClientRect();
    const top = Math.min(Math.max(r.bottom + 6, 8), window.innerHeight - 40);
    let left = r.left;
    host.style.top = `${top}px`;
    host.style.left = `0px`;
    // 渲染后再校正水平位置，避免超出视口
    requestAnimationFrame(() => {
      const w = shadow.querySelector(".box").getBoundingClientRect().width || 260;
      left = Math.min(Math.max(r.left, 8), window.innerWidth - w - 8);
      host.style.left = `${left}px`;
    });
  }

  /**
   * 锁定状态下点击账号/密码框时展示的内联解锁框。
   * 主密码直接发给后台 UNLOCK，成功后立刻在同一位置接出凭据选择面板；
   * 密码错误就地提示，可重试；整个过程不需要打开插件弹窗。
   */
  function buildUnlockBox(box, anchor, pair) {
    const gen = panelGen; // 面板被替换/关闭后代数变化，过期回调不再操作 UI
    const hd = document.createElement("div");
    hd.className = "hd";
    hd.textContent = "fnOS Vault · 保险库已锁定";
    box.appendChild(hd);

    const info = document.createElement("div");
    info.className = "note";
    info.textContent = "输入主密码解锁后，选择要填充的凭据。";
    box.appendChild(info);

    const pw = document.createElement("input");
    pw.type = "password";
    pw.className = "search";
    pw.placeholder = "主密码";
    pw.autocomplete = "off";
    pw.spellcheck = false;
    pw.setAttribute("aria-label", "主密码");
    box.appendChild(pw);

    const err = document.createElement("div");
    err.className = "err";
    box.appendChild(err);

    const act = document.createElement("div");
    act.className = "act";
    const cancel = document.createElement("button");
    cancel.textContent = "取消";
    cancel.addEventListener("click", hidePanel);
    const ok = document.createElement("button");
    ok.className = "primary";
    ok.textContent = "解锁";
    act.appendChild(cancel);
    act.appendChild(ok);
    box.appendChild(act);

    let busy = false;
    async function submit() {
      if (busy) return;
      const password = pw.value;
      if (!password) {
        pw.focus();
        return;
      }
      busy = true;
      err.style.display = "none";
      ok.disabled = true;
      ok.textContent = "解锁中…";
      let r;
      try {
        r = await ExtApi.sendMessage({ type: "UNLOCK", password });
      } catch (e) {
        r = { error: e && e.message ? e.message : String(e) };
      }
      if (gen !== panelGen) return; // 面板已被关闭/替换，丢弃本次解锁结果
      busy = false;
      ok.disabled = false;
      ok.textContent = "解锁";
      if (r && r.ok) {
        pw.value = ""; // 主密码不留在 DOM 里
        hidePanel();
        // 无缝接出标准凭据填充界面（同一输入框锚点）
        if (pair) openFillPicker(anchor, pair);
        return;
      }
      err.textContent = "解锁失败：" + ((r && r.error) || "未知错误");
      err.style.display = "block";
      pw.select();
      pw.focus();
    }

    ok.addEventListener("click", submit);
    pw.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submit();
      }
      // Escape 冒泡到 document 的统一关闭监听
    });
    // 浮层出现即聚焦密码框（程序化聚焦可进入 closed shadow 内部）
    requestAnimationFrame(() => pw.focus());
  }

  function safeOrigin(url) {
    try {
      return new URL(url).origin;
    } catch (e) {
      return "";
    }
  }

  async function fill(item) {
    if (!currentFillPair) return;
    const { userEl, pwd } = currentFillPair;
    setNativeValue(userEl, item.username || "");
    setNativeValue(pwd, item.password || "");
    currentFillPair.pwd.focus();
  }

  /* ---------- 交互 ---------- */

  /**
   * 按当前保险库状态在锚点输入框旁打开对应面板：
   * 已解锁 → 凭据选择面板；已锁定 → 主密码解锁框（解锁成功后自动接出选择面板）；
   * 未配对 → 引导打开设置页；填充功能被关闭 → 不打扰。
   */
  async function openFillPicker(anchorEl, pair) {
    currentFillPair = pair;
    let r;
    try {
      r = await ExtApi.sendMessage({ type: "CREDENTIALS_FOR", url: cleanUrl() });
    } catch (e) {
      return;
    }
    if (!r || r.error || r.disabled) return;
    if (r.unconfigured) {
      showPanel(anchorEl, null, "unconfigured");
      return;
    }
    if (r.locked) {
      showPanel(anchorEl, { pair }, "unlock");
      return;
    }
    showPanel(anchorEl, r.items || [], "fill");
  }

  document.addEventListener("focusin", (ev) => {
    const el = ev.target;
    if (!el || el.nodeType !== 1) return;
    // 面板已打开时不抢占（向面板内搜索框/解锁框聚焦会触发 retarget 后的 focusin）
    if (panelHost) return;
    const isPwd = el.type === "password";
    if (!isPwd && !(el.matches && el.matches('input[type="text"],input[type="email"]') && findLoginForms().length)) {
      return;
    }
    const forms = findLoginForms();
    const pair = isPwd ? forms.find((f) => f.pwd === el) : forms.find((f) => f.userEl === el);
    if (!pair) return;
    openFillPicker(isPwd ? el : pair.pwd, pair);
  });

  document.addEventListener("focusout", () => {
    // 延迟隐藏，让 click 有机会命中面板；记录代数，避免旧定时器误关后来打开的新面板
    const gen = panelGen;
    setTimeout(() => {
      if (gen !== panelGen) return;
      if (panelHost && !panelHost.contains(document.activeElement)) {
        if (!panelShadow || !panelShadow.querySelector(":hover")) hidePanel();
      }
    }, 180);
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") hidePanel();
  });

  /* ---------- popup 主动下发填充 ---------- */

  ExtApi.onMessage(async (msg) => {
    if (!msg || msg.type !== "FNOSVAULT_FILL") return;
    const forms = findLoginForms();
    if (!forms.length) return { error: "NO_FORM" };
    const pair = forms[0];
    if (msg.url) {
      try {
        // 只在域名匹配时填充，避免 popup 在错误标签页触发
        if (new URL(msg.url).hostname !== location.hostname) return { error: "DOMAIN_MISMATCH" };
      } catch (e) {
        /* ignore */
      }
    }
    currentFillPair = pair;
    setNativeValue(pair.userEl, msg.username || "");
    setNativeValue(pair.pwd, msg.password || "");
    pair.pwd.focus();
    return { ok: true };
  });

  /* ---------- 凭据捕获 ---------- */

  async function maybeOfferSave() {
    const forms = findLoginForms();
    if (!forms.length) return;
    const { pwd, userEl } = forms[0];
    const password = pwd.value || "";
    if (!password) return;
    const username = userEl ? userEl.value || "" : "";

    const r = await ExtApi.sendMessage({
      type: "CHECK_SAVE",
      url: cleanUrl(),
      username,
      password,
    });
    if (!r || !r.needSave) return;
    showPanel(pwd, { username, password, url: cleanUrl(), title: guessTitle() }, "save");
  }

  document.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (!form.querySelector('input[type="password"]')) return;
      setTimeout(maybeOfferSave, 250);
    },
    true,
  );

  // 无 form 的 SPA 登录：密码框内按回车
  document.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key !== "Enter") return;
      const el = ev.target;
      if (!el || el.type !== "password") return;
      setTimeout(maybeOfferSave, 350);
    },
    true,
  );
})();

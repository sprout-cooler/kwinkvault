/* global document, window, navigator, fetch, URL, AbortController */
/**
 * fn-app-chrome.js —— 飞牛 fpk 应用公共「版本徽章 + 源码/检查更新胶囊」
 *
 * ⚠️ 本项目群共享脚本：各项目整份复制，不得各自改写逻辑（改就改这份源文件再分发）。
 * ⚠️ 零依赖、单文件：样式由脚本自己注入 <style>，项目不需要额外的 css 文件。
 * ⚠️ 局域网 IP 是非安全上下文，navigator.clipboard 可能不可用，必须保留 execCommand 降级。
 * ⚠️ 只连自身后端（相对路径），不直连 Gitee —— 避免 CORS 与 CSP connect-src 放宽。
 *
 * 使用方式（三步）：
 *   1) index.html 里放配置：
 *      <script type="application/json" id="fn-app-chrome-config">
 *      {"appName":"宝宝成长记","repoUrl":"https://gitee.com/xxx/yyy"}
 *      </script>
 *   2) 引入脚本（Vite 项目 import 进入口文件即可）：
 *      <script src="assets/fn-app-chrome.js" defer></script>
 *   3) 在标题旁边放徽章挂载点（脚本自动填 vX.Y.Z）：
 *      <span data-fn-version></span>
 *
 * 配置字段（除 repoUrl 外都可省略）：
 *   appName     应用名，用于弹窗文案
 *   repoUrl     源码仓库地址（点「源码」打开，被拦截时弹窗供复制）
 *   releasesUrl 发行版页地址，默认 repoUrl + '/releases'
 *   version     当前版本号字面量（服务端已注入版本时用它，省一次请求）
 *   versionApi  取版本号的接口，默认 'api/health'
 *   versionPath 版本号在响应里的点路径，默认自动识别 data.version / version
 *   updateApi   检查更新接口，默认 'api/update-check'
 *
 * 后端 /update-check 契约（各项目后端代理 Gitee releases/latest）：
 *   { ok:true, current, latest, hasUpdate, releaseUrl, notes, publishedAt }
 *   { ok:false, current, reason, message, releaseUrl }   ← 取不到更新源时仍返回 200
 */
(function () {
  'use strict';

  // ── 配置 ────────────────────────────────────────────────────
  var DEFAULT_CFG = {
    appName: '本应用',
    repoUrl: '',
    releasesUrl: '',
    version: '',
    versionApi: 'api/health',
    versionPath: '',
    updateApi: 'api/update-check',
  };

  var cfg = readConfig();
  if (!cfg) return;

  /** 读取 <script type="application/json" id="fn-app-chrome-config"> */
  function readConfig() {
    var node = document.getElementById('fn-app-chrome-config');
    var raw = {};
    if (node) {
      try {
        raw = JSON.parse(node.textContent || '{}') || {};
      } catch (e) {
        raw = {};
      }
    }
    var out = {};
    for (var k in DEFAULT_CFG) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CFG, k)) {
        out[k] = typeof raw[k] === 'string' ? raw[k] : DEFAULT_CFG[k];
      }
    }
    out.repoUrl = String(out.repoUrl || '').trim().replace(/\.git$/, '');
    out.releasesUrl = String(out.releasesUrl || '').trim() ||
      (out.repoUrl ? out.repoUrl.replace(/\/+$/, '') + '/releases' : '');
    return out;
  }

  /** 页面基址：优先 <base href>（document.baseURI），否则当前目录 */
  function baseUrl() {
    try {
      return new URL('.', document.baseURI || window.location.href);
    } catch (e) {
      return new URL('/', window.location.href);
    }
  }

  function apiUrl(rel) {
    try {
      return new URL(rel, baseUrl()).href;
    } catch (e) {
      return rel;
    }
  }

  // ── 样式（只注入一次） ──────────────────────────────────────
  var CSS = [
    '.fn-ver-badge{display:inline-flex;align-items:center;padding:1px 7px;margin-left:8px;',
    'border:1px solid rgba(127,127,127,.45);border-radius:999px;font-size:11px;line-height:1.5;',
    'font-weight:500;font-variant-numeric:tabular-nums;letter-spacing:.02em;color:inherit;',
    'opacity:.78;vertical-align:middle;white-space:nowrap;}',
    '.fn-ver-badge[data-fn-version]:empty{display:none;}',
    '#fn-app-chrome{position:fixed;right:14px;bottom:14px;z-index:2147483000;display:flex;',
    'align-items:center;gap:2px;padding:3px;border-radius:999px;',
    'border:1px solid rgba(127,127,127,.35);background:rgba(24,24,24,.82);color:#fff;',
    'box-shadow:0 2px 8px rgba(0,0,0,.25);backdrop-filter:blur(6px);',
    "font:13px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}",
    '#fn-app-chrome .fn-chrome-btn{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;',
    'border:0;border-radius:999px;background:transparent;color:#fff;cursor:pointer;font:inherit;',
    'opacity:.92;transition:background .15s,opacity .15s;}',
    '#fn-app-chrome .fn-chrome-btn:hover{background:rgba(255,255,255,.16);opacity:1;}',
    '#fn-app-chrome .fn-chrome-btn:disabled{opacity:.45;cursor:progress;}',
    '#fn-app-chrome .fn-chrome-sep{width:1px;height:16px;background:rgba(255,255,255,.22);}',
    '#fn-app-chrome svg{display:block;}',
    '.fn-chrome-mask{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;',
    'justify-content:center;background:rgba(0,0,0,.5);padding:16px;}',
    '.fn-chrome-card{max-width:min(92vw,520px);width:100%;max-height:86vh;overflow:auto;',
    'padding:20px;border-radius:12px;background:#fff;color:#1c1c1e;',
    "box-shadow:0 10px 40px rgba(0,0,0,.3);font:14px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}",
    '.fn-chrome-head{display:flex;align-items:center;justify-content:space-between;gap:12px;}',
    '.fn-chrome-title{font-size:16px;font-weight:600;}',
    '.fn-chrome-close{border:0;background:transparent;font-size:20px;line-height:1;cursor:pointer;color:#666;}',
    '.fn-chrome-body{margin:12px 0 0;color:#444;}',
    '.fn-chrome-body p{margin:0 0 8px;}',
    '.fn-chrome-notes{margin:8px 0 0;padding:10px;border-radius:8px;background:#f6f6f6;',
    'max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:13px;color:#333;}',
    '.fn-chrome-input{width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #ccc;',
    "border-radius:8px;font:13px/1.4 monospace;background:#f6f6f6;color:#1c1c1e;}",
    '.fn-chrome-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap;}',
    '.fn-chrome-btn-solid{padding:8px 14px;border:0;border-radius:8px;background:#2563eb;color:#fff;',
    'cursor:pointer;font:inherit;}',
    '.fn-chrome-btn-plain{padding:8px 14px;border:1px solid #ccc;border-radius:8px;background:#fff;',
    'color:#1c1c1e;cursor:pointer;font:inherit;}',
    '.fn-chrome-tip{margin-top:8px;color:#2563eb;font-size:13px;min-height:18px;}',
  ].join('');

  function injectStyle() {
    if (document.getElementById('fn-app-chrome-style')) return;
    var tag = document.createElement('style');
    tag.id = 'fn-app-chrome-style';
    tag.textContent = CSS;
    (document.head || document.documentElement).appendChild(tag);
  }

  // ── 版本徽章 ────────────────────────────────────────────────
  function setVersionBadge(version) {
    if (!version) return;
    var text = 'v' + String(version).replace(/^v/i, '');
    var nodes = document.querySelectorAll('[data-fn-version]');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].textContent = text;
      nodes[i].setAttribute('title', cfg.appName + ' ' + text);
    }
  }

  function pickPath(obj, path) {
    if (!path) {
      if (obj && typeof obj === 'object') {
        if (typeof obj.version === 'string') return obj.version;
        if (obj.data && typeof obj.data.version === 'string') return obj.data.version;
      }
      return '';
    }
    var cur = obj;
    var parts = String(path).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || typeof cur !== 'object') return '';
      cur = cur[parts[i]];
    }
    return typeof cur === 'string' ? cur : '';
  }

  function resolveVersionBadge() {
    if (cfg.version) {
      setVersionBadge(cfg.version);
      return;
    }
    try {
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = ctrl ? window.setTimeout(function () { ctrl.abort(); }, 6000) : null;
      fetch(apiUrl(cfg.versionApi), {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        // 与「检查更新」保持一致：升级后徽章不能读浏览器缓存里的旧版本号
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined,
      })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (json) {
          if (timer) window.clearTimeout(timer);
          setVersionBadge(pickPath(json, cfg.versionPath));
        })
        .catch(function () { if (timer) window.clearTimeout(timer); });
    } catch (e) {
      /* 版本号取不到就不显示徽章，不影响应用本身 */
    }
  }

  // ── 弹窗（源码地址 / 更新说明共用） ────────────────────────
  var mask = null;

  function closeModal() {
    if (!mask) return;
    var node = mask;
    mask = null;
    // 监听挂在 document 上，必须在「任何方式关闭」时都摘掉：
    // 原来只在 Esc 分支摘，点 × / 点遮罩关闭后监听器会一直留在 document 上。
    document.removeEventListener('keydown', onKeydown);
    if (node.parentNode) node.parentNode.removeChild(node);
  }

  function openModal(opts) {
    injectStyle();
    closeModal();
    mask = document.createElement('div');
    mask.className = 'fn-chrome-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');

    var card = document.createElement('div');
    card.className = 'fn-chrome-card';

    var head = document.createElement('div');
    head.className = 'fn-chrome-head';
    var title = document.createElement('strong');
    title.className = 'fn-chrome-title';
    title.textContent = opts.title || '';
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'fn-chrome-close';
    close.setAttribute('aria-label', '关闭');
    close.textContent = '×';
    close.addEventListener('click', closeModal);
    head.appendChild(title);
    head.appendChild(close);
    card.appendChild(head);

    var body = document.createElement('div');
    body.className = 'fn-chrome-body';
    if (opts.html) body.innerHTML = opts.html;
    card.appendChild(body);

    if (opts.url) {
      var input = document.createElement('input');
      input.type = 'text';
      input.readOnly = true;
      input.className = 'fn-chrome-input';
      input.value = opts.url;
      input.setAttribute('aria-label', '链接地址');
      card.appendChild(input);
      var tip = document.createElement('div');
      tip.className = 'fn-chrome-tip';
      card.appendChild(tip);

      var actions = document.createElement('div');
      actions.className = 'fn-chrome-actions';
      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'fn-chrome-btn-solid';
      copyBtn.textContent = opts.copyLabel || '复制链接';
      copyBtn.addEventListener('click', function () {
        copyText(opts.url, input, tip);
      });
      actions.appendChild(copyBtn);
      if (opts.openLabel) {
        var openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'fn-chrome-btn-plain';
        openBtn.textContent = opts.openLabel;
        openBtn.addEventListener('click', function () {
          tryOpen(opts.url);
        });
        actions.appendChild(openBtn);
      }
      card.appendChild(actions);
    }

    mask.appendChild(card);
    mask.addEventListener('click', function (e) {
      if (e.target === mask) closeModal();
    });
    document.addEventListener('keydown', onKeydown);
    (document.body || document.documentElement).appendChild(mask);

    var focusTarget = card.querySelector('input') || card.querySelector('button');
    if (focusTarget) {
      try {
        focusTarget.focus();
        if (focusTarget.select) focusTarget.select();
      } catch (e) { /* ignore */ }
    }
    return { tip: function (text) {
      var t = card.querySelector('.fn-chrome-tip');
      if (t) t.textContent = text;
    } };
  }

  function onKeydown(e) {
    if (e.key === 'Escape' && mask) closeModal();
  }

  /**
   * 新标签打开；抛异常（极少数沙箱环境）才返回 false，由调用方降级成弹窗。
   * ⚠️ 不能靠返回值判断「是否被拦截」：带 noopener 时 window.open 规范上恒返回 null，
   * 判断 win 真假只会永远得到 false。真正的兜底是「源码」按钮本身就带复制入口。
   */
  function tryOpen(url) {
    if (!url) return false;
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 复制：clipboard → execCommand → 手动选中，三级降级 */
  function copyText(text, input, tipNode) {
    function done() {
      if (tipNode) tipNode.textContent = '已复制，请粘贴到浏览器地址栏';
    }
    function fail() {
      if (input) {
        try { input.focus(); input.select(); } catch (e) { /* ignore */ }
      }
      if (tipNode) tipNode.textContent = '未能自动复制，请手动复制选中文本';
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, fail);
        return;
      }
    } catch (e) { /* 落到降级分支 */ }
    try {
      if (input) { input.focus(); input.select(); }
      var ok = document.execCommand && document.execCommand('copy');
      if (ok) done(); else fail();
    } catch (e) {
      fail();
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── 源码按钮 ────────────────────────────────────────────────
  function onRepoClick() {
    if (!cfg.repoUrl) {
      openModal({
        title: '源码仓库',
        html: '<p>本应用未配置源码仓库地址。</p>',
      });
      return;
    }
    if (tryOpen(cfg.repoUrl)) return;
    openModal({
      title: '源码仓库',
      html: '<p>浏览器阻止了自动跳转，请复制下方地址在新标签页打开：</p>',
      url: cfg.repoUrl,
      copyLabel: '复制链接',
      openLabel: '再试一次',
    });
  }

  // ── 检查更新 ────────────────────────────────────────────────
  function updateFailModal(message) {
    openModal({
      title: '暂时无法检查更新',
      html:
        '<p>' + escapeHtml(message || '当前网络取不到更新信息。') + '</p>' +
        '<p>可以直接到「飞牛应用中心」查看是否有新版本，或打开下方发行版页面手动下载安装包。</p>',
      url: cfg.releasesUrl,
      copyLabel: '复制发行版地址',
      openLabel: '打开发行版页面',
    });
  }

  function onCheckUpdate(btn) {
    btn.disabled = true;
    var oldTitle = btn.getAttribute('title');
    btn.setAttribute('title', '正在检查更新…');
    var finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      btn.disabled = false;
      btn.setAttribute('title', oldTitle || '检查更新');
    }

    try {
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = ctrl ? window.setTimeout(function () { ctrl.abort(); }, 12000) : null;
      fetch(apiUrl(cfg.updateApi), {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined,
      })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (timer) window.clearTimeout(timer);
          finish();
          handleUpdateResult(data || {});
        })
        .catch(function (err) {
          if (timer) window.clearTimeout(timer);
          finish();
          updateFailModal('检查更新请求失败（' + (err && err.message ? err.message : '未知错误') + '）。');
        });
    } catch (e) {
      finish();
      updateFailModal('当前浏览器环境无法发起更新检查。');
    }
  }

  /**
   * 各项目后端响应包装不同（有的直接回对象，有的包一层 { ok, data }）。
   * 这里统一拆一层，业务字段一律按扁平对象读，避免前端为每个应用写适配。
   */
  function unwrapPayload(json) {
    if (!json || typeof json !== 'object') return {};
    if (json.data && typeof json.data === 'object' && !Array.isArray(json.data)) return json.data;
    return json;
  }

  function handleUpdateResult(raw) {
    var data = unwrapPayload(raw);
    var current = data.current || '';
    var latest = data.latest || '';
    var releasesUrl = data.releaseUrl || cfg.releasesUrl;

    if (data.ok === false) {
      var msg = data.message || (data.error && data.error.message) || '更新服务暂时不可用。';
      updateFailModal(msg);
      return;
    }
    if (!latest && !current) {
      updateFailModal('更新服务返回的数据不完整。');
      return;
    }
    if (!data.hasUpdate) {
      openModal({
        title: '已是最新版本',
        html:
          '<p>当前版本 <strong>v' + escapeHtml(current || latest) + '</strong>，已是最新。</p>' +
          (releasesUrl ? '<p>如需回看历史版本，可打开发行版页面。</p>' : ''),
        url: releasesUrl,
        copyLabel: '复制发行版地址',
        openLabel: '打开发行版页面',
      });
      return;
    }
    var notes = String(data.notes || '').trim();
    openModal({
      title: '发现新版本 v' + escapeHtml(latest),
      html:
        '<p>当前版本 v' + escapeHtml(current) + '，最新版本 v' + escapeHtml(latest) + '。</p>' +
        '<p>请在「飞牛应用中心」中点击更新完成升级（本应用不做应用内直接安装）。</p>' +
        (notes ? '<div class="fn-chrome-notes">' + escapeHtml(notes) + '</div>' : ''),
      url: releasesUrl,
      copyLabel: '复制发行版地址',
      openLabel: '打开发行版页面',
    });
  }

  // ── 右下角胶囊 ──────────────────────────────────────────────
  var ICON_REPO =
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49' +
    '-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82' +
    '.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15' +
    '-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82' +
    '.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2' +
    ' 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';

  var ICON_UPDATE =
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M13.5 8a5.5 5.5 0 1 1-1.9-4.16"/><path d="M13.5 2.2V6h-3.6"/></svg>';

  function buildDock() {
    if (document.getElementById('fn-app-chrome')) return;
    var dock = document.createElement('div');
    dock.id = 'fn-app-chrome';

    var repoBtn = document.createElement('button');
    repoBtn.type = 'button';
    repoBtn.className = 'fn-chrome-btn';
    repoBtn.setAttribute('title', '查看源码仓库');
    repoBtn.setAttribute('aria-label', '查看源码仓库');
    repoBtn.innerHTML = ICON_REPO + '<span>源码</span>';
    repoBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onRepoClick();
    });

    var sep = document.createElement('span');
    sep.className = 'fn-chrome-sep';

    var updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'fn-chrome-btn';
    updateBtn.id = 'fn-app-chrome-update';
    updateBtn.setAttribute('title', '检查更新');
    updateBtn.setAttribute('aria-label', '检查更新');
    updateBtn.innerHTML = ICON_UPDATE + '<span>检查更新</span>';
    updateBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (updateBtn.disabled) return;
      onCheckUpdate(updateBtn);
    });

    dock.appendChild(repoBtn);
    dock.appendChild(sep);
    dock.appendChild(updateBtn);
    (document.body || document.documentElement).appendChild(dock);
  }

  // ── 启动 ────────────────────────────────────────────────────
  function boot() {
    injectStyle();
    buildDock();
    resolveVersionBadge();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 供单页应用在路由切换后重新挂载（可选，不调用也不影响）
  window.FnAppChrome = {
    refreshVersion: resolveVersionBadge,
    checkUpdate: function () {
      var btn = document.getElementById('fn-app-chrome-update');
      if (btn && !btn.disabled) onCheckUpdate(btn);
    },
    config: cfg,
  };
})();

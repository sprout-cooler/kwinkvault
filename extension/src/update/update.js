/**
 * 检查更新结果页：只做展示 —— 检查（含权限申请与网络降级）在 background 完成，
 * 结果经查询参数传进来（见 lib/update-check.js 的 resultQuery）。
 * 降级原则：网络失败 / 非 2xx / 非 JSON / 超时，都必须显示
 * 「暂时无法检查更新，可直接去仓库查看」并给出可点、可复制的地址，不许空白或一直转圈。
 */

(function () {
  var q = new URLSearchParams(location.search);
  var $ = function (id) { return document.getElementById(id); };
  var FALLBACK = "https://gitee.com/cool_fashion_palace_2514978304/kwinkvault/releases";

  var state = q.get("state") || "failed"; // available | latest | failed
  var current = q.get("current") || "";
  var latest = q.get("latest") || "";
  var url = q.get("url") || FALLBACK;
  var message = q.get("message") || "";

  // 由 background 用 windows.create 打开时是独立小窗口；直接开在标签页里时放宽宽度
  if (window.innerWidth > 600) document.body.classList.add("tab");

  $("cur").textContent = current ? "v" + current : "—";
  $("cur2").textContent = current ? "v" + current : "—";
  $("latest").textContent = latest ? "v" + latest : "—";
  $("url").textContent = url;

  var box = $("state");
  if (state === "available") {
    box.className = "state new";
    box.textContent = "发现新版本 v" + latest + "（当前 v" + current + "）";
    $("tip").textContent = "到发行版页面下载对应浏览器的最新插件包，按说明覆盖安装即可。";
  } else if (state === "latest") {
    box.className = "state ok";
    box.textContent = "已是最新版本 v" + current;
    $("tip").textContent = "无需操作。";
  } else {
    box.className = "state bad";
    box.textContent = "暂时无法检查更新，可直接去仓库查看";
    $("latest").textContent = "—";
    $("tip").textContent = message || "可能是网络不通或更新源暂时不可用，稍后可再检查一次。";
  }

  $("open").addEventListener("click", function () {
    try {
      chrome.tabs.create({ url: url });
    } catch (e) {
      window.open(url, "_blank", "noopener");
    }
  });

  $("copy").addEventListener("click", function () {
    var done = function (ok) {
      $("copy").textContent = ok ? "已复制" : "复制失败，请手动选中";
      setTimeout(function () { $("copy").textContent = "复制地址"; }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () { done(true); }, function () { legacyCopy(done); });
    } else {
      legacyCopy(done);
    }
  });

  // 剪贴板 API 被拒（无焦点 / 无权限）时退回 execCommand，保证「复制地址」永远有反馈
  function legacyCopy(done) {
    try {
      var ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      done(ok);
    } catch (e) {
      done(false);
    }
  }
})();

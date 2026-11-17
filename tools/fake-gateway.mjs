/**
 * 本地模拟飞牛统一网关（开发/排查用）。
 *
 * 为什么需要它：
 *   本应用的服务端同时接受 `/app/kwinkvault/xxx` 和 `/xxx` 两种路径，所以在本地直连
 *   `http://127.0.0.1:8787/app/kwinkvault` 时，页面里写错的相对路径（如 `styles.css`
 *   被解析成 `/styles.css`）依然能返回 200 —— 问题被掩盖，直到装到真机上才炸。
 *
 *   真实飞牛只把 `gatewayPrefix`（`/app/{appname}`）下的请求转发给应用，其余全部由
 *   飞牛主站处理。本脚本复刻这个行为：只转发前缀内的请求，前缀外一律 404。
 *   于是「本地能跑、上机白屏」这类问题在本地就能暴露。
 *
 * 用法：
 *   node tools/fake-gateway.mjs                       # 8899 -> 127.0.0.1:8787, 前缀 /app/kwinkvault
 *   node tools/fake-gateway.mjs --port=9000 --upstream=127.0.0.1:8787 --prefix=/app/kwinkvault
 *   然后浏览器打开 http://127.0.0.1:8899/app/kwinkvault
 *
 *   ⚠️ Windows Git Bash 用户：必须加 MSYS_NO_PATHCONV=1，否则 `/app/kwinkvault` 这类值
 *   会被 MSYS 当成 POSIX 路径改写成 `C:/.../Git/app/kwinkvault`（与 server.js 踩过的是同一个坑）：
 *     MSYS_NO_PATHCONV=1 node tools/fake-gateway.mjs
 *   脚本内部也做了兜底清洗，改写值会被识别并回退为默认前缀。
 *
 * 说明：与真实网关一样注入 X-Trim-Userid / X-Trim-Username / X-Trim-Isadmin，
 *      便于在本地验证「网关登录态 + 按 uid 隔离保险库」这条链路。
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

/** 从 manifest 读应用名，作为默认前缀（单一事实来源） */
function defaultAppname() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifest = fs.readFileSync(path.join(here, "..", "kwinkvault", "manifest"), "utf8");
    const m = manifest.match(/^\s*appname\s*=\s*(\S+)/m);
    return m ? m[1] : "kwinkvault";
  } catch (e) {
    return "kwinkvault";
  }
}

const APPNAME = defaultAppname();
const LISTEN_PORT = Number(arg("port", "8899"));
const UPSTREAM = arg("upstream", "127.0.0.1:8787");

// 防御：Git Bash / MSYS 会把 --prefix=/app/xxx 改写成 Windows 路径，识别后回退默认值
let PREFIX = arg("prefix", `/app/${APPNAME}`).replace(/\/+$/, "");
if (!PREFIX.startsWith("/") || /^[A-Za-z]:/.test(PREFIX)) {
  console.log(`[fake-gateway] --prefix="${PREFIX}" 疑似被 shell 改写，已回退为 /app/${APPNAME}`);
  console.log(`[fake-gateway] 提示：Git Bash 下请加 MSYS_NO_PATHCONV=1 前缀执行`);
  PREFIX = `/app/${APPNAME}`;
}

const UID = arg("uid", "1000");
const UNAME = arg("username", "admin");
const ISADMIN = arg("isadmin", "true");

/**
 * 监听地址。
 *
 * ⚠️ 这个参数不是可有可无的：`crypto.subtle` 只在安全上下文存在，
 * 而「localhost / 127.0.0.1」被浏览器视为可信来源 —— 即使走 HTTP 也有 subtle。
 * 于是默认的 127.0.0.1 测试**永远测不出**装机后的 WebCrypto 缺失问题。
 *
 * 要复现飞牛桌面（HTTP + 局域网 IP）的真实环境，必须让服务监听在局域网 IP 上：
 *   node tools/fake-gateway.mjs --host=0.0.0.0
 *   node tools/server ... --host=0.0.0.0
 * 然后浏览器访问 http://<本机局域网IP>:8899/app/kwinkvault
 * 此时 isSecureContext=false、crypto.subtle=undefined，才与真机一致。
 */
const LISTEN_HOST = arg("host", "127.0.0.1");

const [upHost, upPort] = UPSTREAM.split(":");

/** 是否属于本应用的公开路径（与飞牛按 gatewayPrefix 路由的行为一致） */
function inPrefix(pathname) {
  return pathname === PREFIX || pathname.startsWith(PREFIX + "/");
}

const server = http.createServer((req, res) => {
  const pathname = (req.url || "/").split("?")[0].split("#")[0];

  if (!inPrefix(pathname)) {
    // 复刻飞牛主站：返回 HTML 404，而不是 JSON —— 这正是「资源没加载」时页面只剩裸 HTML 的成因
    const body = Buffer.from(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>404 Not Found</title></head>` +
        `<body><h1>404 Not Found</h1><hr><p>fnos-gateway(fake): ${pathname} 不在应用前缀 ${PREFIX} 下</p></body></html>`,
      "utf8",
    );
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length });
    res.end(body);
    console.log(`[fake-gateway] 404 ${pathname}`);
    return;
  }

  const proxied = http.request(
    {
      host: upHost,
      port: Number(upPort),
      method: req.method,
      // 关键：网关按原样转发完整路径（含前缀），应用自己剥前缀
      path: req.url,
      headers: {
        ...req.headers,
        host: `${upHost}:${upPort}`,
        "x-trim-userid": UID,
        "x-trim-username": UNAME,
        "x-trim-isadmin": ISADMIN,
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );

  proxied.on("error", (e) => {
    console.log(`[fake-gateway] 上游不可达 ${UPSTREAM}：${e.message}`);
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`上游应用服务不可达（${UPSTREAM}）。请先在 app/server 目录运行：node server.js`);
  });

  req.pipe(proxied);
});

// WebSocket 升级请求同样转发（本应用用 /app/kwinkvault/api/ws 推送变更）
server.on("upgrade", (req, socket, head) => {
  const pathname = (req.url || "/").split("?")[0];
  if (!inPrefix(pathname)) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const proxied = http.request({
    host: upHost,
    port: Number(upPort),
    method: req.method,
    path: req.url,
    headers: {
      ...req.headers,
      host: `${upHost}:${upPort}`,
      "x-trim-userid": UID,
      "x-trim-username": UNAME,
      "x-trim-isadmin": ISADMIN,
    },
  });
  proxied.on("upgrade", (upRes, upSocket, upHead) => {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n${Object.entries(upRes.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n")}\r\n\r\n`,
    );
    if (upHead && upHead.length) upSocket.unshift(upHead);
    if (head && head.length) socket.unshift(head);
    upSocket.pipe(socket).pipe(upSocket);
  });
  proxied.on("error", () => socket.destroy());
  proxied.end();
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[fake-gateway] http://${LISTEN_HOST}:${LISTEN_PORT}${PREFIX}  ->  ${UPSTREAM}`);
  console.log(`[fake-gateway] 只转发 ${PREFIX}* 下的请求，其余按飞牛主站行为返回 404 HTML`);
  if (LISTEN_HOST === "127.0.0.1" || LISTEN_HOST === "localhost") {
    console.log(
      `[fake-gateway] ⚠️ 当前监听回环地址：crypto.subtle 一定存在，测不到非安全上下文问题。` +
        `要复现装机环境请加 --host=0.0.0.0 并用局域网 IP 访问。`,
    );
  }
});

#!/usr/bin/env node
/**
 * 凭据捕获「导航后重新提示」本地验证页（1.2.5 配套）。
 *
 * 复现场景：登录表单 POST 提交 → 服务端 302 跳转到 /welcome。
 * 这是「保存提示框消失」问题的最小复现：
 *   - 旧版插件（≤1.2.4）：submit 后延时 250ms 才弹面板，302 一到页面就销毁，
 *     /welcome 上什么都不会出现（或提示闪一下就没了）；
 *   - 新版插件（≥1.2.5）：/welcome 加载后自动重新弹出「KwinkVault · 保存登录信息？」。
 *
 * 用法：node tools/login-capture-test.mjs [端口=8765]
 * 打开：http://127.0.0.1:8765/
 *
 * 前提：插件已配对 NAS、保险库已解锁、设置里「捕获凭据」开启。
 */

"use strict";

import http from "node:http";

const PORT = Number(process.argv[2]) || 8765;

const page = (title, body) =>
  `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;color:#1c2333">
${body}</body></html>`;

const loginHtml = page(
  "测试登录页",
  `<h2>测试登录页（提交后 302 跳转）</h2>
  <form method="POST" action="/login">
    <p><input name="username" placeholder="用户名" style="width:100%;padding:8px;box-sizing:border-box"></p>
    <p><input name="password" type="password" placeholder="密码" style="width:100%;padding:8px;box-sizing:border-box"></p>
    <p><button type="submit" style="padding:8px 24px">登录</button></p>
  </form>`,
);

const welcomeHtml = page(
  "登录成功",
  `<h2>登录成功（302 之后的新页面）</h2>
  <p>插件工作正常的话，本页应已自动弹出「KwinkVault · 保存登录信息？」（新页面无登录框，面板贴视口右上角）。</p>
  <p>点「保存」后回到保险库确认条目已入库；点「忽略」或按 Escape 后刷新本页，不应再弹。</p>
  <p><a href="/">返回登录页</a></p>`,
);

http
  .createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/login") {
      req.resume(); // 丢弃请求体，直接 302
      res.writeHead(302, { Location: "/welcome" });
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(url.pathname === "/welcome" ? welcomeHtml : loginHtml);
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`登录捕获测试页：http://127.0.0.1:${PORT}/`);
    console.log("流程：填任意账号密码 → 点登录 → 302 到 /welcome → 观察保存提示是否重现");
  });

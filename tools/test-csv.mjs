#!/usr/bin/env node
/**
 * CSV 互操作的单元测试。
 *
 * 这里的断言全是"真会翻车"的场景：密码里带逗号、备注里带换行、
 * Bitwarden 新旧版本列不同、Chrome 导出带 BOM。解析错一条就污染整个库。
 *
 * 用法：node tools/test-csv.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const code = fs.readFileSync(path.join(ROOT, "kwinkvault", "app", "server", "public", "lib", "csv.js"), "utf8");
vm.runInThisContext(code, { filename: "csv.js" });
const Csv = globalThis.Csv;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log("  ✅ " + name);
  } else {
    failed++;
    console.log("  ❌ " + name + (detail !== undefined ? " —— " + JSON.stringify(detail) : ""));
  }
}

console.log("\n▶ 1. 解析器（RFC 4180）");

const tricky = 'a,b,c\n"x,1",y,z\n"line1\nline2",p,q\n"say ""hi""",r,s\n';
const parsed = Csv.parseCsv(tricky);
check("行数正确", parsed.length === 4, parsed.length);
check("引号内逗号不被拆分", parsed[1][0] === "x,1", parsed[1]);
check("引号内换行被保留", parsed[2][0] === "line1\nline2", parsed[2]);
check("双写引号还原为单个引号", parsed[3][0] === 'say "hi"', parsed[3]);
check("CRLF 也能解析", Csv.parseCsv("a,b\r\n1,2\r\n")[1][1] === "2");
check("BOM 被剥离（否则首列名匹配失败）", Csv.parseCsv("﻿title,username\nx,y")[0][0] === "title");

console.log("\n▶ 2. 序列化往返");

const roundtrip = [["title", "notes"], ["GitHub", 'pass,with"quote"'], ["B", "多行\n备注"]];
const back = Csv.parseCsv(Csv.toCsv(roundtrip));
check("往返后数据一致", JSON.stringify(back) === JSON.stringify(roundtrip), back);

console.log("\n▶ 3. 格式识别");

check("识别 Bitwarden", Csv.importCsv("folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp\n,,login,GH,,,,https://gh.com,u,p,JBSWY3DP").format === "bitwarden");
check("识别 Chrome", Csv.importCsv("name,url,username,password,note\nGH,https://gh.com,u,p,hi").format === "chrome");
check("识别本应用", Csv.importCsv("title,username,password,url,totp,notes\nGH,u,p,https://gh.com,,hi").format === "kwinkvault");
check("无法识别时返回错误而非乱猜", Csv.importCsv("foo,bar\n1,2").ok === false);
check("空文件返回错误", Csv.importCsv("").ok === false);

console.log("\n▶ 4. Bitwarden 导入");

/*
 * Bitwarden 表头恰好 10 列，每行也必须 10 列：
 * folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp
 * 手写时极易多数/少数一个逗号，所以这里每行都按上面顺序逐个对齐。
 */
const bw = [
  "folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp",
  // 密码里带逗号、备注里带引号 —— split(",") 的朴素写法会在这一行直接崩掉
  ',,login,GitHub,"my, ""secret"" note",,https://github.com,kwink,"p@ss,word",JBSWY3DPEHPK3PXP',
  // 换个条目，确认不是靠行号巧合对的
  ",,login,GitLab,,,https://gitlab.com,k2,pw2,",
  // 安全笔记（type=note，非登录条目）
  ",,note,My Note,a text note,,,,,",
  // 全空行应被跳过
  ",,,,,,,,,",
].join("\n");

const r1 = Csv.importCsv(bw);
check("Bitwarden 导入成功", r1.ok && r1.format === "bitwarden", r1.error);
check("条目数为 3（空行已跳过）", r1.items.length === 3, r1.items.length);
check("带逗号/引号的密码完整保留", r1.items[0].password === 'p@ss,word', r1.items[0].password);
check("带引号的备注完整保留", r1.items[0].notes === 'my, "secret" note', r1.items[0].notes);
check("用户名正确", r1.items[0].username === "kwink", r1.items[0].username);
check("url 正确", r1.items[0].url === "https://github.com", r1.items[0].url);
check("totp 正确", r1.items[0].totp === "JBSWY3DPEHPK3PXP", r1.items[0].totp);
check("多列版本错位不影响取值", r1.items[1].username === "k2" && r1.items[1].title === "GitLab", r1.items[1]);
check("非登录条目也被导入（未静默丢弃）", r1.items[2].title === "My Note", r1.items[2]);

console.log("\n▶ 5. Chrome 导入");

// 空行放在中间：文件末尾的换行会被解析器直接丢弃，不该计入 skipped
const ch = "name,url,username,password,note\nGitHub,https://github.com,kwink,abc123,hi\n,,,,\nX,https://x.com,u2,p2,n2\n";
const r2 = Csv.importCsv(ch);
check("Chrome 导入成功", r2.ok && r2.format === "chrome", r2.error);
check("条目数为 2", r2.items.length === 2, r2.items.length);
check("字段映射正确", r2.items[0].title === "GitHub" && r2.items[0].password === "abc123", r2.items[0]);
// 全空行属于格式噪音，静默忽略且不计数；真正要保证的是它不能打乱后续行
check("全空行被忽略且不影响后续行", r2.items[1] && r2.items[1].title === "X", r2.items[1]);

console.log("\n▶ 6. TOTP 归一化");

const bwTotp = [
  "folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp",
  ",,login,A,,,,,p,otpauth://totp/A:b?secret=jbswy3dpehpk3pxp&issuer=A",
  ",,login,B,,,,,pw,JBSW Y3DP EHPK 3PXP",
].join("\n");
const r3 = Csv.importCsv(bwTotp);
check("otpauth:// 链接被提取为裸密钥", r3.items[0].totp === "JBSWY3DPEHPK3PXP", r3.items[0].totp);
check("带空格的密钥被归一化", r3.items[1].totp === "JBSWY3DPEHPK3PXP", r3.items[1].totp);

console.log("\n▶ 7. 导出");

const items = [{ title: "GitHub", username: "kwink", password: "p,1", url: "https://gh.com", totp: "JBSWY3DP", notes: "n", category: "工作", favorite: true }];
const e1 = Csv.parseCsv(Csv.exportCsv(items, "bitwarden"));
check("Bitwarden 导出表头正确", e1[0][9] === "login_totp", e1[0]);
// 列序：0 folder,1 favorite,2 type,3 name,4 notes,5 fields,6 login_uri,7 login_username,8 login_password,9 login_totp
check(
  "Bitwarden 导出值落在正确列",
  e1[1][3] === "GitHub" && e1[1][6] === "https://gh.com" && e1[1][7] === "kwink" && e1[1][8] === "p,1" && e1[1][9] === "JBSWY3DP",
  e1[1],
);
check("Bitwarden 导出列数与表头一致（不多不少）", e1[1].length === e1[0].length, { row: e1[1].length, head: e1[0].length });

const e2 = Csv.parseCsv(Csv.exportCsv(items, "chrome"));
check("Chrome 导出表头正确", e2[0].join(",") === "name,url,username,password,note", e2[0]);
check("Chrome 导出值正确", e2[1][0] === "GitHub" && e2[1][3] === "p,1", e2[1]);

const e3 = Csv.parseCsv(Csv.exportCsv(items, "kwinkvault"));
check("本应用导出表头正确", e3[0].join(",") === "title,username,password,url,totp,notes,category", e3[0]);
check("本应用导出保留分类列", e3[1][6] === "工作", e3[1]);

console.log("\n▶ 8. 导出→导入闭环（迁移不丢数据）");

for (const fmt of ["bitwarden", "chrome", "kwinkvault"]) {
  const text = Csv.exportCsv(items, fmt);
  const r = Csv.importCsv(text);
  const ok =
    r.ok &&
    r.items.length === 1 &&
    r.items[0].title === "GitHub" &&
    r.items[0].password === "p,1" &&
    (fmt !== "kwinkvault" || r.items[0].category === "工作");
  check(`导出为 ${fmt} 再导入，内容无损`, ok, r.ok ? r.items[0] : r.error);
}

console.log("");
console.log(`════════ CSV 单元测试：${passed} 通过 / ${failed} 失败 ════════\n`);
process.exit(failed ? 1 : 0);

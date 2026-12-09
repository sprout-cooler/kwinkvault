/**
 * 校验 README 6.1「从其他密码管理器导入」指引里的断言是否与实现一致。
 * 用法：node tools/test-import-guide.mjs
 *
 * 逐条核对 README 写的导入效果，断言必须全部成立。
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const Csv = require(path.join(ROOT, "kwinkvault/app/server/public/lib/csv.js"));

let failed = 0;
const ok = (m) => console.log("  ✅ " + m);
const bad = (m) => { failed++; console.log("  ❌ " + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

/* ── 1. Bitwarden 导出表头能正确识别，且 folder 不映射为 category ── */
console.log("== Bitwarden ==");
// 每行严格 10 列：folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp
const bwCsv = [
  "folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp",
  "工作,1,login,GitHub,备注,字段1:值,https://github.com,kwink,pw123,JBSWY3DPEHPK3PXP",
  "工作,0,note,某安全笔记,内容,,,,,",
  "工作,0,card,某银行卡,,,,,,",
  ",,,只有标题,,,,,,",
  ",,,,,,,,只有密码,",
].join("\r\n");
const bw = Csv.importCsv(bwCsv);
check(bw.ok, "Bitwarden CSV 可识别");
check(bw.format === "bitwarden", `识别为 bitwarden（实际 ${bw.format}）`);
check(bw.label === "Bitwarden 导出 CSV", `label 为「Bitwarden 导出 CSV」（实际 ${bw.label}）`);
check(bw.items.length === 5, `解析出 5 条（实际 ${bw.items.length}）`);
const bwLogin = bw.items[0];
check(bwLogin.title === "GitHub", "标题取自 name 列");
check(bwLogin.username === "kwink", "用户名取自 login_username 列");
check(bwLogin.password === "pw123", "密码取自 login_password 列");
check(bwLogin.url === "https://github.com", "网址取自 login_uri 列");
check(bwLogin.notes === "备注", "备注取自 notes 列");
check(bwLogin.totp === "JBSWY3DPEHPK3PXP", `TOTP 取自 login_totp（实际 ${bwLogin.totp}）`);
check(bwLogin.category === "", "README 断言成立：folder 不映射为 category（实际空串）");
check(bwLogin.custom.length === 0, "README 断言成立：fields 列不导入为自定义字段");
check(bwLogin.favorite === undefined, "README 断言成立：favorite 列不导入（实际 undefined）");
// 非登录条目：notes 有内容时原样保留；notes 为空时才加「非登录条目」标注
check(bw.items[1].notes === "内容", `安全笔记的原 notes 原样保留（实际 ${JSON.stringify(bw.items[1].notes)}）`);
check(
  /^\[card\] 非登录条目，原内容未完整迁移$/.test(bw.items[2].notes),
  `notes 为空的卡片条目加「非登录条目」标注（实际 ${JSON.stringify(bw.items[2].notes)}）`,
);
check(bw.items[3].title === "只有标题", "只有标题的行仍被导入");
check(
  bw.items[4].title === "（无标题）" && bw.items[4].password === "只有密码",
  `只有密码的行仍被导入，标题补「（无标题）」（实际 ${JSON.stringify(bw.items[4])})`,
);

/* ── 2. Chrome 导出表头能识别，列名匹配不区分大小写与分隔符 ── */
console.log("\n== Chrome / Edge ==");
const chCsv = [
  "name,url,username,password,note",
  "GitHub,https://github.com,kwink,pw123,备注",
].join("\r\n");
const ch = Csv.importCsv(chCsv);
check(ch.ok, "Chrome CSV 可识别");
check(ch.format === "chrome", `识别为 chrome（实际 ${ch.format}）`);
check(ch.items[0].title === "GitHub" && ch.items[0].url === "https://github.com", "标题与网址映射正确");
check(ch.items[0].totp === "", "Chrome 格式无 TOTP 列 → TOTP 为空");
check(ch.items[0].category === "", "Chrome 格式无分类列 → 分类为空");

// 列名匹配宽松性
const looseCsv = ["Name,URL,Username,Password", "A,https://a.com,u,p"].join("\r\n");
check(Csv.importCsv(looseCsv).ok, "列名大小写不敏感");
const looseCsv2 = ["login_username,login_password,name", "u,p,N"].join("\r\n");
check(Csv.importCsv(looseCsv2).ok, "下划线列名可识别");

/* ── 3. 表头对不上时给出可读错误 ── */
console.log("\n== 失败场景 ==");
const badCsv = ["foo,bar,baz", "1,2,3"].join("\r\n");
const badRes = Csv.importCsv(badCsv);
check(!badRes.ok, "表头不匹配时导入失败");
check(/无法识别的 CSV 格式/.test(badRes.error), "错误文案含「无法识别的 CSV 格式」");
check(/title\/username\/password/.test(badRes.error), "错误文案列出三种可识别表头");
const emptyRes = Csv.importCsv("");
check(!emptyRes.ok && /文件为空/.test(emptyRes.error), "空文件报「文件为空」");

/* ── 4. 本应用 CSV 往返：category 列可往返 ── */
console.log("\n== 本应用 CSV 往返 ==");
const kvCsv = ["title,username,password,url,totp,notes,category", "A,u,p,https://a.com,,n,工作"].join("\r\n");
const kv = Csv.importCsv(kvCsv);
check(kv.ok && kv.format === "kwinkvault", "本应用格式可识别");
check(kv.items[0].category === "工作", `category 列可导入（实际 ${kv.items[0].category}）`);
const exported = Csv.exportCsv(kv.items, "kwinkvault");
check(exported.split("\r\n")[0] === "title,username,password,url,totp,notes,category", "导出表头含 category");

/* ── 5. 多网址只取第一个（README 6.1 失败排查表所述） ── */
console.log("\n== 多网址 ==");
const multiCsv = ["name,url,username,password", "A,https://a.com https://b.com,u,p"].join("\r\n");
const multi = Csv.importCsv(multiCsv);
check(multi.items[0].url === "https://a.com", `多网址仅取第一个（实际 ${multi.items[0].url}）`);

/* ── 6. 空行与不完整行的跳过规则 ── */
console.log("\n== 跳过规则 ==");
const skipCsv = [
  "name,url,username,password",
  "A,https://a.com,u,p",
  ",,,",
  "B,,,",
].join("\r\n");
const skip = Csv.importCsv(skipCsv);
check(skip.items.length === 2, `只有标题的行仍导入，条数为 2（实际 ${skip.items.length}）`);
// 全空行在读取阶段就被丢弃，不计入 skipped；
// skipped 只统计「有内容但既无标题也无密码也无用户名」的行。
check(skip.skipped === 0, `全空行不计入 skipped（实际 ${skip.skipped}）`);
const skipCsv2 = [
  "folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp",
  "工作,0,,,,,,,,",
].join("\r\n");
const skip2 = Csv.importCsv(skipCsv2);
check(skip2.items.length === 0, "文件夹占位行不产生条目");
check(skip2.skipped === 1, `文件夹占位行计入 skipped（实际 ${skip2.skipped}）`);

console.log(failed ? `\n❌ ${failed} 项断言失败` : "\n✅ 全部断言通过");
process.exit(failed ? 1 : 0);

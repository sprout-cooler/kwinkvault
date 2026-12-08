/**
 * CSV 互操作 —— 支持本应用明文 CSV、Bitwarden 导出、Chrome 密码导出。
 *
 * 设计要点：
 *   1. 自己实现解析而不是 split(",")。密码和备注里天然带逗号、引号、换行，
 *      split 会把一条记录劈成好几条，导入后数据全乱。
 *   2. **按列名映射而不是按列位置**。Bitwarden 的列在 2023/2024 两个版本里都变过
 *      （新增了 reprompt、fields），Chrome 也有版本差异。按位置取值一升级就错位。
 *   3. 格式识别只看表头，认不出来就明确返回 null，让上层提示用户，而不是猜。
 */
(function () {
  "use strict";

  /* ───────────── 解析 ───────────── */

  /**
   * RFC 4180 解析：支持引号包裹、引号内换行、"" 转义。
   * @returns {string[][]} 每行一个数组
   */
  function parseCsv(text) {
    const src = String(text || "").replace(/^﻿/, ""); // 去 BOM，否则首列名匹配不上
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;
    let i = 0;

    while (i < src.length) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          inQuotes = false;
          i++;
          continue;
        }
        cell += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
        i++;
        continue;
      }
      if (ch === ",") {
        row.push(cell);
        cell = "";
        i++;
        continue;
      }
      if (ch === "\r") {
        i++;
        continue;
      }
      if (ch === "\n") {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
        i++;
        continue;
      }
      cell += ch;
      i++;
    }
    row.push(cell);
    rows.push(row);

    // 丢掉末尾全空行（文件尾部换行会造出一个空行）
    while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
    return rows;
  }

  /* ───────────── 序列化 ───────────── */

  function csvCell(v) {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toCsv(rows) {
    return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n"; // CRLF：Excel 兼容
  }

  /* ───────────── 格式定义 ───────────── */

  // 每个格式：候选列名（小写去空格）→ 本应用字段。命中任一候选即取值。
  const FORMATS = {
    kwinkvault: {
      label: "KwinkVault 明文 CSV",
      columns: ["title", "username", "password", "url", "totp", "notes", "category"],
      map: { title: ["title"], username: ["username"], password: ["password"], url: ["url"], totp: ["totp"], notes: ["notes"], category: ["category"] },
      detect: ["title", "username", "password"],
    },
    bitwarden: {
      label: "Bitwarden 导出 CSV",
      columns: ["folder", "favorite", "type", "name", "notes", "fields", "login_uri", "login_username", "login_password", "login_totp"],
      map: {
        title: ["name"],
        username: ["login_username"],
        password: ["login_password"],
        url: ["login_uri"],
        totp: ["login_totp"],
        notes: ["notes"],
        // Bitwarden 有 login（账号）/ note（安全笔记）/ card / identity 四类
        type: ["type"],
        folder: ["folder"],
        favorite: ["favorite"],
      },
      detect: ["name", "login_username", "login_password"],
    },
    chrome: {
      label: "Chrome / Edge 密码导出 CSV",
      columns: ["name", "url", "username", "password", "note"],
      map: { title: ["name"], username: ["username"], password: ["password"], url: ["url"], notes: ["note", "notes"] },
      detect: ["name", "url", "username", "password"],
    },
  };

  function norm(s) {
    return String(s || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  }

  /**
   * 按表头识别格式。返回 { key, format, header, colIndex } 或 null。
   * 识别规则：该格式所有 detect 列都出现在表头里，且命中列数最多者胜出
   * （避免 kwinkvault 与 chrome 因列名重叠而误判）。
   */
  function detectFormat(headerRow) {
    const header = (headerRow || []).map(norm);
    let best = null;
    for (const [key, fmt] of Object.entries(FORMATS)) {
      const hit = fmt.detect.filter((d) => header.includes(norm(d))).length;
      if (hit === fmt.detect.length) {
        const score = header.filter((h) => Object.values(fmt.map).some((cands) => cands.some((c) => norm(c) === h))).length;
        if (!best || score > best.score) best = { key, format: fmt, header, score };
      }
    }
    if (!best) return null;
    const colIndex = {};
    for (const [field, cands] of Object.entries(best.format.map)) {
      for (const c of cands) {
        const idx = header.indexOf(norm(c));
        if (idx !== -1) {
          colIndex[field] = idx;
          break;
        }
      }
    }
    return { key: best.key, format: best.format, colIndex };
  }

  /** 取某行某字段（越界或缺失返回空串） */
  function pick(row, colIndex, field) {
    const idx = colIndex[field];
    if (idx === undefined || idx < 0 || idx >= row.length) return "";
    return String(row[idx] || "").trim();
  }

  /**
   * 把 CSV 文本解析成本应用条目数组。
   * @returns {{ok:true, format:string, label:string, items:Array, skipped:number}|{ok:false, error:string}}
   */
  function importCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) return { ok: false, error: "文件为空" };
    const detected = detectFormat(rows[0]);
    if (!detected) {
      return {
        ok: false,
        error: "无法识别的 CSV 格式。表头需包含 Bitwarden（name/login_username/login_password）、Chrome（name/url/username/password）或本应用（title/username/password）的列。",
      };
    }

    const items = [];
    let skipped = 0;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every((c) => String(c).trim() === "")) continue;

      const title = pick(row, detected.colIndex, "title");
      const password = pick(row, detected.colIndex, "password");
      const username = pick(row, detected.colIndex, "username");
      const url = pick(row, detected.colIndex, "url");
      const totp = pick(row, detected.colIndex, "totp");
      const notes = pick(row, detected.colIndex, "notes");

      // 既没标题也没密码的行没有导入价值（Bitwarden 的文件夹占位行会命中这里）
      if (!title && !password && !username) {
        skipped++;
        continue;
      }
      // Bitwarden 的 secure note / card / identity 不是登录凭据，归到备注里而不是丢弃
      const type = pick(row, detected.colIndex, "type");
      const isLogin = !type || /login/i.test(type);
      if (!isLogin && !password && !username) {
        items.push({
          v: 1,
          title: title || "（无标题）",
          username: "",
          password: "",
          url: "",
          notes: notes || `[${type}] 非登录条目，原内容未完整迁移`,
          totp: "",
          custom: [],
          category: "",
          updatedAtClient: new Date().toISOString(),
        });
        continue;
      }

      items.push({
        v: 1,
        title: title || "（无标题）",
        username,
        // TOTP 可能是 otpauth:// 链接，提取出裸密钥
        password,
        url: firstUrl(url),
        notes,
        totp: normalizeTotp(totp),
        custom: [],
        category: pick(row, detected.colIndex, "category"),
        updatedAtClient: new Date().toISOString(),
      });
    }

    return {
      ok: true,
      format: detected.key,
      label: detected.format.label,
      items,
      skipped,
      total: rows.length - 1,
    };
  }

  /** Bitwarden 的 login_uri 可能是多行（多个域名），只取第一个 */
  function firstUrl(v) {
    const s = String(v || "").trim();
    if (!s) return "";
    const m = /https?:\/\/[^\s,]+/.exec(s);
    return m ? m[0] : s.split(/[\s,]+/)[0];
  }

  /** totp 字段可能是裸密钥，也可能是 otpauth:// 链接 */
  function normalizeTotp(v) {
    const s = String(v || "").trim();
    if (!s) return "";
    if (/^otpauth:\/\//i.test(s)) {
      const m = /[?&]secret=([^&]+)/i.exec(s);
      return m ? decodeURIComponent(m[1]).replace(/[\s-]/g, "").toUpperCase() : "";
    }
    return s.replace(/[\s-]/g, "").toUpperCase();
  }

  /**
   * 把条目数组序列化成指定格式的 CSV 文本。
   * @param {Array} items 明文条目
   * @param {"kwinkvault"|"bitwarden"|"chrome"} fmtKey
   */
  function exportCsv(items, fmtKey) {
    const fmt = FORMATS[fmtKey] || FORMATS.kwinkvault;
    const rows = [fmt.columns];
    for (const it of items || []) {
      const get = (f) => (it && it[f] !== undefined && it[f] !== null ? String(it[f]) : "");
      if (fmtKey === "bitwarden") {
        // 必须严格对应 FORMATS.bitwarden.columns 的 10 列：
        // folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp
        rows.push([
          "",
          get("favorite") ? "1" : "",
          "login",
          get("title"),
          get("notes"),
          "",
          get("url"),
          get("username"),
          get("password"),
          get("totp"),
        ]);
      } else if (fmtKey === "chrome") {
        rows.push([get("title"), get("url"), get("username"), get("password"), get("notes")]);
      } else {
        rows.push([get("title"), get("username"), get("password"), get("url"), get("totp"), get("notes"), get("category")]);
      }
    }
    return toCsv(rows);
  }

  const Csv = { parseCsv, toCsv, detectFormat, importCsv, exportCsv, FORMATS };
  if (typeof self !== "undefined") self.Csv = Csv;
  if (typeof globalThis !== "undefined") globalThis.Csv = Csv;
  if (typeof module !== "undefined" && module.exports) module.exports = Csv;
})();

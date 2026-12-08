/**
 * 存储层：按 fnOS 用户（uid）隔离的保险库。
 *
 * 目录布局：
 *   ${VAULT_DATA_DIR}/vaults/uid-<uid>/vault.json     保险库（密文 + 同步元数据）
 *   ${VAULT_DATA_DIR}/vaults/uid-<uid>/devices.json   已配对设备（令牌只存 sha256）
 *   ${BACKUP_DIR}/vault-uid-<uid>-<YYYYMMDD>.json     每日快照（纯密文，用户可在文件管理器取走）
 *
 * 写入策略：每次变更都原子落盘（写临时文件 -> rename），密码库写入频率低，可靠性优先。
 */

"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");

const { nowIso } = require("./http-utils");
const { sanitizeUid, sanitizeDeviceId, sha256Hex } = require("./auth");

const MAX_ITEMS = 20000;
const MAX_CT_CHARS = 60000; // 单条密文上限（约 45KB 明文，足够放长备注）
const OPLOG_LIMIT = 5000; // tombstone / 增量窗口，超出后客户端做全量重同步
const IDEMPOTENCY_LIMIT = 2000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const nowMs = () => Date.now();

function assertId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw Object.assign(new Error("BAD_ITEM_ID"), { statusCode: 400 });
  return id;
}

function emptyVault(uid) {
  return {
    schema: 1,
    uid,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    configured: false,
    kdf: null,
    protectedVaultKey: null,
    verifier: null,
    // 恢复码包裹：服务端同样只持有密文，恢复码明文从不上传
    recovery: null,
    items: {},
    // 模板与分类定义：整包加密后由服务端原样保存，服务端从不解析明文。
    // 旧客户端会忽略这个未知字段，因此无需提升 schema。
    extras: null,
    seq: 0,
    opLog: [],
    idempotency: {},
    meta: { lastBackupAt: null, lastBackupFile: null },
  };
}

function emptyDevices(uid) {
  return { schema: 1, uid, devices: [] };
}

class Store {
  constructor(dataDir, backupDir) {
    this.dataDir = dataDir;
    this.backupDir = backupDir;
    this.vaults = new Map(); // uid -> vault
    this.devices = new Map(); // uid -> devices
    this.dirtyVaults = new Set();
    this.dirtyDevices = new Set();
    this.saveTimers = new Map();
    this.stopped = false;
  }

  dirFor(uid, file) {
    const clean = sanitizeUid(uid);
    if (!clean) throw Object.assign(new Error("BAD_UID"), { statusCode: 400 });
    return path.join(this.dataDir, "vaults", `uid-${clean}`, file);
  }

  /* ---------- 载入 ---------- */

  async loadAll() {
    const root = path.join(this.dataDir, "vaults");
    let entries = [];
    try {
      entries = await fsp.readdir(root);
    } catch (e) {
      return;
    }
    for (const name of entries) {
      const m = /^uid-([A-Za-z0-9_-]{1,32})$/.exec(name);
      if (!m) continue;
      const uid = m[1];
      const v = await this.readJson(this.dirFor(uid, "vault.json"), null);
      if (v && v.schema === 1) this.vaults.set(uid, v);
      const d = await this.readJson(this.dirFor(uid, "devices.json"), null);
      if (d && d.devices) this.devices.set(uid, d);
    }
  }

  async readJson(file, fallback) {
    try {
      return JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (e) {
      return fallback;
    }
  }

  async writeJsonAtomic(file, obj) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(obj), "utf8");
    await fsp.rename(tmp, file);
  }

  /* ---------- 保险库 ---------- */

  getVault(uid) {
    let v = this.vaults.get(uid);
    if (!v) {
      v = emptyVault(uid);
      this.vaults.set(uid, v);
    }
    return v;
  }

  async saveVaultNow(uid) {
    const v = this.vaults.get(uid);
    if (!v) return;
    await this.writeJsonAtomic(this.dirFor(uid, "vault.json"), v);
  }

  /** 防抖落盘：批量 push 时只写一次磁盘 */
  scheduleVaultSave(uid, delay = 150) {
    this.dirtyVaults.add(uid);
    if (this.saveTimers.has(uid)) return;
    const t = setTimeout(() => {
      this.saveTimers.delete(uid);
      this.dirtyVaults.delete(uid);
      this.saveVaultNow(uid).catch((e) => console.error("[store] save failed", uid, e.message));
      this.maybeBackup(uid).catch((e) => console.error("[store] backup failed", uid, e.message));
    }, delay);
    this.saveTimers.set(uid, t);
  }

  async flushAll() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.saveTimers.values()) clearTimeout(t);
    this.saveTimers.clear();
    for (const uid of new Set([...this.dirtyVaults, ...this.vaults.keys()])) {
      try {
        await this.saveVaultNow(uid);
      } catch (e) {
        console.error("[store] flush failed", uid, e.message);
      }
    }
    for (const uid of this.dirtyDevices) {
      try {
        const d = this.devices.get(uid);
        if (d) await this.writeJsonAtomic(this.dirFor(uid, "devices.json"), d);
      } catch (e) {
        console.error("[store] flush devices failed", uid, e.message);
      }
    }
  }

  markDevicesDirty(uid) {
    if (!this.dirtyDevices.has(uid)) {
      this.dirtyDevices.add(uid);
      setTimeout(() => {
        this.dirtyDevices.delete(uid);
        const d = this.devices.get(uid);
        if (d) this.writeJsonAtomic(this.dirFor(uid, "devices.json"), d).catch(() => {});
      }, 1000);
    }
  }

  /* ---------- 设备与令牌 ---------- */

  getDevices(uid) {
    let d = this.devices.get(uid);
    if (!d) {
      d = emptyDevices(uid);
      this.devices.set(uid, d);
    }
    return d;
  }

  findDeviceByToken(tokenHash) {
    for (const d of this.devices.values()) {
      for (const dev of d.devices) {
        if (!dev.revoked && dev.tokenHash === tokenHash) {
          return { ...dev, uid: d.uid };
        }
      }
    }
    return null;
  }

  upsertDevice(uid, { id, name, tokenHash, platform }) {
    const list = this.getDevices(uid);
    const existing = list.devices.find((x) => x.id === id);
    if (existing) {
      existing.name = String(name || existing.name).slice(0, 64);
      existing.tokenHash = tokenHash;
      existing.platform = String(platform || existing.platform || "").slice(0, 32);
      existing.revoked = false;
      existing.pairedAt = nowIso();
      existing.lastSeenAt = nowIso();
    } else {
      list.devices.push({
        id,
        name: String(name || "未命名设备").slice(0, 64),
        tokenHash,
        platform: String(platform || "").slice(0, 32),
        createdAt: nowIso(),
        pairedAt: nowIso(),
        lastSeenAt: nowIso(),
        revoked: false,
      });
    }
    // 设备数量上限：防止配对码泄漏导致无限增长
    const active = list.devices.filter((x) => !x.revoked);
    if (active.length > 50) {
      const oldest = active.sort((a, b) => (a.pairedAt < b.pairedAt ? -1 : 1))[0];
      oldest.revoked = true;
    }
    this.markDevicesDirty(uid);
    return list.devices;
  }

  revokeDevice(uid, deviceId) {
    const list = this.getDevices(uid);
    const dev = list.devices.find((x) => x.id === deviceId);
    if (!dev) return false;
    dev.revoked = true;
    dev.revokedAt = nowIso();
    this.markDevicesDirty(uid);
    return true;
  }

  /* ---------- 保险库生命周期 ---------- */

  /**
   * 校验恢复码包裹。结构错就整体拒绝，避免半截写入导致「恢复码看起来设了其实用不了」。
   * 恢复码是 160bit 随机串，迭代下限比主密码低一个量级即可。
   */
  validateRecovery(rec) {
    if (!rec) return null;
    const { kdf, protectedVaultKey, verifier } = rec;
    if (!kdf || typeof kdf.iterations !== "number" || typeof kdf.salt !== "string") {
      throw Object.assign(new Error("BAD_RECOVERY_KDF"), { statusCode: 400 });
    }
    if (kdf.iterations < 10000 || kdf.iterations > 2000000 || kdf.salt.length > 64) {
      throw Object.assign(new Error("BAD_RECOVERY_KDF"), { statusCode: 400 });
    }
    for (const blob of [protectedVaultKey, verifier]) {
      if (!blob || typeof blob.iv !== "string" || typeof blob.ct !== "string") {
        throw Object.assign(new Error("BAD_RECOVERY_BLOB"), { statusCode: 400 });
      }
      if (blob.ct.length > 512 || blob.iv.length > 64) {
        throw Object.assign(new Error("BAD_RECOVERY_BLOB"), { statusCode: 400 });
      }
    }
    return {
      kdf: { algo: String(kdf.algo || "PBKDF2-SHA256"), iterations: kdf.iterations, salt: kdf.salt },
      protectedVaultKey: { iv: protectedVaultKey.iv, ct: protectedVaultKey.ct },
      verifier: { iv: verifier.iv, ct: verifier.ct },
      createdAt: nowIso(),
    };
  }

  initVault(uid, { kdf, protectedVaultKey, verifier, recovery }) {
    const v = this.getVault(uid);
    if (v.configured) throw Object.assign(new Error("VAULT_EXISTS"), { statusCode: 409 });
    if (!kdf || typeof kdf.iterations !== "number" || typeof kdf.salt !== "string") {
      throw Object.assign(new Error("BAD_KDF"), { statusCode: 400 });
    }
    if (!protectedVaultKey || !protectedVaultKey.iv || !protectedVaultKey.ct) {
      throw Object.assign(new Error("BAD_KEY_BLOB"), { statusCode: 400 });
    }
    if (!verifier || !verifier.iv || !verifier.ct) {
      throw Object.assign(new Error("BAD_KEY_BLOB"), { statusCode: 400 });
    }
    if (protectedVaultKey.ct.length > 512 || verifier.ct.length > 512) {
      throw Object.assign(new Error("BAD_KEY_BLOB"), { statusCode: 400 });
    }
    if (kdf.iterations < 100000 || kdf.iterations > 2000000 || kdf.salt.length > 64) {
      throw Object.assign(new Error("BAD_KDF"), { statusCode: 400 });
    }
    v.kdf = { algo: String(kdf.algo || "PBKDF2-SHA256"), iterations: kdf.iterations, salt: kdf.salt };
    v.protectedVaultKey = { iv: protectedVaultKey.iv, ct: protectedVaultKey.ct };
    v.verifier = { iv: verifier.iv, ct: verifier.ct };
    v.recovery = this.validateRecovery(recovery);
    v.configured = true;
    v.updatedAt = nowIso();
    this.scheduleVaultSave(uid, 0);
    return this.publicVault(v);
  }

  /**
   * 改主密码 / 用恢复码重置主密码，都走这里。
   * verifier 与 recovery 都是可选的：不传就保持原值。
   *
   * ⚠️ 常规改密必须同时传新 verifier，否则解锁校验块与新的 protectedVaultKey
   *    不在同一个密钥下，用户改完密码会彻底进不去（这个坑踩过一次）。
   */
  rotateVault(uid, { kdf, protectedVaultKey, verifier, recovery }) {
    const v = this.getVault(uid);
    if (!v.configured) throw Object.assign(new Error("VAULT_NOT_FOUND"), { statusCode: 404 });
    if (!kdf || !protectedVaultKey) throw Object.assign(new Error("BAD_REQUEST"), { statusCode: 400 });
    if (kdf.iterations < 100000 || kdf.iterations > 2000000 || kdf.salt.length > 64) {
      throw Object.assign(new Error("BAD_KDF"), { statusCode: 400 });
    }
    if (!protectedVaultKey.iv || !protectedVaultKey.ct || protectedVaultKey.ct.length > 512) {
      throw Object.assign(new Error("BAD_KEY_BLOB"), { statusCode: 400 });
    }
    if (verifier !== undefined && verifier !== null) {
      if (!verifier.iv || !verifier.ct || verifier.ct.length > 512) {
        throw Object.assign(new Error("BAD_KEY_BLOB"), { statusCode: 400 });
      }
    }
    v.kdf = { algo: String(kdf.algo || "PBKDF2-SHA256"), iterations: kdf.iterations, salt: kdf.salt };
    v.protectedVaultKey = { iv: protectedVaultKey.iv, ct: protectedVaultKey.ct };
    if (verifier !== undefined && verifier !== null) {
      v.verifier = { iv: verifier.iv, ct: verifier.ct };
    }
    if (recovery !== undefined) {
      v.recovery = this.validateRecovery(recovery); // 传 null 表示撤销恢复码
    }
    v.updatedAt = nowIso();
    this.scheduleVaultSave(uid, 0);
    return this.publicVault(v);
  }

  destroyVault(uid) {
    this.vaults.set(uid, emptyVault(uid));
    this.scheduleVaultSave(uid, 0);
  }

  /** 去掉 idempotency 表等内部字段后的对外形态 */
  publicVault(v) {
    return {
      schema: v.schema,
      configured: !!v.configured,
      kdf: v.kdf,
      protectedVaultKey: v.protectedVaultKey,
      verifier: v.verifier,
      // 恢复码包裹（密文）。前端「忘记主密码」时需要在本地用它解开 vaultKey
      hasRecovery: !!v.recovery,
      recovery: v.recovery,
      // 加密的模板/分类定义；旧客户端忽略该字段
      extras: v.extras || null,
      seq: v.seq,
      updatedAt: v.updatedAt,
      itemCount: Object.values(v.items).filter((i) => !i.deleted).length,
    };
  }

  fullVault(v) {
    return {
      ...this.publicVault(v),
      items: Object.values(v.items),
    };
  }

  /**
   * 读取加密的模板/分类定义。服务端只校验外壳，绝不解密。
   */
  getExtras(uid) {
    return this.getVault(uid).extras || null;
  }

  /**
   * 写入加密的模板/分类定义。
   * 外壳与 item.ct 同构：{ iv, ct }，大小上限复用单条密文限制。
   */
  setExtras(uid, extras) {
    if (extras === null || extras === undefined) {
      const v = this.getVault(uid);
      v.extras = null;
      this.scheduleVaultSave(uid, 0);
      return null;
    }
    if (typeof extras !== "object" || typeof extras.iv !== "string" || typeof extras.ct !== "string") {
      throw Object.assign(new Error("BAD_CIPHER"), { statusCode: 400 });
    }
    if (extras.ct.length > MAX_CT_CHARS || extras.iv.length > 64) {
      throw Object.assign(new Error("CIPHER_TOO_LARGE"), { statusCode: 413 });
    }
    const v = this.getVault(uid);
    v.extras = { iv: extras.iv, ct: extras.ct };
    this.scheduleVaultSave(uid, 0);
    return v.extras;
  }

  /* ---------- 校验与同步 ---------- */

  validateItem(item) {
    assertId(item.id);
    if (item.ct !== null && item.ct !== undefined) {
      if (typeof item.ct !== "object" || typeof item.ct.iv !== "string" || typeof item.ct.ct !== "string") {
        throw Object.assign(new Error("BAD_CIPHER"), { statusCode: 400 });
      }
      if (item.ct.ct.length > MAX_CT_CHARS || item.ct.iv.length > 64) {
        throw Object.assign(new Error("CIPHER_TOO_LARGE"), { statusCode: 413 });
      }
    }
    if (item.contentHash !== undefined && item.contentHash !== null && String(item.contentHash).length > 128) {
      throw Object.assign(new Error("BAD_HASH"), { statusCode: 400 });
    }
    if (item.origin !== undefined && String(item.origin).length > 64) {
      throw Object.assign(new Error("BAD_ORIGIN"), { statusCode: 400 });
    }
  }

  /**
   * 提交一批变更。乐观并发：baseRev 与服务端当前 rev 不一致 -> 冲突，交还客户端决策。
   * @returns {{applied:Array, conflicts:Array}}
   */
  pushOps(uid, deviceId, ops) {
    const v = this.getVault(uid);
    if (!v.configured) throw Object.assign(new Error("VAULT_NOT_FOUND"), { statusCode: 404 });
    if (!Array.isArray(ops)) throw Object.assign(new Error("BAD_OPS"), { statusCode: 400 });
    if (ops.length > 200) throw Object.assign(new Error("TOO_MANY_OPS"), { statusCode: 413 });
    if (deviceId) assertId(deviceId);

    const applied = [];
    const conflicts = [];
    const now = nowIso();

    for (const op of ops) {
      if (!op || typeof op !== "object") continue;
      const item = op.item;
      if (!item) continue;
      this.validateItem(item);

      // 幂等：网络重试不会产生重复版本
      const ikey = typeof op.idempotencyKey === "string" ? op.idempotencyKey.slice(0, 128) : null;
      if (ikey && v.idempotency[ikey]) {
        const hit = v.idempotency[ikey];
        const rec = v.items[hit.id];
        applied.push({ id: hit.id, rev: hit.rev, updatedAt: hit.updatedAt, duplicate: true, item: rec || null });
        continue;
      }

      const current = v.items[item.id] || null;
      const baseRev = typeof op.baseRev === "number" ? op.baseRev : current ? current.rev : 0;
      if (current && baseRev !== current.rev) {
        conflicts.push({ id: item.id, reason: "REV_CONFLICT", baseRev, server: current });
        continue;
      }
      if (!current && baseRev !== 0) {
        conflicts.push({ id: item.id, reason: "REV_CONFLICT", baseRev, server: null });
        continue;
      }

      const incomingDeleted = item.deleted === true;
      const incomingHash = item.contentHash === undefined ? null : item.contentHash;

      // 内容没变 -> 不产生新版本（跨设备重复提交去重）
      if (
        current &&
        !current.deleted &&
        !incomingDeleted &&
        incomingHash &&
        current.contentHash === incomingHash
      ) {
        applied.push({ id: item.id, rev: current.rev, updatedAt: current.updatedAt, unchanged: true, item: current });
        continue;
      }

      if (v.items[item.id] === undefined && Object.keys(v.items).length >= MAX_ITEMS) {
        throw Object.assign(new Error("TOO_MANY_ITEMS"), { statusCode: 413 });
      }

      const rev = (current ? current.rev : 0) + 1;
      const rec = {
        id: item.id,
        rev,
        updatedAt: now,
        createdAt: current ? current.createdAt : now,
        deleted: incomingDeleted,
        origin: String(item.origin || deviceId || "web").slice(0, 64),
        contentHash: incomingDeleted ? null : incomingHash,
        ct: incomingDeleted ? null : item.ct ? { iv: item.ct.iv, ct: item.ct.ct } : null,
      };
      v.items[item.id] = rec;
      v.seq += 1;
      v.opLog.push({ seq: v.seq, id: rec.id, op: incomingDeleted ? "delete" : "upsert", rev, updatedAt: now, origin: rec.origin });
      if (v.opLog.length > OPLOG_LIMIT) v.opLog.splice(0, v.opLog.length - OPLOG_LIMIT);

      if (ikey) {
        v.idempotency[ikey] = { id: rec.id, rev, updatedAt: now };
        const keys = Object.keys(v.idempotency);
        if (keys.length > IDEMPOTENCY_LIMIT) {
          for (const k of keys.slice(0, keys.length - IDEMPOTENCY_LIMIT)) delete v.idempotency[k];
        }
      }
      applied.push({ id: rec.id, rev, updatedAt: now, item: rec });
    }

    if (applied.some((a) => !a.duplicate && !a.unchanged)) {
      v.updatedAt = now;
      this.scheduleVaultSave(uid);
    } else {
      this.scheduleVaultSave(uid, 1500); // 设备 lastSeen 之类的轻量更新
    }
    return { applied, conflicts, seq: v.seq };
  }

  /**
   * 按 seq 游标拉取增量。opLog 已滚动过期时返回 resync=true，客户端应全量重拉。
   */
  pullChanges(uid, cursorRaw, limitRaw) {
    const v = this.getVault(uid);
    if (!v.configured) throw Object.assign(new Error("VAULT_NOT_FOUND"), { statusCode: 404 });
    const limit = Math.max(1, Math.min(500, Number(limitRaw) || 200));

    if (cursorRaw === null || cursorRaw === undefined || cursorRaw === "" || Number(cursorRaw) < 0) {
      return { changes: [], nextCursor: v.seq, serverTime: nowIso(), resync: true, full: this.fullVault(v) };
    }

    const cursor = Number(cursorRaw);
    if (!Number.isFinite(cursor)) throw Object.assign(new Error("BAD_CURSOR"), { statusCode: 400 });

    const oldestSeq = v.opLog.length ? v.opLog[0].seq : null;
    if (oldestSeq !== null && cursor + 1 < oldestSeq) {
      return { changes: [], nextCursor: v.seq, serverTime: nowIso(), resync: true, full: this.fullVault(v) };
    }

    const entries = v.opLog.filter((e) => e.seq > cursor).slice(0, limit);
    const changes = entries.map((e) => ({ ...e, item: v.items[e.id] || null }));
    const nextCursor = entries.length ? entries[entries.length - 1].seq : Math.max(cursor, 0);
    return { changes, nextCursor, serverTime: nowIso(), resync: false };
  }

  /* ---------- 自动备份（密文快照） ---------- */

  async maybeBackup(uid) {
    if (!this.backupDir) return;
    const v = this.vaults.get(uid);
    if (!v || !v.configured) return;
    const last = v.meta && v.meta.lastBackupAt ? Date.parse(v.meta.lastBackupAt) : 0;
    if (nowMs() - last < 20 * 3600 * 1000) return; // 约 24h 一次

    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const file = path.join(this.backupDir, `vault-uid-${sanitizeUid(uid)}-${day}.json`);
    await this.writeJsonAtomic(file, { ...v, idempotency: {} });

    // 清理 8 天前的快照
    try {
      const prefix = `vault-uid-${sanitizeUid(uid)}-`;
      for (const f of await fsp.readdir(this.backupDir)) {
        if (!f.startsWith(prefix) || !f.endsWith(".json")) continue;
        const m = /-(\d{8})\.json$/.exec(f);
        if (!m) continue;
        const age = nowMs() - Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T00:00:00Z`);
        if (age > 8 * 24 * 3600 * 1000) await fsp.unlink(path.join(this.backupDir, f)).catch(() => {});
      }
    } catch (e) {
      /* 目录不可读时忽略 */
    }

    v.meta.lastBackupAt = nowIso();
    v.meta.lastBackupFile = path.basename(file);
    await this.saveVaultNow(uid);
  }

  listDevices(uid) {
    return this.getDevices(uid).devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      revoked: !!d.revoked,
    }));
  }

  vaultStats() {
    const users = [];
    for (const [uid, v] of this.vaults) {
      users.push({
        uid,
        configured: !!v.configured,
        items: Object.values(v.items).filter((i) => !i.deleted).length,
        seq: v.seq,
      });
    }
    return { users, devices: this.devices.size };
  }
}

module.exports = { Store, emptyVault, ID_RE, sha256Hex };

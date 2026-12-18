/**
 * 同步引擎：PULL -> MERGE -> PUSH -> PULL（推不可信，拉是兜底）。
 *
 * 冲突策略：字段级不可行（记录整体加密），采用「按客户端时间戳的 LWW + 冲突副本保留」：
 *   - 客户端改动更新 -> 以服务端当前 rev 为基准覆盖；
 *   - 服务端版本更新 -> 接受服务端，把本地改动另存为「（冲突副本）」新记录，绝不静默丢弃。
 *
 * 失败重试：5xx / 网络错误指数退避（1s/2s/4s/8s/16s，上限 5 次），4xx 不重试。
 */

"use strict";

(function () {
  const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
  const EXTRAS_AAD = "kwinkvault-extras";

  function normalizeExtras(raw) {
    const e = raw && typeof raw === "object" ? raw : {};
    return {
      templates: Array.isArray(e.templates)
        ? e.templates
            .filter((t) => t && typeof t === "object")
            .map((t) => ({
              name: String(t.name || "未命名模板").slice(0, 60),
              fields: Array.isArray(t.fields)
                ? t.fields.map((f) => String(f || "").slice(0, 60)).filter((s) => s.trim()).slice(0, 30)
                : [],
            }))
        : [],
      categories: Array.isArray(e.categories)
        ? e.categories.map((c) => String(c || "").trim()).filter((s) => s).slice(0, 60)
        : [],
    };
  }

  const SyncEngine = {
    /** 读取并解密模板与分类定义；失败时保留已有明文，不把定义清空。 */
    async reloadExtras(state, keys) {
      try {
        const r = await NasClient.getExtras(state.config);
        const ct = r && r.extras;
        if (!ct || !ct.iv || !ct.ct) {
          await VaultStore.writeState({ extrasCt: null, extras: { templates: [], categories: [] } });
          return;
        }
        const json = await VaultCrypto.openString(keys.vaultKeyCrypto, ct, EXTRAS_AAD);
        await VaultStore.writeState({ extrasCt: ct, extras: normalizeExtras(JSON.parse(json)) });
      } catch (e) {
        // 定义读取失败不应阻断条目同步；保留上一次成功解密的结果
      }
    },
    /** 全量重建（首次连接或 opLog 过期时） */
    async fullReload(state, keys) {
      const v = await NasClient.vault(state.config);
      const items = {};
      const plain = {};
      for (const it of v.items || []) {
        items[it.id] = it;
        if (!it.deleted && it.ct) {
          try {
            plain[it.id] = JSON.parse(await VaultCrypto.openString(keys.vaultKeyCrypto, it.ct, it.id));
          } catch (e) {
            // 解密失败通常是密钥不匹配或数据损坏：保留密文，跳过明文
          }
        }
      }
      // 顺手刷新 vaultMeta：主密码可能在别处改过，元数据必须跟着服务端走，
      // 否则「每次输主密码」模式的插件会一直拿旧 kdf 去派生，永远解锁失败。
      await VaultStore.writeState({
        items,
        plain,
        cursor: v.seq || 0,
        lastError: null,
        vaultMeta: v.configured
          ? { kdf: v.kdf, protectedVaultKey: v.protectedVaultKey, verifier: v.verifier }
          : state.vaultMeta,
      });
      await this.reloadExtras(state, keys);
      return { itemCount: Object.keys(plain).length };
    },

    async pullOnce(state, keys) {
      const r = await NasClient.changes(state.config, state.cursor, 200);
      if (r.resync) return this.fullReload(state, keys);

      const items = { ...state.items };
      const plain = { ...state.plain };
      for (const ch of r.changes || []) {
        const it = ch.item;
        if (!it) continue;
        items[it.id] = it;
        if (it.deleted || !it.ct) delete plain[it.id];
        else {
          try {
            plain[it.id] = JSON.parse(await VaultCrypto.openString(keys.vaultKeyCrypto, it.ct, it.id));
          } catch (e) {
            delete plain[it.id];
          }
        }
      }
      await VaultStore.writeState({ items, plain, cursor: r.nextCursor, lastSyncAt: new Date().toISOString() });
      return { changes: (r.changes || []).length };
    },

    async pushPending(state, keys) {
      if (!state.pending.length) return { pushed: 0 };
      const s = { ...state };
      let pushed = 0;
      let attempt = 0;
      // 连续「请求成功、但服务端一个 op 都没确认」的轮数（1.3.6）。
      // 原实现每轮成功都 attempt = 0 重置退避，一旦服务端稳定返回 200 却不带 applied，
      // 循环条件永远成立 → 每 1s 打一次请求，永不退出（既不停也不报错）。
      let stalls = 0;

      while (s.pending.length && attempt < BACKOFF_MS.length) {
        try {
          const r = await NasClient.push(s.config, s.config.deviceId, s.pending);
          const stillPending = [];
          const conflicts = r.conflicts || [];

          for (const op of s.pending) {
            const applied = (r.applied || []).find((a) => a.id === op.item.id);
            if (applied && !applied.duplicate) pushed++;
            const hasConflict = conflicts.some((c) => c.id === op.item.id);
            if (hasConflict) {
              await this.resolveConflict(s, keys, op, conflicts.find((c) => c.id === op.item.id));
            } else if (!applied) {
              stillPending.push(op); // 服务端未确认，保留
            }
          }
          if (stillPending.length >= s.pending.length) stalls++;
          else stalls = 0;
          s.pending = stillPending;
          attempt = 0; // 成功一批就重置退避
          if (!s.pending.length) break;
          if (stalls >= BACKOFF_MS.length) {
            await VaultStore.writeState({ pending: s.pending, lastError: "提交未被服务端确认，已暂缓重试" });
            return { pushed, deferred: true };
          }
          await new Promise((res) => setTimeout(res, BACKOFF_MS[attempt++]));
        } catch (e) {
          if (e.status && e.status >= 400 && e.status < 500 && e.status !== 429) {
            // 参数/权限错误：重试无意义，丢弃并记录错误
            await VaultStore.writeState({ pending: [], lastError: `提交失败(${e.code}): ${e.message}` });
            return { pushed, dropped: true };
          }
          attempt++;
          if (attempt >= BACKOFF_MS.length) {
            await VaultStore.writeState({ pending: s.pending, lastError: `提交失败: ${e.message}` });
            return { pushed, deferred: true };
          }
          await new Promise((res) => setTimeout(res, BACKOFF_MS[attempt - 1]));
        }
      }
      await VaultStore.writeState({ pending: s.pending, lastError: null, lastSyncAt: new Date().toISOString() });
      return { pushed };
    },

    /** 冲突裁决：本地新 -> 覆盖服务端；服务端新 -> 本地改动另存冲突副本 */
    async resolveConflict(state, keys, op, conflict) {
      const server = conflict.server;
      const localPlain = state.plain[op.item.id] || null;

      let serverPlain = null;
      if (server && server.ct) {
        try {
          serverPlain = JSON.parse(await VaultCrypto.openString(keys.vaultKeyCrypto, server.ct, server.id));
        } catch (e) {
          serverPlain = null;
        }
      }

      const localTime = String((localPlain && localPlain.updatedAtClient) || "");
      const serverTime = String((serverPlain && serverPlain.updatedAtClient) || "");

      if (!server || (localTime && localTime > serverTime)) {
        // 本地较新：覆盖
        const r = await NasClient.push(state.config, state.config.deviceId, [
          { ...op, baseRev: server ? server.rev : 0 },
        ]);
        const applied = (r.applied || [])[0];
        if (applied && applied.item) {
          const items = { ...state.items };
          items[applied.id] = applied.item;
          await VaultStore.writeState({ items });
        }
        return "local-won";
      }

      // 服务端较新：接受服务端，本地改动另存副本
      if (localPlain) {
        const copyId = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
        const copyPayload = {
          ...localPlain,
          title: (localPlain.title || "未命名") + "（冲突副本）",
          updatedAtClient: new Date().toISOString(),
        };
        const ct = await VaultCrypto.sealString(keys.vaultKeyCrypto, JSON.stringify(copyPayload), copyId);
        const contentHash = await VaultCrypto.contentHash(keys.hashKey, copyPayload);
        await NasClient.push(state.config, state.config.deviceId, [
          {
            idempotencyKey: `${state.config.deviceId}:c${copyId}`,
            baseRev: 0,
            item: { id: copyId, ct, contentHash, deleted: false, origin: state.config.deviceId },
          },
        ]);
        const plain = { ...state.plain };
        plain[copyId] = copyPayload;
        await VaultStore.writeState({ plain });
      }
      return "server-won";
    },

    /**
     * 完整一轮同步（串行化入口，1.3.6）。
     *
     * 缺陷背景：整个状态是「读整包 → 改 → 写整包」的模型（VaultStore.writeState），
     * 而同步入口有 6 处以上（alarm、手动 ⟳、解锁、配置变更、每次 upsert/delete），
     * 两轮并发时后写者会用自己那份快照覆盖先写者 —— 典型后果是 pending 里刚入队的
     * op 被覆盖掉（改动看似保存成功、实际永不提交），或 pull 到的 items 被旧快照冲掉。
     * 这里用一条 promise 链把整轮同步串起来，前后不交叉。
     */
    syncOnce(reason) {
      const run = this._chain.then(
        () => this._syncOnce(reason),
        () => this._syncOnce(reason),
      );
      this._chain = run.then(
        () => {},
        () => {},
      );
      return run;
    },

    _chain: Promise.resolve(),

    async _syncOnce(reason) {
      const state = await VaultStore.readState();
      if (!state.config.token || !state.vaultMeta) return { skipped: "not-configured" };

      let keys;
      if (state.vaultKeyB64 || VaultStore.sessionKeyB64()) {
        keys = await VaultStore.restoreKeys(state);
      } else {
        // 未解锁：只能推送不依赖明文的队列（实际上必须解密才能裁决冲突，所以跳过）
        return { skipped: "locked" };
      }

      const result = { reason };
      try {
        await this.reloadExtras(state, keys);
        await this.pullOnce(state, keys);
        const s1 = await VaultStore.readState();
        result.pushed = await this.pushPending(s1, keys);
        await this.pullOnce(await VaultStore.readState(), keys); // 拉回自己刚写入的版本
        result.ok = true;
      } catch (e) {
        result.ok = false;
        result.error = e.message;
        await VaultStore.writeState({ lastError: e.message });
      }
      return result;
    },

    /** 加密并提交一条记录（Web UI 与插件的捕获共用） */
    async upsertItem(id, payload, baseRev) {
      const state = await VaultStore.readState();
      const keys = await VaultStore.restoreKeys(state);
      const ct = await VaultCrypto.sealString(keys.vaultKeyCrypto, JSON.stringify(payload), id);
      const contentHash = await VaultCrypto.contentHash(keys.hashKey, payload);
      const idempotencyKey = `${state.config.deviceId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      const op = {
        idempotencyKey,
        baseRev: baseRev === undefined ? (state.items[id] ? state.items[id].rev : 0) : baseRev,
        item: { id, ct, contentHash, deleted: false, origin: state.config.deviceId || "extension" },
      };
      // 乐观写入本地，失败进 pending 队列。
      // 覆盖前把旧版本加密留存到修改历史（内容真正变化时才记，新建不记）。
      const plain = { ...state.plain };
      const previous = plain[id];
      // 只比较业务字段：updatedAtClient 每次保存都刷新、source/restoredFrom 是元数据，
      // 这些变化不应产生历史版本（避免"无改动直接保存"也留档）
      const META_KEYS = ["updatedAtClient", "source", "restoredFrom"];
      const strip = (o) => {
        const c = { ...o };
        for (const k of META_KEYS) delete c[k];
        return c;
      };
      if (previous && JSON.stringify(strip(previous)) !== JSON.stringify(strip(payload))) {
        await VaultStore.pushHistory(id, previous, keys, payload.source || "manual");
      }
      plain[id] = payload;
      await VaultStore.writeState({ plain });
      await VaultStore.enqueue(op);
      return this.syncOnce("upsert");
    },

    async deleteItem(id) {
      const state = await VaultStore.readState();
      const baseRev = state.items[id] ? state.items[id].rev : 0;
      await VaultStore.enqueue({
        idempotencyKey: `${state.config.deviceId}:del${Date.now()}`,
        baseRev,
        item: { id, deleted: true, origin: state.config.deviceId || "extension" },
      });
      await VaultStore.dropPlain(id);
      await VaultStore.dropHistory(id); // 条目删除后本地历史一并清除
      return this.syncOnce("delete");
    },

    /** 新建空记录（popup「添加」入口） */
    async createItem(payload) {
      const id = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
      payload.updatedAtClient = new Date().toISOString();
      return { id, result: await this.upsertItem(id, payload, 0) };
    },
  };

  self.SyncEngine = SyncEngine;
})();

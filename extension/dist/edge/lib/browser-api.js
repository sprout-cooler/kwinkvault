/**
 * 跨浏览器 API 抹平：统一暴露 self.ExtApi（经典脚本，content script / SW / popup 共用）。
 * Chrome / Edge / Safari 用 chrome.*，Firefox 优先 browser.*。
 */

"use strict";

(function () {
  const raw = typeof browser !== "undefined" && browser && browser.runtime ? browser : chrome;

  const ExtApi = {
    raw,
    isFirefox: typeof browser !== "undefined" && !!(browser && browser.runtime && browser.runtime.getBrowserInfo),
  };

  ExtApi.storage = {
    async get(keys) {
      return raw.storage.local.get(keys);
    },
    async set(obj) {
      return raw.storage.local.set(obj);
    },
    async remove(keys) {
      return raw.storage.local.remove(keys);
    },
  };

  ExtApi.sendMessage = (msg) =>
    new Promise((resolve, reject) => {
      try {
        raw.runtime.sendMessage(msg, (res) => {
          const err = raw.runtime.lastError;
          if (err) return reject(new Error(err.message));
          resolve(res);
        });
      } catch (e) {
        // Firefox 的 Promise 形态
        if (raw.runtime.sendMessage(msg).then) {
          raw.runtime.sendMessage(msg).then(resolve, reject);
        } else {
          reject(e);
        }
      }
    });

  ExtApi.onMessage = (handler) =>
    raw.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      const r = handler(msg, sender);
      if (r && typeof r.then === "function") {
        r.then(sendResponse).catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
        return true; // 保持通道，异步响应必须 return true
      }
      if (r !== undefined) sendResponse(r);
      return false;
    });

  ExtApi.alarms = raw.alarms;
  ExtApi.permissions = raw.permissions;
  ExtApi.runtime = raw.runtime;

  // chrome.identity（OAuth 风格授权窗口）。Firefox 原生 Promise，Chromium 走回调，统一抹平。
  const ffMode = typeof browser !== "undefined" && !!(browser && browser.identity);
  ExtApi.identity = raw.identity
    ? {
        getRedirectURL(path) {
          return raw.identity.getRedirectURL(path || "");
        },
        launchWebAuthFlow(details) {
          // Firefox（browser.* 命名空间）：不传回调即返回 Promise
          if (ffMode) {
            return Promise.resolve(browser.identity.launchWebAuthFlow(details));
          }
          // Chrome / Edge：回调形态
          return new Promise((resolve, reject) => {
            raw.identity.launchWebAuthFlow(details, (res) => {
              const err = raw.runtime.lastError;
              if (err) return reject(new Error(err.message));
              resolve(res);
            });
          });
        },
      }
    : null;
  ExtApi.openOptionsPage = () =>
    new Promise((resolve) => {
      if (raw.runtime.openOptionsPage) raw.runtime.openOptionsPage(() => resolve());
      else resolve();
    });

  /**
   * privacy.services.passwordSavingEnabled —— 接管浏览器内置密码管理器用。
   *
   * 能力：让浏览器不再弹「保存密码？」提示，改由本插件接管凭据捕获。
   * 不做的事：读不到浏览器里已存的密码（chrome.passwords 只能删不能读），
   * 也不影响浏览器自动填充下拉里已有的旧条目 —— 那部分需用户自行导出 CSV 导入。
   *
   * 支持：Chrome 38+ / Edge 79+ / Firefox 56+；**Safari 不支持**（无此 API）。
   */
  const privacyApi = raw.privacy && raw.privacy.services && raw.privacy.services.passwordSavingEnabled;
  ExtApi.privacy = privacyApi
    ? {
        /**
         * 读取当前状态与控制权。
         * @returns {Promise<{value:boolean, levelOfControl:string, supported:boolean}>}
         */
        async getPasswordSaving() {
          const got = await privacyApi.get({});
          return {
            value: !!got.value,
            levelOfControl: got.levelOfControl || "not_controllable",
            supported: true,
          };
        },
        /**
         * 设置是否让浏览器提示保存密码。
         * @param {boolean} enable true = 交还浏览器（不再接管），false = 接管
         */
        async setPasswordSaving(enable) {
          const got = await privacyApi.get({});
          const loc = got.levelOfControl || "not_controllable";
          // controlled_by_other_extensions：别的扩展（如另一个密码管理器）已接管，
          // 此时设置会被忽略，必须如实告知用户而不是假装成功。
          if (loc === "controlled_by_other_extensions") {
            return { ok: false, reason: "other_extension", levelOfControl: loc };
          }
          if (loc === "not_controllable") {
            return { ok: false, reason: "not_controllable", levelOfControl: loc };
          }
          await privacyApi.set({ value: !!enable });
          return { ok: true, levelOfControl: loc };
        },
      }
    : null;

  self.ExtApi = ExtApi;
})();

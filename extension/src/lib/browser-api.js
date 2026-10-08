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

  self.ExtApi = ExtApi;
})();

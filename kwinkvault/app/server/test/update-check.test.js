'use strict';
/**
 * update-check · 负向单元测试（第 1 层）
 *
 * 只打桩网络层（node:https.get），不改生产函数签名，也不访问外网：
 * 上游 404 / 超时 / 网络错误 / 200 但无版本号，都必须「降级返回 ok:false」而不是抛异常。
 * 这是前端能把提示降级成「请到应用中心更新」的前提 —— 抛出去就变成 5xx，
 * 用户看到的是报错白屏而不是温和提示。
 */
const { afterEach, describe, test, mock } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');

const { checkUpdate } = require('../lib/update-check.js');

/** 伪造 ClientRequest：只实现被测代码真正用到的 on / destroy */
function makeReq() {
  const listeners = new Map();
  const req = {
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) || []), listener]);
      return req;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) || []) listener(...args);
    },
    /** 与真实 Node 一致：destroy(err) 之后还会触发 'error' */
    destroy(error) {
      if (error) req.emit('error', error);
      return req;
    }
  };
  return req;
}

/** 伪造 IncomingMessage：只实现 statusCode + on('data'|'end') */
function makeRes(statusCode, body) {
  const listeners = new Map();
  const res = {
    statusCode,
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) || []), listener]);
      return res;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) || []) listener(...args);
    },
    send() {
      res.emit('data', Buffer.from(body, 'utf8'));
      res.emit('end');
    }
  };
  return res;
}

let stubbed = null;

/** 把 https.get 换成脚本化的假实现；Promise 时序保持真实 */
function stubNetwork(scenario) {
  if (stubbed) stubbed.mock.restore();
  stubbed = mock.method(https, 'get', (...args) => {
    const onResponse = args.find((a) => typeof a === 'function');
    const req = makeReq();
    if (scenario.kind === 'response') {
      const res = makeRes(scenario.statusCode, scenario.body || '');
      onResponse(res);
      // 回调里才注册 data/end 监听，必须等同步注册完再发事件
      setImmediate(() => res.send());
    } else if (scenario.kind === 'timeout') {
      // 生产代码在 'timeout' 里调 req.destroy(err)，由假的 destroy 转成 'error'
      setImmediate(() => req.emit('timeout'));
    } else {
      setImmediate(() => req.emit('error', scenario.error));
    }
    return req;
  });
}

afterEach(() => {
  if (stubbed) stubbed.mock.restore();
  stubbed = null;
});

describe('checkUpdate 的降级契约（失败一律返回 ok:false，不抛异常）', () => {
  test('上游 404 → ok:false / reason=no-release，releaseUrl 非空', async () => {
    stubNetwork({ kind: 'response', statusCode: 404, body: '{"message":"Not Found"}' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'no-release');
    assert.ok(result.releaseUrl.length > 0, 'releaseUrl 必须非空，前端要用它做降级链接');
    assert.ok(result.message.length > 0);
    assert.strictEqual(result.current, '1.0.0');
  });

  test('上游超时 → ok:false / reason=network', async () => {
    stubNetwork({ kind: 'timeout' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'network');
  });

  test('上游网络错误（ECONNREFUSED）→ ok:false / reason=network', async () => {
    stubNetwork({
      kind: 'error',
      error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' })
    });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'network');
  });

  test('上游 200 但返回空对象（无 tag_name / name）→ ok:false / reason=empty', async () => {
    stubNetwork({ kind: 'response', statusCode: 200, body: '{}' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'empty');
    assert.ok(result.releaseUrl.length > 0);
  });

  test('上游 200 且 tag_name 为空串 → ok:false / reason=empty', async () => {
    stubNetwork({ kind: 'response', statusCode: 200, body: '{"tag_name":"   "}' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'empty');
  });

  test('对照：上游 200 且有更高 tag_name → ok:true / hasUpdate:true', async () => {
    stubNetwork({ kind: 'response', statusCode: 200, body: '{"tag_name":"v99.0.0","body":"notes"}' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.latest, '99.0.0');
    assert.strictEqual(result.hasUpdate, true);
    assert.strictEqual(result.notes, 'notes');
  });

  test('对照：上游 tag_name 低于当前版本 → ok:true / hasUpdate:false', async () => {
    stubNetwork({ kind: 'response', statusCode: 200, body: '{"tag_name":"v0.0.1"}' });
    const result = await checkUpdate('1.0.0');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.hasUpdate, false);
  });
});

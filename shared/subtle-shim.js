/**
 * 纯 JS WebCrypto 兼容层（crypto.subtle 垫片）。
 *
 * ══════════════════════════ 为什么需要这个文件 ══════════════════════════
 *
 * `crypto.subtle` 只在「安全上下文」（secure context）里存在：
 *   - https://任意主机            → 有
 *   - http://localhost / 127.0.0.1 → 有（回环地址被视为可信来源）
 *   - http://192.168.x.x（普通 HTTP，NAS 局域网访问）→ 【没有】
 *
 * 飞牛桌面用 iframe 打开本应用，入口是 `http://<NAS-IP>:5666/app/kwinkvault`，
 * 既不是 HTTPS 也不是回环地址 —— 于是 `crypto.subtle === undefined`。
 * 本项目的密钥派生（PBKDF2）是第一个碰它的地方，所以现象是：
 *   页面一切正常，一按「创建保险库」就抛
 *   TypeError: Cannot read properties of undefined (reading 'importKey')
 *
 * 而本地开发用 `http://127.0.0.1:8787` 测试时 crypto.subtle 一直存在，
 * 换句话说是「本地永远绿、装机必炸」。密码管理器不能这样 —— 加密内核
 * 必须与环境无关，否则用户在自己的 NAS 上根本用不了。
 *
 * ═══════════════════════ 实现约束（改动前必读）═══════════════════════
 *
 * 1. 本文件必须与原生 WebCrypto **逐字节等价**。测试 tools/test-subtle-shim.mjs
 *    会把同一输入分别喂给原生与纯 JS 两套实现做交叉比对，不一致即红灯。
 * 2. 只用 BigInt 与 Uint8Array，不用任何第三方库（项目坚持零依赖）。
 * 3. 常量时间比较用于认证标签比对，避免时序侧信道。
 * 4. AES-GCM 自己实现（含 GHASH），不能只做 AES-CTR。
 * 5. 这是**兜底**：原生 subtle 存在时一律优先用原生（更快、更可信）。
 *
 * 性能说明：纯 JS PBKDF2 比原生慢约 10–30 倍。默认 310,000 次迭代在
 * 普通桌面浏览器上约需 1–3 秒，创建/解锁会明显等待 —— 这是安全与
 * 兼容性的取舍，前端必须给出「正在派生密钥…」的进度反馈。
 */

"use strict";

/* ═══════════════════════════ 工具函数 ═══════════════════════════ */

function _toU8(x) {
  if (x instanceof Uint8Array) return x;
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  throw new TypeError("expected BufferSource");
}

function _concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function _utf8(str) {
  return new TextEncoder().encode(String(str));
}

/** 常量时间比较：长度不同直接 false，长度相同则逐字节异或累加 */
function _timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function _rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function _rotr32(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/* ═══════════════════════════ SHA-256 ═══════════════════════════ */

const _SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const _SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function _sha256Block(H, block, W) {
  for (let i = 0; i < 16; i++) {
    W[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) | (block[i * 4 + 2] << 8) | block[i * 4 + 3];
  }
  for (let i = 16; i < 64; i++) {
    const w15 = W[i - 15];
    const w2 = W[i - 2];
    const s0 = _rotr32(w15, 7) ^ _rotr32(w15, 18) ^ (w15 >>> 3);
    const s1 = _rotr32(w2, 17) ^ _rotr32(w2, 19) ^ (w2 >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
  }

  let a = H[0], b = H[1], c = H[2], d = H[3];
  let e = H[4], f = H[5], g = H[6], h = H[7];

  for (let i = 0; i < 64; i++) {
    const S1 = _rotr32(e, 6) ^ _rotr32(e, 11) ^ _rotr32(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + _SHA256_K[i] + W[i]) >>> 0;
    const S0 = _rotr32(a, 2) ^ _rotr32(a, 13) ^ _rotr32(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) >>> 0;

    h = g; g = f; f = e;
    e = (d + t1) >>> 0;
    d = c; c = b; b = a;
    a = (t1 + t2) >>> 0;
  }

  H[0] = (H[0] + a) >>> 0;
  H[1] = (H[1] + b) >>> 0;
  H[2] = (H[2] + c) >>> 0;
  H[3] = (H[3] + d) >>> 0;
  H[4] = (H[4] + e) >>> 0;
  H[5] = (H[5] + f) >>> 0;
  H[6] = (H[6] + g) >>> 0;
  H[7] = (H[7] + h) >>> 0;
}

function sha256(msg) {
  const data = _toU8(msg);
  const H = _SHA256_IV.slice();
  const W = new Uint32Array(64);

  const full = data.length - (data.length % 64);
  for (let off = 0; off < full; off += 64) {
    _sha256Block(H, data.subarray(off, off + 64), W);
  }

  // padding：0x80 + 若干 0x00 + 64bit 大端长度
  const rem = data.length - full;
  const tail = new Uint8Array(rem < 56 ? 64 : 128);
  tail.set(data.subarray(full));
  tail[rem] = 0x80;
  const bitLenHi = Math.floor(data.length / 0x20000000); // length*8 的高 32 位
  const bitLenLo = (data.length << 3) >>> 0;
  const tl = tail.length;
  tail[tl - 8] = (bitLenHi >>> 24) & 0xff;
  tail[tl - 7] = (bitLenHi >>> 16) & 0xff;
  tail[tl - 6] = (bitLenHi >>> 8) & 0xff;
  tail[tl - 5] = bitLenHi & 0xff;
  tail[tl - 4] = (bitLenLo >>> 24) & 0xff;
  tail[tl - 3] = (bitLenLo >>> 16) & 0xff;
  tail[tl - 2] = (bitLenLo >>> 8) & 0xff;
  tail[tl - 1] = bitLenLo & 0xff;

  for (let off = 0; off < tail.length; off += 64) {
    _sha256Block(H, tail.subarray(off, off + 64), W);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

/* ═══════════════════════════ SHA-1 ═══════════════════════════ */
/* 只给 TOTP 用（RFC 6238 规定 SHA-1），不用于任何密钥派生。 */

function _sha1Block(H, block) {
  const W = new Uint32Array(80);
  for (let i = 0; i < 16; i++) {
    W[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) | (block[i * 4 + 2] << 8) | block[i * 4 + 3];
  }
  for (let i = 16; i < 80; i++) {
    W[i] = _rotl32(W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16], 1);
  }

  let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4];

  for (let i = 0; i < 80; i++) {
    let f, k;
    if (i < 20) {
      f = (b & c) | (~b & d);
      k = 0x5a827999;
    } else if (i < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1;
    } else if (i < 60) {
      f = (b & c) | (b & d) | (c & d);
      k = 0x8f1bbcdc;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6;
    }
    const tmp = (_rotl32(a, 5) + f + e + k + W[i]) >>> 0;
    e = d;
    d = c;
    c = _rotl32(b, 30);
    b = a;
    a = tmp;
  }

  H[0] = (H[0] + a) >>> 0;
  H[1] = (H[1] + b) >>> 0;
  H[2] = (H[2] + c) >>> 0;
  H[3] = (H[3] + d) >>> 0;
  H[4] = (H[4] + e) >>> 0;
}

function sha1(msg) {
  const data = _toU8(msg);
  const H = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);

  const full = data.length - (data.length % 64);
  for (let off = 0; off < full; off += 64) {
    _sha1Block(H, data.subarray(off, off + 64));
  }

  const rem = data.length - full;
  const tail = new Uint8Array(rem < 56 ? 64 : 128);
  tail.set(data.subarray(full));
  tail[rem] = 0x80;
  const bitLenHi = Math.floor(data.length / 0x20000000);
  const bitLenLo = (data.length << 3) >>> 0;
  const tl = tail.length;
  tail[tl - 8] = (bitLenHi >>> 24) & 0xff;
  tail[tl - 7] = (bitLenHi >>> 16) & 0xff;
  tail[tl - 6] = (bitLenHi >>> 8) & 0xff;
  tail[tl - 5] = bitLenHi & 0xff;
  tail[tl - 4] = (bitLenLo >>> 24) & 0xff;
  tail[tl - 3] = (bitLenLo >>> 16) & 0xff;
  tail[tl - 2] = (bitLenLo >>> 8) & 0xff;
  tail[tl - 1] = bitLenLo & 0xff;

  for (let off = 0; off < tail.length; off += 64) {
    _sha1Block(H, tail.subarray(off, off + 64));
  }

  const out = new Uint8Array(20);
  for (let i = 0; i < 5; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

/* ═══════════════════════════ HMAC ═══════════════════════════ */

function _hashFn(name) {
  if (name === "SHA-256") return { blockSize: 64, hash: sha256 };
  if (name === "SHA-1") return { blockSize: 64, hash: sha1 };
  throw new Error("UNSUPPORTED_HASH: " + name);
}

function hmac(hashName, key, msg) {
  const { blockSize, hash } = _hashFn(hashName);
  let k = _toU8(key);
  if (k.length > blockSize) k = hash(k);

  const ipad = new Uint8Array(blockSize + 1 + 0);
  const opad = new Uint8Array(blockSize);
  ipad.set(k);
  opad.set(k);
  for (let i = 0; i < blockSize; i++) {
    ipad[i] ^= 0x36;
    opad[i] ^= 0x5c;
  }

  const inner = hash(_concat([ipad.subarray(0, blockSize), _toU8(msg)]));
  return hash(_concat([opad, inner]));
}

/* ═══════════════════════════ PBKDF2-HMAC ═══════════════════════════ */

/**
 * PBKDF2 派生 [0, dkLen) 字节。与 WebCrypto 的 deriveBits 等价。
 * 实现按 RFC 8018 第 5.2 节，F 函数用 HMAC-PRF 做 c 轮迭代。
 */
function pbkdf2(hashName, password, salt, iterations, dkLen) {
  const { hash } = _hashFn(hashName);
  const hLen = hashName === "SHA-256" ? 32 : 20;
  const pw = _toU8(password);
  const s = _toU8(salt);
  const c = Number(iterations);
  const blocks = Math.ceil(dkLen / hLen);
  const out = new Uint8Array(blocks * hLen);

  /* 预计算 HMAC 的 key pad，避免每轮重复处理密码 */
  const { blockSize } = _hashFn(hashName);
  let k = pw;
  if (k.length > blockSize) k = hash(k);
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  ipad.set(k);
  opad.set(k);
  for (let i = 0; i < blockSize; i++) {
    ipad[i] ^= 0x36;
    opad[i] ^= 0x5c;
  }

  const hmacFast = (msg) => hash(_concat([opad, hash(_concat([ipad, msg]))]));

  const U = new Uint8Array(hLen);
  const T = new Uint8Array(hLen);
  const blockIdx = new Uint8Array(4);

  for (let i = 1; i <= blocks; i++) {
    blockIdx[0] = (i >>> 24) & 0xff;
    blockIdx[1] = (i >>> 16) & 0xff;
    blockIdx[2] = (i >>> 8) & 0xff;
    blockIdx[3] = i & 0xff;

    let u = hmacFast(_concat([s, blockIdx]));
    T.set(u);
    for (let j = 1; j < c; j++) {
      u = hmacFast(u);
      for (let b = 0; b < hLen; b++) T[b] ^= u[b];
    }
    out.set(T, (i - 1) * hLen);
  }

  return out.subarray(0, dkLen);
}

/* ═══════════════════════════ HKDF-HMAC ═══════════════════════════ */

/**
 * HKDF 派生密钥（RFC 5869）。
 * 与 WebCrypto 的 `HKDF` → deriveBits/deriveKey 等价。
 * @param {string} hashName
 * @param {Uint8Array} ikm    输入密钥材料
 * @param {Uint8Array} salt
 * @param {Uint8Array} info
 * @param {number} dkLen      输出长度
 */
function hkdf(hashName, ikm, salt, info, dkLen) {
  const { hash } = _hashFn(hashName);
  const hLen = hashName === "SHA-256" ? 32 : 20;

  // extract
  const saltU8 = _toU8(salt);
  const prk = hmac(hashName, saltU8.length ? saltU8 : new Uint8Array(hLen), _toU8(ikm));

  // expand
  const n = Math.ceil(dkLen / hLen);
  if (n > 255) throw new Error("HKDF_TOO_LONG");
  const okm = new Uint8Array(n * hLen);
  let t = new Uint8Array(0);
  const infoU8 = _toU8(info);

  for (let i = 0; i < n; i++) {
    t = hmac(hashName, prk, _concat([t, infoU8, new Uint8Array([i + 1])]));
    okm.set(t, i * hLen);
  }
  return okm.subarray(0, dkLen);
}

/* ═══════════════════════════ AES ═══════════════════════════ */

/**
 * AES S-box（FIPS-197 表 5-1）与逆 S-box（表 5-2）。
 *
 * 这里**刻意硬编码而非运行时算**：程序化生成需要对 GF(2^8) 求乘法逆元再做
 * 循环移位仿射变换，任何一位写偏都会得到一张「看起来能用但全错」的表，
 * 而且错得很隐蔽 —— 某些测试向量碰巧还是对的。硬编码 + 全表比对测试
 * （tools/test-subtle-shim.mjs 会拿权威表逐字节校验）是唯一稳妥做法。
 */
const _AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

/** 逆 S-box：由正向表反查而来，不必再抄一遍（少抄一张表就少一个出错点） */
const _AES_INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) _AES_INV_SBOX[_AES_SBOX[i]] = i;

function _xtime(a) {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

function _aesExpandKey(key) {
  const Nk = key.length / 4; // 4/6/8
  const Nr = Nk + 6; // 10/12/14
  const w = new Uint8Array(16 * (Nr + 1));
  w.set(key);

  const rcon = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

  for (let i = Nk; i < 4 * (Nr + 1); i++) {
    let t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1], t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
    if (i % Nk === 0) {
      // RotWord + SubWord + Rcon
      const tmp = t0;
      t0 = _AES_SBOX[t1] ^ rcon[i / Nk - 1];
      t1 = _AES_SBOX[t2];
      t2 = _AES_SBOX[t3];
      t3 = _AES_SBOX[tmp];
    } else if (Nk > 6 && i % Nk === 4) {
      t0 = _AES_SBOX[t0];
      t1 = _AES_SBOX[t1];
      t2 = _AES_SBOX[t2];
      t3 = _AES_SBOX[t3];
    }
    w[i * 4] = w[(i - Nk) * 4] ^ t0;
    w[i * 4 + 1] = w[(i - Nk) * 4 + 1] ^ t1;
    w[i * 4 + 2] = w[(i - Nk) * 4 + 2] ^ t2;
    w[i * 4 + 3] = w[(i - Nk) * 4 + 3] ^ t3;
  }
  return { w, Nr };
}

/** 单块 AES 加密（16 字节，原地写入 out） */
function _aesEncryptBlock(state, w, Nr) {
  // AddRoundKey
  for (let i = 0; i < 16; i++) state[i] ^= w[i];

  for (let round = 1; round <= Nr; round++) {
    // SubBytes
    for (let i = 0; i < 16; i++) state[i] = _AES_SBOX[state[i]];
    // ShiftRows（state 按列优先排列：index = col*4 + row）
    let t;
    t = state[1]; state[1] = state[5]; state[5] = state[9]; state[9] = state[13]; state[13] = t;
    t = state[2]; state[2] = state[10]; state[10] = t;
    t = state[6]; state[6] = state[14]; state[14] = t;
    t = state[3]; state[3] = state[15]; state[15] = state[11]; state[11] = state[7]; state[7] = t;
    // MixColumns（最后一轮不做）
    if (round !== Nr) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
        const all = a0 ^ a1 ^ a2 ^ a3;
        state[i] ^= all ^ _xtime(a0 ^ a1);
        state[i + 1] ^= all ^ _xtime(a1 ^ a2);
        state[i + 2] ^= all ^ _xtime(a2 ^ a3);
        state[i + 3] ^= all ^ _xtime(a3 ^ a0);
      }
    }
    // AddRoundKey
    for (let i = 0; i < 16; i++) state[i] ^= w[round * 16 + i];
  }
}

/** GHASH：GF(2^128) 上的乘加，GCM 的认证核心 */
function _ghash(H, data) {
  const X = new Uint8Array(16);
  const Z = new Uint8Array(16);
  const V = new Uint8Array(16);

  for (let off = 0; off < data.length; off += 16) {
    for (let i = 0; i < 16; i++) X[i] ^= data[off + i] || 0;
    // Z = X · H in GF(2^128)
    Z.fill(0);
    V.set(H);
    for (let i = 0; i < 128; i++) {
      // 检查 X 的自左起第 i 位
      const byteIdx = i >> 3;
      const bit = (X[byteIdx] >> (7 - (i & 7))) & 1;
      if (bit) for (let j = 0; j < 16; j++) Z[j] ^= V[j];
      // V >>= 1，若最低位为 1 则异或 R = 0xe1 << 120
      const lsb = V[15] & 1;
      for (let j = 15; j > 0; j--) V[j] = ((V[j] >>> 1) | (V[j - 1] << 7)) & 0xff;
      V[0] = V[0] >>> 1;
      if (lsb) V[0] ^= 0xe1;
    }
    X.set(Z);
  }
  return X;
}

/**
 * AES-GCM 加密。
 * @returns {{ciphertext:Uint8Array, tag:Uint8Array}}
 */
function _aesGcmEncrypt(key, iv, plaintext, aad) {
  const { w, Nr } = _aesExpandKey(key);
  const H = new Uint8Array(16);
  // H = AES_K(0^128)
  _aesEncryptBlock(H, w, Nr);

  // J0：96bit IV 时 = IV || 0x00000001
  let J0;
  if (iv.length === 12) {
    J0 = _concat([iv, new Uint8Array([0, 0, 0, 1])]);
  } else {
    const padLen = (16 - (iv.length % 16)) % 16;
    const padded = _concat([iv, new Uint8Array(padLen + 8), new Uint8Array(8)]);
    const dv = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
    dv.setUint32(padded.length - 4, iv.length * 8, false);
    J0 = _ghash(H, padded);
  }

  // CTR 加密（从 inc32(J0) 开始）
  const pt = _toU8(plaintext);
  const ct = new Uint8Array(pt.length);
  const counter = J0.slice();
  const keystream = new Uint8Array(16);
  const inc32 = (buf) => {
    for (let i = 15; i >= 12; i--) {
      buf[i] = (buf[i] + 1) & 0xff;
      if (buf[i] !== 0) break;
    }
  };
  for (let off = 0; off < pt.length; off += 16) {
    inc32(counter);
    keystream.set(counter);
    _aesEncryptBlock(keystream, w, Nr);
    const n = Math.min(16, pt.length - off);
    for (let i = 0; i < n; i++) ct[off + i] = pt[off + i] ^ keystream[i];
  }

  // 认证标签：GHASH(A || pad || C || pad || len(A)||len(C))
  const a = aad ? _toU8(aad) : new Uint8Array(0);
  const aPad = (16 - (a.length % 16)) % 16;
  const cPad = (16 - (ct.length % 16)) % 16;
  /*
   * 认证块尾部是 [len(A)]_64 || [len(C)]_64（RFC 5116 / NIST SP 800-38D），
   * 即两个 **64 位** 大端整数，各占 8 字节。
   *
   * ⚠️ 写成 setUint32(8, ...) 会把它当成 32 位整数塞在第 8–11 字节，
   * 得到 `...00000080 00000000` —— 密文仍然正确、只有 tag 错，
   * 且因为加解密用同一处错误逻辑而自洽，肉眼与「能解密」都发现不了。
   * 正确位置是 setUint32(12, ...)：64 位值的低 32 位落在最后 4 字节。
   */
  const lenBlock = new Uint8Array(16);
  const dv2 = new DataView(lenBlock.buffer);
  dv2.setUint32(0, Math.floor((a.length * 8) / 0x100000000), false);
  dv2.setUint32(4, (a.length * 8) >>> 0, false);
  dv2.setUint32(8, Math.floor((ct.length * 8) / 0x100000000), false);
  dv2.setUint32(12, (ct.length * 8) >>> 0, false);

  const authData = _concat([a, new Uint8Array(aPad), ct, new Uint8Array(cPad), lenBlock]);
  const S = _ghash(H, authData);

  /*
   * ⚠️ 标签是 AES_K(J0) XOR S，不是 AES_K(S) XOR J0。
   * 两者都只是异或，但 AES 作用的对象不同 —— 写成后者时密文完全正确、
   * 只有 tag 是错的，非常容易蒙混过「能解密」的测试（因为加密/解密
   * 用同一个错误公式时自洽），只有拿 NIST 向量比对才会暴露。
   */
  const tag = J0.slice();
  _aesEncryptBlock(tag, w, Nr);
  for (let i = 0; i < 16; i++) tag[i] ^= S[i];

  return { ciphertext: ct, tag };
}

/** AES-GCM 解密；认证失败抛错（与 WebCrypto 行为一致） */
function _aesGcmDecrypt(key, iv, ciphertext, tag, aad) {
  const { w, Nr } = _aesExpandKey(key);
  const H = new Uint8Array(16);
  _aesEncryptBlock(H, w, Nr);

  let J0;
  if (iv.length === 12) {
    J0 = _concat([iv, new Uint8Array([0, 0, 0, 1])]);
  } else {
    const padLen = (16 - (iv.length % 16)) % 16;
    const padded = _concat([iv, new Uint8Array(padLen + 8), new Uint8Array(8)]);
    const dv = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
    dv.setUint32(padded.length - 4, iv.length * 8, false);
    J0 = _ghash(H, padded);
  }

  const ct = _toU8(ciphertext);

  // 先验标签，认证不过就不解密
  const a = aad ? _toU8(aad) : new Uint8Array(0);
  const aPad = (16 - (a.length % 16)) % 16;
  const cPad = (16 - (ct.length % 16)) % 16;
  /*
   * 认证块尾部是 [len(A)]_64 || [len(C)]_64（RFC 5116 / NIST SP 800-38D），
   * 即两个 **64 位** 大端整数，各占 8 字节。
   *
   * ⚠️ 写成 setUint32(8, ...) 会把它当成 32 位整数塞在第 8–11 字节，
   * 得到 `...00000080 00000000` —— 密文仍然正确、只有 tag 错，
   * 且因为加解密用同一处错误逻辑而自洽，肉眼与「能解密」都发现不了。
   * 正确位置是 setUint32(12, ...)：64 位值的低 32 位落在最后 4 字节。
   */
  const lenBlock = new Uint8Array(16);
  const dv2 = new DataView(lenBlock.buffer);
  dv2.setUint32(0, Math.floor((a.length * 8) / 0x100000000), false);
  dv2.setUint32(4, (a.length * 8) >>> 0, false);
  dv2.setUint32(8, Math.floor((ct.length * 8) / 0x100000000), false);
  dv2.setUint32(12, (ct.length * 8) >>> 0, false);
  const S = _ghash(H, _concat([a, new Uint8Array(aPad), ct, new Uint8Array(cPad), lenBlock]));

  // 与加密端同一公式：AES_K(J0) XOR S（务必与 _aesGcmEncrypt 保持一致）
  const expectedTag = J0.slice();
  _aesEncryptBlock(expectedTag, w, Nr);
  for (let i = 0; i < 16; i++) expectedTag[i] ^= S[i];

  if (!_timingSafeEqual(expectedTag, _toU8(tag))) {
    throw new Error("AES_GCM_AUTH_FAILED");
  }

  const pt = new Uint8Array(ct.length);
  const counter = J0.slice();
  const keystream = new Uint8Array(16);
  const inc32 = (buf) => {
    for (let i = 15; i >= 12; i--) {
      buf[i] = (buf[i] + 1) & 0xff;
      if (buf[i] !== 0) break;
    }
  };
  for (let off = 0; off < ct.length; off += 16) {
    inc32(counter);
    keystream.set(counter);
    _aesEncryptBlock(keystream, w, Nr);
    const n = Math.min(16, ct.length - off);
    for (let i = 0; i < n; i++) pt[off + i] = ct[off + i] ^ keystream[i];
  }

  return pt;
}

/** 便捷封装：加密并返回 {ciphertext, tag} */
function aesGcmEncrypt(key, iv, plaintext, aad) {
  const k = _toU8(key);
  if (k.length !== 16 && k.length !== 24 && k.length !== 32) throw new Error("BAD_AES_KEY_LENGTH");
  return _aesGcmEncrypt(k, _toU8(iv), plaintext, aad);
}

function aesGcmDecrypt(key, iv, ciphertext, tag, aad) {
  const k = _toU8(key);
  if (k.length !== 16 && k.length !== 24 && k.length !== 32) throw new Error("BAD_AES_KEY_LENGTH");
  return _aesGcmDecrypt(k, _toU8(iv), ciphertext, _toU8(tag), aad);
}

/* ═══════════════════════════ 安全上下文缺失的其它 API ═══════════════════════════ */

/**
 * `crypto.randomUUID()` 与 `crypto.subtle` 一样，**只在安全上下文存在**。
 * 在 HTTP + 局域网 IP 下它是 `undefined`，直接调用会抛
 *   TypeError: crypto.randomUUID is not a function
 *
 * 本项目在多处用它生成记录 id 与设备 id（点「新建」就挂），所以必须兜底。
 * 实现按 RFC 4122 version 4：取 16 随机字节，置版本位 4、变体位 10xxxxxx。
 */
function randomUUID() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(b);
  } else {
    // 极端兜底：没有任何 CSPRNG 时也不返回可预测序列，直接报错比静默降级安全
    throw new Error("NO_CSPRNG");
  }
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10
  const h = [];
  for (let i = 0; i < 256; i++) h.push((i + 0x100).toString(16).slice(1));
  return (
    h[b[0]] + h[b[1]] + h[b[2]] + h[b[3]] + "-" +
    h[b[4]] + h[b[5]] + "-" +
    h[b[6]] + h[b[7]] + "-" +
    h[b[8]] + h[b[9]] + "-" +
    h[b[10]] + h[b[11]] + h[b[12]] + h[b[13]] + h[b[14]] + h[b[15]]
  );
}

/* ═══════════════════════════ 导出 ═══════════════════════════ */

const SubtleShim = {
  available: true,
  sha256,
  sha1,
  hmac,
  pbkdf2,
  hkdf,
  aesGcmEncrypt,
  aesGcmDecrypt,
  randomUUID,
  _internal: { _ghash, _aesExpandKey, _aesEncryptBlock, _timingSafeEqual },
};

if (typeof globalThis !== "undefined") globalThis.SubtleShim = SubtleShim;

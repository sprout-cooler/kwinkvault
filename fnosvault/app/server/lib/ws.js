/**
 * 极简 WebSocket 服务（RFC 6455 子集，零第三方依赖）。
 *
 * 用途：保险库变更时广播「有变更」信号（只发 seq，不发数据）。
 * 客户端收到信号后按自己的 cursor 拉增量 —— 推送只做提醒，拉取才是兜底。
 *
 * 已支持：握手、文本帧、分片重组、ping/pong、close、125B/64KB/更长载荷。
 * 不支持：二进制帧、压缩扩展（permessage-deflate 不协商）。
 */

"use strict";

const crypto = require("node:crypto");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 64 * 1024;

function acceptKey(key) {
  return crypto.createHash("sha1").update(String(key) + GUID).digest("base64");
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WsConnection {
  constructor(socket, uid) {
    this.socket = socket;
    this.uid = uid;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.alive = true;
    this.lastPing = Date.now();

    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", () => {
      this.alive = false;
    });
    socket.on("close", () => {
      this.alive = false;
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) break;
      if (!this.handleFrame(frame)) return; // 连接已关闭
    }
  }

  tryParseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;

    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) {
        this.close(1009);
        return null;
      }
      len = Number(big);
      off = 10;
    }
    if (len > MAX_MESSAGE) {
      this.close(1009);
      return null;
    }

    const maskLen = masked ? 4 : 0;
    if (buf.length < off + maskLen + len) return null;

    let payload = buf.subarray(off + maskLen, off + maskLen + len);
    if (masked) {
      const mask = buf.subarray(off, off + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    }
    this.buffer = buf.subarray(off + maskLen + len);
    return { fin, opcode, payload };
  }

  handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case 0x0: // continuation
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragOpcode;
          this.fragments = [];
          this.fragOpcode = 0;
          if (op === 0x1) this.onText(full.toString("utf8"));
        }
        return true;
      case 0x1: // text
      case 0x2: // binary（按文本处理，协议里只用 JSON 文本）
        if (!fin) {
          this.fragments = [payload];
          this.fragOpcode = opcode;
          return true;
        }
        if (opcode === 0x1) this.onText(payload.toString("utf8"));
        return true;
      case 0x8: // close
        this.sendRaw(0x8, payload.subarray(0, 125));
        this.alive = false;
        try {
          this.socket.end();
        } catch (e) {
          /* ignore */
        }
        return false;
      case 0x9: // ping
        this.sendRaw(0xa, payload.subarray(0, 125));
        return true;
      case 0xa: // pong
        this.lastPing = Date.now();
        return true;
      default:
        this.close(1002);
        return false;
    }
  }

  onText(text) {
    // 客户端只允许发心跳；其他消息一律忽略（不接受客户端指令，避免注入面）
    if (text === "ping" || text === '{"type":"ping"}') {
      this.sendJson({ type: "pong" });
    }
  }

  sendRaw(opcode, payload) {
    if (!this.alive || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch (e) {
      this.alive = false;
    }
  }

  sendJson(obj) {
    this.sendRaw(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }

  close(code = 1000) {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(code, 0);
    this.sendRaw(0x8, b);
    this.alive = false;
    try {
      this.socket.end();
    } catch (e) {
      /* ignore */
    }
  }
}

class WsHub {
  constructor() {
    this.byUid = new Map(); // uid -> Set<WsConnection>
    this.heartbeat = setInterval(() => this.sweep(), 30000);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  handleUpgrade(req, socket, resolveIdentity, gatewayOnlyOk) {
    const identity = resolveIdentity(req);
    if (!identity) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
        "\r\n",
    );
    socket.setNoDelay(true);
    const conn = new WsConnection(socket, identity.uid);
    let set = this.byUid.get(identity.uid);
    if (!set) {
      set = new Set();
      this.byUid.set(identity.uid, set);
    }
    set.add(conn);
    socket.on("close", () => set.delete(conn));
    socket.on("error", () => set.delete(conn));
    conn.sendJson({ type: "hello", uid: identity.uid, serverTime: new Date().toISOString() });
  }

  /** 广播「有变更」。只发 seq，不推数据：客户端自行按 cursor 增量拉取。 */
  broadcast(uid, seq, origin) {
    const set = this.byUid.get(uid);
    if (!set || !set.size) return;
    const msg = { type: "changed", seq, origin: origin || "", serverTime: new Date().toISOString() };
    for (const conn of set) {
      if (conn.alive) conn.sendJson(msg);
    }
  }

  sweep() {
    const now = Date.now();
    for (const [uid, set] of this.byUid) {
      for (const conn of set) {
        if (!conn.alive || now - conn.lastPing > 120000) {
          conn.close(1001);
          set.delete(conn);
        }
      }
      if (!set.size) this.byUid.delete(uid);
    }
  }

  stop() {
    clearInterval(this.heartbeat);
    for (const set of this.byUid.values()) for (const c of set) c.close(1001);
    this.byUid.clear();
  }
}

module.exports = { WsHub, WsConnection };

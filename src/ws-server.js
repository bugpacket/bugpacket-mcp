// Minimal RFC 6455 WebSocket server (no dependencies).
//
// Only what the BugPacket bridge needs: text messages (possibly large,
// possibly fragmented), ping/pong, and close. Binds are the caller's
// responsibility — server.js binds 127.0.0.1 only.
"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { EventEmitter } = require("node:events");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

function acceptKey(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode; server frames are unmasked
  return Buffer.concat([header, data]);
}

class WsConnection extends EventEmitter {
  constructor(socket, request) {
    super();
    this.socket = socket;
    this.remoteAddress = request.socket.remoteAddress || "";
    this.origin = request.headers.origin || "";
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;

    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.emitClose());
    socket.on("error", () => this.emitClose());
  }

  emitClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  send(text) {
    if (this.closed) return false;
    try {
      this.socket.write(encodeFrame(0x1, text));
      return true;
    } catch {
      return false;
    }
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    try {
      const reasonBytes = Buffer.from(String(reason).slice(0, 100));
      const payload = Buffer.alloc(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch {
      try {
        this.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.emitClose();
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) return;
      this.handleFrame(frame);
      if (this.closed) return;
    }
  }

  // Returns {fin, opcode, payload} or null when more bytes are needed.
  tryParseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        this.close(1009, "message too large");
        return null;
      }
      length = Number(big);
      offset += 8;
    }
    if (length > MAX_MESSAGE_BYTES) {
      this.close(1009, "message too large");
      return null;
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return null;
    let payload = buf.subarray(offset, offset + length);
    this.buffer = buf.subarray(offset + length);
    if (maskKey) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i % 4];
      }
    }
    return { fin, opcode, payload };
  }

  handleFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) {
      // Close: echo and end.
      try {
        this.socket.write(encodeFrame(0x8, payload));
        this.socket.end();
      } catch {
        /* ignore */
      }
      this.emitClose();
      return;
    }
    if (opcode === 0x9) {
      // Ping -> pong with same payload.
      try {
        this.socket.write(encodeFrame(0xa, payload));
      } catch {
        /* ignore */
      }
      return;
    }
    if (opcode === 0xa) return; // pong
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      this.fragments.push(payload);
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > MAX_MESSAGE_BYTES) {
        this.close(1009, "message too large");
        return;
      }
      if (!fin) return;
      const message = Buffer.concat(this.fragments).toString("utf8");
      this.fragments = [];
      this.fragmentBytes = 0;
      this.emit("message", message);
      return;
    }
    this.close(1002, "unsupported opcode");
  }
}

// Creates an HTTP server that upgrades to WebSocket. onConnection(conn)
// fires per client. Caller decides bind address (must be 127.0.0.1).
function createWsServer(onConnection) {
  const server = http.createServer((req, res) => {
    res.writeHead(426, { "content-type": "text/plain" });
    res.end("BugPacket bridge: WebSocket only.\n");
  });
  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
        "\r\n"
    );
    socket.setNoDelay(true);
    onConnection(new WsConnection(socket, request));
  });
  return server;
}

module.exports = { createWsServer, MAX_MESSAGE_BYTES };

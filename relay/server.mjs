#!/usr/bin/env node
/**
 * Optional standalone zero-dependency Paseo-v2-compatible WebSocket relay server.
 * Forwards opaque E2EE frames between role=server and role=client sockets without
 * ever seeing plaintext conversation data, share IDs, or capability tokens.
 *
 * Usage:
 *   PORT=8787 node relay/server.mjs
 */
import { createHash } from "node:crypto";
import http from "node:http";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PORT = Number.parseInt(process.env.PORT ?? "8787", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

function createWs(socket, head) {
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  const listeners = { message: [], close: [] };

  const writeFrame = (opcode, payload) => {
    if (closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  const close = () => {
    if (closed) return;
    closed = true;
    try {
      socket.end();
    } catch {}
    for (const fn of listeners.close) fn();
  };

  const drain = () => {
    while (buf.length >= 2 && !closed) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (!masked) return close();
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        len = Number(buf.readBigUInt64BE(off));
        off += 8;
      }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      off += 4;
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) payload[i] = buf[off + i] ^ mask[i & 3];
      buf = buf.subarray(off + len);
      if (opcode === 0x8) return close();
      if (opcode === 0x9) writeFrame(0x0a, payload);
      else if (opcode === 0x1 || opcode === 0x2) {
        const text = payload.toString("utf8");
        for (const fn of listeners.message) fn(text);
      }
    }
  };

  socket.on("data", (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    drain();
  });
  socket.on("close", close);
  socket.on("error", close);
  if (buf.length) drain();

  return {
    send: (text) => writeFrame(0x1, Buffer.from(text, "utf8")),
    close,
    onMessage: (fn) => listeners.message.push(fn),
    onClose: (fn) => listeners.close.push(fn),
  };
}

const controls = new Map();
const pendingClients = new Map();
const buffered = new Map();

function bridge(a, b) {
  a.onMessage((m) => b.send(m));
  b.onMessage((m) => a.send(m));
  a.onClose(() => b.close());
  b.onClose(() => a.close());
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "paseo-context-share-relay" }));
});

server.on("upgrade", (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") return socket.destroy();
  const accept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const ws = createWs(socket, head);
  const url = new URL(req.url ?? "/ws", "http://localhost");
  const serverId = url.searchParams.get("serverId") ?? "";
  const role = url.searchParams.get("role") ?? "";
  const connectionId = url.searchParams.get("connectionId");

  if (!serverId) return ws.close();

  if (role === "server" && !connectionId) {
    controls.set(serverId, ws);
    ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
    ws.onMessage((raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {}
    });
    ws.onClose(() => {
      if (controls.get(serverId) === ws) controls.delete(serverId);
    });
    return;
  }

  if (!connectionId) return ws.close();
  const pairKey = `${serverId}:${connectionId}`;

  if (role === "client") {
    const ctrl = controls.get(serverId);
    if (!ctrl) return ws.close();
    pendingClients.set(pairKey, ws);
    buffered.set(pairKey, []);
    ws.onMessage((m) => buffered.get(pairKey)?.push(m));
    ws.onClose(() => {
      pendingClients.delete(pairKey);
      buffered.delete(pairKey);
      ctrl.send(JSON.stringify({ type: "disconnected", connectionId }));
    });
    ctrl.send(JSON.stringify({ type: "connected", connectionId }));
  } else if (role === "server") {
    const cli = pendingClients.get(pairKey);
    if (!cli) return ws.close();
    pendingClients.delete(pairKey);
    const msgs = buffered.get(pairKey) ?? [];
    buffered.delete(pairKey);
    bridge(cli, ws);
    for (const m of msgs) ws.send(m);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Paseo Context Share Relay listening on ws://${HOST}:${PORT}/ws`);
});

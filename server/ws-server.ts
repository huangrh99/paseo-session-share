import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import http, { type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB

export interface SimpleWebSocket {
  readonly readyState: "open" | "closing" | "closed";
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string) => void): () => void;
  onClose(listener: (code: number, reason: string) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
}

class ServerWebSocket extends EventEmitter implements SimpleWebSocket {
  private readonly socket: Duplex;
  private state: "open" | "closing" | "closed" = "open";
  private buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];
  private fragmentedSize = 0;

  constructor(socket: Duplex, initialData?: Buffer) {
    super();
    this.socket = socket;

    socket.on("data", (chunk: Buffer) => {
      if (this.state === "closed") return;
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.drainFrames();
    });

    socket.on("error", (err: Error) => {
      this.emit("error", err);
    });

    socket.on("close", () => {
      if (this.state !== "closed") {
        this.state = "closed";
        this.emit("close", 1006, "Socket closed");
      }
    });

    if (initialData && initialData.length > 0) {
      this.buffer = Buffer.from(initialData);
      this.drainFrames();
    }
  }

  get readyState(): "open" | "closing" | "closed" {
    return this.state;
  }

  send(data: string): void {
    if (this.state !== "open") return;
    const payload = Buffer.from(data, "utf8");
    this.writeFrame(0x1, payload);
  }

  close(code = 1000, reason = ""): void {
    if (this.state === "closed") return;
    const prevState = this.state;
    this.state = "closing";
    if (prevState === "open") {
      const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.writeFrame(0x8, payload);
      } catch {
        // ignore write errors during close
      }
    }
    this.state = "closed";
    this.socket.end();
    this.emit("close", code, reason);
  }

  onMessage(listener: (data: string) => void): () => void {
    this.on("message", listener);
    return () => this.off("message", listener);
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    this.on("close", listener);
    return () => this.off("close", listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.on("error", listener);
    return () => this.off("error", listener);
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  private drainFrames(): void {
    while (this.buffer.length >= 2 && this.state === "open") {
      const firstByte = this.buffer[0]!;
      const secondByte = this.buffer[1]!;
      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, "Payload too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Payload too large");
        return;
      }

      const totalLength = offset + 4 + payloadLen;
      if (this.buffer.length < totalLength) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      const maskedPayload = this.buffer.subarray(offset, offset + payloadLen);
      const payload = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }

      this.buffer = this.buffer.subarray(totalLength);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      // Close frame
      let code = 1000;
      let reason = "";
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString("utf8");
      }
      this.close(code, reason);
      return;
    }

    if (opcode === 0x9) {
      // Ping -> Pong
      this.writeFrame(0x0a, payload);
      return;
    }

    if (opcode === 0x0a) {
      // Pong
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emit("message", payload.toString("utf8"));
      } else {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
        this.fragmentedSize = payload.length;
      }
      return;
    }

    if (opcode === 0x0 && this.fragmentedOpcode !== null) {
      this.fragmentedSize += payload.length;
      if (this.fragmentedSize > MAX_PAYLOAD_BYTES) {
        this.close(1009, "Fragmented payload too large");
        return;
      }
      this.fragmentedChunks.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragmentedChunks);
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        this.fragmentedSize = 0;
        this.emit("message", combined.toString("utf8"));
      }
    }
  }
}

export function adaptNativeWebSocket(ws: WebSocket): SimpleWebSocket {
  const emitter = new EventEmitter();
  let state: "open" | "closing" | "closed" =
    ws.readyState === ws.OPEN ? "open" : ws.readyState === ws.CLOSING ? "closing" : "closed";

  ws.addEventListener("open", () => {
    state = "open";
  });

  ws.addEventListener("message", (event) => {
    const raw = event.data;
    if (typeof raw === "string") {
      emitter.emit("message", raw);
    } else if (raw instanceof ArrayBuffer) {
      emitter.emit("message", Buffer.from(raw).toString("utf8"));
    } else if (ArrayBuffer.isView(raw)) {
      emitter.emit(
        "message",
        Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8"),
      );
    }
  });

  ws.addEventListener("close", (event) => {
    state = "closed";
    emitter.emit("close", event.code || 1000, event.reason || "");
  });

  ws.addEventListener("error", () => {
    emitter.emit("error", new Error("WebSocket error"));
  });

  return {
    get readyState() {
      if (ws.readyState === ws.OPEN) return "open";
      if (ws.readyState === ws.CLOSING) return "closing";
      return state === "open" ? "open" : "closed";
    },
    send(data: string) {
      if (ws.readyState === ws.OPEN) {
        ws.send(data);
      }
    },
    close(code = 1000, reason = "") {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        state = "closing";
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    },
    onMessage(listener) {
      emitter.on("message", listener);
      return () => emitter.off("message", listener);
    },
    onClose(listener) {
      emitter.on("close", listener);
      return () => emitter.off("close", listener);
    },
    onError(listener) {
      emitter.on("error", listener);
      return () => emitter.off("error", listener);
    },
  };
}

export function openNativeWebSocket(url: string, timeoutMs = 8000): Promise<SimpleWebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error(`WebSocket connection timed out after ${timeoutMs}ms: ${url}`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(adaptNativeWebSocket(ws));
    });

    ws.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to connect WebSocket: ${url}`));
    });

    ws.addEventListener("close", (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`WebSocket closed before opening (${event.code}): ${event.reason || url}`));
    });
  });
}

export interface DirectWsServerOptions {
  host: string;
  port: number;
  onConnection: (ws: SimpleWebSocket, req: IncomingMessage) => void;
}

export interface DirectWsServer {
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

export async function startDirectWsServer(options: DirectWsServerOptions): Promise<DirectWsServer> {
  const server: Server = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "paseo-context-share", version: 1 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const sockets = new Set<ServerWebSocket>();

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const key = req.headers["sec-websocket-key"];
    const upgrade = req.headers.upgrade?.toLowerCase();
    if (typeof key !== "string" || upgrade !== "websocket") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1")
      .update(`${key}${WS_MAGIC_GUID}`, "utf8")
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const ws = new ServerWebSocket(socket, head);
    sockets.add(ws);
    ws.onClose(() => {
      sockets.delete(ws);
    });
    options.onConnection(ws, req);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port, options.host);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : options.port;

  return {
    port: actualPort,
    host: options.host,
    async close() {
      for (const ws of sockets) {
        ws.close(1001, "Server shutting down");
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

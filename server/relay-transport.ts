import { randomUUID } from "node:crypto";
import { openNativeWebSocket, type SimpleWebSocket } from "./ws-server";

export type RelayStatus = "idle" | "connecting" | "connected" | "error";

export interface RelayTransportOptions {
  endpoint: string;
  useTls: boolean;
  serverId: string;
  onDataSocket: (ws: SimpleWebSocket, connectionId: string) => void;
  onStatusChange?: (status: RelayStatus, error: string | null) => void;
}

export interface RelayTransportHandle {
  stop(): Promise<void>;
  getStatus(): { status: RelayStatus; error: string | null };
}

export function buildRelayUrl(params: {
  endpoint: string;
  useTls: boolean;
  serverId: string;
  role: "server" | "client";
  connectionId?: string;
}): string {
  const protocol = params.useTls ? "wss" : "ws";
  const url = new URL(`${protocol}://${params.endpoint}/ws`);
  url.searchParams.set("serverId", params.serverId);
  url.searchParams.set("role", params.role);
  url.searchParams.set("v", "2");
  if (params.connectionId) {
    url.searchParams.set("connectionId", params.connectionId);
  }
  return url.toString();
}

export function startRelayServerTransport(options: RelayTransportOptions): RelayTransportHandle {
  let stopped = false;
  let status: RelayStatus = "connecting";
  let lastError: string | null = null;
  let controlWs: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectAttempt = 0;
  const dataSockets = new Map<string, SimpleWebSocket>();

  const setStatus = (next: RelayStatus, error: string | null = null) => {
    status = next;
    lastError = error;
    options.onStatusChange?.(status, lastError);
  };

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const scheduleReconnect = (reason: string) => {
    if (stopped) return;
    if (reconnectTimer) return;
    reconnectAttempt += 1;
    const delayMs = Math.min(30_000, 1000 * Math.pow(1.6, Math.min(reconnectAttempt, 8)));
    setStatus("error", reason);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectControl();
    }, delayMs);
  };

  const ensureDataSocket = async (connectionId: string) => {
    if (stopped || !connectionId || dataSockets.has(connectionId)) return;
    const url = buildRelayUrl({
      endpoint: options.endpoint,
      useTls: options.useTls,
      serverId: options.serverId,
      role: "server",
      connectionId,
    });
    try {
      const ws = await openNativeWebSocket(url, 12_000);
      if (stopped) {
        ws.close(1001, "Stopped");
        return;
      }
      dataSockets.set(connectionId, ws);
      ws.onClose(() => {
        if (dataSockets.get(connectionId) === ws) {
          dataSockets.delete(connectionId);
        }
      });
      options.onDataSocket(ws, connectionId);
    } catch {
      // Peer disconnected or relay timed out; control channel will manage future peers
    }
  };

  const connectControl = () => {
    if (stopped) return;
    setStatus("connecting", null);
    const url = buildRelayUrl({
      endpoint: options.endpoint,
      useTls: options.useTls,
      serverId: options.serverId,
      role: "server",
    });

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      scheduleReconnect(error instanceof Error ? error.message : String(error));
      return;
    }

    controlWs = ws;

    ws.addEventListener("open", () => {
      if (controlWs !== ws || stopped) return;
      reconnectAttempt = 0;
      setStatus("connected", null);
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => {
        if (controlWs === ws && ws.readyState === ws.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          } catch {
            // ignore
          }
        }
      }, 15_000);
    });

    ws.addEventListener("message", (event) => {
      if (controlWs !== ws || stopped) return;
      if (typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "ping") {
        try {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        } catch {
          // ignore
        }
        return;
      }
      if (msg.type === "sync" && Array.isArray(msg.connectionIds)) {
        for (const id of msg.connectionIds) {
          if (typeof id === "string" && id.trim()) {
            void ensureDataSocket(id.trim());
          }
        }
        return;
      }
      if (msg.type === "connected" && typeof msg.connectionId === "string" && msg.connectionId.trim()) {
        void ensureDataSocket(msg.connectionId.trim());
        return;
      }
      if (msg.type === "disconnected" && typeof msg.connectionId === "string") {
        const existing = dataSockets.get(msg.connectionId.trim());
        if (existing) {
          existing.close(1001, "Peer disconnected");
          dataSockets.delete(msg.connectionId.trim());
        }
      }
    });

    ws.addEventListener("close", (event) => {
      if (controlWs !== ws) return;
      controlWs = null;
      clearTimers();
      if (!stopped) {
        scheduleReconnect(`Relay disconnected (${event.code}${event.reason ? `: ${event.reason}` : ""})`);
      }
    });

    ws.addEventListener("error", () => {
      if (controlWs !== ws || stopped) return;
      lastError = "Relay WebSocket error";
    });
  };

  connectControl();

  return {
    getStatus() {
      return { status, error: lastError };
    },
    async stop() {
      stopped = true;
      clearTimers();
      if (controlWs) {
        try {
          controlWs.close(1000, "Gateway stopped");
        } catch {
          // ignore
        }
        controlWs = null;
      }
      for (const ws of dataSockets.values()) {
        ws.close(1001, "Gateway stopped");
      }
      dataSockets.clear();
      setStatus("idle", null);
    },
  };
}

export async function openRelayClientSocket(params: {
  endpoint: string;
  useTls: boolean;
  serverId: string;
  timeoutMs?: number;
}): Promise<SimpleWebSocket> {
  const url = buildRelayUrl({
    endpoint: params.endpoint,
    useTls: params.useTls,
    serverId: params.serverId,
    role: "client",
    connectionId: randomUUID(),
  });
  return openNativeWebSocket(url, params.timeoutMs ?? 10_000);
}

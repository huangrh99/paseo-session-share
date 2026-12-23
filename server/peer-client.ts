import { randomUUID } from "node:crypto";
import type {
  ImportedPeerSummary,
  PeerWatchEvent,
  SharedConversationMeta,
  SharedTimelineCursor,
  SharedTimelineEntry,
  SharedTimelinePage,
} from "../shared/protocol";
import {
  deriveSessionKeys,
  E2eeChannelCipher,
  encryptAuthPayload,
  generateEphemeralKeyPair,
  generateRandomNonce,
} from "./crypto";
import { openRelayClientSocket } from "./relay-transport";
import { ContextShareStore, type StoredPeer } from "./store";
import {
  WireAgentSendResultSchema,
  WireEventSchema,
  WireMetaGetResultSchema,
  WirePermissionRespondResultSchema,
  WireResponseSchema,
  WireTimelineGetResultSchema,
  WireWelcomeSchema,
  type WireEvent,
  type WireMethod,
} from "./wire";
import { openNativeWebSocket, type SimpleWebSocket } from "./ws-server";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemoteShareConnection {
  readonly transportUsed: "direct" | "relay";
  private readonly ws: SimpleWebSocket;
  private readonly cipher: E2eeChannelCipher;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(event: WireEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closed = false;
  latestMeta: SharedConversationMeta;

  private constructor(
    ws: SimpleWebSocket,
    cipher: E2eeChannelCipher,
    transportUsed: "direct" | "relay",
    initialMeta: SharedConversationMeta,
  ) {
    this.ws = ws;
    this.cipher = cipher;
    this.transportUsed = transportUsed;
    this.latestMeta = initialMeta;

    ws.onMessage((raw) => {
      this.handleWireMessage(raw);
    });
    ws.onClose((code, reason) => {
      this.handleClosed(reason || `Connection closed (${code})`);
    });
    ws.onError((err) => {
      this.handleClosed(err.message);
    });
  }

  static async connect(
    peer: Pick<StoredPeer, "shareId" | "token" | "hostPublicKey" | "endpoints">,
    peerName: string,
  ): Promise<RemoteShareConnection> {
    let ws: SimpleWebSocket | null = null;
    let transportUsed: "direct" | "relay" = "direct";
    const errors: string[] = [];

    if (peer.endpoints.direct) {
      try {
        ws = await openNativeWebSocket(peer.endpoints.direct, 3_500);
        transportUsed = "direct";
      } catch (err) {
        errors.push(`direct: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!ws && peer.endpoints.relay) {
      try {
        ws = await openRelayClientSocket({
          endpoint: peer.endpoints.relay.endpoint,
          useTls: peer.endpoints.relay.useTls,
          serverId: peer.endpoints.relay.serverId,
          timeoutMs: 10_000,
        });
        transportUsed = "relay";
      } catch (err) {
        errors.push(`relay: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!ws) {
      throw new Error(`Unable to connect to shared host (${errors.join("; ") || "no endpoints"})`);
    }

    const ephemeral = generateEphemeralKeyPair();
    const clientNonce = generateRandomNonce(16);
    const keys = deriveSessionKeys(ephemeral.privateKey, peer.hostPublicKey, clientNonce);
    const authCiphertext = encryptAuthPayload(keys.c2sKey, {
      shareId: peer.shareId,
      token: peer.token,
      peerName,
    });
    const cipher = new E2eeChannelCipher("client", keys);

    const welcomeMeta = await new Promise<SharedConversationMeta>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws!.close(4000, "Welcome timeout");
        reject(new Error("Timed out waiting for host handshake response"));
      }, 10_000);

      const offMsg = ws!.onMessage((raw) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offMsg();
        offClose();
        offError();
        try {
          const decoded = cipher.decryptJson<unknown>(raw);
          const welcome = WireWelcomeSchema.parse(decoded);
          resolve(welcome.meta);
        } catch (err) {
          ws!.close(4002, "Invalid welcome");
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      const offClose = ws!.onClose((code, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offMsg();
        offClose();
        offError();
        reject(new Error(reason || `Host rejected connection (${code})`));
      });

      const offError = ws!.onError((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offMsg();
        offClose();
        offError();
        reject(err);
      });

      ws!.send(
        JSON.stringify({
          type: "hello",
          v: 1,
          clientPublicKey: ephemeral.publicKeyB64Url,
          clientNonce,
          authCiphertext,
        }),
      );
    });

    return new RemoteShareConnection(ws, cipher, transportUsed, welcomeMeta);
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === "open";
  }

  onEvent(listener: (event: WireEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async request<T>(method: WireMethod, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.isOpen) {
      throw new Error("Remote share connection is closed");
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Remote request timed out: ${method}`));
      }, 15_000);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.ws.send(
          this.cipher.encryptJson({
            type: "request",
            id,
            method,
            params,
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getMeta(): Promise<SharedConversationMeta> {
    const raw = await this.request<unknown>("meta.get");
    const meta = WireMetaGetResultSchema.parse(raw);
    this.latestMeta = meta;
    return meta;
  }

  async getTimeline(options?: {
    limit?: number;
    direction?: "tail" | "before" | "after";
    cursor?: SharedTimelineCursor;
  }): Promise<SharedTimelinePage> {
    const raw = await this.request<unknown>("timeline.get", {
      limit: options?.limit ?? 40,
      direction: options?.direction ?? "tail",
      ...(options?.cursor ? { cursor: options.cursor } : {}),
    });
    return WireTimelineGetResultSchema.parse(raw);
  }

  async subscribeTimeline(): Promise<void> {
    await this.request("timeline.subscribe");
  }

  async unsubscribeTimeline(): Promise<void> {
    if (!this.isOpen) return;
    await this.request("timeline.unsubscribe").catch(() => undefined);
  }

  async sendMessage(
    text: string,
    activeTurnBehavior?: "queue" | "steer" | "interrupt",
  ): Promise<{ accepted: boolean; appliedBehavior: "queue" | "steer" | "interrupt" }> {
    const raw = await this.request<unknown>("agent.send", {
      text,
      ...(activeTurnBehavior ? { activeTurnBehavior } : {}),
    });
    return WireAgentSendResultSchema.parse(raw);
  }

  async respondPermission(
    requestId: string,
    behavior: "allow" | "deny",
    message?: string,
  ): Promise<{ resolved: boolean }> {
    const raw = await this.request<unknown>("permission.respond", {
      requestId,
      behavior,
      ...(message ? { message } : {}),
    });
    return WirePermissionRespondResultSchema.parse(raw);
  }

  close(code = 1000, reason = "Client closing"): void {
    if (this.closed) return;
    this.ws.close(code, reason);
    this.handleClosed(reason);
  }

  private handleWireMessage(raw: string): void {
    let decoded: unknown;
    try {
      decoded = this.cipher.decryptJson<unknown>(raw);
    } catch (err) {
      this.close(4002, err instanceof Error ? err.message : "Decryption failed");
      return;
    }

    const resp = WireResponseSchema.safeParse(decoded);
    if (resp.success) {
      const pending = this.pending.get(resp.data.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(resp.data.id);
      if (resp.data.ok) {
        pending.resolve(resp.data.result);
      } else {
        pending.reject(new Error(`[${resp.data.code}] ${resp.data.error}`));
      }
      return;
    }

    const ev = WireEventSchema.safeParse(decoded);
    if (ev.success) {
      if (ev.data.event === "meta.update") {
        this.latestMeta = ev.data.meta;
      }
      for (const listener of this.eventListeners) {
        listener(ev.data);
      }
    }
  }

  private handleClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
      this.pending.delete(id);
    }
    for (const listener of this.closeListeners) {
      listener(reason);
    }
  }
}

interface PeerRuntimeState {
  connection: RemoteShareConnection | null;
  status: ImportedPeerSummary["connectionStatus"];
  transportUsed: ImportedPeerSummary["transportUsed"];
  lastError: string | null;
  cachedEntries: SharedTimelineEntry[];
  cachedMeta: SharedConversationMeta | null;
}

export class PeerConnectionManager {
  private readonly store: ContextShareStore;
  private readonly getPeerName: () => string;
  private readonly runtimes = new Map<string, PeerRuntimeState>();

  constructor(store: ContextShareStore, getPeerName: () => string) {
    this.store = store;
    this.getPeerName = getPeerName;
  }

  listPeerSummaries(): ImportedPeerSummary[] {
    return this.store.listPeers().map((peer) => {
      const rt = this.runtimes.get(peer.id);
      return this.store.toPeerSummary(peer, {
        connectionStatus: rt?.status ?? "disconnected",
        transportUsed: rt?.transportUsed ?? null,
        lastError: rt?.lastError ?? null,
      });
    });
  }

  getCachedSnapshot(peerId: string): {
    meta: SharedConversationMeta | null;
    entries: SharedTimelineEntry[];
  } {
    const rt = this.runtimes.get(peerId);
    return {
      meta: rt?.cachedMeta ?? null,
      entries: rt?.cachedEntries ?? [],
    };
  }

  async ensureConnected(peerId: string): Promise<RemoteShareConnection> {
    const peer = this.store.getPeer(peerId);
    if (!peer) throw new Error(`Shared peer not found: ${peerId}`);

    let rt = this.runtimes.get(peer.id);
    if (!rt) {
      rt = {
        connection: null,
        status: "disconnected",
        transportUsed: null,
        lastError: null,
        cachedEntries: [],
        cachedMeta: null,
      };
      this.runtimes.set(peer.id, rt);
    }

    if (rt.connection?.isOpen) {
      return rt.connection;
    }

    rt.status = "connecting";
    rt.lastError = null;
    try {
      const conn = await RemoteShareConnection.connect(peer, this.getPeerName());
      rt.connection = conn;
      rt.status = "connected";
      rt.transportUsed = conn.transportUsed;
      rt.cachedMeta = conn.latestMeta;
      await this.store.updatePeerMetadata(peer.id, {
        title: conn.latestMeta.title,
        hostLabel: conn.latestMeta.hostLabel,
        mode: conn.latestMeta.mode,
        allowPermissions: conn.latestMeta.allowPermissions,
        allowInterrupt: conn.latestMeta.allowInterrupt,
        lastSyncedAt: new Date().toISOString(),
      });

      conn.onClose((reason) => {
        if (rt!.connection === conn) {
          rt!.connection = null;
          rt!.status = "disconnected";
          rt!.lastError = reason;
        }
      });

      return conn;
    } catch (err) {
      rt.connection = null;
      rt.status = "error";
      rt.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async readPeer(
    peerId: string,
    options?: {
      limit?: number;
      direction?: "tail" | "before" | "after";
      cursor?: SharedTimelineCursor;
    },
  ): Promise<{
    meta: SharedConversationMeta;
    timeline: SharedTimelinePage;
    transportUsed: "direct" | "relay" | null;
  }> {
    const conn = await this.ensureConnected(peerId);
    const [meta, timeline] = await Promise.all([conn.getMeta(), conn.getTimeline(options)]);
    const peer = this.store.getPeer(peerId);
    if (peer) {
      const rt = this.runtimes.get(peer.id);
      if (rt) {
        rt.cachedMeta = meta;
        if (!options?.cursor || options.direction === "tail") {
          rt.cachedEntries = timeline.entries;
        }
      }
      await this.store.updatePeerMetadata(peer.id, {
        title: meta.title,
        hostLabel: meta.hostLabel,
        mode: meta.mode,
        allowPermissions: meta.allowPermissions,
        allowInterrupt: meta.allowInterrupt,
        lastSyncedAt: new Date().toISOString(),
      });
    }
    return {
      meta,
      timeline,
      transportUsed: conn.transportUsed,
    };
  }

  async sendMessage(
    peerId: string,
    text: string,
    activeTurnBehavior?: "queue" | "steer" | "interrupt",
  ): Promise<{ accepted: boolean; appliedBehavior: "queue" | "steer" | "interrupt" }> {
    const conn = await this.ensureConnected(peerId);
    return conn.sendMessage(text, activeTurnBehavior);
  }

  async respondPermission(
    peerId: string,
    requestId: string,
    behavior: "allow" | "deny",
    message?: string,
  ): Promise<{ resolved: boolean }> {
    const conn = await this.ensureConnected(peerId);
    return conn.respondPermission(requestId, behavior, message);
  }

  async watchPeer(
    peerId: string,
    limit: number,
    onEvent: (event: PeerWatchEvent) => void | Promise<void>,
  ): Promise<() => void> {
    await onEvent({
      type: "status",
      connectionStatus: "connecting",
      transportUsed: null,
      error: null,
    });

    const conn = await this.ensureConnected(peerId);
    const [meta, timeline] = await Promise.all([conn.getMeta(), conn.getTimeline({ limit })]);

    const peer = this.store.getPeer(peerId);
    const rt = peer ? this.runtimes.get(peer.id) : undefined;
    if (rt) {
      rt.cachedMeta = meta;
      rt.cachedEntries = timeline.entries;
    }

    await onEvent({
      type: "snapshot",
      meta,
      timeline,
      transportUsed: conn.transportUsed,
    });

    await conn.subscribeTimeline();

    const offEvent = conn.onEvent((ev) => {
      if (ev.event === "timeline.entry") {
        if (rt) {
          const idx = rt.cachedEntries.findIndex((e) => e.id === ev.entry.id);
          if (idx >= 0) {
            rt.cachedEntries[idx] = ev.entry;
          } else {
            rt.cachedEntries = [...rt.cachedEntries, ev.entry].slice(-120);
          }
        }
        void onEvent({ type: "entry", entry: ev.entry });
      } else if (ev.event === "meta.update") {
        if (rt) rt.cachedMeta = ev.meta;
        if (peer) {
          void this.store.updatePeerMetadata(peer.id, {
            title: ev.meta.title,
            hostLabel: ev.meta.hostLabel,
            mode: ev.meta.mode,
            allowPermissions: ev.meta.allowPermissions,
            allowInterrupt: ev.meta.allowInterrupt,
            lastSyncedAt: new Date().toISOString(),
          });
        }
        void onEvent({ type: "meta", meta: ev.meta });
      } else if (ev.event === "revoked") {
        void onEvent({
          type: "status",
          connectionStatus: "error",
          transportUsed: conn.transportUsed,
          error: ev.reason,
        });
      }
    });

    const offClose = conn.onClose((reason) => {
      void onEvent({
        type: "status",
        connectionStatus: "disconnected",
        transportUsed: conn.transportUsed,
        error: reason,
      });
    });

    return () => {
      offEvent();
      offClose();
      void conn.unsubscribeTimeline();
    };
  }

  disconnectPeer(peerId: string): void {
    const rt = this.runtimes.get(peerId);
    if (!rt) return;
    rt.connection?.close(1000, "Peer removed");
    rt.connection = null;
    this.runtimes.delete(peerId);
  }

  closeAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.connection?.close(1001, "Plugin stopping");
      rt.connection = null;
    }
    this.runtimes.clear();
  }
}

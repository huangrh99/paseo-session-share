import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import os from "node:os";

type PaseoApi = PluginHandlerContext["paseo"];
import type {
  GatewayStatus,
  ShareEndpoints,
  SharedConversationMeta,
  SharedPermissionRequest,
  SharedTimelinePage,
} from "../shared/protocol";
import type { ContextShareSettings } from "../shared/settings";
import {
  decryptAuthPayload,
  deriveSessionKeys,
  E2eeChannelCipher,
  importPrivateKeyPem,
  verifyTokenHash,
} from "./crypto";
import {
  startRelayServerTransport,
  type RelayStatus,
  type RelayTransportHandle,
} from "./relay-transport";
import { sanitizeTimelineEntry } from "./sanitizer";
import { ContextShareStore, getShareLifecycleStatus, type StoredShare } from "./store";
import {
  WireAgentSendParamsSchema,
  WireAuthPayloadSchema,
  WireHelloSchema,
  WirePermissionRespondParamsSchema,
  WireRequestSchema,
  WireTimelineGetParamsSchema,
  type WireEvent,
  type WireRequest,
  type WireResponse,
} from "./wire";
import { startDirectWsServer, type DirectWsServer, type SimpleWebSocket } from "./ws-server";

interface ActivePeerSession {
  readonly sessionId: string;
  readonly shareId: string;
  readonly peerName: string;
  readonly transport: "direct" | "relay";
  readonly ws: SimpleWebSocket;
  readonly cipher: E2eeChannelCipher;
  unsubscribeTimeline: (() => void) | null;
  unsubscribeAgent: (() => void) | null;
}

function detectLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        ips.push(entry.address);
      }
    }
  }
  return ips;
}

export class ScopedContextGateway {
  private readonly paseo: PaseoApi;
  private readonly store: ContextShareStore;
  private settings: ContextShareSettings;
  private directServer: DirectWsServer | null = null;
  private relayTransport: RelayTransportHandle | null = null;
  private relayStatus: RelayStatus = "idle";
  private relayError: string | null = null;
  private readonly sessions = new Map<string, ActivePeerSession>();
  private sessionSeq = 0;
  private stopped = false;

  constructor(paseo: PaseoApi, store: ContextShareStore, settings: ContextShareSettings) {
    this.paseo = paseo;
    this.store = store;
    this.settings = settings;
  }

  getDisplayName(): string {
    return this.settings.displayName.trim() || os.hostname() || "Paseo Host";
  }

  async applySettings(next: ContextShareSettings): Promise<void> {
    const prev = this.settings;
    this.settings = next;
    if (this.stopped) return;

    const directChanged =
      prev.directEnabled !== next.directEnabled ||
      prev.listenHost !== next.listenHost ||
      prev.listenPort !== next.listenPort;
    if (directChanged || (next.directEnabled && !this.directServer)) {
      await this.restartDirectServer();
    }

    const relayChanged =
      prev.relayEnabled !== next.relayEnabled ||
      prev.relayEndpoint !== next.relayEndpoint ||
      prev.relayUseTls !== next.relayUseTls;
    if (relayChanged) {
      await this.stopRelay();
    }
    this.syncRelayLifecycle();
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    if (this.settings.directEnabled) {
      await this.restartDirectServer();
    }
    this.syncRelayLifecycle();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const session of [...this.sessions.values()]) {
      this.cleanupSession(session, 1001, "Gateway stopped");
    }
    await this.stopRelay();
    if (this.directServer) {
      await this.directServer.close();
      this.directServer = null;
    }
  }

  syncRelayLifecycle(): void {
    if (this.stopped) return;
    const shouldRun = this.settings.relayEnabled && this.store.hasActiveShares();
    if (shouldRun && !this.relayTransport) {
      this.relayTransport = startRelayServerTransport({
        endpoint: this.settings.relayEndpoint,
        useTls: this.settings.relayUseTls,
        serverId: this.store.gatewayId,
        onDataSocket: (ws) => {
          this.attachSocket(ws, "relay");
        },
        onStatusChange: (status, error) => {
          this.relayStatus = status;
          this.relayError = error;
        },
      });
    } else if (!shouldRun && this.relayTransport) {
      void this.stopRelay();
    }
  }

  getEndpoints(): ShareEndpoints {
    const directUrls = this.getDirectUrls();
    return {
      ...(directUrls[0] ? { direct: directUrls[0] } : {}),
      ...(this.settings.relayEnabled
        ? {
            relay: {
              endpoint: this.settings.relayEndpoint,
              useTls: this.settings.relayUseTls,
              serverId: this.store.gatewayId,
            },
          }
        : {}),
    };
  }

  getDirectUrls(): string[] {
    if (!this.settings.directEnabled || !this.directServer) return [];
    const custom = this.settings.publicDirectUrl.trim();
    if (custom) {
      const normalized = custom.endsWith("/ws") ? custom : `${custom.replace(/\/+$/, "")}/ws`;
      return [normalized];
    }
    const port = this.directServer.port;
    const host = this.directServer.host;
    if (host !== "0.0.0.0" && host !== "::") {
      const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      return [`ws://${formatted}:${port}/ws`];
    }
    const lanIps = detectLanIpv4Addresses();
    if (lanIps.length > 0) {
      return lanIps.map((ip) => `ws://${ip}:${port}/ws`);
    }
    return [`ws://127.0.0.1:${port}/ws`];
  }

  getStatus(): GatewayStatus {
    const directUrls = this.getDirectUrls();
    return {
      gatewayId: this.store.gatewayId,
      displayName: this.getDisplayName(),
      directEnabled: this.settings.directEnabled,
      directListening: this.directServer !== null,
      directUrl: directUrls[0] ?? null,
      directUrls,
      relayEnabled: this.settings.relayEnabled,
      relayEndpoint: this.settings.relayEndpoint,
      relayStatus: this.relayTransport ? this.relayStatus : "idle",
      relayError: this.relayTransport ? this.relayError : null,
      activeSharesCount: this.store.countActiveShares(),
      connectedPeersCount: this.sessions.size,
      importedPeersCount: this.store.listPeers().length,
    };
  }

  countActivePeersForShare(shareId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.shareId === shareId) count += 1;
    }
    return count;
  }

  async notifyShareUpdated(shareId: string): Promise<void> {
    const share = this.store.getShare(shareId);
    if (!share) return;
    if (getShareLifecycleStatus(share) !== "active") {
      await this.disconnectShare(shareId, "Share is no longer active");
      return;
    }
    const targets = [...this.sessions.values()].filter((s) => s.shareId === shareId);
    if (targets.length === 0) return;
    const meta = await this.buildSharedMeta(share);
    for (const session of targets) {
      this.sendEncryptedEvent(session, {
        type: "event",
        event: "meta.update",
        meta,
      });
    }
  }

  async disconnectShare(shareId: string, reason = "Share revoked by host"): Promise<void> {
    const targets = [...this.sessions.values()].filter((s) => s.shareId === shareId);
    for (const session of targets) {
      this.sendEncryptedEvent(session, {
        type: "event",
        event: "revoked",
        reason,
      });
      this.cleanupSession(session, 4003, reason);
    }
    this.syncRelayLifecycle();
  }

  attachSocket(ws: SimpleWebSocket, transport: "direct" | "relay"): void {
    const privateKey = importPrivateKeyPem(this.store.keyPair.privateKeyPem);
    let authenticated: ActivePeerSession | null = null;

    const handshakeTimeout = setTimeout(() => {
      if (!authenticated) {
        ws.close(4000, "Handshake timeout");
      }
    }, 10_000);

    const handleHello = async (raw: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ws.close(4001, "Invalid handshake JSON");
        return;
      }

      const hello = WireHelloSchema.safeParse(parsed);
      if (!hello.success) {
        ws.close(4001, "Invalid handshake message");
        return;
      }

      let cipher: E2eeChannelCipher;
      let authPayload: { shareId: string; token: string; peerName: string };
      try {
        const keys = deriveSessionKeys(
          privateKey,
          hello.data.clientPublicKey,
          hello.data.clientNonce,
        );
        const rawAuth = decryptAuthPayload<unknown>(keys.c2sKey, hello.data.authCiphertext);
        const parsedAuth = WireAuthPayloadSchema.safeParse(rawAuth);
        if (!parsedAuth.success) {
          ws.close(4001, "Invalid auth payload");
          return;
        }
        authPayload = parsedAuth.data;
        cipher = new E2eeChannelCipher("server", keys);
      } catch {
        ws.close(4001, "Handshake decryption failed");
        return;
      }

      const share = this.store.getShare(authPayload.shareId);
      if (
        !share ||
        getShareLifecycleStatus(share) !== "active" ||
        !verifyTokenHash(authPayload.token, share.tokenHash)
      ) {
        void this.store.recordAudit({
          shareId: share?.shareId ?? authPayload.shareId,
          peerName: authPayload.peerName,
          action: "auth_failed",
          detail: !share
            ? "unknown share"
            : getShareLifecycleStatus(share) !== "active"
              ? getShareLifecycleStatus(share)
              : "invalid token",
        });
        ws.close(4001, "Unauthorized or expired share");
        return;
      }

      clearTimeout(handshakeTimeout);
      const sessionId = `sess_${++this.sessionSeq}`;
      const session: ActivePeerSession = {
        sessionId,
        shareId: share.shareId,
        peerName: authPayload.peerName,
        transport,
        ws,
        cipher,
        unsubscribeTimeline: null,
        unsubscribeAgent: null,
      };
      authenticated = session;
      this.sessions.set(sessionId, session);

      await this.store.incrementAccess(share.shareId);
      await this.store.recordAudit({
        shareId: share.shareId,
        peerName: session.peerName,
        action: "connect",
        detail: `transport=${transport}`,
      });

      const meta = await this.buildSharedMeta(share);
      ws.send(
        cipher.encryptJson({
          type: "welcome",
          v: 1,
          meta,
        }),
      );
    };

    const handleEncryptedMessage = async (session: ActivePeerSession, raw: string) => {
      let decoded: unknown;
      try {
        decoded = session.cipher.decryptJson(raw);
      } catch {
        this.cleanupSession(session, 4002, "Decryption or sequence error");
        return;
      }

      const parsed = WireRequestSchema.safeParse(decoded);
      if (!parsed.success) {
        this.cleanupSession(session, 4002, "Malformed request");
        return;
      }

      await this.dispatchRequest(session, parsed.data);
    };

    ws.onMessage((raw) => {
      if (!authenticated) {
        void handleHello(raw);
      } else {
        void handleEncryptedMessage(authenticated, raw);
      }
    });

    ws.onClose(() => {
      clearTimeout(handshakeTimeout);
      if (authenticated) {
        const closedSession = authenticated;
        authenticated = null;
        this.cleanupSession(closedSession);
      }
    });

    ws.onError(() => {
      clearTimeout(handshakeTimeout);
      if (authenticated) {
        const closedSession = authenticated;
        authenticated = null;
        this.cleanupSession(closedSession);
      }
    });
  }

  private async dispatchRequest(session: ActivePeerSession, req: WireRequest): Promise<void> {
    const share = this.store.getShare(session.shareId);
    if (!share || getShareLifecycleStatus(share) !== "active") {
      this.sendEncryptedResponse(session, {
        type: "response",
        id: req.id,
        ok: false,
        code: "REVOKED",
        error: "Share is expired or revoked",
      });
      this.cleanupSession(session, 4003, "Share is no longer active");
      return;
    }

    try {
      switch (req.method) {
        case "meta.get": {
          const meta = await this.buildSharedMeta(share);
          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: meta,
          });
          return;
        }
        case "timeline.get": {
          const params = WireTimelineGetParamsSchema.parse(req.params);
          const page = await this.fetchSanitizedTimeline(share, params);
          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: page,
          });
          return;
        }
        case "timeline.subscribe": {
          await this.enableTimelineSubscription(session, share);
          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: { subscribed: true },
          });
          return;
        }
        case "timeline.unsubscribe": {
          this.disableTimelineSubscription(session);
          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: { subscribed: false },
          });
          return;
        }
        case "agent.send": {
          if (share.mode !== "collaborate") {
            this.sendEncryptedResponse(session, {
              type: "response",
              id: req.id,
              ok: false,
              code: "FORBIDDEN",
              error: "This share is read-only. Sending messages requires collaborate mode.",
            });
            return;
          }
          const params = WireAgentSendParamsSchema.parse(req.params);
          const requestedBehavior = params.activeTurnBehavior ?? "queue";
          const appliedBehavior =
            requestedBehavior === "interrupt" && !share.allowInterrupt
              ? "queue"
              : requestedBehavior;

          const outboundText = share.tagPeerMessages
            ? `[Shared message from ${session.peerName}]\n${params.text}`
            : params.text;

          // Hard-bound strictly to share.agentId — never reads an agentId from peer params
          const handle = this.paseo.agents.ref(share.agentId);
          await handle.send(outboundText, {
            activeTurnBehavior: appliedBehavior,
          });

          await this.store.recordAudit({
            shareId: share.shareId,
            peerName: session.peerName,
            action: "agent.send",
            detail: params.text.slice(0, 120),
          });

          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: { accepted: true, appliedBehavior },
          });
          return;
        }
        case "permission.respond": {
          if (share.mode !== "collaborate" || !share.allowPermissions) {
            this.sendEncryptedResponse(session, {
              type: "response",
              id: req.id,
              ok: false,
              code: "FORBIDDEN",
              error: "This share does not allow remote permission approvals.",
            });
            return;
          }
          const params = WirePermissionRespondParamsSchema.parse(req.params);
          const handle = this.paseo.agents.ref(share.agentId);
          const refreshed = await handle.refresh();
          const pending = refreshed?.agent.pendingPermissions ?? [];
          if (!pending.some((p) => p.id === params.requestId)) {
            this.sendEncryptedResponse(session, {
              type: "response",
              id: req.id,
              ok: false,
              code: "NOT_FOUND",
              error: "Permission request is not pending on this shared conversation.",
            });
            return;
          }
          await handle.respondToPermission({
            requestId: params.requestId,
            response:
              params.behavior === "allow"
                ? { behavior: "allow" }
                : { behavior: "deny", message: params.message },
          });
          await this.store.recordAudit({
            shareId: share.shareId,
            peerName: session.peerName,
            action: "permission.respond",
            detail: `${params.behavior} (${params.requestId})`,
          });
          this.sendEncryptedResponse(session, {
            type: "response",
            id: req.id,
            ok: true,
            result: { resolved: true },
          });
          return;
        }
      }
    } catch (error) {
      this.sendEncryptedResponse(session, {
        type: "response",
        id: req.id,
        ok: false,
        code: "INTERNAL_ERROR",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async buildSharedMeta(share: StoredShare): Promise<SharedConversationMeta> {
    let status: SharedConversationMeta["status"] = "unknown";
    let title = share.label || share.title || "Shared conversation";
    let provider: string | null = null;
    let model: string | null = null;
    let updatedAt: string | null = null;
    let pendingPermissions: SharedPermissionRequest[] = [];

    try {
      const refreshed = await this.paseo.agents.ref(share.agentId).refresh();
      if (refreshed?.agent) {
        const agent = refreshed.agent;
        status = agent.status;
        title = share.label || agent.title || share.title || "Shared conversation";
        provider = agent.provider ?? null;
        model = agent.model ?? null;
        updatedAt = agent.updatedAt ?? agent.lastActivityAt ?? null;
        if (share.mode === "collaborate" && share.allowPermissions && agent.pendingPermissions) {
          pendingPermissions = agent.pendingPermissions.map((req) => ({
            id: req.id,
            name: req.name,
            kind: req.kind,
            title: req.title,
            description: share.redactSensitive ? undefined : req.description,
          }));
        }
      }
    } catch {
      // Agent may be unavailable temporarily; return last-known metadata safely
    }

    return {
      shareId: share.shareId,
      title,
      hostLabel: this.getDisplayName(),
      status,
      provider,
      model,
      updatedAt,
      mode: share.mode,
      allowPermissions: share.allowPermissions,
      allowInterrupt: share.allowInterrupt,
      redactSensitive: share.redactSensitive,
      expiresAt: share.expiresAt,
      pendingPermissions,
    };
  }

  private async fetchSanitizedTimeline(
    share: StoredShare,
    params: {
      limit: number;
      direction: "tail" | "before" | "after";
      cursor?: { epoch: string; seq: number };
    },
  ): Promise<SharedTimelinePage> {
    const payload = await this.paseo.agents.ref(share.agentId).timeline.refetch({
      limit: params.limit,
      direction: params.direction,
      cursor: params.cursor,
      projection: "projected",
    });

    const entries = payload.entries
      .map((entry) =>
        sanitizeTimelineEntry(
          {
            item: entry.item,
            timestamp: entry.timestamp,
            turnId: entry.turnId,
            seqStart: entry.seqStart,
            seqEnd: entry.seqEnd,
          },
          share.redactSensitive,
        ),
      )
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      epoch: payload.epoch,
      entries,
      startCursor: payload.startCursor,
      endCursor: payload.endCursor,
      hasOlder: payload.hasOlder,
      hasNewer: payload.hasNewer,
    };
  }

  private async enableTimelineSubscription(
    session: ActivePeerSession,
    share: StoredShare,
  ): Promise<void> {
    this.disableTimelineSubscription(session);
    const handle = this.paseo.agents.ref(share.agentId);
    let liveSeq = Date.now();

    const sub = handle.timeline.subscribe((ev) => {
      const currentShare = this.store.getShare(session.shareId);
      if (!currentShare || getShareLifecycleStatus(currentShare) !== "active") {
        void this.disconnectShare(session.shareId, "Share expired or revoked");
        return;
      }

      if ("event" in ev && ev.event && typeof ev.event === "object") {
        const inner = ev.event;
        if (inner.type === "timeline" && "item" in inner) {
          const seq = "seq" in ev && typeof ev.seq === "number" ? ev.seq : ++liveSeq;
          const sanitized = sanitizeTimelineEntry(
            {
              item: inner.item,
              timestamp:
                inner.timestamp ??
                ("timestamp" in ev && typeof ev.timestamp === "string"
                  ? ev.timestamp
                  : new Date().toISOString()),
              turnId: inner.turnId,
              seqStart: seq,
              seqEnd: seq,
            },
            currentShare.redactSensitive,
          );
          if (sanitized) {
            this.sendEncryptedEvent(session, {
              type: "event",
              event: "timeline.entry",
              entry: sanitized,
            });
          }
        } else if (
          inner.type === "permission_requested" ||
          inner.type === "permission_resolved" ||
          inner.type === "turn_started" ||
          inner.type === "turn_completed" ||
          inner.type === "turn_failed"
        ) {
          void this.buildSharedMeta(currentShare).then((meta) => {
            this.sendEncryptedEvent(session, {
              type: "event",
              event: "meta.update",
              meta,
            });
          });
        }
      }
    });

    const unsubAgent = handle.subscribe(() => {
      const currentShare = this.store.getShare(session.shareId);
      if (!currentShare || getShareLifecycleStatus(currentShare) !== "active") return;
      void this.buildSharedMeta(currentShare).then((meta) => {
        this.sendEncryptedEvent(session, {
          type: "event",
          event: "meta.update",
          meta,
        });
      });
    });

    session.unsubscribeTimeline = () => {
      try {
        sub();
      } catch {
        // ignore
      }
    };
    session.unsubscribeAgent = unsubAgent;

    try {
      await sub.ready;
    } catch {
      // Subscription ready may fail on mocks or reconnecting hosts; keep agent listener
    }
  }

  private disableTimelineSubscription(session: ActivePeerSession): void {
    if (session.unsubscribeTimeline) {
      session.unsubscribeTimeline();
      session.unsubscribeTimeline = null;
    }
    if (session.unsubscribeAgent) {
      session.unsubscribeAgent();
      session.unsubscribeAgent = null;
    }
  }

  private sendEncryptedResponse(session: ActivePeerSession, response: WireResponse): void {
    if (session.ws.readyState !== "open") return;
    session.ws.send(session.cipher.encryptJson(response));
  }

  private sendEncryptedEvent(session: ActivePeerSession, event: WireEvent): void {
    if (session.ws.readyState !== "open") return;
    session.ws.send(session.cipher.encryptJson(event));
  }

  private cleanupSession(session: ActivePeerSession, closeCode?: number, closeReason?: string): void {
    const removed = this.sessions.delete(session.sessionId);
    this.disableTimelineSubscription(session);
    if (closeCode !== undefined && session.ws.readyState === "open") {
      session.ws.close(closeCode, closeReason ?? "");
    }
    if (removed) {
      void this.store.recordAudit({
        shareId: session.shareId,
        peerName: session.peerName,
        action: "disconnect",
      });
    }
  }

  private async restartDirectServer(): Promise<void> {
    if (this.directServer) {
      await this.directServer.close();
      this.directServer = null;
    }
    if (!this.settings.directEnabled || this.stopped) return;
    this.directServer = await startDirectWsServer({
      host: this.settings.listenHost,
      port: this.settings.listenPort,
      onConnection: (ws) => {
        this.attachSocket(ws, "direct");
      },
    });
  }

  private async stopRelay(): Promise<void> {
    if (!this.relayTransport) return;
    const current = this.relayTransport;
    this.relayTransport = null;
    await current.stop();
    this.relayStatus = "idle";
    this.relayError = null;
  }
}

import type { PluginAttachmentItem } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import { decodeShareInvite } from "../shared/invite";
import type {
  GatewayStatus,
  ImportedPeerSummary,
  OutgoingShareSummary,
  PeerWatchEvent,
  ShareAuditEvent,
  ShareMode,
  SharedConversationMeta,
  SharedTimelineCursor,
  SharedTimelinePage,
} from "../shared/protocol";
import {
  DEFAULT_CONTEXT_SHARE_SETTINGS,
  type ContextShareSettings,
} from "../shared/settings";
import { ScopedContextGateway } from "./gateway";
import { PeerConnectionManager } from "./peer-client";
import { formatSharedContextAsMarkdown } from "./sanitizer";
import { ContextShareStore, resolveDefaultDataDir } from "./store";

export interface ContextShareServiceOptions {
  dataDir?: string;
  initialSettings?: ContextShareSettings;
}

export class ContextShareService {
  private readonly dataDir: string;
  private settings: ContextShareSettings;
  private store: ContextShareStore | null = null;
  private gateway: ScopedContextGateway | null = null;
  private peerManager: PeerConnectionManager | null = null;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: ContextShareServiceOptions = {}) {
    this.dataDir = options.dataDir ?? resolveDefaultDataDir();
    this.settings = options.initialSettings ?? DEFAULT_CONTEXT_SHARE_SETTINGS;
  }

  getSettings(): ContextShareSettings {
    return this.settings;
  }

  async updateSettings(next: ContextShareSettings): Promise<void> {
    this.settings = next;
    if (this.gateway) {
      await this.gateway.applySettings(next);
    }
  }

  async ensureReady(paseo: PaseoApi): Promise<{
    store: ContextShareStore;
    gateway: ScopedContextGateway;
    peerManager: PeerConnectionManager;
  }> {
    if (this.disposed) {
      throw new Error("ContextShareService has been disposed");
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const store = await ContextShareStore.open(this.dataDir);
        const gateway = new ScopedContextGateway(paseo, store, this.settings);
        const peerManager = new PeerConnectionManager(store, () => gateway.getDisplayName());
        await gateway.start();
        this.store = store;
        this.gateway = gateway;
        this.peerManager = peerManager;
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    return {
      store: this.store!,
      gateway: this.gateway!,
      peerManager: this.peerManager!,
    };
  }

  async getStatus(paseo: PaseoApi): Promise<GatewayStatus> {
    const { gateway } = await this.ensureReady(paseo);
    return gateway.getStatus();
  }

  async listShares(
    paseo: PaseoApi,
    filter?: { agentId?: string; includeInactive?: boolean },
  ): Promise<OutgoingShareSummary[]> {
    const { store, gateway } = await this.ensureReady(paseo);
    const endpoints = gateway.getEndpoints();
    const hostLabel = gateway.getDisplayName();
    return store.listShares(filter).map((share) =>
      store.toShareSummary(share, {
        activePeers: gateway.countActivePeersForShare(share.shareId),
        hostLabel,
        endpoints,
      }),
    );
  }

  async createShare(
    paseo: PaseoApi,
    input: {
      agentId: string;
      label?: string;
      mode?: ShareMode;
      allowPermissions?: boolean;
      allowInterrupt?: boolean;
      redactSensitive?: boolean;
      tagPeerMessages?: boolean;
      ttlMinutes?: number;
    },
  ): Promise<{ share: OutgoingShareSummary; inviteCode: string }> {
    const { store, gateway } = await this.ensureReady(paseo);

    // Resolve conversation title from local host
    let title = "Shared conversation";
    try {
      const refreshed = await paseo.agents.ref(input.agentId).refresh();
      if (!refreshed?.agent) {
        throw new Error(`Conversation not found on this host: ${input.agentId}`);
      }
      title = refreshed.agent.title?.trim() || `${refreshed.agent.provider} conversation`;
    } catch (err) {
      throw new Error(
        `Unable to load conversation ${input.agentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const endpoints = gateway.getEndpoints();
    if (!endpoints.direct && !endpoints.relay) {
      throw new Error(
        "No transport is enabled. Enable Direct WebSocket or E2EE Relay in Session Share settings.",
      );
    }

    const mode = input.mode ?? this.settings.defaultMode;
    const { share } = await store.createShare({
      agentId: input.agentId,
      title,
      label: input.label,
      mode,
      allowPermissions: input.allowPermissions ?? false,
      allowInterrupt: input.allowInterrupt ?? false,
      redactSensitive: input.redactSensitive ?? this.settings.defaultRedactSensitive,
      tagPeerMessages: input.tagPeerMessages ?? this.settings.defaultTagPeerMessages,
      ttlMinutes: input.ttlMinutes ?? this.settings.defaultTtlMinutes,
    });

    // Ensure relay connects now that an active share exists
    gateway.syncRelayLifecycle();

    const hostLabel = gateway.getDisplayName();
    const inviteCode = store.buildInviteCode(share, hostLabel, endpoints);
    if (!inviteCode) {
      throw new Error("Failed to construct share invite code");
    }

    return {
      share: store.toShareSummary(share, {
        activePeers: 0,
        hostLabel,
        endpoints,
      }),
      inviteCode,
    };
  }

  async updateShare(
    paseo: PaseoApi,
    input: {
      shareId: string;
      label?: string | null;
      mode?: ShareMode;
      allowPermissions?: boolean;
      allowInterrupt?: boolean;
      redactSensitive?: boolean;
      tagPeerMessages?: boolean;
    },
  ): Promise<OutgoingShareSummary> {
    const { store, gateway } = await this.ensureReady(paseo);
    const updated = await store.updateShare(input.shareId, {
      label: input.label,
      mode: input.mode,
      allowPermissions: input.allowPermissions,
      allowInterrupt: input.allowInterrupt,
      redactSensitive: input.redactSensitive,
      tagPeerMessages: input.tagPeerMessages,
    });
    await gateway.notifyShareUpdated(updated.shareId);
    return store.toShareSummary(updated, {
      activePeers: gateway.countActivePeersForShare(updated.shareId),
      hostLabel: gateway.getDisplayName(),
      endpoints: gateway.getEndpoints(),
    });
  }

  async revokeShare(paseo: PaseoApi, shareId: string): Promise<OutgoingShareSummary> {
    const { store, gateway } = await this.ensureReady(paseo);
    const revoked = await store.revokeShare(shareId);
    await store.recordAudit({
      shareId,
      peerName: gateway.getDisplayName(),
      action: "revoked",
      detail: "Revoked by host",
    });
    await gateway.disconnectShare(shareId, "Share revoked by host");
    return store.toShareSummary(revoked, {
      activePeers: 0,
      hostLabel: gateway.getDisplayName(),
      endpoints: gateway.getEndpoints(),
    });
  }

  async deleteShare(paseo: PaseoApi, shareId: string): Promise<boolean> {
    const { store, gateway } = await this.ensureReady(paseo);
    await gateway.disconnectShare(shareId, "Share deleted by host");
    const deleted = await store.deleteShare(shareId);
    gateway.syncRelayLifecycle();
    return deleted;
  }

  async listAudit(
    paseo: PaseoApi,
    filter?: { shareId?: string; limit?: number },
  ): Promise<ShareAuditEvent[]> {
    const { store } = await this.ensureReady(paseo);
    return store.listAudit(filter);
  }

  async listPeers(paseo: PaseoApi): Promise<ImportedPeerSummary[]> {
    const { peerManager } = await this.ensureReady(paseo);
    return peerManager.listPeerSummaries();
  }

  async importPeer(
    paseo: PaseoApi,
    input: { inviteCode: string; alias?: string },
  ): Promise<{ peer: ImportedPeerSummary; meta: SharedConversationMeta }> {
    const { store, peerManager } = await this.ensureReady(paseo);
    const invite = decodeShareInvite(input.inviteCode);
    const stored = await store.upsertPeer(invite, { alias: input.alias });

    try {
      const { meta } = await peerManager.readPeer(stored.id, { limit: 30 });
      const updated = store.getPeer(stored.id) ?? stored;
      const summary = peerManager
        .listPeerSummaries()
        .find((item) => item.id === updated.id) ?? store.toPeerSummary(updated);
      return { peer: summary, meta };
    } catch (err) {
      await store.removePeer(stored.id);
      peerManager.disconnectPeer(stored.id);
      throw err;
    }
  }

  async removePeer(paseo: PaseoApi, peerId: string): Promise<boolean> {
    const { store, peerManager } = await this.ensureReady(paseo);
    peerManager.disconnectPeer(peerId);
    return store.removePeer(peerId);
  }

  async readPeerContext(
    paseo: PaseoApi,
    input: {
      peerId: string;
      limit?: number;
      direction?: "tail" | "before" | "after";
      cursor?: SharedTimelineCursor;
    },
  ): Promise<{
    meta: SharedConversationMeta;
    timeline: SharedTimelinePage;
    transportUsed: "direct" | "relay" | null;
  }> {
    const { peerManager } = await this.ensureReady(paseo);
    return peerManager.readPeer(input.peerId, {
      limit: input.limit,
      direction: input.direction,
      cursor: input.cursor,
    });
  }

  async sendPeerMessage(
    paseo: PaseoApi,
    input: {
      peerId: string;
      text: string;
      activeTurnBehavior?: "queue" | "steer" | "interrupt";
    },
  ): Promise<{ accepted: boolean; appliedBehavior: "queue" | "steer" | "interrupt" }> {
    const { peerManager } = await this.ensureReady(paseo);
    return peerManager.sendMessage(input.peerId, input.text, input.activeTurnBehavior);
  }

  async respondPeerPermission(
    paseo: PaseoApi,
    input: {
      peerId: string;
      requestId: string;
      behavior: "allow" | "deny";
      message?: string;
    },
  ): Promise<{ resolved: boolean }> {
    const { peerManager } = await this.ensureReady(paseo);
    return peerManager.respondPermission(
      input.peerId,
      input.requestId,
      input.behavior,
      input.message,
    );
  }

  async watchPeer(
    paseo: PaseoApi,
    input: { peerId: string; limit?: number },
    onEvent: (event: PeerWatchEvent) => void | Promise<void>,
  ): Promise<() => void> {
    const { peerManager } = await this.ensureReady(paseo);
    return peerManager.watchPeer(input.peerId, input.limit ?? 40, onEvent);
  }

  async searchAttachments(
    paseo: PaseoApi,
    query = "",
  ): Promise<{ items: PluginAttachmentItem[] }> {
    const { peerManager } = await this.ensureReady(paseo);
    const needle = query.trim().toLowerCase();
    const peers = peerManager.listPeerSummaries().filter((peer) => {
      if (!needle) return true;
      return (
        peer.alias.toLowerCase().includes(needle) ||
        peer.title.toLowerCase().includes(needle) ||
        peer.hostLabel.toLowerCase().includes(needle) ||
        peer.shareId.toLowerCase().includes(needle)
      );
    });

    const items: PluginAttachmentItem[] = [];
    for (const peer of peers.slice(0, 12)) {
      let markdown: string;
      const cached = peerManager.getCachedSnapshot(peer.id);
      if (cached.entries.length > 0 && cached.meta) {
        markdown = formatSharedContextAsMarkdown({
          title: cached.meta.title,
          hostLabel: cached.meta.hostLabel,
          mode: cached.meta.mode,
          entries: cached.entries.slice(-30),
        });
      } else {
        try {
          const loaded = await peerManager.readPeer(peer.id, { limit: 25 });
          markdown = formatSharedContextAsMarkdown({
            title: loaded.meta.title,
            hostLabel: loaded.meta.hostLabel,
            mode: loaded.meta.mode,
            entries: loaded.timeline.entries,
          });
        } catch (err) {
          markdown = `Unable to fetch shared context "${peer.title}" from ${peer.hostLabel}: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }
      }

      items.push({
        id: peer.id,
        identifier: peer.shareId,
        title: peer.alias || peer.title,
        subtitle: `${peer.hostLabel} · ${peer.mode === "collaborate" ? "Collaborate" : "Read-only"}`,
        url: `https://paseo.local/context-share/${encodeURIComponent(peer.shareId)}`,
        text: markdown,
        resourceType: "shared_context",
      });
    }

    return { items };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.peerManager?.closeAll();
    if (this.gateway) {
      await this.gateway.stop();
    }
    this.gateway = null;
    this.peerManager = null;
    this.store = null;
    this.initPromise = null;
  }
}

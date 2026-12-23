import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ImportedPeerSummary,
  OutgoingShareSummary,
  ShareAuditEvent,
  ShareEndpoints,
  ShareInvitePayload,
  ShareMode,
} from "../shared/protocol";
import { encodeShareInvite } from "../shared/invite";
import { generateHostKeyPair, generateSecretToken, hashToken, type HostKeyPair } from "./crypto";

export interface StoredShare {
  shareId: string;
  agentId: string;
  title: string;
  label: string | null;
  mode: ShareMode;
  allowPermissions: boolean;
  allowInterrupt: boolean;
  redactSensitive: boolean;
  tagPeerMessages: boolean;
  tokenHash: string;
  /** Cleared immediately upon revocation. Stored locally (0600) so the owner can re-copy the invite. */
  tokenSecret: string | null;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  totalAccesses: number;
}

export interface StoredPeer {
  id: string;
  shareId: string;
  alias: string;
  hostLabel: string;
  title: string;
  mode: ShareMode;
  allowPermissions: boolean;
  allowInterrupt: boolean;
  token: string;
  hostPublicKey: string;
  endpoints: ShareEndpoints;
  importedAt: string;
  lastSyncedAt: string | null;
}

interface PersistedState {
  version: 1;
  gatewayId: string;
  keyPair: HostKeyPair;
  shares: StoredShare[];
  peers: StoredPeer[];
  audit: ShareAuditEvent[];
}

const MAX_AUDIT_EVENTS = 300;

export function resolveDefaultDataDir(): string {
  const override =
    process.env.PASEO_SESSION_SHARE_DATA_DIR?.trim() ||
    process.env.PASEO_CONTEXT_SHARE_DATA_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".paseo", "plugin-data", "session-share");
}

export function getShareLifecycleStatus(share: StoredShare, now = Date.now()): "active" | "expired" | "revoked" {
  if (share.revokedAt) return "revoked";
  if (share.expiresAt && Date.parse(share.expiresAt) <= now) return "expired";
  return "active";
}

export class ContextShareStore {
  private readonly filePath: string;
  private state: PersistedState;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(filePath: string, state: PersistedState) {
    this.filePath = filePath;
    this.state = state;
  }

  static async open(dataDir = resolveDefaultDataDir()): Promise<ContextShareStore> {
    await mkdir(dataDir, { recursive: true });
    const filePath = path.join(dataDir, "state.json");
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (
        parsed.version === 1 &&
        typeof parsed.gatewayId === "string" &&
        parsed.keyPair?.publicKeyB64Url &&
        parsed.keyPair?.privateKeyPem
      ) {
        return new ContextShareStore(filePath, {
          version: 1,
          gatewayId: parsed.gatewayId,
          keyPair: parsed.keyPair,
          shares: Array.isArray(parsed.shares) ? parsed.shares : [],
          peers: Array.isArray(parsed.peers) ? parsed.peers : [],
          audit: Array.isArray(parsed.audit) ? parsed.audit.slice(0, MAX_AUDIT_EVENTS) : [],
        });
      }
    } catch {
      // Fresh state
    }

    const fresh: PersistedState = {
      version: 1,
      gatewayId: `cs_${randomUUID().replace(/-/g, "")}`,
      keyPair: generateHostKeyPair(),
      shares: [],
      peers: [],
      audit: [],
    };
    const store = new ContextShareStore(filePath, fresh);
    await store.persist();
    return store;
  }

  get gatewayId(): string {
    return this.state.gatewayId;
  }

  get keyPair(): HostKeyPair {
    return this.state.keyPair;
  }

  listShares(filter?: { agentId?: string; includeInactive?: boolean }): StoredShare[] {
    const now = Date.now();
    return this.state.shares
      .filter((s) => {
        if (filter?.agentId && s.agentId !== filter.agentId) return false;
        if (filter?.includeInactive === false && getShareLifecycleStatus(s, now) !== "active") {
          return false;
        }
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  hasActiveShares(now = Date.now()): boolean {
    return this.state.shares.some((s) => getShareLifecycleStatus(s, now) === "active");
  }

  countActiveShares(now = Date.now()): number {
    return this.state.shares.filter((s) => getShareLifecycleStatus(s, now) === "active").length;
  }

  getShare(shareId: string): StoredShare | undefined {
    return this.state.shares.find((s) => s.shareId === shareId);
  }

  async createShare(input: {
    agentId: string;
    title: string;
    label?: string | null;
    mode: ShareMode;
    allowPermissions: boolean;
    allowInterrupt: boolean;
    redactSensitive: boolean;
    tagPeerMessages: boolean;
    ttlMinutes: number;
  }): Promise<{ share: StoredShare; token: string }> {
    const token = generateSecretToken(32);
    const now = Date.now();
    const share: StoredShare = {
      shareId: `sh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      agentId: input.agentId,
      title: input.title,
      label: input.label?.trim() ? input.label.trim() : null,
      mode: input.mode,
      allowPermissions: input.mode === "collaborate" ? input.allowPermissions : false,
      allowInterrupt: input.mode === "collaborate" ? input.allowInterrupt : false,
      redactSensitive: input.redactSensitive,
      tagPeerMessages: input.tagPeerMessages,
      tokenHash: hashToken(token),
      tokenSecret: token,
      createdAt: new Date(now).toISOString(),
      expiresAt: input.ttlMinutes > 0 ? new Date(now + input.ttlMinutes * 60_000).toISOString() : null,
      revokedAt: null,
      totalAccesses: 0,
    };
    this.state.shares.unshift(share);
    await this.persist();
    return { share, token };
  }

  async updateShare(
    shareId: string,
    patch: {
      title?: string;
      label?: string | null;
      mode?: ShareMode;
      allowPermissions?: boolean;
      allowInterrupt?: boolean;
      redactSensitive?: boolean;
      tagPeerMessages?: boolean;
    },
  ): Promise<StoredShare> {
    const share = this.getShare(shareId);
    if (!share) throw new Error(`Share not found: ${shareId}`);
    if (patch.title !== undefined) share.title = patch.title;
    if (patch.label !== undefined) share.label = patch.label?.trim() ? patch.label.trim() : null;
    if (patch.mode !== undefined) {
      share.mode = patch.mode;
      if (patch.mode === "read") {
        share.allowPermissions = false;
        share.allowInterrupt = false;
      }
    }
    if (patch.allowPermissions !== undefined) {
      share.allowPermissions = share.mode === "collaborate" ? patch.allowPermissions : false;
    }
    if (patch.allowInterrupt !== undefined) {
      share.allowInterrupt = share.mode === "collaborate" ? patch.allowInterrupt : false;
    }
    if (patch.redactSensitive !== undefined) share.redactSensitive = patch.redactSensitive;
    if (patch.tagPeerMessages !== undefined) share.tagPeerMessages = patch.tagPeerMessages;
    await this.persist();
    return share;
  }

  async revokeShare(shareId: string): Promise<StoredShare> {
    const share = this.getShare(shareId);
    if (!share) throw new Error(`Share not found: ${shareId}`);
    if (!share.revokedAt) {
      share.revokedAt = new Date().toISOString();
    }
    share.tokenSecret = null;
    await this.persist();
    return share;
  }

  async deleteShare(shareId: string): Promise<boolean> {
    const before = this.state.shares.length;
    this.state.shares = this.state.shares.filter((s) => s.shareId !== shareId);
    if (this.state.shares.length === before) return false;
    await this.persist();
    return true;
  }

  async incrementAccess(shareId: string): Promise<void> {
    const share = this.getShare(shareId);
    if (!share) return;
    share.totalAccesses += 1;
    await this.persist();
  }

  buildInviteCode(
    share: StoredShare,
    hostLabel: string,
    endpoints: ShareEndpoints,
  ): string | null {
    if (getShareLifecycleStatus(share) !== "active" || !share.tokenSecret) {
      return null;
    }
    if (!endpoints.direct && !endpoints.relay) {
      return null;
    }
    return encodeShareInvite({
      v: 1,
      shareId: share.shareId,
      token: share.tokenSecret,
      hostPublicKey: this.state.keyPair.publicKeyB64Url,
      hostLabel,
      title: share.label || share.title,
      mode: share.mode,
      endpoints,
    });
  }

  toShareSummary(
    share: StoredShare,
    options: {
      activePeers: number;
      hostLabel: string;
      endpoints: ShareEndpoints;
    },
  ): OutgoingShareSummary {
    const status = getShareLifecycleStatus(share);
    return {
      shareId: share.shareId,
      agentId: share.agentId,
      title: share.title,
      label: share.label,
      mode: share.mode,
      allowPermissions: share.allowPermissions,
      allowInterrupt: share.allowInterrupt,
      redactSensitive: share.redactSensitive,
      tagPeerMessages: share.tagPeerMessages,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      revokedAt: share.revokedAt,
      status,
      activePeers: options.activePeers,
      totalAccesses: share.totalAccesses,
      inviteCode:
        status === "active"
          ? this.buildInviteCode(share, options.hostLabel, options.endpoints)
          : null,
    };
  }

  async recordAudit(
    event: Omit<ShareAuditEvent, "id" | "timestamp">,
  ): Promise<ShareAuditEvent> {
    const full: ShareAuditEvent = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.state.audit.unshift(full);
    if (this.state.audit.length > MAX_AUDIT_EVENTS) {
      this.state.audit.length = MAX_AUDIT_EVENTS;
    }
    await this.persist();
    return full;
  }

  listAudit(filter?: { shareId?: string; limit?: number }): ShareAuditEvent[] {
    const limit = filter?.limit ?? 50;
    const filtered = filter?.shareId
      ? this.state.audit.filter((e) => e.shareId === filter.shareId)
      : this.state.audit;
    return filtered.slice(0, limit);
  }

  listPeers(): StoredPeer[] {
    return [...this.state.peers].sort(
      (a, b) => Date.parse(b.importedAt) - Date.parse(a.importedAt),
    );
  }

  getPeer(peerId: string): StoredPeer | undefined {
    return this.state.peers.find((p) => p.id === peerId || p.shareId === peerId);
  }

  async upsertPeer(
    invite: ShareInvitePayload,
    options?: {
      alias?: string;
      title?: string;
      hostLabel?: string;
      mode?: ShareMode;
      allowPermissions?: boolean;
      allowInterrupt?: boolean;
    },
  ): Promise<StoredPeer> {
    const existing = this.state.peers.find(
      (p) => p.shareId === invite.shareId && p.hostPublicKey === invite.hostPublicKey,
    );
    const now = new Date().toISOString();
    if (existing) {
      existing.token = invite.token;
      existing.endpoints = invite.endpoints;
      existing.hostLabel = options?.hostLabel ?? invite.hostLabel;
      existing.title = options?.title ?? invite.title;
      existing.mode = options?.mode ?? invite.mode;
      if (options?.allowPermissions !== undefined) {
        existing.allowPermissions = options.allowPermissions;
      }
      if (options?.allowInterrupt !== undefined) {
        existing.allowInterrupt = options.allowInterrupt;
      }
      if (options?.alias?.trim()) {
        existing.alias = options.alias.trim();
      }
      existing.lastSyncedAt = now;
      await this.persist();
      return existing;
    }

    const peer: StoredPeer = {
      id: `peer_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      shareId: invite.shareId,
      alias: options?.alias?.trim() || `${invite.hostLabel} / ${invite.title || invite.shareId}`,
      hostLabel: options?.hostLabel ?? invite.hostLabel,
      title: options?.title ?? (invite.title || "Shared conversation"),
      mode: options?.mode ?? invite.mode,
      allowPermissions: options?.allowPermissions ?? false,
      allowInterrupt: options?.allowInterrupt ?? false,
      token: invite.token,
      hostPublicKey: invite.hostPublicKey,
      endpoints: invite.endpoints,
      importedAt: now,
      lastSyncedAt: now,
    };
    this.state.peers.unshift(peer);
    await this.persist();
    return peer;
  }

  async updatePeerMetadata(
    peerId: string,
    patch: {
      title?: string;
      hostLabel?: string;
      mode?: ShareMode;
      allowPermissions?: boolean;
      allowInterrupt?: boolean;
      lastSyncedAt?: string;
    },
  ): Promise<StoredPeer | undefined> {
    const peer = this.getPeer(peerId);
    if (!peer) return undefined;
    if (patch.title !== undefined) peer.title = patch.title;
    if (patch.hostLabel !== undefined) peer.hostLabel = patch.hostLabel;
    if (patch.mode !== undefined) peer.mode = patch.mode;
    if (patch.allowPermissions !== undefined) peer.allowPermissions = patch.allowPermissions;
    if (patch.allowInterrupt !== undefined) peer.allowInterrupt = patch.allowInterrupt;
    if (patch.lastSyncedAt !== undefined) peer.lastSyncedAt = patch.lastSyncedAt;
    await this.persist();
    return peer;
  }

  async removePeer(peerId: string): Promise<boolean> {
    const before = this.state.peers.length;
    this.state.peers = this.state.peers.filter((p) => p.id !== peerId);
    if (this.state.peers.length === before) return false;
    await this.persist();
    return true;
  }

  toPeerSummary(
    peer: StoredPeer,
    runtime?: {
      connectionStatus?: ImportedPeerSummary["connectionStatus"];
      transportUsed?: ImportedPeerSummary["transportUsed"];
      lastError?: string | null;
    },
  ): ImportedPeerSummary {
    return {
      id: peer.id,
      shareId: peer.shareId,
      alias: peer.alias,
      hostLabel: peer.hostLabel,
      title: peer.title,
      mode: peer.mode,
      allowPermissions: peer.allowPermissions,
      allowInterrupt: peer.allowInterrupt,
      connectionStatus: runtime?.connectionStatus ?? "disconnected",
      transportUsed: runtime?.transportUsed ?? null,
      lastError: runtime?.lastError ?? null,
      importedAt: peer.importedAt,
      lastSyncedAt: peer.lastSyncedAt,
      endpoints: peer.endpoints,
    };
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    this.writeQueue = this.writeQueue.then(async () => {
      await writeFile(tmpPath, snapshot, { mode: 0o600 });
      try {
        await chmod(tmpPath, 0o600);
      } catch {
        // ignore chmod errors on platforms that do not support POSIX modes
      }
      await rename(tmpPath, this.filePath);
    });
    return this.writeQueue;
  }
}

import { z } from "zod";

export const ShareModeSchema = z.enum(["read", "collaborate"]);
export type ShareMode = z.infer<typeof ShareModeSchema>;

export const ShareEndpointsSchema = z.object({
  direct: z.string().min(1).optional(),
  relay: z
    .object({
      endpoint: z.string().min(1),
      useTls: z.boolean(),
      serverId: z.string().min(1),
    })
    .optional(),
});
export type ShareEndpoints = z.infer<typeof ShareEndpointsSchema>;

export const ShareInvitePayloadSchema = z.object({
  v: z.literal(1),
  shareId: z.string().min(1),
  token: z.string().min(16),
  hostPublicKey: z.string().min(16),
  hostLabel: z.string().min(1),
  title: z.string(),
  mode: ShareModeSchema,
  endpoints: ShareEndpointsSchema,
});
export type ShareInvitePayload = z.infer<typeof ShareInvitePayloadSchema>;

export const SharedPermissionRequestSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
});
export type SharedPermissionRequest = z.infer<typeof SharedPermissionRequestSchema>;

export const SharedConversationMetaSchema = z.object({
  shareId: z.string(),
  title: z.string(),
  hostLabel: z.string(),
  status: z.enum(["initializing", "idle", "running", "error", "closed", "unknown"]),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  updatedAt: z.string().nullable(),
  mode: ShareModeSchema,
  allowPermissions: z.boolean(),
  allowInterrupt: z.boolean(),
  redactSensitive: z.boolean(),
  expiresAt: z.string().nullable(),
  pendingPermissions: z.array(SharedPermissionRequestSchema),
});
export type SharedConversationMeta = z.infer<typeof SharedConversationMetaSchema>;

export const SharedTimelineEntrySchema = z.object({
  id: z.string(),
  seqStart: z.number().int(),
  seqEnd: z.number().int(),
  timestamp: z.string(),
  turnId: z.string().optional(),
  role: z.enum(["user", "assistant", "reasoning", "tool", "system", "error"]),
  text: z.string(),
  toolName: z.string().optional(),
  toolStatus: z.string().optional(),
  redacted: z.boolean().optional(),
});
export type SharedTimelineEntry = z.infer<typeof SharedTimelineEntrySchema>;

export const SharedTimelineCursorSchema = z.object({
  epoch: z.string(),
  seq: z.number().int(),
});
export type SharedTimelineCursor = z.infer<typeof SharedTimelineCursorSchema>;

export const SharedTimelinePageSchema = z.object({
  epoch: z.string(),
  entries: z.array(SharedTimelineEntrySchema),
  startCursor: SharedTimelineCursorSchema.nullable(),
  endCursor: SharedTimelineCursorSchema.nullable(),
  hasOlder: z.boolean(),
  hasNewer: z.boolean(),
});
export type SharedTimelinePage = z.infer<typeof SharedTimelinePageSchema>;

export const OutgoingShareSummarySchema = z.object({
  shareId: z.string(),
  agentId: z.string(),
  title: z.string(),
  label: z.string().nullable(),
  mode: ShareModeSchema,
  allowPermissions: z.boolean(),
  allowInterrupt: z.boolean(),
  redactSensitive: z.boolean(),
  tagPeerMessages: z.boolean(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  status: z.enum(["active", "expired", "revoked"]),
  activePeers: z.number().int().nonnegative(),
  totalAccesses: z.number().int().nonnegative(),
  inviteCode: z.string().nullable(),
});
export type OutgoingShareSummary = z.infer<typeof OutgoingShareSummarySchema>;

export const ImportedPeerSummarySchema = z.object({
  id: z.string(),
  shareId: z.string(),
  alias: z.string(),
  hostLabel: z.string(),
  title: z.string(),
  mode: ShareModeSchema,
  allowPermissions: z.boolean(),
  allowInterrupt: z.boolean(),
  connectionStatus: z.enum(["disconnected", "connecting", "connected", "error"]),
  transportUsed: z.enum(["direct", "relay"]).nullable(),
  lastError: z.string().nullable(),
  importedAt: z.string(),
  lastSyncedAt: z.string().nullable(),
  endpoints: ShareEndpointsSchema,
});
export type ImportedPeerSummary = z.infer<typeof ImportedPeerSummarySchema>;

export const ShareAuditEventSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  shareId: z.string(),
  peerName: z.string(),
  action: z.enum([
    "connect",
    "disconnect",
    "auth_failed",
    "meta.get",
    "timeline.get",
    "timeline.subscribe",
    "agent.send",
    "permission.respond",
    "revoked",
  ]),
  detail: z.string().optional(),
});
export type ShareAuditEvent = z.infer<typeof ShareAuditEventSchema>;

export const GatewayStatusSchema = z.object({
  gatewayId: z.string(),
  displayName: z.string(),
  directEnabled: z.boolean(),
  directListening: z.boolean(),
  directUrl: z.string().nullable(),
  directUrls: z.array(z.string()),
  relayEnabled: z.boolean(),
  relayEndpoint: z.string(),
  relayStatus: z.enum(["idle", "connecting", "connected", "error"]),
  relayError: z.string().nullable(),
  activeSharesCount: z.number().int().nonnegative(),
  connectedPeersCount: z.number().int().nonnegative(),
  importedPeersCount: z.number().int().nonnegative(),
});
export type GatewayStatus = z.infer<typeof GatewayStatusSchema>;

export const PeerWatchEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    meta: SharedConversationMetaSchema,
    timeline: SharedTimelinePageSchema,
    transportUsed: z.enum(["direct", "relay"]).nullable(),
  }),
  z.object({
    type: z.literal("entry"),
    entry: SharedTimelineEntrySchema,
  }),
  z.object({
    type: z.literal("meta"),
    meta: SharedConversationMetaSchema,
  }),
  z.object({
    type: z.literal("status"),
    connectionStatus: z.enum(["disconnected", "connecting", "connected", "error"]),
    transportUsed: z.enum(["direct", "relay"]).nullable(),
    error: z.string().nullable(),
  }),
]);
export type PeerWatchEvent = z.infer<typeof PeerWatchEventSchema>;

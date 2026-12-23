import { defineRpc, defineSubscription, PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import { z } from "zod";
import {
  GatewayStatusSchema,
  ImportedPeerSummarySchema,
  OutgoingShareSummarySchema,
  PeerWatchEventSchema,
  ShareAuditEventSchema,
  ShareModeSchema,
  SharedConversationMetaSchema,
  SharedTimelineCursorSchema,
  SharedTimelinePageSchema,
} from "./protocol";

export const gatewayStatusRpc = defineRpc({
  name: "share.status",
  input: z.object({}),
  output: GatewayStatusSchema,
});

export const listSharesRpc = defineRpc({
  name: "share.list",
  input: z.object({
    agentId: z.string().optional(),
    includeInactive: z.boolean().optional(),
  }),
  output: z.object({
    shares: z.array(OutgoingShareSummarySchema),
  }),
});

export const createShareRpc = defineRpc({
  name: "share.create",
  input: z.object({
    agentId: z.string().min(1),
    label: z.string().trim().max(80).optional(),
    mode: ShareModeSchema.optional(),
    allowPermissions: z.boolean().optional(),
    allowInterrupt: z.boolean().optional(),
    redactSensitive: z.boolean().optional(),
    tagPeerMessages: z.boolean().optional(),
    ttlMinutes: z.number().int().min(0).max(43200).optional(),
  }),
  output: z.object({
    share: OutgoingShareSummarySchema,
    inviteCode: z.string(),
  }),
});

export const updateShareRpc = defineRpc({
  name: "share.update",
  input: z.object({
    shareId: z.string().min(1),
    label: z.string().trim().max(80).nullable().optional(),
    mode: ShareModeSchema.optional(),
    allowPermissions: z.boolean().optional(),
    allowInterrupt: z.boolean().optional(),
    redactSensitive: z.boolean().optional(),
    tagPeerMessages: z.boolean().optional(),
  }),
  output: z.object({
    share: OutgoingShareSummarySchema,
  }),
});

export const revokeShareRpc = defineRpc({
  name: "share.revoke",
  input: z.object({
    shareId: z.string().min(1),
  }),
  output: z.object({
    share: OutgoingShareSummarySchema,
  }),
});

export const deleteShareRpc = defineRpc({
  name: "share.delete",
  input: z.object({
    shareId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const listAuditRpc = defineRpc({
  name: "share.audit",
  input: z.object({
    shareId: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: z.object({
    events: z.array(ShareAuditEventSchema),
  }),
});

export const listPeersRpc = defineRpc({
  name: "peer.list",
  input: z.object({}),
  output: z.object({
    peers: z.array(ImportedPeerSummarySchema),
  }),
});

export const importPeerRpc = defineRpc({
  name: "peer.import",
  input: z.object({
    inviteCode: z.string().min(1),
    alias: z.string().trim().max(80).optional(),
  }),
  output: z.object({
    peer: ImportedPeerSummarySchema,
    meta: SharedConversationMetaSchema,
  }),
});

export const removePeerRpc = defineRpc({
  name: "peer.remove",
  input: z.object({
    peerId: z.string().min(1),
  }),
  output: z.object({
    removed: z.boolean(),
  }),
});

export const readPeerContextRpc = defineRpc({
  name: "peer.read",
  input: z.object({
    peerId: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
    direction: z.enum(["tail", "before", "after"]).optional(),
    cursor: SharedTimelineCursorSchema.optional(),
  }),
  output: z.object({
    meta: SharedConversationMetaSchema,
    timeline: SharedTimelinePageSchema,
    transportUsed: z.enum(["direct", "relay"]).nullable(),
  }),
});

export const sendPeerMessageRpc = defineRpc({
  name: "peer.send",
  input: z.object({
    peerId: z.string().min(1),
    text: z.string().trim().min(1).max(32000),
    activeTurnBehavior: z.enum(["queue", "steer", "interrupt"]).optional(),
  }),
  output: z.object({
    accepted: z.boolean(),
    appliedBehavior: z.enum(["queue", "steer", "interrupt"]),
  }),
});

export const respondPeerPermissionRpc = defineRpc({
  name: "peer.permission.respond",
  input: z.object({
    peerId: z.string().min(1),
    requestId: z.string().min(1),
    behavior: z.enum(["allow", "deny"]),
    message: z.string().max(1000).optional(),
  }),
  output: z.object({
    resolved: z.boolean(),
  }),
});

export const watchPeerSubscription = defineSubscription({
  name: "peer.watch",
  input: z.object({
    peerId: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  event: PeerWatchEventSchema,
});

export const searchAttachmentsRpc = defineRpc({
  name: "attachments.search",
  input: z.object({
    query: z.string().optional(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

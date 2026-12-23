import { z } from "zod";
import {
  SharedConversationMetaSchema,
  SharedTimelineCursorSchema,
  SharedTimelineEntrySchema,
  SharedTimelinePageSchema,
} from "../shared/protocol";

export const WireHelloSchema = z.object({
  type: z.literal("hello"),
  v: z.literal(1),
  clientPublicKey: z.string().min(16),
  clientNonce: z.string().min(12),
  authCiphertext: z.string().min(16),
});
export type WireHello = z.infer<typeof WireHelloSchema>;

export const WireAuthPayloadSchema = z.object({
  shareId: z.string().min(1),
  token: z.string().min(16),
  peerName: z.string().min(1).max(64),
});
export type WireAuthPayload = z.infer<typeof WireAuthPayloadSchema>;

export const WireWelcomeSchema = z.object({
  type: z.literal("welcome"),
  v: z.literal(1),
  meta: SharedConversationMetaSchema,
});
export type WireWelcome = z.infer<typeof WireWelcomeSchema>;

export const WireMethodSchema = z.enum([
  "meta.get",
  "timeline.get",
  "timeline.subscribe",
  "timeline.unsubscribe",
  "agent.send",
  "permission.respond",
]);
export type WireMethod = z.infer<typeof WireMethodSchema>;

export const WireRequestSchema = z.object({
  type: z.literal("request"),
  id: z.string().min(1),
  method: WireMethodSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});
export type WireRequest = z.infer<typeof WireRequestSchema>;

export const WireTimelineGetParamsSchema = z.object({
  limit: z.number().int().min(1).max(100).default(40),
  direction: z.enum(["tail", "before", "after"]).default("tail"),
  cursor: SharedTimelineCursorSchema.optional(),
});

export const WireAgentSendParamsSchema = z.object({
  text: z.string().trim().min(1).max(32_000),
  activeTurnBehavior: z.enum(["queue", "steer", "interrupt"]).optional(),
});

export const WirePermissionRespondParamsSchema = z.object({
  requestId: z.string().min(1),
  behavior: z.enum(["allow", "deny"]),
  message: z.string().max(1000).optional(),
});

export const WireResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    type: z.literal("response"),
    id: z.string(),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    type: z.literal("response"),
    id: z.string(),
    ok: z.literal(false),
    code: z.string(),
    error: z.string(),
  }),
]);
export type WireResponse = z.infer<typeof WireResponseSchema>;

export const WireEventSchema = z.discriminatedUnion("event", [
  z.object({
    type: z.literal("event"),
    event: z.literal("timeline.entry"),
    entry: SharedTimelineEntrySchema,
  }),
  z.object({
    type: z.literal("event"),
    event: z.literal("meta.update"),
    meta: SharedConversationMetaSchema,
  }),
  z.object({
    type: z.literal("event"),
    event: z.literal("revoked"),
    reason: z.string(),
  }),
]);
export type WireEvent = z.infer<typeof WireEventSchema>;

export const WireTimelineGetResultSchema = SharedTimelinePageSchema;
export const WireMetaGetResultSchema = SharedConversationMetaSchema;
export const WireAgentSendResultSchema = z.object({
  accepted: z.boolean(),
  appliedBehavior: z.enum(["queue", "steer", "interrupt"]),
});
export const WirePermissionRespondResultSchema = z.object({
  resolved: z.boolean(),
});

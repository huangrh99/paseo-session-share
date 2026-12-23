import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { ShareModeSchema } from "./protocol";

export const ContextShareSettingsSchema = z.object({
  displayName: z.string().trim().max(64).default(""),
  directEnabled: z.boolean().default(true),
  listenHost: z.string().trim().min(1).default("0.0.0.0"),
  listenPort: z.number().int().min(0).max(65535).default(0),
  publicDirectUrl: z.string().trim().default(""),
  relayEnabled: z.boolean().default(true),
  relayEndpoint: z.string().trim().min(1).default("relay.paseo.sh:443"),
  relayUseTls: z.boolean().default(true),
  defaultMode: ShareModeSchema.default("read"),
  defaultTtlMinutes: z.number().int().min(0).max(43200).default(120),
  defaultRedactSensitive: z.boolean().default(true),
  defaultTagPeerMessages: z.boolean().default(true),
  enableAgentTools: z.boolean().default(true),
});

export type ContextShareSettings = z.infer<typeof ContextShareSettingsSchema>;

export const DEFAULT_CONTEXT_SHARE_SETTINGS: ContextShareSettings =
  ContextShareSettingsSchema.parse({});

export const contextShareSettings = defineSettings({
  id: "session-share",
  scope: "host",
  version: 1,
  schema: ContextShareSettingsSchema,
});

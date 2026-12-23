import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ShareModeSchema } from "../shared/protocol";
import { formatSharedContextAsMarkdown } from "./sanitizer";
import type { ContextShareService } from "./service";

export function createContextShareAgentTools(service: ContextShareService): AgentToolDefinition[] {
  const listSharedContextsTool = defineAgentTool({
    name: "list_shared_contexts",
    title: "List shared conversation contexts",
    description:
      "List remote Paseo conversations shared with this host. Shows each peerId, title, host name, and whether the share is read-only or collaborate.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      const peers = await service.listPeers(paseo);
      if (peers.length === 0) {
        return {
          text: "No shared remote conversations are currently imported on this host.",
          structuredContent: { peers: [] },
        };
      }
      const lines = peers.map(
        (p) =>
          `- ${p.id} (${p.shareId}): "${p.title}" from ${p.hostLabel} [mode=${p.mode}, status=${p.connectionStatus}]`,
      );
      return {
        text: lines.join("\n"),
        structuredContent: { peers },
      };
    },
  });

  const readSharedContextTool = defineAgentTool({
    name: "read_shared_context",
    title: "Read shared conversation context",
    description:
      "Read recent timeline context from a specific remote shared conversation (scoped strictly to that conversation). Use list_shared_contexts first to discover peerId.",
    input: z.object({
      peerId: z.string().min(1).describe("Peer ID or shareId from list_shared_contexts"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(30)
        .describe("Maximum number of timeline entries to retrieve (default 30)"),
      includeTools: z
        .boolean()
        .default(true)
        .describe("Whether to include tool call summaries in the returned context"),
    }),
    async execute(input, { paseo }) {
      try {
        const result = await service.readPeerContext(paseo, {
          peerId: input.peerId,
          limit: input.limit,
        });
        const markdown = formatSharedContextAsMarkdown({
          title: result.meta.title,
          hostLabel: result.meta.hostLabel,
          mode: result.meta.mode,
          entries: result.timeline.entries,
          includeTools: input.includeTools,
        });
        return {
          text: markdown,
          structuredContent: {
            meta: result.meta,
            entryCount: result.timeline.entries.length,
            hasOlder: result.timeline.hasOlder,
            transportUsed: result.transportUsed,
          },
        };
      } catch (err) {
        return {
          isError: true,
          text: `Failed to read shared context ${input.peerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  });

  const sendToSharedContextTool = defineAgentTool({
    name: "send_to_shared_context",
    title: "Send message to collaborative shared conversation",
    description:
      "Send a prompt or message to a remote shared conversation that explicitly granted 'collaborate' permission. Fails on read-only shares.",
    input: z.object({
      peerId: z.string().min(1).describe("Peer ID or shareId from list_shared_contexts"),
      text: z.string().trim().min(1).max(16_000).describe("Message text to send to the shared conversation"),
      activeTurnBehavior: z
        .enum(["queue", "steer", "interrupt"])
        .default("queue")
        .describe("How the remote agent should handle the message if busy (default queue)"),
    }),
    async execute(input, { paseo }) {
      try {
        const res = await service.sendPeerMessage(paseo, {
          peerId: input.peerId,
          text: input.text,
          activeTurnBehavior: input.activeTurnBehavior,
        });
        return {
          text: `Message sent to shared conversation ${input.peerId} (behavior: ${res.appliedBehavior}).`,
          structuredContent: res,
        };
      } catch (err) {
        return {
          isError: true,
          text: `Failed to send message to shared context ${input.peerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },
  });

  const shareCurrentConversationTool = defineAgentTool({
    name: "share_current_conversation",
    title: "Share current conversation context",
    description:
      "Generate a scoped share invite code for THIS conversation only. Defaults to read-only with sensitive output redaction.",
    input: z.object({
      label: z.string().trim().max(80).optional().describe("Optional display label for the share"),
      mode: ShareModeSchema.default("read").describe("Permission level: 'read' (default) or 'collaborate'"),
      redactSensitive: z
        .boolean()
        .default(true)
        .describe("Redact local paths, secrets, and raw tool outputs (default true)"),
      ttlMinutes: z
        .number()
        .int()
        .min(0)
        .max(43200)
        .default(120)
        .describe("Expiration in minutes; 0 for no expiration (default 120)"),
    }),
    async execute(input, { agent, paseo }) {
      try {
        const created = await service.createShare(paseo, {
          agentId: agent.id,
          label: input.label,
          mode: input.mode,
          redactSensitive: input.redactSensitive,
          ttlMinutes: input.ttlMinutes,
        });
        return {
          text: [
            `Created scoped ${created.share.mode} share for this conversation (${created.share.shareId}).`,
            `Invite code:`,
            created.inviteCode,
          ].join("\n"),
          structuredContent: created,
        };
      } catch (err) {
        return {
          isError: true,
          text: `Failed to create share: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  });

  return [
    listSharedContextsTool,
    readSharedContextTool,
    sendToSharedContextTool,
    shareCurrentConversationTool,
  ];
}

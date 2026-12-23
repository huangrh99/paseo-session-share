import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SharedTimelineEntry } from "../shared/protocol";

const MAX_TEXT_CHARS = 16_000;
const MAX_TOOL_DETAIL_CHARS = 1_200;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi,
];

const HOME_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[^/\s"'`]+/g,
  /\/home\/[^/\s"'`]+/g,
  /[A-Za-z]:\\Users\\[^\\\s"'`]+/g,
];

export function redactText(input: string): { text: string; redacted: boolean } {
  let text = input;
  let redacted = false;

  for (const pattern of HOME_PATH_PATTERNS) {
    const next = text.replace(pattern, "~");
    if (next !== text) {
      text = next;
      redacted = true;
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    const next = text.replace(pattern, "[REDACTED]");
    if (next !== text) {
      text = next;
      redacted = true;
    }
  }

  return { text, redacted };
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function summarizeToolItem(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  redactSensitive: boolean,
): { text: string; redacted: boolean } {
  const detail = item.detail;
  let summary = `Tool: ${item.name} (${item.status})`;

  if (redactSensitive) {
    switch (detail.type) {
      case "shell":
        summary = `Tool \`${item.name}\` (${item.status}) — shell command [redacted]`;
        break;
      case "read":
        summary = `Tool \`${item.name}\` (${item.status}) — read file [redacted]`;
        break;
      case "edit":
      case "write":
        summary = `Tool \`${item.name}\` (${item.status}) — ${detail.type} file [redacted]`;
        break;
      case "search":
        summary = `Tool \`${item.name}\` (${item.status}) — search (${detail.numMatches ?? 0} matches)`;
        break;
      case "fetch":
        summary = `Tool \`${item.name}\` (${item.status}) — fetch URL`;
        break;
      case "plan":
        summary = `Plan update (${item.status})`;
        break;
      default:
        summary = `Tool \`${item.name}\` (${item.status}) [output redacted]`;
        break;
    }
    return { text: summary, redacted: true };
  }

  let body = "";
  switch (detail.type) {
    case "shell":
      body = `$ ${detail.command}${detail.exitCode != null ? ` (exit ${detail.exitCode})` : ""}${
        detail.output ? `\n${truncate(detail.output, MAX_TOOL_DETAIL_CHARS)}` : ""
      }`;
      break;
    case "read":
      body = `Read ${detail.filePath}`;
      break;
    case "edit":
      body = `Edit ${detail.filePath}${
        detail.unifiedDiff ? `\n${truncate(detail.unifiedDiff, MAX_TOOL_DETAIL_CHARS)}` : ""
      }`;
      break;
    case "write":
      body = `Write ${detail.filePath}`;
      break;
    case "search":
      body = `Search "${detail.query}"${
        detail.numMatches != null ? ` (${detail.numMatches} matches)` : ""
      }`;
      break;
    case "fetch":
      body = `Fetch ${detail.url}${detail.code != null ? ` (${detail.code})` : ""}`;
      break;
    case "plan":
      body = truncate(detail.text, MAX_TOOL_DETAIL_CHARS);
      break;
    case "plain_text":
      body = truncate(detail.text ?? detail.label ?? "", MAX_TOOL_DETAIL_CHARS);
      break;
    default:
      body = `${item.name} (${item.status})`;
      break;
  }

  return {
    text: body ? `${summary}\n${body}` : summary,
    redacted: false,
  };
}

export interface RawTimelineEntryInput {
  item: AgentTimelineItem;
  timestamp: string;
  turnId?: string;
  seqStart: number;
  seqEnd: number;
}

export function sanitizeTimelineEntry(
  raw: RawTimelineEntryInput,
  redactSensitive: boolean,
): SharedTimelineEntry | null {
  const { item, timestamp, turnId, seqStart, seqEnd } = raw;
  const id = `${seqStart}-${seqEnd}-${item.type}`;

  const applyText = (input: string): { text: string; redacted: boolean } => {
    const bounded = truncate(input, MAX_TEXT_CHARS);
    return redactSensitive ? redactText(bounded) : { text: bounded, redacted: false };
  };

  switch (item.type) {
    case "user_message": {
      const res = applyText(item.text);
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "user",
        text: res.text,
        redacted: res.redacted || undefined,
      };
    }
    case "assistant_message": {
      const res = applyText(item.text);
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "assistant",
        text: res.text,
        redacted: res.redacted || undefined,
      };
    }
    case "reasoning": {
      if (redactSensitive) {
        return {
          id,
          seqStart,
          seqEnd,
          timestamp,
          turnId,
          role: "reasoning",
          text: "[Reasoning redacted]",
          redacted: true,
        };
      }
      const res = applyText(item.text);
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "reasoning",
        text: res.text,
      };
    }
    case "tool_call": {
      const res = summarizeToolItem(item, redactSensitive);
      return {
        id: `${seqStart}-${seqEnd}-tool-${item.callId}`,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "tool",
        text: res.text,
        toolName: item.name,
        toolStatus: item.status,
        redacted: res.redacted || undefined,
      };
    }
    case "error": {
      const res = applyText(item.message);
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "error",
        text: res.text,
        redacted: res.redacted || undefined,
      };
    }
    case "notification": {
      const res = applyText(item.message);
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "system",
        text: `[${item.level}] ${res.text}`,
        redacted: res.redacted || undefined,
      };
    }
    case "todo": {
      const lines = item.items.map(
        (t) => `- [${t.completed ? "x" : " "}] ${t.text}`,
      );
      const res = applyText(lines.join("\n"));
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "system",
        text: `Tasks:\n${res.text}`,
        redacted: res.redacted || undefined,
      };
    }
    case "compaction":
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "system",
        text: `[Context compacted (${item.status})]`,
      };
    case "provider_switch":
      return {
        id,
        seqStart,
        seqEnd,
        timestamp,
        turnId,
        role: "system",
        text: `[Switched provider: ${item.fromProvider} -> ${item.toProvider}]`,
      };
    case "plugin":
      return null;
    default:
      return null;
  }
}

export function formatSharedContextAsMarkdown(input: {
  title: string;
  hostLabel: string;
  mode: string;
  entries: SharedTimelineEntry[];
  includeTools?: boolean;
}): string {
  const header = [
    `# Shared Context: ${input.title}`,
    `- Host: ${input.hostLabel}`,
    `- Permission mode: ${input.mode}`,
    `- Entries: ${input.entries.length}`,
    "",
  ];

  const includeTools = input.includeTools ?? true;
  const body: string[] = [];

  for (const entry of input.entries) {
    if (!includeTools && (entry.role === "tool" || entry.role === "reasoning")) {
      continue;
    }
    const roleLabel =
      entry.role === "user"
        ? "User"
        : entry.role === "assistant"
          ? "Assistant"
          : entry.role === "tool"
            ? `Tool (${entry.toolName ?? "tool"})`
            : entry.role === "reasoning"
              ? "Reasoning"
              : entry.role === "error"
                ? "Error"
                : "System";
    body.push(`### ${roleLabel} (${entry.timestamp})`, entry.text, "");
  }

  return [...header, ...body].join("\n").trim();
}

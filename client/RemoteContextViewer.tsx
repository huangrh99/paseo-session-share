import type { PluginTheme } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  respondPeerPermissionRpc,
  sendPeerMessageRpc,
  watchPeerSubscription,
} from "../shared/contracts";
import type {
  PeerWatchEvent,
  SharedConversationMeta,
  SharedTimelineEntry,
} from "../shared/protocol";

export interface RemoteContextViewerProps {
  peerId: string;
  theme: PluginTheme;
  onBack?: () => void;
  onRemove?: (peerId: string) => void;
}

export function RemoteContextViewer({
  peerId,
  theme,
  onBack,
  onRemove,
}: RemoteContextViewerProps) {
  const toast = useToast();
  const sendRpc = useRpc(sendPeerMessageRpc);
  const respondPermRpc = useRpc(respondPeerPermissionRpc);

  const [meta, setMeta] = useState<SharedConversationMeta | null>(null);
  const [entries, setEntries] = useState<SharedTimelineEntry[]>([]);
  const [connStatus, setConnStatus] = useState<
    "connecting" | "connected" | "disconnected" | "error"
  >("connecting");
  const [transportUsed, setTransportUsed] = useState<"direct" | "relay" | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [behavior, setBehavior] = useState<"queue" | "steer" | "interrupt">("queue");

  useEffect(() => {
    setMeta(null);
    setEntries([]);
    setConnStatus("connecting");
    setTransportUsed(null);
    setConnError(null);
  }, [peerId]);

  const handleEvent = useCallback((event: PeerWatchEvent) => {
    switch (event.type) {
      case "snapshot":
        setMeta(event.meta);
        setEntries(event.timeline.entries);
        setConnStatus("connected");
        setTransportUsed(event.transportUsed);
        setConnError(null);
        break;
      case "entry":
        setEntries((prev) => {
          const idx = prev.findIndex((e) => e.id === event.entry.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = event.entry;
            return copy;
          }
          return [...prev, event.entry];
        });
        break;
      case "meta":
        setMeta(event.meta);
        break;
      case "status":
        setConnStatus(event.connectionStatus);
        setTransportUsed(event.transportUsed);
        setConnError(event.error);
        break;
    }
  }, []);

  const subState = useSubscription(
    watchPeerSubscription,
    { peerId, limit: 60 },
    handleEvent,
  );

  const sendMutation = useMutation({
    mutationFn: async () => {
      const text = draft.trim();
      if (!text) return;
      await sendRpc({ peerId, text, activeTurnBehavior: behavior });
    },
    onSuccess: () => {
      setDraft("");
      toast.show("Message sent to shared conversation", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const permMutation = useMutation({
    mutationFn: async (input: { requestId: string; behavior: "allow" | "deny" }) => {
      await respondPermRpc({ peerId, requestId: input.requestId, behavior: input.behavior });
    },
    onSuccess: (_data, vars) => {
      toast.show(vars.behavior === "allow" ? "Permission approved" : "Permission denied", {
        variant: "info",
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const effectiveError =
    connError ?? (subState.status === "error" ? subState.error.message : null);
  const canCollaborate = meta?.mode === "collaborate";

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Header */}
      <View
        style={{
          padding: 14,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
            {onBack && (
              <Pressable
                onPress={onBack}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Back</Text>
              </Pressable>
            )}
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: 15,
                fontWeight: "600",
                flex: 1,
              }}
            >
              {meta?.title ?? "Connecting..."}
            </Text>
          </View>
          {onRemove && (
            <Pressable
              onPress={() => onRemove(peerId)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
              }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Remove</Text>
            </Pressable>
          )}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor:
                connStatus === "connected"
                  ? theme.colors.statusSuccess
                  : connStatus === "error"
                    ? theme.colors.statusDanger
                    : theme.colors.surface2,
            }}
          >
            <Text
              style={{
                color:
                  connStatus === "connected" || connStatus === "error"
                    ? theme.colors.accentForeground
                    : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {connStatus === "connected"
                ? `Live · ${transportUsed === "relay" ? "E2EE Relay" : "Direct"}`
                : connStatus}
            </Text>
          </View>

          {meta && (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: canCollaborate ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: canCollaborate ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {canCollaborate ? "Collaborate" : "Read-only"}
              </Text>
            </View>
          )}

          {meta && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Host: {meta.hostLabel} · Agent: {meta.status}
              {meta.provider ? ` (${meta.provider})` : ""}
            </Text>
          )}
        </View>

        {effectiveError && (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{effectiveError}</Text>
        )}
      </View>

      {/* Pending permissions (only when host explicitly granted allowPermissions) */}
      {meta && meta.allowPermissions && meta.pendingPermissions.length > 0 && (
        <View
          style={{
            padding: 12,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.statusWarning,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontWeight: "600", fontSize: 12 }}>
            Pending permission requests ({meta.pendingPermissions.length})
          </Text>
          {meta.pendingPermissions.map((req) => (
            <View
              key={req.id}
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
                {req.title || req.name} ({req.kind})
              </Text>
              {req.description ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {req.description}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  disabled={permMutation.isPending}
                  onPress={() => permMutation.mutate({ requestId: req.id, behavior: "allow" })}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: theme.colors.statusSuccess,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                    Allow
                  </Text>
                </Pressable>
                <Pressable
                  disabled={permMutation.isPending}
                  onPress={() => permMutation.mutate({ requestId: req.id, behavior: "deny" })}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: theme.colors.statusDanger,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                    Deny
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      )}

      {/* Timeline */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 14, gap: 10 }}
      >
        {entries.length === 0 ? (
          <View style={{ paddingVertical: 32, alignItems: "center", gap: 6 }}>
            <Icon name="MessageSquare" size={20} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {connStatus === "connecting"
                ? "Establishing end-to-end encrypted channel..."
                : "No conversation entries yet."}
            </Text>
          </View>
        ) : (
          entries.map((entry) => {
            const isUser = entry.role === "user";
            const isAssistant = entry.role === "assistant";
            const isError = entry.role === "error";
            return (
              <View
                key={entry.id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: isError ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: isUser
                    ? theme.colors.surface2
                    : isAssistant
                      ? theme.colors.surface1
                      : theme.colors.surface0,
                  gap: 4,
                }}
              >
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                  <Text
                    style={{
                      color: isError
                        ? theme.colors.statusDanger
                        : isUser
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {entry.role === "tool"
                      ? `TOOL · ${entry.toolName ?? "tool"}`
                      : entry.role.toUpperCase()}
                    {entry.redacted ? " · REDACTED" : ""}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </Text>
                </View>

                {isAssistant ? (
                  <Markdown>{entry.text}</Markdown>
                ) : (
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
                    {entry.text}
                  </Text>
                )}
              </View>
            );
          })
        )}
      </ScrollView>

      {/* Bottom Composer or Read-Only Banner */}
      <View
        style={{
          padding: 12,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        {canCollaborate ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                If busy:
              </Text>
              {(["queue", "steer", ...(meta?.allowInterrupt ? (["interrupt"] as const) : [])] as const).map(
                (opt) => (
                  <Pressable
                    key={opt}
                    onPress={() => setBehavior(opt)}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 6,
                      backgroundColor:
                        behavior === opt ? theme.colors.accent : theme.colors.surface2,
                    }}
                  >
                    <Text
                      style={{
                        color:
                          behavior === opt
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      {opt}
                    </Text>
                  </Pressable>
                ),
              )}
            </View>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-end" }}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder="Send a prompt to this shared conversation..."
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                style={{
                  flex: 1,
                  minHeight: 40,
                  maxHeight: 120,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 13,
                }}
              />
              <Pressable
                disabled={sendMutation.isPending || !draft.trim() || connStatus !== "connected"}
                onPress={() => sendMutation.mutate()}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderRadius: 8,
                  backgroundColor:
                    sendMutation.isPending || !draft.trim() || connStatus !== "connected"
                      ? theme.colors.surface2
                      : theme.colors.accent,
                }}
              >
                <Text
                  style={{
                    color:
                      sendMutation.isPending || !draft.trim() || connStatus !== "connected"
                        ? theme.colors.foregroundMuted
                        : theme.colors.accentForeground,
                    fontWeight: "600",
                    fontSize: 13,
                  }}
                >
                  {sendMutation.isPending ? "Sending..." : "Send"}
                </Text>
              </Pressable>
            </View>
          </>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Lock" size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Read-only context share — strictly scoped to this conversation. You can attach it in
              your own chat or let your agent read it via tools.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

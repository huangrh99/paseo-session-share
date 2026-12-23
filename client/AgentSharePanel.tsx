import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  createShareRpc,
  listSharesRpc,
  revokeShareRpc,
  updateShareRpc,
} from "../shared/contracts";
import type { ShareMode } from "../shared/protocol";

const TTL_OPTIONS = [
  { label: "30m", value: 30 },
  { label: "2h", value: 120 },
  { label: "24h", value: 1440 },
  { label: "No expiry", value: 0 },
] as const;

export function AgentSharePanel({ params, theme, openScreen }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const agent = useAgent(agentId);
  const toast = useToast();
  const queryClient = useQueryClient();

  const listShares = useRpc(listSharesRpc);
  const createShare = useRpc(createShareRpc);
  const updateShare = useRpc(updateShareRpc);
  const revokeShare = useRpc(revokeShareRpc);

  const [mode, setMode] = useState<ShareMode>("read");
  const [label, setLabel] = useState("");
  const [ttlMinutes, setTtlMinutes] = useState<number>(120);
  const [redactSensitive, setRedactSensitive] = useState(true);
  const [allowPermissions, setAllowPermissions] = useState(false);
  const [allowInterrupt, setAllowInterrupt] = useState(false);

  const sharesQuery = useQuery({
    queryKey: ["context-share", "agent-shares", agentId],
    queryFn: () => listShares({ agentId, includeInactive: true }),
    refetchInterval: 5000,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["context-share"] });
  };

  const createMutation = useMutation({
    mutationFn: () =>
      createShare({
        agentId,
        label: label.trim() || undefined,
        mode,
        ttlMinutes,
        redactSensitive,
        allowPermissions: mode === "collaborate" ? allowPermissions : false,
        allowInterrupt: mode === "collaborate" ? allowInterrupt : false,
      }),
    onSuccess: async (res) => {
      setLabel("");
      invalidate();
      try {
        await copyText(res.inviteCode);
        toast.show("Share created & invite code copied!", { variant: "success" });
      } catch {
        toast.show("Share created! Copy the invite code below.", { variant: "success" });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const toggleModeMutation = useMutation({
    mutationFn: (input: { shareId: string; mode: ShareMode }) =>
      updateShare({ shareId: input.shareId, mode: input.mode }),
    onSuccess: () => {
      invalidate();
      toast.show("Share permissions updated live", { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (shareId: string) => revokeShare({ shareId }),
    onSuccess: () => {
      invalidate();
      toast.show("Share revoked and active peers disconnected", { variant: "warning" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const shares = sharesQuery.data?.shares ?? [];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 16 }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            Share This Conversation
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {agent?.title || agentId} · Strictly scoped to this conversation only.
          </Text>
        </View>
        <Pressable
          onPress={() => openScreen({ screenId: "hub", params: { tab: "outgoing", agentId } })}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Open Hub</Text>
        </Pressable>
      </View>

      {/* Create Share Card */}
      <View
        style={{
          padding: 14,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 12,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
          Permission Level
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {(["read", "collaborate"] as const).map((m) => (
            <Pressable
              key={m}
              onPress={() => setMode(m)}
              style={{
                flex: 1,
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: mode === m ? theme.colors.accent : theme.colors.border,
                backgroundColor: mode === m ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: mode === m ? theme.colors.accentForeground : theme.colors.foreground,
                  fontWeight: "600",
                  fontSize: 13,
                }}
              >
                {m === "read" ? "Read-only" : "Collaborate"}
              </Text>
              <Text
                style={{
                  color:
                    mode === m ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                  fontSize: 11,
                  marginTop: 2,
                }}
              >
                {m === "read"
                  ? "View & pull context only"
                  : "Read + send messages to this agent"}
              </Text>
            </Pressable>
          ))}
        </View>

        <TextInput
          value={label}
          onChangeText={setLabel}
          placeholder="Optional label (e.g. 'For Alice — debugging auth')"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            fontSize: 13,
          }}
        />

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Expires:</Text>
          {TTL_OPTIONS.map((opt) => (
            <Pressable
              key={opt.value}
              onPress={() => setTtlMinutes(opt.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor:
                  ttlMinutes === opt.value ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color:
                    ttlMinutes === opt.value
                      ? theme.colors.accentForeground
                      : theme.colors.foreground,
                  fontSize: 12,
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          ))}
        </View>

        <View style={{ gap: 8 }}>
          <Pressable
            onPress={() => setRedactSensitive((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
              Redact local paths, secrets & raw tool outputs
            </Text>
            <Text
              style={{
                color: redactSensitive ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                fontWeight: "600",
                fontSize: 12,
              }}
            >
              {redactSensitive ? "ON" : "OFF"}
            </Text>
          </Pressable>

          {mode === "collaborate" && (
            <>
              <Pressable
                onPress={() => setAllowPermissions((v) => !v)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Allow collaborator to approve/deny tool permissions
                </Text>
                <Text
                  style={{
                    color: allowPermissions
                      ? theme.colors.statusWarning
                      : theme.colors.foregroundMuted,
                    fontWeight: "600",
                    fontSize: 12,
                  }}
                >
                  {allowPermissions ? "ON" : "OFF"}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => setAllowInterrupt((v) => !v)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Allow interrupting running turn (else queued)
                </Text>
                <Text
                  style={{
                    color: allowInterrupt
                      ? theme.colors.statusWarning
                      : theme.colors.foregroundMuted,
                    fontWeight: "600",
                    fontSize: 12,
                  }}
                >
                  {allowInterrupt ? "ON" : "OFF"}
                </Text>
              </Pressable>
            </>
          )}
        </View>

        <Pressable
          disabled={createMutation.isPending}
          onPress={() => createMutation.mutate()}
          style={{
            paddingVertical: 10,
            borderRadius: 8,
            alignItems: "center",
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontWeight: "700", fontSize: 13 }}>
            {createMutation.isPending ? "Creating..." : "Create Scoped Share Invite"}
          </Text>
        </Pressable>
      </View>

      {/* Active & Historical Shares for this Agent */}
      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
          Shares for this conversation ({shares.length})
        </Text>
        {shares.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No shares created for this conversation yet.
          </Text>
        ) : (
          shares.map((share) => (
            <View
              key={share.shareId}
              style={{
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
                  {share.label || share.shareId}
                </Text>
                <Text
                  style={{
                    color:
                      share.status === "active"
                        ? theme.colors.statusSuccess
                        : theme.colors.statusDanger,
                    fontSize: 11,
                    fontWeight: "700",
                  }}
                >
                  {share.status.toUpperCase()} · {share.mode.toUpperCase()}
                </Text>
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                Peers online: {share.activePeers} · Total connects: {share.totalAccesses}
                {share.expiresAt
                  ? ` · Expires ${new Date(share.expiresAt).toLocaleString()}`
                  : " · No expiry"}
              </Text>
              {share.status === "active" && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                  {share.inviteCode && (
                    <Pressable
                      onPress={async () => {
                        try {
                          await copyText(share.inviteCode!);
                          toast.show("Invite code copied", { variant: "success" });
                        } catch {
                          toast.error("Failed to copy invite code");
                        }
                      }}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        backgroundColor: theme.colors.accent,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.accentForeground,
                          fontSize: 12,
                          fontWeight: "600",
                        }}
                      >
                        Copy Invite
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    onPress={() =>
                      toggleModeMutation.mutate({
                        shareId: share.shareId,
                        mode: share.mode === "read" ? "collaborate" : "read",
                      })
                    }
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                      Switch to {share.mode === "read" ? "Collaborate" : "Read-only"}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => revokeMutation.mutate(share.shareId)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.statusDanger,
                    }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Revoke</Text>
                  </Pressable>
                </View>
              )}
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );
}

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useAgent, useAgents, useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  createShareRpc,
  deleteShareRpc,
  gatewayStatusRpc,
  importPeerRpc,
  listAuditRpc,
  listPeersRpc,
  listSharesRpc,
  removePeerRpc,
  revokeShareRpc,
  updateShareRpc,
} from "../shared/contracts";
import type { ShareMode } from "../shared/protocol";
import { RemoteContextViewer } from "./RemoteContextViewer";

type HubTab = "incoming" | "outgoing" | "network";

function AgentPickerRow({
  agentRef,
  selected,
  onSelect,
  theme,
}: {
  agentRef: Parameters<typeof useAgent>[0];
  selected: boolean;
  onSelect: (agentId: string) => void;
  theme: PluginScreenProps["theme"];
}) {
  const agent = useAgent(agentRef);
  if (!agent || agent.background) return null;
  return (
    <Pressable
      onPress={() => onSelect(agent.id)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          color: selected ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 12,
          fontWeight: selected ? "600" : "400",
        }}
      >
        {agent.title || `${agent.provider} (${agent.id.slice(0, 8)})`}
      </Text>
    </Pressable>
  );
}

export function ShareHubScreen({ theme, layout, params }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();

  const getStatus = useRpc(gatewayStatusRpc);
  const listShares = useRpc(listSharesRpc);
  const createShare = useRpc(createShareRpc);
  const updateShare = useRpc(updateShareRpc);
  const revokeShare = useRpc(revokeShareRpc);
  const deleteShare = useRpc(deleteShareRpc);
  const listAudit = useRpc(listAuditRpc);
  const listPeers = useRpc(listPeersRpc);
  const importPeer = useRpc(importPeerRpc);
  const removePeer = useRpc(removePeerRpc);

  const agentRefs = useAgents();

  const initialTab: HubTab =
    params.tab === "outgoing" || params.agentId
      ? "outgoing"
      : params.tab === "network"
        ? "network"
        : "incoming";
  const [tab, setTab] = useState<HubTab>(initialTab);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(params.peerId ?? null);

  // Import state
  const [inviteInput, setInviteInput] = useState("");
  const [aliasInput, setAliasInput] = useState("");

  // Quick share creation state
  const [selectedAgentId, setSelectedAgentId] = useState<string>(params.agentId ?? "");
  const [shareMode, setShareMode] = useState<ShareMode>("read");
  const [shareLabel, setShareLabel] = useState("");
  const [redactSensitive, setRedactSensitive] = useState(true);
  const [allowPermissions, setAllowPermissions] = useState(false);
  const [ttlMinutes, setTtlMinutes] = useState(120);

  useEffect(() => {
    if (params.agentId) {
      setSelectedAgentId(params.agentId);
      setTab("outgoing");
    }
    if (params.peerId) {
      setSelectedPeerId(params.peerId);
      setTab("incoming");
    }
  }, [params.agentId, params.peerId]);

  const statusQuery = useQuery({
    queryKey: ["context-share", "status"],
    queryFn: () => getStatus({}),
    refetchInterval: 5000,
  });

  const peersQuery = useQuery({
    queryKey: ["context-share", "peers"],
    queryFn: () => listPeers({}),
    refetchInterval: 5000,
  });

  const sharesQuery = useQuery({
    queryKey: ["context-share", "shares"],
    queryFn: () => listShares({ includeInactive: true }),
    refetchInterval: 5000,
  });

  const auditQuery = useQuery({
    queryKey: ["context-share", "audit"],
    queryFn: () => listAudit({ limit: 30 }),
    refetchInterval: 8000,
  });

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["context-share"] });
  };

  const importMutation = useMutation({
    mutationFn: () =>
      importPeer({
        inviteCode: inviteInput.trim(),
        alias: aliasInput.trim() || undefined,
      }),
    onSuccess: (res) => {
      setInviteInput("");
      setAliasInput("");
      setSelectedPeerId(res.peer.id);
      invalidateAll();
      toast.show(`Connected to "${res.meta.title}" (${res.meta.mode})`, { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const removePeerMutation = useMutation({
    mutationFn: (peerId: string) => removePeer({ peerId }),
    onSuccess: (_data, peerId) => {
      if (selectedPeerId === peerId) setSelectedPeerId(null);
      invalidateAll();
      toast.show("Removed shared conversation", { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const createShareMutation = useMutation({
    mutationFn: () =>
      createShare({
        agentId: selectedAgentId,
        label: shareLabel.trim() || undefined,
        mode: shareMode,
        redactSensitive,
        allowPermissions: shareMode === "collaborate" ? allowPermissions : false,
        ttlMinutes,
      }),
    onSuccess: async (res) => {
      setShareLabel("");
      invalidateAll();
      try {
        await copyText(res.inviteCode);
        toast.show("Share created & invite copied to clipboard", { variant: "success" });
      } catch {
        toast.show("Share created! Copy the invite code below.", { variant: "success" });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (shareId: string) => revokeShare({ shareId }),
    onSuccess: () => {
      invalidateAll();
      toast.show("Share revoked", { variant: "warning" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (shareId: string) => deleteShare({ shareId }),
    onSuccess: () => {
      invalidateAll();
      toast.show("Share record deleted", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const updateModeMutation = useMutation({
    mutationFn: (input: { shareId: string; mode: ShareMode }) =>
      updateShare({ shareId: input.shareId, mode: input.mode }),
    onSuccess: () => {
      invalidateAll();
      toast.show("Share mode updated", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const peers = peersQuery.data?.peers ?? [];
  const shares = sharesQuery.data?.shares ?? [];
  const auditEvents = auditQuery.data?.events ?? [];
  const status = statusQuery.data;

  // On compact layouts, show full-screen viewer when a peer is selected
  if (tab === "incoming" && selectedPeerId && layout.compact) {
    return (
      <RemoteContextViewer
        peerId={selectedPeerId}
        theme={theme}
        onBack={() => setSelectedPeerId(null)}
        onRemove={(id) => removePeerMutation.mutate(id)}
      />
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Top Bar + Tabs */}
      <View
        style={{
          paddingHorizontal: 16,
          paddingTop: 14,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700" }}>
            Session Share
          </Text>
          {status && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {status.activeSharesCount} active shares · {status.connectedPeersCount} peers online
            </Text>
          )}
        </View>

        <View style={{ flexDirection: "row", gap: 8 }}>
          {(
            [
              { id: "incoming", label: `Shared with Me (${peers.length})` },
              { id: "outgoing", label: `Shared by Me (${shares.filter((s) => s.status === "active").length})` },
              { id: "network", label: "Network" },
            ] as const
          ).map((item) => (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: tab === item.id ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color:
                    tab === item.id ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* TAB 1: INCOMING PEERS */}
      {tab === "incoming" && (
        <View style={{ flex: 1, flexDirection: layout.compact ? "column" : "row" }}>
          <ScrollView
            style={{
              width: layout.compact ? undefined : 320,
              borderRightWidth: layout.compact ? 0 : 1,
              borderRightColor: theme.colors.border,
            }}
            contentContainerStyle={{ padding: 14, gap: 12 }}
          >
            {/* Import Form */}
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 8,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
                Join a Shared Conversation
              </Text>
              <TextInput
                value={inviteInput}
                onChangeText={setInviteInput}
                placeholder="Paste paseo-share://v1/... invite code"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 12,
                }}
              />
              <TextInput
                value={aliasInput}
                onChangeText={setAliasInput}
                placeholder="Optional nickname (e.g. Alice's API debug)"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 12,
                }}
              />
              <Pressable
                disabled={importMutation.isPending || !inviteInput.trim()}
                onPress={() => importMutation.mutate()}
                style={{
                  paddingVertical: 9,
                  borderRadius: 8,
                  alignItems: "center",
                  backgroundColor:
                    importMutation.isPending || !inviteInput.trim()
                      ? theme.colors.surface2
                      : theme.colors.accent,
                }}
              >
                <Text
                  style={{
                    color:
                      importMutation.isPending || !inviteInput.trim()
                        ? theme.colors.foregroundMuted
                        : theme.colors.accentForeground,
                    fontWeight: "600",
                    fontSize: 12,
                  }}
                >
                  {importMutation.isPending ? "Connecting..." : "Connect & Import"}
                </Text>
              </Pressable>
            </View>

            {/* Imported List */}
            {peers.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 6 }}>
                No remote conversations imported yet. Paste an invite code from a teammate to view
                or collaborate on their specific conversation.
              </Text>
            ) : (
              peers.map((peer) => {
                const active = selectedPeerId === peer.id;
                return (
                  <Pressable
                    key={peer.id}
                    onPress={() => setSelectedPeerId(peer.id)}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      gap: 4,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: theme.colors.foreground,
                          fontWeight: "600",
                          fontSize: 13,
                          flex: 1,
                        }}
                      >
                        {peer.alias || peer.title}
                      </Text>
                      <Text
                        style={{
                          color:
                            peer.mode === "collaborate"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                          fontSize: 10,
                          fontWeight: "700",
                        }}
                      >
                        {peer.mode === "collaborate" ? "COLLAB" : "READ"}
                      </Text>
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {peer.hostLabel} · {peer.connectionStatus}
                    </Text>
                  </Pressable>
                );
              })
            )}
          </ScrollView>

          {!layout.compact && (
            <View style={{ flex: 1 }}>
              {selectedPeerId ? (
                <RemoteContextViewer
                  peerId={selectedPeerId}
                  theme={theme}
                  onRemove={(id) => removePeerMutation.mutate(id)}
                />
              ) : (
                <View
                  style={{
                    flex: 1,
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 24,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                    Select a shared conversation on the left, or paste an invite code to connect.
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>
      )}

      {/* TAB 2: OUTGOING SHARES */}
      {tab === "outgoing" && (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
          {/* Quick Create */}
          <View
            style={{
              padding: 14,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 10,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
              Share a Conversation from This Host
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Choose one conversation below. Peers receive an encrypted capability token scoped
              strictly to that single conversation.
            </Text>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {agentRefs.slice(0, 16).map((ref) => (
                <AgentPickerRow
                  key={ref.id}
                  agentRef={ref}
                  selected={selectedAgentId === ref.id}
                  onSelect={setSelectedAgentId}
                  theme={theme}
                />
              ))}
            </View>

            <View style={{ flexDirection: "row", gap: 8 }}>
              {(["read", "collaborate"] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => setShareMode(m)}
                  style={{
                    flex: 1,
                    padding: 9,
                    borderRadius: 8,
                    backgroundColor:
                      shareMode === m ? theme.colors.accent : theme.colors.surface2,
                  }}
                >
                  <Text
                    style={{
                      color:
                        shareMode === m ? theme.colors.accentForeground : theme.colors.foreground,
                      fontWeight: "600",
                      fontSize: 12,
                      textAlign: "center",
                    }}
                  >
                    {m === "read" ? "Read-only Context" : "Collaborate (Read + Send)"}
                  </Text>
                </Pressable>
              ))}
            </View>

            <TextInput
              value={shareLabel}
              onChangeText={setShareLabel}
              placeholder="Optional label for this share"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: 12,
              }}
            />

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
              <Pressable onPress={() => setRedactSensitive((v) => !v)}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Redact secrets/paths:{" "}
                  <Text style={{ fontWeight: "700" }}>{redactSensitive ? "ON" : "OFF"}</Text>
                </Text>
              </Pressable>
              {shareMode === "collaborate" && (
                <Pressable onPress={() => setAllowPermissions((v) => !v)}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    Remote permission approvals:{" "}
                    <Text style={{ fontWeight: "700" }}>{allowPermissions ? "ON" : "OFF"}</Text>
                  </Text>
                </Pressable>
              )}
              <Pressable
                onPress={() => setTtlMinutes((v) => (v === 120 ? 1440 : v === 1440 ? 0 : 120))}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  TTL:{" "}
                  <Text style={{ fontWeight: "700" }}>
                    {ttlMinutes === 0 ? "No expiry" : `${ttlMinutes}m`}
                  </Text>
                </Text>
              </Pressable>
            </View>

            <Pressable
              disabled={!selectedAgentId || createShareMutation.isPending}
              onPress={() => createShareMutation.mutate()}
              style={{
                paddingVertical: 10,
                borderRadius: 8,
                alignItems: "center",
                backgroundColor:
                  !selectedAgentId || createShareMutation.isPending
                    ? theme.colors.surface2
                    : theme.colors.accent,
              }}
            >
              <Text
                style={{
                  color:
                    !selectedAgentId || createShareMutation.isPending
                      ? theme.colors.foregroundMuted
                      : theme.colors.accentForeground,
                  fontWeight: "700",
                  fontSize: 13,
                }}
              >
                {createShareMutation.isPending ? "Generating..." : "Generate Share Invite"}
              </Text>
            </Pressable>
          </View>

          {/* Existing Shares */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
              All Outgoing Shares ({shares.length})
            </Text>
            {shares.map((share) => (
              <View
                key={share.shareId}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                  <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
                    {share.label || share.title}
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
                  Share: {share.shareId} · Agent: {share.agentId.slice(0, 12)} · Online:{" "}
                  {share.activePeers} · Connects: {share.totalAccesses}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                  {share.status === "active" && share.inviteCode && (
                    <Pressable
                      onPress={async () => {
                        await copyText(share.inviteCode!);
                        toast.show("Invite code copied", { variant: "success" });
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
                  {share.status === "active" && (
                    <Pressable
                      onPress={() =>
                        updateModeMutation.mutate({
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
                        Set {share.mode === "read" ? "Collaborate" : "Read-only"}
                      </Text>
                    </Pressable>
                  )}
                  {share.status === "active" ? (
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
                  ) : (
                    <Pressable
                      onPress={() => deleteMutation.mutate(share.shareId)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Delete Record
                      </Text>
                    </Pressable>
                  )}
                </View>
              </View>
            ))}
          </View>

          {/* Recent Audit Log */}
          {auditEvents.length > 0 && (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
                Recent Access & Action Audit
              </Text>
              {auditEvents.slice(0, 15).map((ev) => (
                <View
                  key={ev.id}
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    [{ev.action}] {ev.peerName} on {ev.shareId}
                    {ev.detail ? ` — ${ev.detail}` : ""}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                    {new Date(ev.timestamp).toLocaleString()}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </ScrollView>
      )}

      {/* TAB 3: NETWORK STATUS */}
      {tab === "network" && (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
          <View
            style={{
              padding: 14,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
              Session Share Gateway Status
            </Text>
            {status ? (
              <>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Host Display Name: {status.displayName}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Gateway ID: {status.gatewayId}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  Direct WebSocket:{" "}
                  {status.directEnabled
                    ? status.directListening
                      ? status.directUrls.join(", ")
                      : "Starting..."
                    : "Disabled"}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  E2EE Relay ({status.relayEndpoint}):{" "}
                  {status.relayEnabled ? status.relayStatus : "Disabled"}
                </Text>
                {status.relayError && (
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                    Relay error: {status.relayError}
                  </Text>
                )}
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  Relay connects automatically only when at least one outgoing share is active. All
                  traffic is end-to-end encrypted with X25519 + AES-256-GCM.
                </Text>
              </>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Loading gateway status...
              </Text>
            )}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

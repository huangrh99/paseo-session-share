import type {
  PluginButtonContentProps,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
  PluginTheme,
} from "@getpaseo/plugin/client";
import { useAgent, useAgents, useRpc, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { ComposerPill, copyText, useToast } from "@getpaseo/plugin/client/ui";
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

interface QuickShareBodyProps {
  agentId: string | null;
  theme: PluginTheme;
  close(): void;
  onOpenHub?(agentId?: string): void;
}

function QuickShareBody({ agentId, theme, close, onOpenHub }: QuickShareBodyProps) {
  const agent = useAgent(agentId ?? "");
  const toast = useToast();
  const queryClient = useQueryClient();

  const listShares = useRpc(listSharesRpc);
  const createShare = useRpc(createShareRpc);
  const updateShare = useRpc(updateShareRpc);
  const revokeShare = useRpc(revokeShareRpc);

  const [redactSensitive, setRedactSensitive] = useState(true);
  const [allowPermissions, setAllowPermissions] = useState(false);

  const sharesQuery = useQuery({
    queryKey: ["context-share", "quick", agentId],
    queryFn: () => listShares({ agentId: agentId!, includeInactive: false }),
    enabled: Boolean(agentId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["context-share"] });
  };

  const createMutation = useMutation({
    mutationFn: (mode: ShareMode) =>
      createShare({
        agentId: agentId!,
        mode,
        redactSensitive,
        allowPermissions: mode === "collaborate" ? allowPermissions : false,
        ttlMinutes: 120,
      }),
    onSuccess: async (res, mode) => {
      invalidate();
      try {
        await copyText(res.inviteCode);
        toast.show(
          mode === "collaborate"
            ? "已创建「协作分享」并复制邀请码"
            : "已创建「只读分享」并复制邀请码",
          { variant: "success" },
        );
      } catch {
        toast.show("分享已创建，请点击复制邀请码", { variant: "success" });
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
      toast.show("已实时切换权限模式", { variant: "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const revokeMutation = useMutation({
    mutationFn: (shareId: string) => revokeShare({ shareId }),
    onSuccess: () => {
      invalidate();
      toast.show("已吊销分享并断开对端连接", { variant: "warning" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const activeShares = sharesQuery.data?.shares ?? [];

  if (!agentId) {
    return (
      <View style={{ padding: 14, width: 300, gap: 10, backgroundColor: theme.colors.surface1 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
          分享当前对话 Context
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          当前工作区还没有选中的对话，请在任意对话标签页中点击分享，或打开 Shared Contexts 管理页。
        </Text>
        {onOpenHub && (
          <Pressable
            onPress={() => {
              close();
              onOpenHub();
            }}
            style={{
              paddingVertical: 8,
              borderRadius: 8,
              alignItems: "center",
              backgroundColor: theme.colors.accent,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
              打开 Shared Contexts
            </Text>
          </Pressable>
        )}
      </View>
    );
  }

  return (
    <View style={{ padding: 14, width: 320, gap: 10, backgroundColor: theme.colors.surface1 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 14 }}>
          分享此对话 Context
        </Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {agent?.title || agentId} · 仅限此单条对话权限
        </Text>
      </View>

      {/* One-click Read-only / Collaborate share buttons */}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          disabled={createMutation.isPending}
          onPress={() => createMutation.mutate("read")}
          style={{
            flex: 1,
            paddingVertical: 9,
            paddingHorizontal: 10,
            borderRadius: 8,
            alignItems: "center",
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontWeight: "700", fontSize: 12 }}>
            {createMutation.isPending ? "生成中..." : "只读分享并复制"}
          </Text>
          <Text style={{ color: theme.colors.accentForeground, fontSize: 10, opacity: 0.85 }}>
            仅看/引用上下文
          </Text>
        </Pressable>

        <Pressable
          disabled={createMutation.isPending}
          onPress={() => createMutation.mutate("collaborate")}
          style={{
            flex: 1,
            paddingVertical: 9,
            paddingHorizontal: 10,
            borderRadius: 8,
            alignItems: "center",
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 12 }}>
            {createMutation.isPending ? "生成中..." : "协作分享并复制"}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            可读 + 发消息协作
          </Text>
        </Pressable>
      </View>

      {/* Quick toggles */}
      <View style={{ gap: 6 }}>
        <Pressable
          onPress={() => setRedactSensitive((v) => !v)}
          style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            脱敏本机路径/密钥/原始工具输出
          </Text>
          <Text
            style={{
              color: redactSensitive ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "700",
            }}
          >
            {redactSensitive ? "开启" : "关闭"}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => setAllowPermissions((v) => !v)}
          style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            协作时允许对方审批工具权限
          </Text>
          <Text
            style={{
              color: allowPermissions ? theme.colors.statusWarning : theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "700",
            }}
          >
            {allowPermissions ? "开启" : "关闭"}
          </Text>
        </Pressable>
      </View>

      {/* Active shares for this conversation */}
      {activeShares.length > 0 && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingTop: 8,
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
            当前活跃分享 ({activeShares.length})
          </Text>
          {activeShares.slice(0, 3).map((share) => (
            <View
              key={share.shareId}
              style={{
                padding: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                gap: 5,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                  {share.mode === "collaborate" ? "协作" : "只读"} · {share.activePeers} 人在线
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                  {share.shareId.slice(0, 10)}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {share.inviteCode && (
                  <Pressable
                    onPress={async () => {
                      await copyText(share.inviteCode!);
                      toast.show("已复制分享邀请码", { variant: "success" });
                    }}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 5,
                      backgroundColor: theme.colors.accent,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.accentForeground,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      复制邀请码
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
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 5,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    切为{share.mode === "read" ? "协作" : "只读"}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => revokeMutation.mutate(share.shareId)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: theme.colors.statusDanger,
                  }}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>吊销</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      )}

      {onOpenHub && (
        <Pressable
          onPress={() => {
            close();
            onOpenHub(agentId);
          }}
          style={{
            paddingTop: 6,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            alignItems: "center",
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
            管理全部分享 / 导入他人分享 →
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** Mounted as a ComposerPill right above every conversation's input box. */
export function ShareComposerPillItem({
  agentId,
  openPopover,
  openScreen,
}: PluginComposerPillItemProps) {
  const listShares = useRpc(listSharesRpc);
  const sharesQuery = useQuery({
    queryKey: ["context-share", "pill", agentId],
    queryFn: () => listShares({ agentId, includeInactive: false }),
    refetchInterval: 10_000,
  });

  const activeShares = sharesQuery.data?.shares ?? [];
  const onlinePeers = activeShares.reduce((sum, s) => sum + s.activePeers, 0);
  const label =
    activeShares.length > 0
      ? onlinePeers > 0
        ? `已分享 · ${onlinePeers}人在线`
        : `已分享 (${activeShares.length})`
      : "分享对话";

  const PopoverContent = ({ theme, close }: PluginComposerPillPopoverProps) => (
    <QuickShareBody
      agentId={agentId}
      theme={theme}
      close={close}
      onOpenHub={(id) =>
        openScreen({ screenId: "hub", params: id ? { tab: "outgoing", agentId: id } : {} })
      }
    />
  );

  return (
    <ComposerPill
      icon="Share2"
      label={label}
      title="分享当前对话的 Context（只读或协作）"
      onPress={() => openPopover(PopoverContent)}
    />
  );
}

/** Mounted as a Header Button popover right next to `...` in every workspace top bar. */
export function createHeaderQuickSharePopover(
  openHubScreen: (agentId?: string) => void,
) {
  return function HeaderQuickSharePopover(props: PluginButtonContentProps) {
    const focusedAgentId = useWorkspaceLayout(props.workspaceId, (state) => {
      const focusedTab = state.tabs.find((t) => t.id === state.focusedTabId);
      const fromFocused = focusedTab?.params?.agentId;
      if (typeof fromFocused === "string" && fromFocused) return fromFocused;
      for (const tab of state.tabs) {
        if (typeof tab.params?.agentId === "string" && tab.params.agentId) {
          return tab.params.agentId;
        }
      }
      return null;
    });

    const workspaceAgents = useAgents({
      where: (a) => a.workspaceId === props.workspaceId && !a.background,
    });

    const resolvedAgentId =
      props.context === "agent"
        ? props.agentId
        : focusedAgentId ?? workspaceAgents[0]?.id ?? null;

    return (
      <QuickShareBody
        agentId={resolvedAgentId}
        theme={props.theme}
        close={props.close}
        onOpenHub={openHubScreen}
      />
    );
  };
}

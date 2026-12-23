import { defineAttachmentSource } from "@getpaseo/plugin";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AgentSharePanel } from "./client/AgentSharePanel";
import {
  createHeaderQuickSharePopover,
  ShareComposerPillItem,
} from "./client/QuickSharePopover";
import { ContextShareSettingsScreen } from "./client/SettingsScreen";
import { ShareHubScreen } from "./client/ShareHubScreen";
import { searchAttachmentsRpc } from "./shared/contracts";

function SharedContextsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Share2"
      label="Session Share"
      active={currentScreen?.screenId === "hub"}
      onPress={() => openScreen({ screenId: "hub" })}
    />
  );
}

const sharedContextAttachmentSource = defineAttachmentSource({
  id: "shared-session",
  title: "Shared Session",
  icon: "Share2",
  pickerTitle: "Attach Shared Session Context",
  searchPlaceholder: "Search shared sessions by title or host...",
  search: searchAttachmentsRpc,
});

export default function contribute(client: PluginClientContext) {
  const headerButtons = new Map<string, PluginButtonRegistration>();
  let disposed = false;

  const HeaderPopover = createHeaderQuickSharePopover((agentId) => {
    client.openScreen({
      screenId: "hub",
      params: agentId ? { tab: "outgoing", agentId } : {},
    });
  });

  const ensureWorkspaceHeaderButton = (workspaceId: string) => {
    if (disposed || headerButtons.has(workspaceId)) return;
    const reg = client.addHeaderButton({
      id: "share-conversation",
      workspaceId,
      button: {
        title: "分享当前对话 Context",
        label: "Share",
        icon: "Share2",
        behavior: {
          kind: "popover",
          Content: HeaderPopover,
        },
      },
    });
    headerButtons.set(workspaceId, reg);
  };

  const removeWorkspaceHeaderButton = (workspaceId: string) => {
    const reg = headerButtons.get(workspaceId);
    if (!reg) return;
    headerButtons.delete(workspaceId);
    reg.remove();
  };

  const unsubWorkspaceUpdates = client.paseo.workspaces.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "remove") {
      removeWorkspaceHeaderButton(update.workspaceId);
    } else if (update.workspace?.id) {
      ensureWorkspaceHeaderButton(update.workspace.id);
    }
  });

  let workspaceListSub: { release(): Promise<void> } | null = null;
  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then((result) => {
      if (disposed) {
        void result.subscription.release();
        return;
      }
      workspaceListSub = result.subscription;
      for (const ws of result.entries) {
        ensureWorkspaceHeaderButton(ws.id);
      }
    })
    .catch(() => undefined);

  const cleanups = [
    client.addScreen({
      id: "hub",
      title: "Session Share",
      Component: ShareHubScreen,
    }),
    client.addSidebarHeaderItem({
      id: "session-share",
      title: "Session Share",
      Component: SharedContextsSidebarItem,
    }),
    client.addComposerPillItem({
      id: "share-pill",
      title: "Share Session",
      Component: ShareComposerPillItem,
    }),
    client.addAgentPanel({
      id: "agent-share",
      title: "Session Share",
      icon: "Share2",
      locations: ["workspace", "explorer"],
      minWidth: 320,
      Component: AgentSharePanel,
    }),
    client.addSettingsScreen({
      id: "settings",
      title: "Session Share",
      icon: "Share2",
      Component: ContextShareSettingsScreen,
    }),
    client.addAttachmentSource(sharedContextAttachmentSource),
    client.addSlashCommand({
      name: "share",
      description: "Share this single session (read-only or collaborate)",
      argumentHint: "[label]",
      context: "agent",
      onSubmit({ agent, openScreen }) {
        openScreen({
          screenId: "hub",
          params: { tab: "outgoing", agentId: agent.id },
        });
      },
    }),
    client.addCommandCenterItem({
      id: "open-session-share",
      title: "Open Session Share",
      icon: "Share2",
      keywords: ["share", "session", "context", "collaborate", "peer"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "hub" });
      },
    }),
    client.addCommandCenterItem({
      id: "share-current-session",
      title: "Share Current Session",
      icon: "Share2",
      keywords: ["share", "session", "context", "invite", "collaborate"],
      context: "agent",
      onSelect({ agent, openScreen }) {
        openScreen({
          screenId: "hub",
          params: { tab: "outgoing", agentId: agent.id },
        });
      },
    }),
  ];

  return () => {
    disposed = true;
    unsubWorkspaceUpdates();
    void workspaceListSub?.release().catch(() => undefined);
    for (const reg of headerButtons.values()) {
      reg.remove();
    }
    headerButtons.clear();
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

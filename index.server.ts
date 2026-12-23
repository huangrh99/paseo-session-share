import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  createShareRpc,
  deleteShareRpc,
  gatewayStatusRpc,
  importPeerRpc,
  listAuditRpc,
  listPeersRpc,
  listSharesRpc,
  readPeerContextRpc,
  removePeerRpc,
  respondPeerPermissionRpc,
  revokeShareRpc,
  searchAttachmentsRpc,
  sendPeerMessageRpc,
  updateShareRpc,
  watchPeerSubscription,
} from "./shared/contracts";
import {
  contextShareSettings,
  DEFAULT_CONTEXT_SHARE_SETTINGS,
} from "./shared/settings";
import { createContextShareAgentTools } from "./server/agent-tools";
import { ContextShareService } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(contextShareSettings);
  const service = new ContextShareService();

  const applySettingsState = (state: Awaited<ReturnType<typeof settingsHandle.read>>) => {
    const next = state.status === "ready" ? state.values : DEFAULT_CONTEXT_SHARE_SETTINGS;
    void service.updateSettings(next).catch(() => undefined);
  };

  void settingsHandle.read().then(applySettingsState).catch(() => undefined);
  const unsubSettings = settingsHandle.subscribe(applySettingsState);

  const agentTools = createContextShareAgentTools(service);

  const unsubOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    void service.ensureReady(paseo).catch(() => undefined);
    if (!service.getSettings().enableAgentTools || !request.capabilities.tools) {
      return;
    }
    const existingNames = new Set(request.tools.map((t) => t.name));
    const added = agentTools.filter((t) => !existingNames.has(t.name));
    if (added.length === 0) return;
    return {
      ...request,
      tools: [...request.tools, ...added],
    };
  });

  server.handle(gatewayStatusRpc, async (_input, { paseo }) => {
    return service.getStatus(paseo);
  });

  server.handle(listSharesRpc, async (input, { paseo }) => {
    const shares = await service.listShares(paseo, input);
    return { shares };
  });

  server.handle(createShareRpc, async (input, { paseo }) => {
    return service.createShare(paseo, input);
  });

  server.handle(updateShareRpc, async (input, { paseo }) => {
    const share = await service.updateShare(paseo, input);
    return { share };
  });

  server.handle(revokeShareRpc, async (input, { paseo }) => {
    const share = await service.revokeShare(paseo, input.shareId);
    return { share };
  });

  server.handle(deleteShareRpc, async (input, { paseo }) => {
    const deleted = await service.deleteShare(paseo, input.shareId);
    return { deleted };
  });

  server.handle(listAuditRpc, async (input, { paseo }) => {
    const events = await service.listAudit(paseo, input);
    return { events };
  });

  server.handle(listPeersRpc, async (_input, { paseo }) => {
    const peers = await service.listPeers(paseo);
    return { peers };
  });

  server.handle(importPeerRpc, async (input, { paseo }) => {
    return service.importPeer(paseo, input);
  });

  server.handle(removePeerRpc, async (input, { paseo }) => {
    const removed = await service.removePeer(paseo, input.peerId);
    return { removed };
  });

  server.handle(readPeerContextRpc, async (input, { paseo }) => {
    return service.readPeerContext(paseo, input);
  });

  server.handle(sendPeerMessageRpc, async (input, { paseo }) => {
    return service.sendPeerMessage(paseo, input);
  });

  server.handle(respondPeerPermissionRpc, async (input, { paseo }) => {
    return service.respondPeerPermission(paseo, input);
  });

  server.handle(searchAttachmentsRpc, async (input, { paseo }) => {
    return service.searchAttachments(paseo, input.query ?? "");
  });

  server.handle(watchPeerSubscription, async (input, { paseo, push, signal }) => {
    let closed = false;
    const stop = await service.watchPeer(paseo, input, async (event) => {
      if (closed || signal.aborted) return;
      await push(event);
    });
    return () => {
      closed = true;
      stop();
    };
  });

  return async () => {
    unsubSettings();
    unsubOpenHook();
    await service.dispose();
  };
}

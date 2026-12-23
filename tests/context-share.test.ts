import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

type PaseoApi = PluginHandlerContext["paseo"];
import { decodeShareInvite, encodeShareInvite } from "../shared/invite";
import { DEFAULT_CONTEXT_SHARE_SETTINGS } from "../shared/settings";
import { createContextShareAgentTools } from "../server/agent-tools";
import {
  decryptAuthPayload,
  deriveSessionKeys,
  E2eeChannelCipher,
  encryptAuthPayload,
  generateEphemeralKeyPair,
  generateHostKeyPair,
  generateRandomNonce,
  importPrivateKeyPem,
} from "../server/crypto";
import { redactText, sanitizeTimelineEntry } from "../server/sanitizer";
import { ContextShareService } from "../server/service";
import { startDirectWsServer, type SimpleWebSocket } from "../server/ws-server";

interface MockAgentState {
  id: string;
  title: string;
  provider: string;
  model: string;
  cwd: string;
  status: "idle" | "running";
  entries: Array<{
    provider: string;
    item: AgentTimelineItem;
    timestamp: string;
    seqStart: number;
    seqEnd: number;
    sourceSeqRanges: Array<{ startSeq: number; endSeq: number }>;
    collapsed: [];
  }>;
  sentMessages: Array<{ text: string; options: unknown }>;
  pendingPermissions: Array<{
    id: string;
    provider: string;
    name: string;
    kind: "tool";
    title?: string;
    description?: string;
  }>;
  resolvedPermissions: Array<{ requestId: string; response: unknown }>;
  timelineListeners: Set<(event: unknown) => void>;
  agentListeners: Set<(event: unknown) => void>;
}

function createMockPaseoHost(agents: MockAgentState[]) {
  const map = new Map(agents.map((a) => [a.id, a]));

  const paseo = {
    agents: {
      ref(agentOrId: string | { id: string }) {
        const id = typeof agentOrId === "string" ? agentOrId : agentOrId.id;
        return {
          id,
          async refresh() {
            const state = map.get(id);
            if (!state) return null;
            return {
              agent: {
                id: state.id,
                provider: state.provider,
                cwd: state.cwd,
                model: state.model,
                status: state.status,
                title: state.title,
                updatedAt: new Date().toISOString(),
                lastActivityAt: new Date().toISOString(),
                pendingPermissions: state.pendingPermissions,
              },
              project: null,
            };
          },
          async send(text: string, options?: unknown) {
            const state = map.get(id);
            if (!state) throw new Error(`Agent not found: ${id}`);
            state.sentMessages.push({ text, options });
            const seq = state.entries.length + 1;
            const entry = {
              provider: state.provider,
              item: { type: "user_message" as const, text },
              timestamp: new Date().toISOString(),
              seqStart: seq,
              seqEnd: seq,
              sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
              collapsed: [] as [],
            };
            state.entries.push(entry);
            for (const listener of state.timelineListeners) {
              listener({
                agentId: id,
                seq,
                timestamp: entry.timestamp,
                event: {
                  type: "timeline",
                  provider: state.provider,
                  item: entry.item,
                  timestamp: entry.timestamp,
                },
              });
            }
          },
          async respondToPermission(input: { requestId: string; response: unknown }) {
            const state = map.get(id);
            if (!state) throw new Error(`Agent not found: ${id}`);
            state.resolvedPermissions.push(input);
            state.pendingPermissions = state.pendingPermissions.filter(
              (p) => p.id !== input.requestId,
            );
          },
          subscribe(listener: (ev: unknown) => void) {
            const state = map.get(id);
            state?.agentListeners.add(listener);
            return () => {
              state?.agentListeners.delete(listener);
            };
          },
          timeline: {
            async refetch(opts?: { limit?: number }) {
              const state = map.get(id);
              if (!state) throw new Error(`Agent not found: ${id}`);
              const limit = opts?.limit ?? 40;
              const slice = state.entries.slice(-limit);
              return {
                requestId: "req-1",
                agentId: id,
                agent: null,
                direction: "tail",
                projection: "projected",
                epoch: "epoch-1",
                reset: false,
                staleCursor: false,
                gap: false,
                window: {
                  minSeq: 1,
                  maxSeq: state.entries.length,
                  nextSeq: state.entries.length + 1,
                },
                startCursor: slice[0] ? { epoch: "epoch-1", seq: slice[0].seqStart } : null,
                endCursor: slice.length
                  ? { epoch: "epoch-1", seq: slice[slice.length - 1]!.seqEnd }
                  : null,
                hasOlder: state.entries.length > slice.length,
                hasNewer: false,
                entries: slice,
                error: null,
              };
            },
            subscribe(listener: (ev: unknown) => void) {
              const state = map.get(id);
              state?.timelineListeners.add(listener);
              const unsub = (() => {
                state?.timelineListeners.delete(listener);
              }) as (() => void) & {
                ready: Promise<void>;
                subscriptionId: string | null;
                release(): Promise<void>;
              };
              unsub.ready = Promise.resolve();
              unsub.subscriptionId = "sub-1";
              unsub.release = async () => unsub();
              return unsub;
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  return {
    paseo,
    emitLiveItem(agentId: string, item: AgentTimelineItem) {
      const state = map.get(agentId);
      if (!state) return;
      const seq = state.entries.length + 1;
      const timestamp = new Date().toISOString();
      state.entries.push({
        provider: state.provider,
        item,
        timestamp,
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
      });
      for (const listener of state.timelineListeners) {
        listener({
          agentId,
          seq,
          timestamp,
          event: {
            type: "timeline",
            provider: state.provider,
            item,
            timestamp,
          },
        });
      }
    },
  };
}

test("E2EE key exchange, frame sequencing, and invite codec", () => {
  const host = generateHostKeyPair();
  const client = generateEphemeralKeyPair();
  const nonce = generateRandomNonce(16);

  const clientKeys = deriveSessionKeys(client.privateKey, host.publicKeyB64Url, nonce);
  const serverKeys = deriveSessionKeys(
    importPrivateKeyPem(host.privateKeyPem),
    client.publicKeyB64Url,
    nonce,
  );

  const authCiphertext = encryptAuthPayload(clientKeys.c2sKey, {
    shareId: "sh_123",
    token: "secret-token-value-123456",
    peerName: "Bob",
  });
  const decryptedAuth = decryptAuthPayload<{ shareId: string; peerName: string }>(
    serverKeys.c2sKey,
    authCiphertext,
  );
  assert.equal(decryptedAuth.shareId, "sh_123");
  assert.equal(decryptedAuth.peerName, "Bob");

  const cCipher = new E2eeChannelCipher("client", clientKeys);
  const sCipher = new E2eeChannelCipher("server", serverKeys);

  const frame1 = cCipher.encryptJson({ hello: "world" });
  assert.deepEqual(sCipher.decryptJson(frame1), { hello: "world" });
  // Replay of frame1 must fail sequence check
  assert.throws(() => sCipher.decryptJson(frame1), /sequence/i);

  const invite = encodeShareInvite({
    v: 1,
    shareId: "sh_abc",
    token: "0123456789abcdef0123456789abcdef",
    hostPublicKey: host.publicKeyB64Url,
    hostLabel: "Alice",
    title: "Auth refactor",
    mode: "read",
    endpoints: { direct: "ws://127.0.0.1:45555/ws" },
  });
  const decoded = decodeShareInvite(invite);
  assert.equal(decoded.shareId, "sh_abc");
  assert.equal(decoded.mode, "read");
  assert.equal(decoded.endpoints.direct, "ws://127.0.0.1:45555/ws");
});

test("Sanitizer redacts home paths, secrets, and raw tool outputs when enabled", () => {
  const red = redactText(
    "Reading /Users/alice/projects/app/.env with key sk-proj-secret1234567890 and Bearer abcdefghijklmnop1234",
  );
  assert.equal(red.redacted, true);
  assert.ok(!red.text.includes("/Users/alice"));
  assert.ok(!red.text.includes("sk-proj-secret1234567890"));
  assert.ok(!red.text.includes("abcdefghijklmnop1234"));

  const sanitizedTool = sanitizeTimelineEntry(
    {
      item: {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "cat ~/.ssh/id_rsa",
          output: "PRIVATE KEY CONTENT",
          exitCode: 0,
        },
      },
      timestamp: new Date().toISOString(),
      seqStart: 1,
      seqEnd: 1,
    },
    true,
  );
  assert.ok(sanitizedTool);
  assert.equal(sanitizedTool.redacted, true);
  assert.ok(!sanitizedTool.text.includes("PRIVATE KEY CONTENT"));
  assert.ok(!sanitizedTool.text.includes("id_rsa"));
});

test("End-to-end scoped sharing: read-only isolation, live upgrade to collaborate, permissions, tools, and revocation", async () => {
  const tmpA = await mkdtemp(path.join(os.tmpdir(), "paseo-cs-a-"));
  const tmpB = await mkdtemp(path.join(os.tmpdir(), "paseo-cs-b-"));

  const sharedAgent: MockAgentState = {
    id: "agent-shared-1",
    title: "API Auth Bugfix",
    provider: "claude",
    model: "claude-sonnet",
    cwd: "/Users/alice/secret-company-repo",
    status: "idle",
    entries: [
      {
        provider: "claude",
        item: {
          type: "user_message",
          text: "Check /Users/alice/secret-company-repo token sk-live-1234567890abcdef",
        },
        timestamp: new Date().toISOString(),
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
        collapsed: [],
      },
      {
        provider: "claude",
        item: {
          type: "assistant_message",
          text: "Found a missing JWT audience check in middleware.ts.",
        },
        timestamp: new Date().toISOString(),
        seqStart: 2,
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
        collapsed: [],
      },
    ],
    sentMessages: [],
    pendingPermissions: [
      {
        id: "perm-1",
        provider: "claude",
        name: "run_tests",
        kind: "tool",
        title: "Run npm test",
        description: "Runs unit tests in /Users/alice/secret-company-repo",
      },
    ],
    resolvedPermissions: [],
    timelineListeners: new Set(),
    agentListeners: new Set(),
  };

  const privateAgent: MockAgentState = {
    id: "agent-private-2",
    title: "Private Salary Notes",
    provider: "claude",
    model: "claude-sonnet",
    cwd: "/Users/alice/private",
    status: "idle",
    entries: [
      {
        provider: "claude",
        item: { type: "user_message", text: "TOP SECRET PRIVATE CONVERSATION" },
        timestamp: new Date().toISOString(),
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
        collapsed: [],
      },
    ],
    sentMessages: [],
    pendingPermissions: [],
    resolvedPermissions: [],
    timelineListeners: new Set(),
    agentListeners: new Set(),
  };

  const hostA = createMockPaseoHost([sharedAgent, privateAgent]);
  const hostB = createMockPaseoHost([]);

  const serviceA = new ContextShareService({
    dataDir: tmpA,
    initialSettings: {
      ...DEFAULT_CONTEXT_SHARE_SETTINGS,
      displayName: "Alice-Host",
      directEnabled: true,
      listenHost: "127.0.0.1",
      listenPort: 0,
      relayEnabled: false,
    },
  });

  const serviceB = new ContextShareService({
    dataDir: tmpB,
    initialSettings: {
      ...DEFAULT_CONTEXT_SHARE_SETTINGS,
      displayName: "Bob-Host",
      directEnabled: false,
      relayEnabled: false,
    },
  });

  try {
    // 1. Alice creates a READ-ONLY share for agent-shared-1
    const created = await serviceA.createShare(hostA.paseo, {
      agentId: "agent-shared-1",
      mode: "read",
      redactSensitive: true,
      ttlMinutes: 60,
    });
    assert.equal(created.share.mode, "read");
    assert.ok(created.inviteCode.startsWith("paseo-share://v1/"));

    // 2. Bob imports the share
    const imported = await serviceB.importPeer(hostB.paseo, {
      inviteCode: created.inviteCode,
      alias: "Alice Auth Debug",
    });
    assert.equal(imported.meta.title, "API Auth Bugfix");
    assert.equal(imported.meta.mode, "read");
    assert.equal(imported.meta.pendingPermissions.length, 0); // hidden in read-only mode
    assert.equal("cwd" in imported.meta, false); // never leaks local cwd

    // 3. Bob reads the timeline — redacted & scoped strictly to agent-shared-1
    const readRes = await serviceB.readPeerContext(hostB.paseo, { peerId: imported.peer.id });
    assert.equal(readRes.transportUsed, "direct");
    assert.equal(readRes.timeline.entries.length, 2);
    assert.ok(!readRes.timeline.entries[0]!.text.includes("/Users/alice"));
    assert.ok(!readRes.timeline.entries[0]!.text.includes("sk-live-1234567890abcdef"));
    assert.ok(readRes.timeline.entries[1]!.text.includes("middleware.ts"));

    // 4. Bob tries to send a message on read-only share -> FORBIDDEN
    await assert.rejects(
      () => serviceB.sendPeerMessage(hostB.paseo, { peerId: imported.peer.id, text: "Run rm -rf" }),
      /FORBIDDEN/,
    );
    assert.equal(sharedAgent.sentMessages.length, 0);
    assert.equal(privateAgent.sentMessages.length, 0);

    // 5. Bob starts live watch subscription
    const watchEvents: Array<{ type: string; [key: string]: unknown }> = [];
    const stopWatch = await serviceB.watchPeer(
      hostB.paseo,
      { peerId: imported.peer.id, limit: 20 },
      (ev) => {
        watchEvents.push(ev as { type: string });
      },
    );

    // 6. Alice upgrades the share live to collaborate + allowPermissions (but allowInterrupt=false)
    await serviceA.updateShare(hostA.paseo, {
      shareId: created.share.shareId,
      mode: "collaborate",
      allowPermissions: true,
      allowInterrupt: false,
    });

    // Wait briefly for pushed meta update
    await new Promise((r) => setTimeout(r, 80));
    const latestMetaEvent = [...watchEvents].reverse().find((e) => e.type === "meta") as
      | { meta: { mode: string; allowPermissions: boolean; pendingPermissions: Array<{ id: string }> } }
      | undefined;
    assert.ok(latestMetaEvent);
    assert.equal(latestMetaEvent.meta.mode, "collaborate");
    assert.equal(latestMetaEvent.meta.allowPermissions, true);
    assert.equal(latestMetaEvent.meta.pendingPermissions.length, 1);

    // 7. Bob sends a message requesting "interrupt" -> downgraded to "queue" because allowInterrupt=false
    const sendRes = await serviceB.sendPeerMessage(hostB.paseo, {
      peerId: imported.peer.id,
      text: "Please also check token expiry.",
      activeTurnBehavior: "interrupt",
    });
    assert.equal(sendRes.accepted, true);
    assert.equal(sendRes.appliedBehavior, "queue");
    assert.equal(sharedAgent.sentMessages.length, 1);
    assert.ok(sharedAgent.sentMessages[0]!.text.includes("[Shared message from Bob-Host]"));
    assert.ok(sharedAgent.sentMessages[0]!.text.includes("Please also check token expiry."));
    assert.equal(privateAgent.sentMessages.length, 0);

    // 8. Bob approves pending permission on agent-shared-1, and fails on nonexistent permission ID
    await assert.rejects(
      () =>
        serviceB.respondPeerPermission(hostB.paseo, {
          peerId: imported.peer.id,
          requestId: "perm-other-agent",
          behavior: "allow",
        }),
      /NOT_FOUND/,
    );
    const permRes = await serviceB.respondPeerPermission(hostB.paseo, {
      peerId: imported.peer.id,
      requestId: "perm-1",
      behavior: "allow",
    });
    assert.equal(permRes.resolved, true);
    assert.equal(sharedAgent.resolvedPermissions.length, 1);

    // 9. Live timeline event from Alice arrives at Bob
    hostA.emitLiveItem("agent-shared-1", {
      type: "assistant_message",
      text: "Added expiry validation test.",
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      watchEvents.some(
        (e) =>
          e.type === "entry" &&
          typeof (e as { entry?: { text?: string } }).entry?.text === "string" &&
          (e as { entry: { text: string } }).entry.text.includes("Added expiry validation test."),
      ),
    );

    // 10. Attachment Source + Agent Tools on Bob's host work seamlessly
    const attachments = await serviceB.searchAttachments(hostB.paseo, "Alice");
    assert.equal(attachments.items.length, 1);
    assert.ok(attachments.items[0]!.text.includes("middleware.ts"));

    const tools = createContextShareAgentTools(serviceB);
    const listTool = tools.find((t) => t.name === "list_shared_contexts")!;
    const readTool = tools.find((t) => t.name === "read_shared_context")!;
    const toolCtx = {
      agent: {
        id: "bob-agent-1",
        workspaceId: null,
        parentAgentId: null,
        provider: "claude",
        cwd: "/tmp",
        title: "Bob Agent",
        background: false,
        metadata: {},
      },
      paseo: hostB.paseo,
      notifications: { send: async () => ({ delivered: true }) },
      signal: new AbortController().signal,
    };
    const listed = await listTool.execute({}, toolCtx);
    assert.ok(listed.text?.includes("API Auth Bugfix"));
    const readByAgent = await readTool.execute(
      { peerId: imported.peer.id, limit: 10, includeTools: true },
      toolCtx,
    );
    assert.ok(readByAgent.text?.includes("Added expiry validation test."));

    stopWatch();

    // 11. Alice revokes share -> Bob is disconnected and cannot reconnect
    await serviceA.revokeShare(hostA.paseo, created.share.shareId);
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(
      () => serviceB.readPeerContext(hostB.paseo, { peerId: imported.peer.id }),
      /Unauthorized|expired|revoked|rejected|closed/i,
    );

    // Audit log recorded connect, agent.send, permission.respond, revoked
    const audit = await serviceA.listAudit(hostA.paseo, { shareId: created.share.shareId });
    const actions = new Set(audit.map((a) => a.action));
    assert.ok(actions.has("connect"));
    assert.ok(actions.has("agent.send"));
    assert.ok(actions.has("permission.respond"));
    assert.ok(actions.has("revoked"));
  } finally {
    await serviceB.dispose();
    await serviceA.dispose();
    await rm(tmpA, { recursive: true, force: true });
    await rm(tmpB, { recursive: true, force: true });
  }
});

test("End-to-end E2EE Relay v2 transport (relay never sees plaintext)", async () => {
  const tmpA = await mkdtemp(path.join(os.tmpdir(), "paseo-cs-relay-a-"));
  const tmpB = await mkdtemp(path.join(os.tmpdir(), "paseo-cs-relay-b-"));

  // Minimal Paseo-v2-compatible in-memory relay to verify cross-NAT protocol + E2EE opacity
  const relayObservedFrames: string[] = [];
  const controlSockets = new Map<string, SimpleWebSocket>();
  const pendingClients = new Map<string, SimpleWebSocket>();
  const pendingServers = new Map<string, SimpleWebSocket>();
  const bufferedFromClient = new Map<string, string[]>();

  const bridgePair = (a: SimpleWebSocket, b: SimpleWebSocket) => {
    a.onMessage((msg) => {
      relayObservedFrames.push(msg);
      b.send(msg);
    });
    b.onMessage((msg) => {
      relayObservedFrames.push(msg);
      a.send(msg);
    });
    a.onClose(() => b.close(1000, "Peer closed"));
    b.onClose(() => a.close(1000, "Peer closed"));
  };

  const relayServer = await startDirectWsServer({
    host: "127.0.0.1",
    port: 0,
    onConnection(ws, req) {
      const parsed = new URL(req.url ?? "/ws", "http://127.0.0.1");
      const serverId = parsed.searchParams.get("serverId") ?? "";
      const role = parsed.searchParams.get("role") ?? "";
      const connectionId = parsed.searchParams.get("connectionId");

      if (role === "server" && !connectionId) {
        controlSockets.set(serverId, ws);
        ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
        ws.onClose(() => {
          if (controlSockets.get(serverId) === ws) controlSockets.delete(serverId);
        });
        return;
      }

      if (!connectionId) {
        ws.close(1008, "Missing connectionId");
        return;
      }

      const key = `${serverId}:${connectionId}`;
      if (role === "client") {
        const srv = pendingServers.get(key);
        if (srv) {
          pendingServers.delete(key);
          bridgePair(ws, srv);
        } else {
          pendingClients.set(key, ws);
          bufferedFromClient.set(key, []);
          ws.onMessage((msg) => {
            const buf = bufferedFromClient.get(key);
            if (buf) buf.push(msg);
          });
          controlSockets.get(serverId)?.send(JSON.stringify({ type: "connected", connectionId }));
        }
      } else if (role === "server") {
        const cli = pendingClients.get(key);
        if (cli) {
          pendingClients.delete(key);
          const buffered = bufferedFromClient.get(key) ?? [];
          bufferedFromClient.delete(key);
          bridgePair(cli, ws);
          for (const msg of buffered) {
            relayObservedFrames.push(msg);
            ws.send(msg);
          }
        } else {
          pendingServers.set(key, ws);
        }
      }
    },
  });

  const sharedAgent: MockAgentState = {
    id: "agent-relay-1",
    title: "Cross-NAT Secret Conversation",
    provider: "claude",
    model: "claude-sonnet",
    cwd: "/Users/alice/repo",
    status: "idle",
    entries: [
      {
        provider: "claude",
        item: {
          type: "assistant_message",
          text: "SUPER_SENSITIVE_PLAINTEXT_MARKER_99123",
        },
        timestamp: new Date().toISOString(),
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
        collapsed: [],
      },
    ],
    sentMessages: [],
    pendingPermissions: [],
    resolvedPermissions: [],
    timelineListeners: new Set(),
    agentListeners: new Set(),
  };

  const hostA = createMockPaseoHost([sharedAgent]);
  const hostB = createMockPaseoHost([]);

  const serviceA = new ContextShareService({
    dataDir: tmpA,
    initialSettings: {
      ...DEFAULT_CONTEXT_SHARE_SETTINGS,
      displayName: "Alice-NAT",
      directEnabled: false,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayServer.port}`,
      relayUseTls: false,
    },
  });

  const serviceB = new ContextShareService({
    dataDir: tmpB,
    initialSettings: {
      ...DEFAULT_CONTEXT_SHARE_SETTINGS,
      displayName: "Bob-NAT",
      directEnabled: false,
      relayEnabled: false,
    },
  });

  try {
    const created = await serviceA.createShare(hostA.paseo, {
      agentId: "agent-relay-1",
      mode: "read",
      redactSensitive: false,
    });

    // Wait briefly for Host A's relay control socket to connect
    await new Promise((r) => setTimeout(r, 120));

    const imported = await serviceB.importPeer(hostB.paseo, {
      inviteCode: created.inviteCode,
    });
    const readRes = await serviceB.readPeerContext(hostB.paseo, { peerId: imported.peer.id });
    assert.equal(readRes.transportUsed, "relay");
    assert.equal(readRes.timeline.entries.length, 1);
    assert.equal(readRes.timeline.entries[0]!.text, "SUPER_SENSITIVE_PLAINTEXT_MARKER_99123");

    // Verify relay NEVER observed plaintext conversation content or share token
    assert.ok(relayObservedFrames.length >= 2);
    for (const frame of relayObservedFrames) {
      assert.ok(!frame.includes("SUPER_SENSITIVE_PLAINTEXT_MARKER_99123"));
      assert.ok(!frame.includes(created.share.shareId));
    }
  } finally {
    await serviceB.dispose();
    await serviceA.dispose();
    await relayServer.close();
    await rm(tmpA, { recursive: true, force: true });
    await rm(tmpB, { recursive: true, force: true });
  }
});

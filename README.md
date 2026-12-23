# Session Share for Paseo

Share a **single live Paseo conversation** with teammates or friends — in **read-only** or **collaborative** mode — over end-to-end encryption, without exposing your host, workspaces, files, terminals, or other chats.

## Features

- **Strict single-session isolation**: Every share issues a 256-bit capability token bound on the server to a single `agentId`. Peers never receive Paseo daemon access and cannot see or touch anything else on your machine.
- **Read-only & Collaborate modes**:
  - **Read-only**: Live streaming timeline, paginated history, optional redaction of local paths / common secrets / raw tool outputs, composer attachment source, and read-only Agent Tools.
  - **Collaborate**: Send prompts directly into the shared conversation (tagged with sender name by default), with optional per-share toggles for remote tool-permission approvals and turn interruption.
- **Dual-mode zero-config networking**:
  - **Direct WebSocket** over LAN, Tailscale, or custom reverse proxy.
  - **E2EE Relay** (Paseo Relay v2 compatible, `relay.paseo.sh:443` by default or self-hosted via [`relay/server.mjs`](./relay/server.mjs)) for cross-NAT connections with zero port forwarding.
- **End-to-end encrypted**: Ephemeral X25519 key exchange + HKDF-SHA256 + AES-256-GCM with strictly monotonic sequence numbers. Even `shareId` and capability tokens are encrypted inside the handshake.
- **Native Paseo UI & Agent Tools**:
  - Top-bar **Share** button and composer **Share** pill inside every conversation
  - **Session Share** sidebar hub for importing, viewing, and collaborating live
  - **Shared Session** composer attachment source
  - Agent Tools: `list_shared_contexts`, `read_shared_context`, `send_to_shared_context`, `share_current_conversation`
- **Instant revocation & audit log**: Revoke any share to immediately disconnect connected peers and invalidate the invite code.

## Installation

### From GitHub

```bash
paseo plugin install git:huangrh99/paseo-session-share
```

### From a local directory

```bash
paseo plugin install /path/to/paseo-session-share
```

### Requirements

- Paseo `>= 0.21.2`
- Node.js `>= 22`
- Zero runtime npm dependencies

## Usage

1. Open any Paseo conversation and click **Share** in the top header (or the **分享对话** pill above the composer, or run `/share`).
2. Choose **Read-only** or **Collaborate** to generate and copy a `paseo-share://v1/...` invite code.
3. Send the invite code to a teammate. They open **Session Share** in Paseo's sidebar, paste the invite code, and click **Connect & Import**.

## Self-hosted Relay (Optional)

If you prefer running your own blind WebSocket relay instead of `relay.paseo.sh:443`:

```bash
PORT=8787 node relay/server.mjs
```

Then set **Relay endpoint** in Paseo → Settings → **Session Share** to `your-relay-host:8787`.

## Development & Tests

```bash
npm test
```

## License

Apache-2.0

Session Share lets you share a single live Paseo conversation with teammates without granting access to the rest of your host. Each share generates an end-to-end encrypted capability invite strictly bound to one session, with per-share control between read-only viewing and live collaboration.

## How it works

Instead of exposing the Paseo daemon protocol (which grants host-wide access), Session Share runs a dedicated scoped gateway on the host daemon. Peers authenticate with an X25519 + AES-256-GCM handshake and a 256-bit capability token locked to a single agent ID. Peers cannot list other conversations, browse workspaces, read arbitrary files, or open terminals on your machine.

Connections work in dual mode:

- **Direct WebSocket** over LAN, Tailscale, or a reverse proxy when reachable.
- **E2EE Relay** compatible with the Paseo Relay v2 protocol (`relay.paseo.sh:443` by default, or any self-hosted relay) for cross-NAT connections without port forwarding. The relay forwards only encrypted frames and stays idle whenever you have no active shares.

## Capabilities and permissions

- **One-click sharing inside any chat**: Use the top-bar **Share** button, the composer pill above the input box, the **Session Share** side panel, or `/share`.
- **Read-only mode**: Peers view conversation history and live streaming updates, attach the shared session in their own composer, or let their AI agent read it via injected Agent Tools. Optional redaction masks local home paths, common secrets, and raw tool outputs.
- **Collaborate mode**: Peers can also send messages to that single conversation (tagged with the sender's display name by default). Remote tool-permission approvals and turn interruption remain off unless explicitly enabled per share.
- **Live control and audit**: Set optional expiration (TTL), switch between read-only and collaborate live, revoke access instantly (disconnecting all active peers immediately), and inspect the access and action audit log.

## Requirements and storage

Requires Paseo daemon `>=0.21.2` on Node.js 22+. The host X25519 key pair, active share records, imported peer sessions, and audit history are stored locally at `~/.paseo/plugin-data/session-share/state.json` (mode `0600`).

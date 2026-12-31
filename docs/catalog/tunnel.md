---
readme: plugins/tunnel/README.md
---

A public https URL for this `notre serve`, so someone outside your network can open an invitation link. It starts only when
a person asks (`notre tunnel start --remote`, or Make reachable in the Share menu), belongs to whoever started it, and stops
with `tunnel.stop` or when `notre serve` stops. Tailscale Funnel first, in the foreground so nothing outlives the server;
a cloudflared quick tunnel otherwise. Everyone arriving through it signs in or holds an invitation: the server treats a
tunnelled request as remote, never as the owner's page.

## Use cases

1. **Sharing a thread with a friend tonight**: start the public URL, then Copy link in Share copies the invitation on it.
2. **Finding out why it cannot start**: a tailnet that has not allowed Funnel answers Tailscale's own one-click link; no tunnel program answers how to install one.
3. **Every copied link at once**: while it runs, `web.publicOrigin` answers its URL, so invitations, sign-in links and thread links all follow it.

## Key settings

1. `tunnel.funnelHttpsPort`: 443, 8443 or 10000. Unset, the first port no `tailscale serve` entry holds.
2. `tunnel.tailscaleBinary`, `tunnel.cloudflaredBinary`: the programs to run instead of the ones on `PATH`.
3. `tunnel.readySeconds`: how long a tunnel may take to print its URL. Default 45.

---
readme: plugins/tailscale/README.md
---

Use this machine's tailnet from NOTREcode, without copying addresses by hand: the other machines on it
(`tailscale.machines`, `notre tailscale machines`), `notre serve` reachable over HTTPS on a tailnet address when asked, and
Taildrop as a drop target. A Tailscale that is missing or signed out answers one hint with the step that fixes it, and
`notre doctor` carries the same finding while the plugin is enabled. Off by default: it spawns the `tailscale` CLI and reads
the owner's tailnet. It never runs `funnel`, `up`, `down`, `set` or an ACL call.

## Use cases

1. **Picking a machine to run on**: `notre tailscale machines` lists this tailnet's machines, online first, with OS and 100.x address; agents and the MCP server call the same read when they need a machine.
2. **A tailnet-only NOTREcode**: `notre tailscale serve start` serves this `notre serve`'s port over HTTPS on the tailnet, on the port the person names, and `notre tailscale serve stop` removes exactly that entry — never another person's.
3. **Sending a file to another machine**: Taildrop appears as a drop target (`notre drop targets`), so `notre drop send` and the Drop panel pick it up with no new screen.
4. **Finding out why nothing answers**: the typed error names the fix — install it, `tailscale up`, `sudo tailscale set --operator=$USER` — and `notre doctor` says whether the tailnet is reachable here.

## Key settings

1. `tailscale.binary`: the program to run instead of `tailscale` from `PATH`, for an installation in a non-standard place.
2. `tailscale.timeoutSeconds`: how long one call may take before it is killed. Default 10; Taildrop sends get 300.
3. `tailscale.serveHttpsPort`: the HTTPS port `notre tailscale serve start` asks for. Default 8444, so a server already on 443 keeps it.
4. `tailscale.notrePort`: the port another tailnet machine's NOTREcode serves on, used when suggesting machines to pair. Default 7340.

# @notrecode/tailscale

Use this machine's tailnet from notrecode: the other machines on it, `notre serve` reachable over HTTPS on a tailnet address
when asked, and Taildrop as a drop target. Off by default, because it spawns the `tailscale` CLI and reads the owner's
tailnet.

It never runs `tailscale funnel`, `up`, `down`, `set` or an ACL call. The only subcommands it runs are `status`, `serve`
and `file cp`, and a test asserts that every recorded call stays inside that list. `serve` runs only on an explicit
request; Funnel would need its own owner opt-in (notrecode lead, 2026-12-05).

Not built yet: `notre fleet add --tailnet`, adding a tailnet machine to the fleet from this plugin's machine list (the
decided second slice).

## Tailnet machines (`tailscale.machines`)

`notre tailscale machines` (the MCP tool and the palette read the same operation) runs `tailscale status --json` and
answers:

```
MACHINE  OS       ADDRESS      LAST SEEN
box-b    linux    100.64.0.2
box-c    windows  100.64.0.3
phone-a  iOS      100.64.0.4  2026-12-04T09:30:00.500Z
```

Online machines come first, then by name; this machine is left out because it is `self`, and MagicDNS names are shown
without their trailing dot. A tailnet without MagicDNS still lists machines by hostname, and every machine keeps its
first `100.x` address so a caller never needs DNS to reach it.

A Tailscale that is missing, logged out or not running answers one typed error with the step that fixes it:

1. `not-installed`: install it (or point `tailscale.binary` at it), or turn the plugin off.
2. `not-connected`: run `tailscale up`, then retry.
3. `permission`: run `sudo tailscale set --operator=$USER` once.
4. `timeout`: the daemon did not answer within `tailscale.timeoutSeconds`, with the command to run by hand.

While the plugin is enabled, `notre doctor` adds a `tailscale` finding: ok with how many machines answered, or the same
hint as a warning. A one-shot command never fails because Tailscale is missing unless it asked for a Tailscale feature.

## Serve this notrecode on the tailnet (`tailscale.serve.status`, `.start`, `.stop`)

`notre tailscale serve status` shows every HTTPS port the tailnet serves, what its `/` handler proxies, and whether that
is this installation's `notre serve` (`mine`). It also says whether a Funnel is on: read-only information, because this
plugin never runs `funnel`.

`notre tailscale serve start` publishes this `notre serve` port on the HTTPS port asked for (default
`tailscale.serveHttpsPort`, 8444, so a server already on 443 keeps it) with `tailscale serve --bg --yes --https=<p> http://127.0.0.1:<server.port>`, and answers
the `https://…ts.net` URL. Two rules hold: a port that already proxies another target is refused, with the retry at
another port named, because this plugin never replaces somebody else's entry; and already serving ours is success, without a
second command. `notre tailscale serve stop` removes only the entry whose `/` proxies this port — an entry proxying
another target is refused with the command to remove it by hand, and no entry is not an error.

While an entry proxies this installation, `web.publicOrigin` answers its https URL, so the pairing QR, Share and
invitation links open on the tailnet instead of on `127.0.0.1`. A `web-auth.publicUrl` set by hand or a running tunnel
still wins.

An entry this process started is removed when the process stops (`notre serve` exits or the plugin is turned off), as
long as it still proxies the target it added: nothing outlives its owner. An entry it found already serving belongs to
whoever added it and is left. `server.port` is read per call, so restarting `notre serve` on another port is seen
without reloading the plugin.

## Add a machine… suggestions (wraps `servers.suggest`)

While paired-servers is loaded, the plugin wraps its `servers.suggest` and appends this tailnet's computers (macOS, Linux,
Windows, FreeBSD; phones and tablets left out) as `http://<dnsName>:<tailscale.notrePort>`, online first. A missing or
logged-out Tailscale becomes one note carrying its fix, never a failure. No peer is probed: Test connection does that on
pick. Proof: `test/suggest.test.ts`, `apps/web/test/add-machine-suggestions.system.test.ts`.

## Taildrop (drop's `taildrop` channel)

While drop is loaded, `drop.targets` gains one `{ kind: 'channel', channel: 'taildrop', address: <host> }` row per line
of `tailscale file cp --targets` (labelled `<host> · Taildrop`, never secret-capable), and `drop.channel.deliver` for
`taildrop` runs `tailscale file cp --name <name> - <host>:` with the bytes on stdin (300 s timeout). A text becomes
`note-<drop id>.txt`. A refused send fails `storage` with the last 400 characters Tailscale printed. Drop authorizes,
bounds and records the send; see its README. Proof: `test/taildrop.test.ts`.

## Settings

1. `tailscale.binary`: the program to run instead of `tailscale` from `PATH`.
2. `tailscale.timeoutSeconds`: how long one call may take before it is killed. Default 10.
3. `tailscale.serveHttpsPort`: the HTTPS port `notre tailscale serve start` asks for. Default 8444.
4. `tailscale.notrePort`: the port a notrecode on another tailnet machine serves on, used when suggesting machines. Default 7340.

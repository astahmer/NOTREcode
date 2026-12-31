---
readme: plugins/web-auth/README.md
---

A browser signs in to the web UI a server serves with a one-time link instead of holding a long-lived `server.tokens` value. The page talks to the same server over the
same port, with the same exposure as any other client. A fresh home needs no `server.expose` edit: the owner credential
`notre serve` mints on loopback or a tailnet address (and the browser sessions it signs in) carries the owner's own grant
(`@default`, `@ui` and `@admin`). `server.expose` stays every other token's ceiling, so serving the page never widens
what a client token may call; the sign-in page and `web.signIn` print the `notre config set` command when a non-owner token
is the one that needs `@ui`.

## Use cases

1. **Use the web UI on the machine that runs the agent**: start `notre serve` on loopback and open its address: the page at
   this machine needs no sign-in. Other machines sign in with the sign-in link and QR code it prints.
2. **Come back later**: the browser keeps a revocable session (7 days and 8 idle hours by default); mint another link with `notre web sign-in`
   when it expires, and end one early with `notre web revoke <id> --yes` — its very next call is refused.
3. **Ask the owner instead of copying a link**: on the sign-in page, Request access (optionally with a name) shows a
   two-word match code and waits. The owner compares the code in `notre web requests`, the web notification bell, the
   TUI inbox (`a` / `d`) or an opt-in desktop notification, and approves or denies; approval signs the browser in on its next poll. A request expires after five
   minutes, at most five wait per address and twenty per installation, and the browser's request id never reaches the
   owner.

## Key settings

1. `web-auth.publicUrl`: the origin a browser reaches when the bound address is not it (a VPS, a reverse proxy, a tailnet
   name); `web.signIn` falls back to the address the server bound.
2. `web-auth.localSignIn` (default false): ask for sign-in on this machine too.
3. `web-auth.loginTtlSeconds` (default 600), `web-auth.sessionDays` (default 7) and `web-auth.sessionIdleHours` (default 8): how long a link stays redeemable, how
   long the session it trades for lives, and how many hours it may stay idle.
4. `web-auth.requestTtlSeconds` (default 300), `web-auth.requestLimitPerAddress` (default 5) and `web-auth.requestLimit`
   (default 20): how long an access request waits and how many may pend per address and overall.
5. `web-auth.allowInsecureOrigins`: hosts whose plain-HTTP origin may mint links; loopback and tailnet origins need no
   entry, any other origin needs https unless named here.
6. `web-auth.tailnetLogins` (default none): Tailscale sign-ins that open the page through `tailscale serve` as the owner,
   with no link; trusted only on a loopback request under a `*.ts.net` Host with no Funnel or cloudflared marker.

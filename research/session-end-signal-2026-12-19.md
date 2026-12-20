# How should an open web page learn that its session ended? (2026-12-19)

The served page checked its credential with `threads.list` every 5 s: 62 of the 265 calls an idle page makes in five
minutes (sync-engine recording, serve on main `8dc160bf`). Owner: "megacook this".

## Round 1: rephrased need, outside seats

The need, stated without our design: a browser app holds a session over one WebSocket; the session can be revoked from
another client or expire; how does the open page find out, cheaply, without a periodic check? Seats: Opus 5.5 and
GPT-6.3 Astra (answers in `.tmp/megacook/2026-12-19/r1/`). DeepSeek Flash was unavailable (free usage limit reached).

| Source                    | What it does                                                                             | Verdict                                                |
| ------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Phoenix LiveView (recall) | `disconnect` broadcast on the session's topic closes its sockets; the remount fails auth | adopt                                                  |
| Discord gateway (recall)  | an app close code (4004) that the client never retries                                   | adopt (we already close 4408 and refuse the reconnect) |
| Supabase JS (recall)      | a local expiry tick, paused while hidden, refreshed on visible                           | adapt: a rare fallback check covers expiry             |
| Firebase, OIDC iframe     | notices a revoke at the next refresh (up to 1 h), or polls an iframe                     | reject                                                 |
| Both seats                | remove the 5 s check; push on revoke; check on reconnect; back off a failing check       | adopt                                                  |

## Decision

1. A revoke closes every open socket of that login before the revoke answers, whoever revoked it (`notre web revoke`,
   Settings sign-out, `clients.revoke`): a `finalize` on `web.revoke` in server-clients.
2. The page checks at once when its connection comes back (where a refused reconnect shows) or closes for good.
3. The timed check stays only for what nothing pushes (an expiry reached while connected) and runs every 5 minutes
   while the tab is visible; a failing check retries from 5 s, doubling to one a minute. A hidden tab asks nothing.

Deferred: a cross-tab `BroadcastChannel` signal and a pushed `expiresAt` timer (Opus C2, C7); the fallback check covers
both today.

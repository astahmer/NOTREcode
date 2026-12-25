# @notrecode/relay

Reach an installation behind NAT from a phone or from another installation ([peers](#installation-peers-vt8)), without opening a port: the installation dials out to a relay, the phone
dials the same relay, and everything between them is end-to-end encrypted. The relay forwards opaque strings and never
sees a key, a token or a plaintext frame. Pairing is a QR code (`notre pair`); each paired phone is a device with its own
did:key, its own scoped token and its own exposure, listed and revocable. Inspired by Paseo's relay (PS2) and Happier's
pairing (HA1); gaps H23 and F9 in [plans/14-gap-audit.md](../../plans/14-gap-audit.md). Two pairing methods ship here, on
the `@notrecode/pairing` protocol: `link` (a one-time link and its QR, `notre pair`) and `code` (a reusable door a person
reads out, `notre get-help --method code` + `notre join`). Threat model:
[plans/08-security.md](../../plans/08-security.md#relay-threat-model).

```
phone (browser)                    relay (Node or Durable Object)              installation (notre serve)
 pairDevice / relays:// socket ──▶ /v1/rendezvous/<id>?role=client ◀── role=host, signed challenge ── relay.serve
 X25519 + HKDF + AES-256-GCM        opaque base64url strings, bounded         acceptClient → transport serveSocket
```

## Entries

| Entry                        | Exports                                                                                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/relay`           | `relayPlugin(options)`, `RelayOptions`, `runRelayHost`, `installationAddress`, `makeRelayHub`, `makeRelayApp`, `rendezvousOf`, `PairingLinks`, `PairingDoors`, `terminalQr`, `relayCryptoLayer` |
| `@notrecode/relay/contracts` | The operations below, `Device`, `Pairing`, `RelayStatus`, `RelayEvent`, `RelayFailure`                                                                                                          |
| `@notrecode/relay/client`    | Browser-safe: `pairDevice`, `pairByCode`, `openChannel`, `relayWebSocketConstructor`, `layerRelayWebSocket`, `transportUrlOf`, `DeviceCredentials`, `PairingLinks`, `relayCryptoLayer`          |
| `@notrecode/relay/hub`       | Platform-neutral relay core (`makeRelayHub`, `parseRelayPath`, limits, close codes); the Durable Object (`deploy/src/relay-object.ts`) drives it                                                |
| `@notrecode/relay/node`      | `serveRelay({ port?, host?, limits?, tap? })`; `node plugins/relay/src/node.ts` runs a standalone relay (`NOTRECODE_RELAY_HOST`, `NOTRECODE_RELAY_PORT`)                                        |
| `@notrecode/relay/config`    | `RelayOptions` alone, so the runtime declares the built-in without loading the plugin; `RelayPeerApp` (where a composition root hands its federation app to the relay)                          |
| `@notrecode/relay/peer`      | Installation peers (VT8): `PeerUrls` (`relays://…/v1/rendezvous/<id>/<did>`), `makeRelayHttpClient` (scoped: federation's HTTP client over the relay, pooled channels), `serveHttpTunnel`       |

| Operation         | Kind     | Channels                                                   | Notes                                                                                                                                                                                                                                                                                                             |
| ----------------- | -------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `devices.pair`    | mutation | tool, MCP, `notre pair`, `@admin`                          | Single-use link + terminal QR. `expose` defaults to `["@default"]`; `@admin` only when listed. `ttlSeconds` default 600. `deviceTtlSeconds` (60 s – 365 d) gives the paired device a lifetime; `approve: true` grants it run approvals; `confirm: true` holds the device until the owner confirms the match code. |
| `devices.list`    | query    | tool, MCP, `notre devices list`, `@admin`                  | Newest first; `includeRevoked` adds revoked ones. Each row carries `expiresAt`, `approve`, `confirmedAt` and, while it waits for its owner, `sas` (the match code).                                                                                                                                               |
| `devices.confirm` | mutation | tool, MCP, `notre devices confirm <id> --code …`, `@admin` | The owner's code check: admits a device paired with `confirm: true`, refuses a code that differs, idempotent once confirmed.                                                                                                                                                                                      |
| `devices.revoke`  | mutation | tool (destructive), MCP, `notre devices revoke`, `@admin`  | `confirm: true` required. Open sessions of that device close at once in this process, within `revocationCheckSeconds` elsewhere.                                                                                                                                                                                  |
| `devices.self`    | mutation | tool, MCP, `notre devices self`, `@default`                | The calling device (its did is the participant): name, exposure, expiry, approval grant, last use. `revoke: true` revokes itself; its session closes 200 ms later so the answer arrives. A caller that is no device is refused.                                                                                   |
| `relay.status`    | query    | tool, MCP, `notre relay status`, `@admin`                  | Relay URL, rendezvous, installation did, connection (`null` outside `notre serve`), sessions, devices, open links.                                                                                                                                                                                                |
| `relay.pair`      | mutation | tool, MCP, `notre relay pair --link …`, palette            | Pairs **this installation** with another one from its `devices.pair { peer: true }` link, proving this installation's own did:key (no new key). Returns `{ installation, url, deviceId }`; `url` is the peer's `relays://` federation URL.                                                                        |
| `relay.serve`     | stream   | internal                                                   | The outbound connection; the server profile runs it while it serves. Emits `Connecting`, `Connected`, `Disconnected`, `Paired` (a device waiting for its owner, with the match code).                                                                                                                             |

## Use

```sh
notre plugins enable relay
notre config set relay.url wss://relay.example.com       # a Node relay, or the Cloudflare Worker's RelayRoom
notre config set relay.appUrl https://app.example.com/   # where the web app is hosted; the link opens it
notre serve                                               # holds the relay connection (relay.serve)
notre pair                                                # prints the QR code and the link (plugins/relay/artifacts/relay-pair.txt)
notre pair --scope ui --expires 2h                        # drive agents, and lose access after two hours
notre pair --scope view --expires 7d                       # reads only, for a week
notre pair --scope ui --expires 2h --approve               # also lets the device approve the runs it starts
notre pair --confirm                                      # hold the device until you compare the codes both screens show
notre devices list                                        # a waiting device prints its code
notre devices confirm dev_… --code XXXX-XXXX              # retype what the phone shows
notre devices list
notre devices revoke dev_… --yes
```

`--scope` names a grant instead of an exposure list: `view` (reads only), `drive` (`@default`, today's phone),
`ui` (`+ @ui`: start, steer and interrupt agent turns; read plans, the keep-awake status and a thread's subagents) and `admin` (`+ @admin`: plugins, config, pairing). Direct tool
access is not a preset because the tool set is whatever the plugins expose in the current generation: list the ids with
`--scope shell.run,fs.read` (or `--expose`). `--expires` takes seconds or a duration (`30m`, `2h`, `7d`, `1d12h`); without
it the device never expires.

Approvals are **not** implied by any scope: a device that starts an agent turn can see its parked tool call but not
approve it unless the owner paired it with `--approve` (a rejection stays allowed: refusing a call grants nothing).
That keeps the human-in-the-loop gate with the person whose machine runs the call: a `@default` device holds
`runs.start` and `runs.approve`, so without the guard it would answer its own parked call
(`plugins/relay/test/approvals.test.ts` proves it did before this rule).

### The match code (`--confirm`)

`notre pair --confirm` pairs a device that reaches **nothing** until a person on the installation compares the code both
screens show and confirms it. The code is `XXXX-XXXX`, Crockford base32 (no `I`, `L`, `O` or `U`, so nobody misreads
one aloud): the first 40 bits of `SHA-256("notrecode-relay/1 sas" ‖ transcript hash)`, where the transcript holds both
ephemeral X25519 keys, the rendezvous and the pinned installation did. `sasOf` in `src/channel.ts` derives it on each
side from its own handshake, so **neither side chooses it**: a relay that terminates two handshakes (a man in the
middle) makes the two screens read two different codes, and guessing a matching one costs 40 bits in a single online
try (`test/sas.test.ts` proves both directions, two pairings differing, and the spliced-handshake case).

The device shows the code on the pairing page; `notre serve` announces `Paired` with the same code, and `notre devices list`
prints it for the waiting row. Until `notre devices confirm <id> --code <code>` matches, the installation answers that
device's Resume with `Refused` (close code 4412) and refuses its token on every call. A code that differs admits
nothing: it names the device and points at `notre devices revoke`, because a mismatch is the signal to look for someone
between the two. The refusal lives in `host.ts` (handshake and per-call `Authenticate`) and in the plugin's `admit`
guard, all off one predicate (`deviceRefusal` in `src/store.ts`: revoked → expired → unconfirmed). Confirmation is
opt-in for the same reason `--approve` is: a QR-only pairing keeps its one-scan flow, while a helper session (see
the retired help-link plan, in version control history) asks for it. The code is kept only while a device waits (it is worthless without that device's
live handshake) and cleared on confirmation (`test/confirmation.test.ts`).

### The two pairing methods (`link`, `code`)

Pairing is a protocol with pluggable methods ([`@notrecode/pairing`](../pairing/README.md)); this plugin contributes both
methods every installation has, each with `strength: 'normal'` and `match: { keys: [id] }`, so `pairing.offer`,
`pairing.accept`, `pairing.decide` and `pairing.watch` route on the method and nothing in the kernel learns what a
carrier is. Both end in the same `devices.*` registry, so a device's exposure, lifetime, approval and revocation do not
depend on which method paired it. `notre pair` is `pairing.offer { method: 'link' }`; `notre join` is `pairing.accept` on
whichever value it was given.

| Method | Presents                  | Who decides               | What a leak costs                                                                                   |
| ------ | ------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| `link` | the link, its QR          | nobody (single use + TTL) | one device, until the owner sees `devices list`; `--confirm` makes the owner compare the code first |
| `code` | one `notre-door-1:` value | the owner, every joiner   | nothing: the door carries no secret, and the owner's `pairing.decide` is what creates the device    |

**A door** is a pairing row of kind `code` (`src/door.ts` prints it as `notre-door-1:<base64url>`): the relay to dial, the
rendezvous, the installation did to pin, the door id and when it expires — **no secret**. The joiner opens a
`request`-mode channel (`PairingMode` `request`, `ClientAuth.Request`): no pairing secret is mixed into the keys, the
handshake still pins the installation's did and authenticates the joiner by a signature over the transcript, and the
match code comes out of that transcript on both sides. The host parks the request in `relay_requests` and waits; the
joiner reads its code out; the owner compares it and answers `pairing.decide { allow, confirm: true }`, which is what
creates the device (confirmed: the decision _is_ the consent). The approval stores no token: the serving channel that
holds the joiner mints one in memory and hands it over, so a joiner that hung up leaves a device no token opens. Until
then **no device exists**, so an unapproved code has nothing to admit.

The door stops answering when its offer expires, when five requests have been refused (`maxRefusedRequests`), or when
five joiners are parked at once (`maxPendingRequests`); the joiner gives up at the door's own `expiresAt`. Every method
scoped operation is owner-side: `pairing.*` is in no exposure group, so a paired phone granted `@default` cannot mint an
offer, read the requests, decide one or join as someone else (`../pairing/test/pairing-methods.test.ts` proves each refusal with
`OperationDenied`). The decision reaches a serving process that may not be the one the owner typed in: the host polls
its request row (`requestDecisionCheck`, default 1 s, as the revocation check already does), so `notre serve` and
`notre pairing decide` can be two processes.

`pairing.accept` answers the contract's `credentials: null`: the token a joiner received stays with it, because this
build has no secret writer to put behind a `secret:` reference, and no log, artifact or terminal ever sees it.

The phone opens the link; the page (`src/web/pair-page.ts`, the page route `./page/pair`) pairs in the browser and stores its credentials, then
the app connects with the unchanged transport client over `relays://`:

```ts
const client = yield * connect(transportUrlOf(credentials), { token: credentials.token }).pipe(Effect.provide(layerRelayWebSocket(credentials)))
const threads = yield * client.invoke(threadsList, {})
```

A standalone relay: `NOTRECODE_RELAY_PORT=8787 node plugins/relay/src/node.ts` (put TLS in front), or the Cloudflare Worker in
`deploy/` (one `RelayRoom` Durable Object per rendezvous, routed from `/v1/rendezvous/<id>`).

## Installation peers (VT8)

Two installations federate without a public URL on either side. The installation that is called (B) keeps its relay
connection (`notre serve`); the caller (A) only dials out.

```sh
# On B (federation and the relay built-in on, `notre serve` running)
notre relay status                      # peer url  relays://relay.example.com/v1/rendezvous/<id>/did:key:z…
notre config set federation.publicUrl relays://relay.example.com/v1/rendezvous/<id>/did:key:z…
notre devices pair --peer               # a single-use link: notre-relay-pair:#relay=…&sk=…
# On A (relay built-in on; no relay.url needed)
notre relay pair --link 'notre-relay-pair:#…' --name laptop-a
# Then share and accept as usual (notre share / notre accept); B's invitations carry its relays:// URL.
```

1. **Pairing reuses device pairing.** `devices.pair { peer: true }` mints the same single-use link (it needs no
   `relay.appUrl`, and the device gets no transport operations unless `expose` lists some). `relay.pair` on A runs the
   pair-mode handshake with **A's installation key** as the device key, so B lists A by A's own did and `devices.revoke`
   cuts it off; A stores nothing new (its key is already in its database).
2. **HTTP exchanges on a reused channel.** A peer channel is a resume-mode channel whose `Resume` says `channel: 'http'`.
   After `Resumed`, the records carry `Request { method, path, headers, body }` one way and `Head { status, headers }`,
   `Chunk { data }`…, `End` the other, 64 KiB per chunk; then the next `Request`. The client keeps a channel whose
   response it read to `End` in a per-installation pool (4 idle at most, closed after 30 s unused or when its scope
   closes) and sends the next request on it, so only the first exchange pays the relay round trip and the X25519
   handshake; a channel whose consumer stopped early closes. A pooled channel the host closed meanwhile fails before its
   response head, so the request goes out once more on a fresh channel, whose handshake re-checks the pairing (a
   revocation closes open peer channels at once, like device sessions). When A closes its channel, B stops the answer it was
   sending, so a watch A stopped does not keep running on B. B runs the request through its federation app (the same
   `/federation/call|watch|…` routes, signatures and capability checks as over HTTPS), so the relay adds reachability,
   not authority. A watch streams its NDJSON lines as they come.
3. **`makeRelayHttpClient`** builds an `HttpClient` that sends `relay://` / `relays://` URLs through the relay and everything else
   to the client it wraps; `reuse: false` opens a channel per exchange. Federation takes it (scoped) through `startInstallation({ peerHttpClient })` /
   `layerFederatedInstallation({ peerHttpClient })`; the runtime always wraps federation's client with it, so a host
   record with a `relays://` URL just works. B finds its peer app from federation's services in the same kernel
   (`startInstallation`), or from `RelayPeerApp` (the runtime provides it from the federation mount). Without a peer app
   B refuses `http` channels with a hint to enable federation.
4. **URL form.** Peer URLs put the did in the path (`…/rendezvous/<id>/<did>`), not in the query like device URLs, so
   federation can append `/federation/call`. Federation's `HostUrl` and `federation.publicUrl` accept `relay(s)://`.

### Path ladder: LAN direct, iroh, then the relay

A carrier plugin registers a `DirectCarrier` in `RelayCarriers` (`src/carrier.ts`; the runtime provides it, empty by
default). The opt-in [LAN carrier](../carrier-lan/README.md) and [iroh carrier](../carrier-iroh/README.md) register while enabled.

1. **The installation listens beside the relay.** While `relay.serve` runs, each registered carrier listens
   (`listenDirect`, `src/host.ts`) and every peer it accepts is served exactly like a relay client: same handshake,
   pairing, match code and transport. A carrier this platform lacks (`CarrierUnavailable`, no iroh prebuild on Intel
   Macs) or that cannot bind (`CarrierDialFailed`) is logged with its hint and left out.
2. **A `code` offer lists the reaches.** The offer lists `Lan` and `Iroh` before `Relay` when those carriers are enabled.
   Links stay relay-only: a phone browser cannot dial raw TCP or iroh.
3. **The joiner races them** (`raceCarriers`, `src/race.ts`): LAN direct at once, iroh after 250 ms, the relay after
   1.5 s (`headStarts`, plugin option), and a rung starts at once when every one before it failed. The first carrier
   established wins; the losers are interrupted and their sockets and endpoints closed (in the background, awaited by the
   caller's scope). The same end-to-end handshake runs on the winner, so a direct path changes latency, never trust.
   When every rung fails the join fails with the relay's own error and hint.
4. **Both sides report the path.** `PairResult.path` and `pairing.accept`'s `path` are the winner's
   (`iroh-direct`, `iroh-relayed`, `lan`, `relay`); the installation records each device's path on pairing and on every
   session, and `relay.status` (`notre relay status`) lists them in `devicePaths` with the reaches it listens on in
   `direct`; `notre get-help` prints it in its "session live" line (`direct (iroh) 192.168.1.4:51820`).

5. **A resume races too.** The credentials a device keeps carry the reach that reached the installation last
   (`DeviceCredentials.reaches`, optional, so older credentials still decode), and the device-side socket
   (`RelaySocket.layer(credentials, { carriers })`) races it with `dialInstallation` before the relay: a thread resumed
   on the same network stays off the relay, and an address that went stale costs its dial timeout before the relay
   answers. `pairByCode` reports the winning reach in `PairResult.reaches`. A portal stream races the reaches its
   `notre-portal:` link carries the same way.

Iroh was deferred here until 1.0 and official Node bindings made it a native addon keyed by our own Ed25519 seed (the
endpoint id is the key the did:key embeds, so no second identity exists); see `plugins/carrier-iroh/README.md`.

## Protocol

1. **Rendezvous.** `rendezvous = base64url(SHA-256("notrecode-relay/1 rendezvous" ‖ installation Ed25519 key))[0..32]`. The
   installation connects `?role=host`, gets `Challenge { nonce }`, answers `Auth { key, sig }`; the relay checks the key
   hashes to the rendezvous and the signature, then sends `Ready`. A newer authenticated host replaces an older one
   (`4409`), so a stale connection cannot lock the installation out; nobody else can host it.
2. **Envelope.** Clients send raw strings; the relay assigns each client an id and tells the host `Open`, `Data`,
   `Closed`. The host answers `Data { client, data }` or `Close { client, code, reason }`. `data` is base64url of a
   handshake message or a record.
3. **Handshake** (`channel.ts`). Client: `{ v, mode: pair|resume, e (X25519), n, pairing? }`. Host: `{ e, did, sig }`
   where `sig` is the installation's Ed25519 signature over the canonical transcript
   `{ protocol, rendezvous, mode, clientKey, clientNonce, hostKey, pairing }`. The client pins the did from the link.
   Keys: `HKDF-SHA-256(ikm = X25519 secret ‖ pairing secret (pair mode only), salt = SHA-256(transcript), info = c2s|s2c)`.
4. **Records.** `[u64 counter][AES-256-GCM(ciphertext‖tag)]`, nonce `[0,0,0,direction][counter]`, AAD = counter. The
   receiver accepts only the next counter: a replay, a drop, a reorder or a reflection ends the session. Keys ratchet
   (`HKDF(key, info = rekey)`) every `rekeyEvery` records on both sides.
   A message longer than one record crosses in parts: the two top bits of the authenticated header say "more follows"
   and "continues the one before", the counter keeps the other 62, so a relay can neither cut a message short nor join
   two. A record is at most the carrier's `maxRecordBytes` (LAN and iroh 65,535 bytes) or 512 KiB, which stays under the
   relay's 1 MiB frame once wrapped. A message that fits one record is byte for byte what it was before parts existed.
5. **Device auth** (first record, never in parts: nothing is joined for a device that has not proven its key). `Pair { device did, name, sig }` or `Resume { device did, sig }`, `sig` = the
   device's Ed25519 signature over `{ purpose, transcript hash }`. Pair consumes the pairing and registers the device in
   one transaction and answers `Paired { deviceId, token, installation }`; Resume answers `Resumed` or `Refused`.
6. **Transport.** After `Resumed`, each message carries one transport frame. The host takes up to 32 MiB in one message, as
   its own socket does, and refuses more with `too-large`; an answer has no limit. The host serves them with the transport's
   own `serveSocket` (first-frame `Hello { token }`, exposure, typed errors), so nothing is relay-specific above the
   socket. The token must belong to the device that proved its key on this channel.

## Design decisions

1. **WebCrypto everywhere** (`effect/crypto` layers): the same channel code runs in Node, workerd and Chromium; no
   Noise library. AES-256-GCM because it is native on every WebCrypto (ChaCha20 would be pure JS).
2. **The installation key is federation's.** `loadInstallationIdentity` reads the same `installation` key, so the
   rendezvous and the signed transcript are bound to the did federation publishes, whether federation is on or not.
3. **Shared state in SQLite** (`relay_devices`, `relay_pairings`): `notre pair` (a one-shot process) writes the pairing,
   `notre serve` consumes it. Tokens are stored as SHA-256; the pairing secret is stored until used or expired (the host
   needs it to derive the keys) and burns after 5 failed handshakes. A pairing carries the device's own lifetime
   (`device_ttl_ms`, copied to `relay_devices.expires_at`) and its approval grant (`approve`), so both survive a restart
   and a different process doing the pairing.
4. **A refused resume looks like a refused token.** The device socket turns the installation's encrypted `Refused` into
   the transport's `Rejected`, so a revoked device's client fails `Unauthenticated` and stops retrying.
5. **Hub without XState.** The room lifecycle has three states (no host, host authenticating, host ready) kept as two
   fields; a machine would put XState into the Worker bundle for no added check. Revisit if the room grows states.
6. **QR by `uqr`** (MIT, zero dependencies), adopted: an encoder needs Reed-Solomon, masking and version selection, and
   writing one would need a decoder to prove. The test decodes the matrix with `jsQR` (dev dependency).
7. **Off by default** (PS2): the built-in dials a third party. `relay.serve` runs only in the server profile.
8. **Lifetime and approvals are enforced on every device-reachable call.** The relay plugin admits the operations a
   paired device can reach (the exposure groups `@default`/`@ui`/`@admin`, as the runtime expands them, plus its own
   `devices.*`/`relay.*` operations) and re-reads the calling device's row when the participant is a did:key (a local
   caller, an agent or a federation peer never matches a row): an expired, revoked or unconfirmed device is refused with
   the pairing hint even between session checks, which also close the session (`4411` expired, `4410` revoked). The
   operations that decide a parked gate declare `approval: true` (`runs.approve`, `reviews.accept`, `hooks.approve`,
   `compositions.approve`, `capabilities.accept`, `agent.plan.approve`), and the guard refuses them for a device whose
   pairing did not grant `approve`, because that device started the work whose decision it would make. An operation a
   device cannot reach installs no guard at all, so it keeps compiling to its bare implementation (architecture rule 7).
9. **A grant covers what it starts.** A device's exposure is what it may call, not what those calls may spend: `@default`
   holds `runs.start`, so `runs.start` checks the started kind against the caller's grant. A kind that spends the owner's
   resources declares its start operation (`agent.turn` → `agent.run`), and a device not paired with it is refused at
   admit with the hint to pair it with `--expose agent.run` (or `--scope ui`). Every kind declares one, `null` for a kind
   any exposed caller may start: an undeclared kind is refused for a device (fail closed), never silently public. The
   same gate covers `runs.resume`, `runs.retry`, `runs.fork` and a child run a body starts (`runChild`). `@tools` in a pairing means the tool set of
   the generation the host serves (`plugins/relay/src/plugin.ts` resolves it through `tools.ids` and refreshes it), not a
   silently empty list; a pairing that leaves it out never gets it.

## Tests

Channel reuse, `node plugins/relay/bench/peer-exchange.ts` (50 sequential `messages.list` from A to B through a
loopback relay; Apple M4, load average ~30 from other agents, so wide spread), three runs on 2026-11-25:

| Mode                              | ms / exchange    | relay channels opened |
| --------------------------------- | ---------------- | --------------------- |
| one channel per exchange (before) | 19.4, 55.5, 15.3 | 50                    |
| pooled channel (after)            | 16.5, 17.1, 7.8  | 0                     |

An earlier quieter run: 9.0 before, 3.7 after.

Peers: `plugins/relay/test/peers.test.ts` (two `startInstallation`s, one loopback relay: B publishes a `relay://`
URL, A pairs with `relay.pair`, then posts to, lists and watches B's thread through the relay; the relay's frames hold no
message text, operation name, route, participant did or signature; five more calls open no relay channel; a signed call
accepted through the relay is refused as a replay on B's loopback route, because both peer apps of one installation
share one nonce cache; a revoked peer is refused at the next exchange); `verification/acceptance/test/13-installations-federate-through-relay.test.ts`
(TR1: a standalone relay process, B on `notre serve` publishing its `relay://` URL, A — which never serves — pairs with
`notre relay pair`, accepts B's invitation, then sends to and lists B's thread) and
`plugins/relay/test/cli-relay-peers.system.test.ts` (`notre relay status` peer url, `notre devices pair --peer`, `notre relay pair`,
`notre devices list` on B shows A's did; recorded in `plugins/relay/artifacts/relay-peers-pair.txt`). Mutation-checked: a
client that does not route `relay://` URLs through the relay, a client that does not reuse channels, or one nonce cache
per peer app fail the peers test; a runtime that does not wrap federation's client fails the acceptance test.

`pnpm exec vitest run plugins/relay` (unit) and `--project system plugins/relay plugins/relay/test/cli-relay-pair.system.test.ts
plugins/relay/test/pair-browser.system.test.ts deploy/test/relay.system.test.ts`:

1. `channel.test.ts`: matching keys and transcript, tampered record, replayed/skipped/reflected record, wrong pinned
   did, swapped ephemeral key, wrong pairing secret, rekey in step (a non-ratcheting peer fails at record 2);
   a long message crosses in parts its carrier takes and is read whole across key changes, a changed part mark, a dropped
   part and a part before the device is proven are refused. `any-size.test.ts` (Node relay with its default limits): a
   paired phone gets a 3 MB answer and sends one of more than 1 MiB, and the same connection answers the next call.
2. `hub.test.ts`: only the key holder hosts, backlog bound, rate limit, frame size, full room.
3. `qr.test.ts`: link fields round-trip, QR decoded by jsQR equals the link, relay URL mapping.
4. `relay.test.ts` (Node relay, loopback): pairing end to end, `threads.list` over `relays://`, the relay's
   frames hold no token, seed, pairing secret, title, operation name or `Hello`; `@admin` denied unless granted; a link
   pairs once; revocation closes the session and refuses the reconnect; frames replayed by the relay are refused.
5. `expiry.test.ts`: the device lifetime is copied from the pairing and expires at that instant (`TestClock`), a device
   without one never does, `devices.list` shows it, an expired device is refused on its very next call and on reconnect
   with the pairing hint, and `--scope`/`--expires` parse as documented.
6. `approvals.test.ts`: a device paired without the approval grant cannot answer the approval its own run parked
   (`OperationDenied`, the side effect never runs); the same device paired with `approve: true` can. Before the rule,
   the first test failed with the run `completed` and the device's did as the approver.
7. `sas.test.ts`: both ends of one handshake derive one code (format `XXXX-XXXX`, Crockford), the code is a pure
   function of the transcript and two pairings differ, and a relay that splices two handshakes gives the two sides two
   different codes while the spliced halves cannot open each other's records.
8. `confirmation.test.ts` (Node relay, loopback): the installation announces `Paired` with the device's code, the device
   is refused (`Unauthenticated`, the hint names `notre devices confirm`) until the owner retypes it, a code that differs
   admits nothing, the code may be typed without its dash and in any case, and a pairing that did not ask for
   confirmation still admits its device at once.
9. `../pairing/test/pairing-code.test.ts` (Node relay, loopback): the door round-trips through its prefix only; the joiner reads a
   Crockford code off its own handshake and the owner sees that same code on its request; **no device exists before the
   approval**, and the approval creates a confirmed one whose token the channel mints and hands to the joiner (no token is ever written to
   the request row; `../pairing/test/pairing-methods.test.ts` checks a joiner that hung up before the approval); a refusal pairs nothing; five refusals burn the door; an expired door is refused, as is
   a joiner pinning another installation's key.
10. `../pairing/test/pairing-methods.test.ts` (through `@notrecode/pairing`): `pairing.methods` lists `link` (link + QR, no decision) and
    `code` (one code, owner decides); a link offer pairs through `pairing.accept` and `pairing.watch` reports the device;
    `grant.confirm` holds a link device until `devices.confirm`; a code offer parks the joiner until `pairing.decide`,
    which creates the device and whose `Paired` event carries the same code; five refusals burn it; and a paired phone is
    refused `OperationDenied` on all four `pairing.*` operations.
11. `plugins/relay/test/cli-relay-pair.system.test.ts`: `notre pair --confirm` QR → a device pairs → `devices list` shows its code →
    `notre devices confirm <id> --code <code>` → `devices list`, `relay status`, `revoke` (recorded in
    `plugins/relay/artifacts/relay-pair.txt`; the output is unchanged by `notre pair` now minting through `pairing.offer`).
12. `plugins/assist/test/get-help-cli.system.test.ts --method code`: the host prints one `notre-door-1:` code, `notre join` on another
    installation parks its request, **no device exists while the request waits**, and the host's approval shows one code on
    both screens and one confirmed device (the link method's whole session is the same file's other tests).
13. `plugins/relay/test/pair-browser.system.test.ts`: Chromium pairs on the page (WebCrypto), the page shows the match code, then
    the app lists threads over `relays://` (screenshots `apps/web/artifacts/relay-*.png`).
14. `deploy/test/relay.system.test.ts`: the same pairing and call through the `RelayRoom` Durable Object in workerd; the
    bundle stays free of `node:`.

## Open

1. No hibernation: the Durable Object keeps its sockets in memory (`accept`, not `acceptWebSocket`), so a room bills
   while connected.
2. One relay URL per installation; no relay failover or several relays at once.
3. The device key lives in `localStorage`; a non-extractable WebCrypto key in IndexedDB would keep script-readable
   storage from copying it.
4. Rate limits are per connection; there is no per-IP limit on new connections (the Worker platform has its own).
5. The transport's denial hint names `server.expose`; for a device, the fix is pairing it with a wider `--scope` (or
   `--expose`), or, for an approval, `--approve`.
6. A channel carries one exchange at a time: concurrent requests to one installation open more channels. Multiplexing
   would save them, at the cost of request ids and per-request flow control inside the tunnel.
7. The match code is shown by `notre serve`'s `Paired` event and by `notre devices list`, not by `notre pair`: the handshake
   happens in the serving process (`notre pair` only mints the link), so the minting command has no code to show. A
   `--confirm` pairing whose `notre serve` is in the foreground prints it there; without that terminal, `notre devices list`
   carries the same code.

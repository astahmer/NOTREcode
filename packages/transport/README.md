# @notrecode/transport

Kernel operations over the network: one Schema-defined frame protocol over WebSocket (invoke, stream, cancel) and `POST /invoke/<operation id>` for unary calls, plus a typed, auto-reconnecting client. Both server paths dispatch through `kernel.invokeEncoded` / `streamEncoded`, and failures travel as the kernel's `WireError`. Replaces the retired `poc/multiplayer` (server, client, protocol), `poc/web-hmr` (generation frames, browser client) and `poc/federation` (exposure rule) spikes; [`plugins/threads`](../../plugins/threads/README.md) hosts the data, [`apps/web`](../../apps/web/README.md) the browser client, [`plugins/federation`](../../plugins/federation/README.md) the peer transport.

The package defines no operations. It is the boundary through which every operation is called remotely.

## Exports

`@notrecode/transport` (server side):

| Export                                                         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve(options)`                                               | Binds the transport on Node (`NodeHttpServer`, 127.0.0.1, free port by default). Needs `Kernel`, `Authenticate`, `Scope`. Returns `{ url, wsUrl }`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `makeTransportApp(options)`                                    | The same transport as a platform-neutral HTTP app, to mount on any `HttpServer` (Bun, workerd).                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `serveSocket({ socket, connectionId, expose, helloTimeout? })` | Serves the frame protocol on one already-open `Socket` (needs `Kernel`, `Authenticate`): same first-frame auth, exposure and dispatch. `@notrecode/relay` runs it over each decrypted device channel.                                                                                                                                                                                                                                                                                                                                              |
| `TransportOptions`                                             | `{ expose; helloTimeout?; credentialRecheck?; health?; protocol?; streamBuffer?; maxFrameBytes?; maxInFlight? }`. `expose` is required; `health` answers `GET /health` (off by default); `protocol` the versions served (default `supportedProtocol`, 1–2); `credentialRecheck` how often an open stream re-runs its credential's `recheck` (default 15 s); `streamBuffer` the elements a stream reads ahead of its consumer's credit (default 256); `maxFrameBytes` (default 1 MiB) and `maxInFlight` (default 256) per connection (decision 14). |
| `Exposure`                                                     | `ReadonlyArray<string>` of operation ids, or `(operation, participant) => boolean`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Authenticate`, `Authenticated`                                | Service: `authenticate(token) → Effect<{ participant, scope, granted? }, Unauthenticated>`. `granted` lists the operation ids the caller may use when the exposure is per caller (a paired device, a scoped token); the transport provides it as the kernel's `CallerGrant`, so an operation can refuse what a granted operation would start (a run kind that spends the owner's accounts).                                                                                                                                                        |
| `layerStaticTokens(map)`                                       | A fixed token table, for tests and single-user local installations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ProtocolRange`, `supportedProtocol`, `negotiate`              | Protocol versions: `{ min, max }`, what this package speaks, and the highest common version of two ranges (`undefined` when none).                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ClientFrame`, `ServerFrame`, `Participant`, `GenerationInfo`  | The wire Schemas, for clients written in another language or runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Unauthenticated`, `Disconnected`, `ProtocolError`             | Transport errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`@notrecode/transport/contracts`: `contractManifest`, `contractFingerprint`, `OperationContract`, `ContractManifestSchema` (JSON Schema per operation and its fingerprint; `operations.contracts` serves them, `@notrecode/language-host/manifest` re-exports them).

`@notrecode/transport/client` (browser-safe: Effect, `effect/socket`, `effect/crypto` WebCrypto and kernel types only):

| Export                                              | What                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connect(url, { token, reconnect?, openTimeout? })` | Needs `Scope` and a `Socket.WebSocketConstructor`. Returns a `TransportClient` once welcomed; fails `Unauthenticated` (token refused) or `Disconnected` (unreachable).                                                                                                          |
| `TransportClient`                                   | `participant`, `invoke(op, input, { correlationId? })`, `stream(op, input)`, `generations`, `status` (`connected` / `reconnecting` / `closed`).                                                                                                                                 |
| `ClientError`                                       | `InvokeError \| Disconnected \| Unauthenticated \| ProtocolError`. `invoke`/`stream` fail with `E \| ClientError`, where `E` is the operation's own error. `ProtocolError.kind`: `version` (no common protocol), `contract` (drifted operation), `overflow` (see flow control). |
| `ConnectOptions`                                    | `{ token, reconnect?, openTimeout?, protocol?, streamWindow? }`: `streamWindow` (default 64) is the most elements one stream holds unconsumed.                                                                                                                                  |
| `stream(op, input, { onLagged? })`                  | `onLagged({ cursor })` runs when the consumer reaches a lag, just before the client resubscribes after `cursor`. `client.backlog` → `{ streams, queued }`; `client.protocol` → the negotiated version.                                                                          |

## Usage

```ts
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { layerStaticTokens, serve } from '@notrecode/transport'

const server =
  yield *
  serve({ expose: ['threads.list', 'threads.watch'] }).pipe(
    Effect.provideService(Kernel, yield * makeKernel(plugins)),
    Effect.provide(layerStaticTokens(new Map([['alice-token', { participant: { id: 'alice', kind: 'human' }, scope: {} }]]))),
  )
```

```ts
import * as BrowserSocket from '@effect/platform-browser/BrowserSocket'
import { connect } from '@notrecode/transport/client'

const client = yield * connect('ws://127.0.0.1:4000', { token })
const threads = yield * client.invoke(threadsList, { project: 'p1' })
yield * client.stream(threadsWatch, { project: 'p1' }).pipe(Stream.runForEach(render))
// provide BrowserSocket.layerWebSocketConstructor (browser) or NodeSocket.layerWebSocketConstructor (Node)
```

HTTP: `curl -X POST -H 'Authorization: Bearer <token>' -H 'x-correlation-id: …' -d '{"project":"p1"}' http://host/invoke/threads.list`. Status by `WireError` tag: `InvalidInput` 400, missing or refused token 401, `OperationDenied`/`ApprovalRequired`/not exposed 403, `ResolutionError` 404, `PlanDrift` 409, `OperationFailed` 422 (body carries the operation's encoded error). A server started with `health: true` answers `GET /health` with `{ "status": "ok" }` and no token: liveness only, no operation and no data.

## Callers in other languages

A caller written in any language needs two calls and no per-language wire format. `POST /invoke/operations.contracts`
is the describe document (`notre ops describe <id>` prints the same one): for each operation its kind, JSON Schema draft
2020-12 for its input, output and error, and a `fingerprint` — the first 16 hex characters of the SHA-256 of the
canonical JSON of `{ id, kind, input, output[, error] }`. A caller rebuilds that hash from the schemas it was served, so
it knows whether the contract it was written against still holds, and refuses a call that drifted **before sending it**
(the server decodes with the operation's own Schema and never learns which contract the caller remembers).
`POST /invoke/<operation id>` with `Authorization: Bearer <token>` then runs one unary operation.

```sh
curl -s -X POST -H 'Authorization: Bearer <token>' -d '{"ids":["threads.list"]}' http://127.0.0.1:7340/invoke/operations.contracts
curl -s -X POST -H 'Authorization: Bearer <token>' -d '{}' http://127.0.0.1:7340/invoke/threads.list
```

```py
# Standard library only: python3 -I fixtures/foreign/client.py --base-url http://127.0.0.1:7340
import hashlib, json, urllib.request
call = lambda path, body: json.load(urllib.request.urlopen(urllib.request.Request(
    base_url + path, json.dumps(body).encode(), {"authorization": f"Bearer {token}",
    "content-type": "application/json"}, method="POST")))
contract = call("/invoke/operations.contracts", {"ids": ["threads.list"]})["operations"][0]
fingerprint = lambda c: hashlib.sha256(json.dumps(
    {k: c[k] for k in ("id", "kind", "input", "output")}, separators=(",", ":"), ensure_ascii=False
).encode()).hexdigest()[:16]
assert fingerprint(contract) == contract["fingerprint"]  # no drift: the call may be sent
threads = call("/invoke/threads.list", {})
```

`test/foreign-http-caller.system.test.ts` runs `test/fixtures/foreign/client.py` this way against `notre serve --port 0`
on a scratch installation: it rebuilds the fingerprint of two operations, reads its describe document over HTTP, calls
`threads.list`, is refused `threads.create` with no token (401 `Unauthenticated`), and refuses a `threads.create` whose
remembered fingerprint drifted — the thread list is unchanged afterwards, so neither write reached the server. Ported
from `poc/interop/src/python/notrecode_client.py`, which stays as the prototype.

## Protocol

Client → server: `Hello { token, protocol?: { min, max } }`, `Invoke { id, operation, input, correlationId?, pin? }`, `Stream { id, operation, input, correlationId?, pin?, cursor?, credit? }`, `Credit { id, n }` (2), `Cancel { id }`. `pin { identity, plugins }` is `InvokeOptions.pin`: the caller names the behavior its call runs on, so a durable run a remote caller resumes keeps the generation it started on (the kernel refuses a pin it no longer serves with `PlanDrift`, exactly as it does locally).
Server → client: `Welcome { participant, generation, protocol?, contracts?, limits? }`, `Rejected { reason }`, `Incompatible { supported, hint }` (2), `Generation { generation, contracts? }`, `Result { id, output }`, `Element { id, output, cursor? }`, `Lagged { id, cursor }` (2), `Complete { id }`, `Failure { id, error: WireError }`, `ProtocolError { message }`.

Versions: **1** is the original frame set; **2** adds stream credits, `Lagged` and contract fingerprints. A `Hello` without `protocol` speaks 1; a `Welcome` without `protocol` comes from a version-1 server. Every field version 2 added is optional, so a version-1 peer decodes version-2 frames and the reverse.

## Design decisions

1. **First-frame authentication, not handshake headers.** The client's first frame is `Hello { token }`. Nothing dispatches until `Authenticate` accepts it; the server then answers `Welcome { participant, generation }`. A refused token or any other first frame gets `Rejected { reason }` and close code 4401. Silence past `helloTimeout` (default 10 s) gets close code 4400 and no `Rejected`: a late Hello says nothing about the token (a frozen browser tab completes its handshake but runs no script), so the client sees a drop and dials again. Unlike the retired spike's `Authorization` upgrade header, this works with a browser `WebSocket`, which cannot set headers. The client can also tell a refused token (`Unauthenticated`, not retried) from a network failure (`Disconnected`, retried); the spike had to match `401` in the `ws` error text. HTTP keeps `Authorization: Bearer`.
2. **Provenance is server-side.** `CurrentInvocation` (participant, scope, correlation id) is built from the `Authenticate` result and provided around each dispatch: on the whole stream for streams, because the kernel reads it when the stream starts. Payload fields never reach it. An `Authenticated.granted` set is provided the same way as `CallerGrant`, for the operations that must check what they start against the caller's grant (`runs.start`); without one, the caller is a local process and unrestricted.
3. **Exposure is required and defaults to deny.** `expose` has no default. The list form allows exactly its ids. The predicate form is evaluated on every call against the current generation, with the authenticated participant. A denial is `OperationDenied { by: 'transport' }`. An unknown operation gets the same denial, so callers cannot probe which operations exist (plan 08 rule 5).
4. **Resume contract.** The kernel's `OperationDef.resume` is the authority: `resume.cursor(output)` reads an element's position from the decoded output, and `resume.from(input, cursor)` builds the input that continues after it. The server calls `cursor` on every streamed element (decoding the encoded output with the operation's JSON codec, the same codec the kernel boundary uses), puts the result in the `Element` frame, and on a `Stream` frame with a cursor decodes the encoded input, applies `from`, and encodes it again before `streamEncoded` (so the kernel still owns decoding, validation and errors). An operation without a contract keeps the older shape: the server copies an element's own `cursor` field, and a cursor resumes by setting the input's `cursor` field (a non-object input is `InvalidInput`). Both paths are tested. A stream whose elements carry no cursor restarts from its original input on reconnect; deduplicating it is up to its consumer.
5. **Reconnect.** The first connection attempt fails `connect` at once. After that, a dropped connection is retried with `reconnect` (default: exponential from 100 ms, capped at 5 s). The backoff restarts after every welcomed connection. Each connection gets its own socket (`fromWebSocket` with `disableReconnects`), so a write pending on a dead socket fails instead of reaching the next connection before its `Hello`. Calls made while reconnecting wait. A unary call in flight when the connection drops fails with `Disconnected`, because it may have run, so it is not replayed. Streams resubscribe.
6. **Typed errors.** The client decodes `OperationFailed.error` with the operation's error Schema, so a remote call fails with the same class as a local `kernel.invoke`. Kernel errors (`OperationDenied`, `InvalidInput`, …) arrive as their classes through the `WireError` Schema.
7. **Generations.** `Welcome` carries the current `GenerationInfo`; the server forwards each later generation as a `Generation` frame. `client.generations` replays the current one, then emits changes.
8. **Cancellation.** Ending a client stream or interrupting `invoke` sends `Cancel { id }`. The server interrupts that request's fiber (`FiberMap`), so the operation's finalizers run. Closing a socket interrupts everything it started.
9. **Node shutdown workaround kept.** `NodeHttpServer.make(createServer, { websocket: { clientTracking: false } })`. `NodeHttpServer` creates its `WebSocketServer` lazily and registers its release before the serve finalizer that closes upgraded sockets. With client tracking, `wss.close` would wait for those sockets forever. `createServer` from `node:http` is the package's single `node:*` import (in `node-server.ts`); `makeTransportApp` has none.
10. **Correlation ids** come from the client when given (`correlationId` field, `x-correlation-id` header). Otherwise they are `<connection>:<request id>` or `http:<uuid>`. A correlation id is a trace label, not an authority claim.
11. **Credit-based flow control (protocol 2, VT13).** A stream opens with `credit = streamWindow - queued`; the client sends `Credit { n }` after consuming half a window, so it never holds more than `streamWindow` elements. The server reads the operation into a bounded buffer (`streamBuffer`) and sends one element per credit. A full buffer while credit remains only means the socket is slower than the source, so the reader waits. A full buffer with no credit means the consumer is behind: when the last element sent carries a cursor, the server ends the stream with `Lagged { cursor }` and stops reading; the client delivers the elements it holds, then calls `onLagged` and resubscribes after that cursor with a fresh request id (so a late element of the cancelled request cannot pass for a new one). This is the events-bus `Lagged` semantics (a lag costs a re-read, never memory) over the kernel's resumable subscriptions (`OperationDef.resume`). A stream with no cursor cannot resume, so it never lags: its reader waits and the operation's own source is backpressured. Against a version-1 server (no credits) the client enforces the same window itself: an overrun cancels the stream and resumes it from its cursor, or fails with `ProtocolError { kind: 'overflow' }` when it has none.
12. **Version negotiation (VT12).** The client sends its range in `Hello`; the server picks the highest version both speak and says it in `Welcome`. No overlap gets `Incompatible { supported, hint }` and close code 4426; the hint names the side to upgrade. The client fails `ProtocolError { kind: 'version' }`, which it does not retry. A rolling upgrade runs servers on 1–2 while clients move from 1 to 2.
13. **Contract drift is refused, not tolerated (VT12, plans/09).** On protocol 2, `Welcome` (and each `Generation`) carries the fingerprint (`operations.contracts`) of every operation the token may call. Before sending a call the client compares its own definition's fingerprint; a difference fails `ProtocolError { kind: 'contract' }` with the hint to align plugin versions, and nothing is sent. A fingerprint cannot say whether two schemas are compatible (a widened input is, a narrowed output is not), so the transport never guesses; a structural compatibility check would need both JSON Schemas on one side. An operation the server did not fingerprint (not exposed) goes to the server, which denies it. Fingerprints are cached per definition object; the SDK bundle pays ~6.5 KB gzip for them (packages/sdk budget note).
14. **Connection limits.** A client frame larger than `maxFrameBytes` (UTF-8) is refused without decoding it: the encoder writes `_tag`, `id` and `operation` first, so the server answers that request id with `Failure { InvalidInput }` naming the limit and the fix (`server.maxFrameBytes`), and the connection stays open; a frame that is not a request gets `ProtocolError`. `POST /invoke` bodies get the same limit (400). A connection that already runs `maxInFlight` invocations and streams gets `Failure { OperationDenied }` for one more until one ends. On protocol 2, `Welcome.limits` advertises both, and the client refuses an oversized request itself (`InvalidInput { by: 'client' }`) without sending it. The runtime reads `server.maxFrameBytes` and `server.maxInFlight` when the server starts.

## Tests

`pnpm exec vitest run --project unit --project system packages/transport`:

1. `test/protocol.test.ts` (unit): frame round-trip with a delegated participant chain, undecodable frames, cursor read/write (field fallback), exposure list/predicate/unknown.
2. `test/transport.system.test.ts` (real loopback sockets, `NodeSocket.layerWebSocketConstructor` = Node's built-in `WebSocket`, the same API as a browser's): auth required (bad token, frame before `Hello`, silent socket, HTTP 401), `GET /health` opt-in and token-free, provenance from the token, allowlist deny (list and predicate, WS and HTTP), typed error round-trip, stream and invoke cancel observed on the server, resume after a server restart without duplicates (a string cursor field, and a numeric `seq` cursor through a kernel `resume` contract), generation frames after `kernel.reload`.
3. `test/flow.system.test.ts` (real loopback sockets): negotiation picks the highest common version; a deliberately slow consumer of an endless stream stalls after 3 elements while the server reads at most `window + buffer + 2` elements and the client holds at most its window, then gets `Lagged` and resumes with every element exactly once, in order; a stream without a cursor is backpressured, never lagged; a version-1 server and a version-2 client agree on 1 and the client still bounds and resumes; no common version is refused with a hint in both directions; a drifted contract (unary and stream) is refused before it is sent, a matching one runs, and a version-1 server (no fingerprints) leaves only decoding to catch it. Mutation-checked: an unbounded server buffer, or a client that ignores its window, times the bounded tests out.
4. `test/remote-pin.test.ts` (unit, one loopback socket in-process): a pin sent with an `Invoke` frame keeps its generation across `kernel.reload` (the pinned impl answers while an unpinned call runs the new one), and a pin whose generation the server released is refused with `PlanDrift`. Red before the envelope carried the pin: the pinned call answered with the new generation's impl.
5. `test/limits.system.test.ts`: an oversized request is refused by the client before sending (with the advertised limit), by the server when a raw client ignores it (the escaped request id is answered, nothing runs) and on `POST /invoke`; a connection at `maxInFlight` gets a denial with the hint until its running call is cancelled. Mutation-checked: removing either check fails both tests.

## Open

1. **Snapshot/delta subscriptions** (plan 12 row): the transport carries whatever an operation emits. A first-class `{ snapshot, delta }` subscription shape belongs in the kernel (see "Kernel changes wanted").
2. **Limits**: a version-1 client against this server has no credits, so its streams are not flow-controlled by the server (frame size and in-flight limits still apply). Server-to-client frames have no size limit: an operation's output is sent whole.
3. **Static tokens only**: `layerStaticTokens` compares map keys. Real sessions, API keys or signed tokens (`secret:ALIAS`, UCAN) are other `Authenticate` layers. Token rotation on a live connection: a credential with a `recheck` (web sessions, guest invitations) is checked before every call and every `credentialRecheck` (default 15 s) on an open stream, which ends with `OperationDenied { by: 'credential' }`; a static token has no recheck and keeps its connection until it drops.
4. **Correlation ids are caller-chosen** when present (limitation carried from the retired spike). Nothing stops a client from reusing another's.
5. **Multicast**: each subscriber runs its own plan. A shared stream must key on `(opId, planHash, input)` (recommendation carried from the retired spike).
6. **Hello timeout and reconnect timing** run on the wall clock. They are configurable, and the tests use short values that wait on signals, not assertions on time.
7. **Bun/workerd**: `makeTransportApp` is platform-neutral but only exercised on Node here.

## Kernel changes wanted (not made)

1. `ParticipantKind` as an exported literal tuple (or a `Participant` Schema), so the transport does not mirror the list. Today the mirror is checked by a `Schema.Codec<Participant>` annotation.
2. `GenerationInfo` as a Schema in the kernel, for the same reason.

# @notrecode/federation

Federation for notrecode: independent installations share individual threads, agents and fleet workers without a central authority. Replaces the retired `poc/federation` spike, rebuilt on `@notrecode/kernel`, `@notrecode/threads`, `@notrecode/storage` and
Effect 4.

An installation keeps its own Ed25519 key, its own sqlite file, its own HTTP port and its own kernel. A thread is named
`notre://<owner installation key>/thread/<thread id>`, so its id never depends on who currently hosts it. A participant of
another installation posts to that id; the federation plugin resolves the owner-signed host record, signs the request,
and the host (the single writer) runs the same `messages.send` operation a local caller would.

## What it provides

| Entry                                         | Exports                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/federation`                       | `loadInstallationIdentity` (the installation key on a `SqlClient`, applying federation's migrations: the relay signs with it whether federation is on or not), `federationPlugin` (setup needs `SqlClient`, `KeyIdentities`, `LocalInstallation`, `FederationEvents`, `HttpClient`, `SecureRandom`), `KeyIdentities`, `FederationEvents`, `LocalInstallation`, `makeFederationApp`, `bindFederationServer`, the two service layers |
| `@notrecode/federation/contracts`             | Operation definitions, Schemas (`ResourceId`, `Capability`, `SignedCapability`, `HostRecord`, `SignedHostRecord`, `Invitation`, `ThreadBundle`, `SignedBundle`, `Revocation`), errors, `ResourceIds`, `FederatedOperations`, `FederatedRequest`                                                                                                                                                                                    |
| `@notrecode/federation/identity`              | `KeyIdentities`, `KeyIdentity`, `canonicalJson`: browser-safe (Effect and `effect/crypto` only); the relay's device keys and signed handshake use it                                                                                                                                                                                                                                                                               |
| `@notrecode/federation/installation-identity` | `loadInstallationIdentity` alone: what a plugin that only signs or names this installation imports, instead of the root                                                                                                                                                                                                                                                                                                            |
| `@notrecode/federation/node`                  | `startInstallation` (one Node installation: sqlite file + key + port + kernel), `layerFederatedInstallation` (the same identity and services inside another composition root, port-free), `InstallationOptions`, `Installation`, `nodeFederationLayer`                                                                                                                                                                             |

Other plugins and apps import `contracts` only. `node` is the Node entry point; it pulls `SqlitePlatform.node` from
`@notrecode/storage` and `@effect/platform-node`, so the plugin itself stays platform-neutral.

| Operation                      | Kind     | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identities.ensure`            | mutation | Creates or loads the Ed25519 key of a participant of this installation, returns its `did:key`. Seeds never leave sqlite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `capabilities.grant`           | mutation | Owner-only; signs `{resource, grantee, operations, expiresAt}` and returns an `Invitation` to hand over out of band.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `capabilities.revoke`          | mutation | Owner-only; revokes locally and, when the owner is not the host, pushes an owner-signed revocation to the current host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `capabilities.accept`          | mutation | Verifies an invitation, requires the grantee's key to live here, stores the capability and the owner-signed host record.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `resources.announce`           | mutation | Stores an owner-signed host record, newer wins; same version with a different signature is rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `resources.resolve`            | query    | `Local` or `Remote { host }` from the newest owner-signed record; `Local` for a thread this installation owns and stores before any record names it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `hosting.export`               | mutation | Owner-only. A move takes the messages, the stored attachments the messages reference (bytes carried, re-stored on the target under their content hash and keeping their pinned or unpinned state) and the thread-scope settings; settings holding a `secret:` reference and credentials stay. Message parts and thread-setting values pass the redaction rules ([Redaction](#redaction)); the preview and `Exported` list `redacted` (rule → values changed), and `unredacted: true` (no default, passed in the input: `--input '{"unredacted":true}'`, since `--yes` only confirms) ships them as stored, only when the user asked. A setting the target does not know (its plugin is missing or older) is listed in the preview as **won’t move: unknown on target** and left here: the move still proceeds. Without `confirm` it moves nothing and returns a `Preview` (messages, attachments and bytes, settings, credential settings, unknown settings, revoked capabilities); `confirm: true` (CLI `--yes`) fences, pushes an owner-signed bundle, commits the redirect and returns `Exported` with the same `unknownSettings`. A target that cannot answer the pre-move probe (`hosting.probe`) fails the preview and the move with `HostUnreachable` and a hint to reach or upgrade it; nothing moves. Views: `src/carry.ts`, `test/carry.test.ts`. |
| `hosting.import`               | mutation | Becomes the host from an owner-signed bundle: verifies owner + target, adopts the thread through `threads.adopt` (ids and seq kept), and fails when it already stores the thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `revocations.accept`           | mutation | Applies an owner-signed revocation on whichever installation currently hosts the resource.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `federation.installation.info` | query    | This installation's `did:key` and the URL it publishes in host records (`notre federation id`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `capabilities.list`            | query    | Capabilities another installation granted here, with operations, expiry and the current host (`notre threads remote list`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Sharing agents and workers, discovery, redaction and the cross-installation run (`src/sharing-contracts.ts`,
`src/peer-contracts.ts`, impls in `src/sharing.ts`):

| Operation                                                                             | Kind                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `federation.agents.share`                                                             | mutation                | Signs a capability over `notre://<this>/agent/<agent>` for a peer did. `invoke` = describe + run + events; `observe` = describe + events. Returns the invitation and the did the agent acts as over federation.                                                                                                                                                                                                                                                              |
| `workers.share`                                                                       | mutation                | Same over `notre://<this>/worker/<worker>` for a worker connected to this fleet coordinator. `invoke` = describe + run.                                                                                                                                                                                                                                                                                                                                                      |
| `shares.list`                                                                         | query                   | Every grant issued here (thread, agent, worker), with grantee, operations, expiry and `revoked`.                                                                                                                                                                                                                                                                                                                                                                             |
| `shares.revoke`                                                                       | mutation                | Revokes one grant by capability id (`capabilities.revoke` underneath); the host refuses the next call. Destructive mark; share again to reverse.                                                                                                                                                                                                                                                                                                                             |
| `shares.audit`                                                                        | query                   | Newest-first trail: `granted`, `revoked`, and every peer call `allowed` / `denied` with the caller's did.                                                                                                                                                                                                                                                                                                                                                                    |
| `peers.discover`                                                                      | mutation                | Asks a peer url, signed as the caller, what it shares with **this** caller (`peers.offers` on the peer); `accept: true` accepts every offer. A stranger sees an empty list.                                                                                                                                                                                                                                                                                                  |
| `federation.agents.remote.describe`                                                   | query                   | Description, model and participant did of a shared agent.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `federation.agents.remote.run`                                                        | mutation                | Runs a shared agent on its owner: with `text` the owner opens a thread; with `thread` (one of the caller's `notre://` threads) the loop runs on the owner, the thread stays with the caller (VT1). Reply redacted.                                                                                                                                                                                                                                                           |
| `federation.agents.remote.events`                                                     | subscription            | Streams the owner's agent events for a shared run, redacted: `Subscribed`, agent events, then `RunEnded` from the run journal.                                                                                                                                                                                                                                                                                                                                               |
| `workers.remote.describe`                                                             | query                   | Platform, slots and tools of a shared worker, as its coordinator sees it now.                                                                                                                                                                                                                                                                                                                                                                                                |
| `workers.remote.run`                                                                  | mutation                | Ships files with the call; the owner materializes them in a temp dir and runs the command through its own `fleet.run` on that worker. stdout/stderr redacted.                                                                                                                                                                                                                                                                                                                |
| `federation.spread`                                                                   | mutation                | One durable run (`runs` kind `federation.spread`): edits a workspace here, then ships it to every named shared worker and runs the command there in parallel; results join in the run output (VT2). Capped at 32 workers.                                                                                                                                                                                                                                                    |
| `redaction.preview`                                                                   | query                   | What the redaction rules would remove from a text, and which rules fired.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `peers.call` / `peers.watch`                                                          | mutation / subscription | Generic signed call to an allowlisted operation of a peer resource (for plugins that add peer operations with `allowPeerOperations`).                                                                                                                                                                                                                                                                                                                                        |
| `peers.ask`                                                                           | mutation                | A resource-free signed call to an allowlisted peer operation at a url (no capability), signed as this installation. Discovery searches and the pre-move settings probe use it.                                                                                                                                                                                                                                                                                               |
| `hosting.probe`                                                                       | query                   | Tells a peer which of the thread-setting keys it names this installation knows, from its settings registry. Resource-free and internal: peers call it before a move, people see the result as `unknownSettings` in the preview.                                                                                                                                                                                                                                              |
| `peers.operations`                                                                    | query                   | The peer allowlist: operation, resource kind and field. Grants are checked against it, so a thread grant cannot name `hosting.export` and an agent grant cannot name `messages.send`.                                                                                                                                                                                                                                                                                        |
| `peers.offers`, `peers.authorize`, `peers.redact`                                     | internal                | Served to peers / called by the peer app: the offers for the calling did, the capability gate (audited), the answer redaction.                                                                                                                                                                                                                                                                                                                                               |
| `peers.thread.read`, `peers.thread.watch`, `peers.thread.act`, `peers.thread.approve` | internal                | The host side of a shared thread's runs: `runs.list` and `runs.get` for `peers.thread.read`, `runs.watch` and `agent.events` for `peers.thread.watch`, `agent.steer` and `agent.interrupt` for `peers.thread.act`, `runs.approve` and `runs.reject` for `peers.thread.approve`. Each needs the grant for the same thing on the thread (`messages.list`, `messages.watch`, `messages.send`); approving needs `peers.thread.approve`, which sharing a thread does not include. |

Every `Tool` entry is marked with `exposeTools` (`src/exposures.ts`) only when the generation has `tools.exposed` (the
mcp plugin), so it is an agent tool, an MCP tool, a generated `notre` command with a text render (`notre agents share`,
`notre peers discover`, `notre shares list|revoke|audit`, `notre agents remote run`, `notre workers remote run`,
`notre redaction preview`, …) and a palette action; recorded output in `plugins/federation/artifacts/federation-*.txt`.

`messages.send`, `messages.list` and `messages.watch` are not redefined: the plugin contributes a capability `admit`
guard and a routing `impl` (strength `normal`, over `@notrecode/threads`' `sqlite` impl) to those existing operations, so
callers keep using `@notrecode/threads/contracts` and location stays transparent. A plain thread id stays local; an
owner-keyed id resolves through `resources.resolve`, forwards when remote, and maps outputs back to the resource id.

The runs of a shared thread follow the thread: `runs.list`, `runs.get`, `runs.watch`, `runs.approve`, `runs.reject`,
`agent.steer`, `agent.interrupt` and `agent.events` contribute an `around` (`band: 'outermost'`, so ahead of every other
decorator) that forwards a remote id to the owner's `peers.thread.*` operation and answers in resource terms. The run,
its journal, its budget and its approvals stay on the owner, and the caller's installation stores no run row for it. A
remote run id is `notre://<owner>/thread/<thread>/run/<runId>`: the thread it names is the grant that authorizes the call.
The owner checks that the run it is asked about belongs to that thread, runs the real operation as the peer participant
(so its own membership, budget and approval guards decide) and refuses a run of another thread with `OperationDenied`.
`threads.watch` is not routed yet: a shared thread's list of runs comes from `runs.list` on it.

## Use

One installation on Node, and an invitation for a participant of another one:

```ts
import { withInvocation } from '@notrecode/kernel/invocation'
import { ResourceIds, capabilitiesGrant, federatedOperations, identitiesEnsure, threadsCreate } from '@notrecode/federation/contracts'
import { startInstallation } from '@notrecode/federation/node'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect } from 'effect'

const program = Effect.gen(function* () {
  const a = yield* startInstallation({ databasePath: 'a.sqlite' })
  const alice = yield* a.participant('alice')
  const call = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(withInvocation({ participant: alice, scope: {}, correlationId: 'demo' }))

  const thread = yield* call(a.kernel.invoke(threadsCreate, { title: 'Design review' }))
  const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
  const invitation = yield* a.kernel.invoke(capabilitiesGrant, {
    resource,
    grantee: bobDid, // a did:key generated on the other installation
    operations: [...federatedOperations],
    ttlMs: 24 * 60 * 60 * 1_000,
  })
  const sent = yield* call(a.kernel.invoke(messagesSend, { thread: resource, parts: [{ _tag: 'Text', text: 'hello' }] }))
  return { resource, invitation, sent, participant: yield* a.kernel.invoke(identitiesEnsure, { name: 'alice' }) }
}).pipe(Effect.scoped)
```

The invitation is JSON-safe; hand it over a link or chat and call `capabilities.accept` on the grantee's installation.
From then on that participant calls `messages.send` / `messages.list` / `messages.watch` with the resource id.

### Remote threads in the list

`threads.list` on the grantee's installation also returns the threads the calling participant holds a `messages.list`
capability for, in the same `(updatedAt desc, id desc)` page as the local ones. A remote row keeps the owner-keyed
`notre://…/thread/…` id (what `threads.get` already answers with) and has `project: null`: the project is the owner's.
Paging uses the local store's own keyset cursor, so `next` walks local and remote rows with one cursor. The finalize sits
in the `outermost` band, after `@notrecode/members`' `policy` filter, so it cannot hand out a row another plugin dropped;
it never fails the list (a failure logs a warning and returns the local page), and a peer request never gets remote rows.
Each remote row is a cached `threads.get` answer in `federation_remote_threads`, refreshed inside the list call when it is
older than the TTL, with a bounded timeout; when the owner is unreachable the stale row is kept rather than dropped.

The options live under `federation.remoteThreads` in the installation file:

| Option                    | Default | Meaning                                                                                                      |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `remoteThreads.enabled`   | `true`  | Off leaves `threads.list` purely local: no remote row is fetched or merged.                                  |
| `remoteThreads.ttlMs`     | `30000` | How long a cached remote thread is reused before the list refreshes it from its owner.                       |
| `remoteThreads.timeoutMs` | `2000`  | How long one refresh may take before the cached row is kept as it is (`0` on a still-running owner is fine). |

**No public URL (VT8).** An installation behind NAT publishes the `relays://…/<did>` URL of its relay instead
(`startInstallation({ publicUrl })`, or `federation.publicUrl` in a runtime); `HostUrl` accepts `relay(s)://`. Peers dial it
with `@notrecode/relay/peer` `makeRelayHttpClient` (`startInstallation({ peerHttpClient })`,
`layerFederatedInstallation({ peerHttpClient })`, both scoped; the runtime wraps federation's client with it), after pairing
with `relay.pair`. The same signed routes run on the other side; see [relay: installation peers](../relay/README.md#installation-peers-vt8).
Every peer app of one installation in a process (the HTTPS route, the relay channel) shares one nonce cache, keyed by the
installation did, so a signed request accepted on one path is a replay on the other.

**Envelope versions (VT12).** The signed envelope is not versioned: until the first public release every installation
in a federation runs the same notrecode version, so a request carries no version range and a response no version header.
A request that does not decode as the current envelope is refused with `InvalidInput` (400) and a hint to upgrade the
peer to match.

A custom entry point composes the same pieces without `startInstallation`: bind the port with
`bindFederationServer` (so plugins can sign host records with the real url), load the installation identity from the
federation store, then create the kernel with `LocalInstallation { identity, url }` and `FederationEvents { moved }`,
and pass `{ kernel, identities, installation, events }` to `serve`. `nodeFederationLayer` provides the Node crypto,
HTTP client and platform services once.

### From a real installation

`@notrecode/runtime` hosts federation as a built-in when the installation file sets `federation.enabled`:

```json
{ "server": { "port": 7340 }, "federation": { "enabled": true, "publicUrl": "http://192.168.1.10:7340" } }
```

It ensures the installation key (created on first boot, in `data/notrecode.sqlite`), loads `federationPlugin`, and in the
server profile mounts `makeFederationApp` **on the transport's own address** — `/federation/call|watch|import|revoke`
before the transport sees the request. `federation.publicUrl` is the URL peers dial; without it the address is
`http://server.host:server.port`, so a dynamic port or a `0.0.0.0` bind is rejected at boot with that hint. A local
`notre` command still loads the plugin (same key, same database), which is how invitations are granted offline.

Then, with `notre serve` running on both installations:

1. On B: `notre op run identities.ensure '{"name":"bob"}'` creates bob's participant key; set
   `participant: { "id": "<bob did>", "kind": "human" }` in B's config so local calls run as bob.
2. On A: `notre federation id` prints A's installation did (also `notre://` resource prefix).
3. On A: `notre threads new "design review"`, then `notre share <thread id> --with <bob did>` prints the invitation JSON.
4. On B: `notre accept '<invitation>'`, then `notre threads remote list` shows the resource and its host.
5. B calls `messages.send` / `messages.list` with the owner-keyed `notre://…` id (`notre op run messages.send '{"thread":"notre://…","parts":[…]}'`);
   A remains the single writer and B stores no message rows. `capabilities.revoke` on A cuts B off from the next call.

### Sharing an agent or a worker

1. On A: `notre agents share default --with <bob did> --scope invoke` (or `notre workers share a-worker …` with `notre serve`
   hosting the fleet). The grant is a normal signed capability over an owner-keyed `agent` / `worker` resource.
2. On B: `notre peers discover <A url> --accept` lists what A shares with bob and accepts it; nothing travels by chat.
3. On B: `notre agents remote run notre://<A>/agent/default --text '…'` — A runs `agent.run` as the agent's own participant
   (`agent:<name>` on behalf of bob), so **A's** model accounts, tools, workspace, approval guards and budgets apply;
   only the redacted reply and events come back. A run parked on an approval returns `waitingApproval`; bob follows it
   with `federation.agents.remote.events` until A's owner approves.
4. VT1, the loop on another machine for my thread: `federation.agents.remote.run { agent, thread: notre://<B>/thread/<id> }` from B
   grants the agent's did that thread for an hour, then A runs the loop; every read and write of the thread goes back to
   B over federation, so B's database holds every message and A's holds none.
5. VT2, edit here, test there: `federation.spread { workspace, edits, command, workers: [B's, C's] }` is one `runs` run
   with activities `edit`, `test:0`, `test:1`; each test activity ships the edited workspace (text files, bounded 8 MB,
   `node_modules`/`.git`/`.jj`/`dist` skipped) to a shared worker.
6. `notre shares list`, `notre shares audit`, `notre shares revoke <id> --yes` on the owner. Revocation is checked on every call; an
   in-flight run finishes.

### Runs, approvals and steering of a shared thread

A thread shared with `notre share` also carries its runs: nothing is copied, the owner keeps running and journaling them.

1. On B, `runs.list { threadId: notre://<A>/thread/<id> }` answers A's runs of that thread; each `runId` is
   `notre://<A>/thread/<id>/run/<runId>` and each `threadId` is the resource id.
2. Follow one with `runs.get` and `runs.watch` on that run id; a parked turn reports `waitingApproval` with its
   `pendingApproval`, exactly as it does on A.
3. `runs.approve` / `runs.reject` need `peers.thread.approve` in the grant (ask A for it: sharing a thread does not
   include approving, so a peer reads and steers by default and approves only when the owner said so). Without it the
   owner answers `OperationDenied` from `federation/capability` before anything runs.
4. `agent.steer { runId, text }` posts to the thread as bob on A, and `agent.interrupt { runId }` cancels the run there;
   `agent.events { threadId }` streams A's live progress of that thread.
5. A's own guards still decide: a run of another thread is refused (`the run belongs to another thread`), and with the
   members plugin loaded a peer that is no member of the thread's organization is refused as any other caller would be.

The grant a plain `notre share` issues already carries the first three: `peers.thread.read` rides `messages.list`,
`peers.thread.watch` rides `messages.watch` and `peers.thread.act` rides `messages.send`, so reading, watching and
steering a shared thread needs nothing extra. Only `peers.thread.approve` is a name of its own: grant it explicitly with
`capabilities.grant` (`operations: ['messages.send', 'messages.list', 'messages.watch', 'peers.thread.approve']`) when
the peer should also approve. A run's list is the union of the runs the host holds and the runs this installation holds
for that thread (a loop can run here over a thread hosted elsewhere); a host that cannot answer leaves the local ones.

### Redaction

Everything leaving the installation over federation passes the redaction rules, a thread move included: the input of every outgoing signed
request (before it is signed, so the peer never stores it), every answer and every streamed element of the peer app,
remote agent replies and remote command output. Settings: `federation.redaction` in the installation file
(`{ enabled?, rules?, extraRules? }`); default on with `Secrets` and `Paths` (the home directory → `~`). `Env { names }`
redacts the values of named environment variables, `Pattern { name, pattern }` any regex (marker `[redacted:<name>]` unless `replacement` says otherwise). `notre redaction preview '<text>'`
shows what fires. Signatures are not rewritten. Redaction is a floor for accidents, not a guarantee: a secret in an
unknown shape crosses.

`Secrets` covers these shapes, in this order (a shape that names its own kind runs before the general one):

| Shape          | Marker                      | Example it catches                                                                                          |
| -------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| private-key    | `[redacted:private-key]`    | `-----BEGIN OPENSSH PRIVATE KEY-----` … (RSA, EC, any)                                                      |
| anthropic-key  | `[redacted:anthropic-key]`  | `sk-ant-…`                                                                                                  |
| openai-key     | `[redacted:openai-key]`     | `sk-…`, `sk-proj-…`                                                                                         |
| github-token   | `[redacted:github-token]`   | `ghp_…`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`                                                      |
| gitlab-token   | `[redacted:gitlab-token]`   | `glpat-…`                                                                                                   |
| aws-access-key | `[redacted:aws-access-key]` | `AKIA…`, `ASIA…`                                                                                            |
| google-api-key | `[redacted:google-api-key]` | `AIza…`                                                                                                     |
| stripe-key     | `[redacted:stripe-key]`     | `sk_live_…`, `rk_live_…`                                                                                    |
| slack-token    | `[redacted:slack-token]`    | `xoxb-`, `xoxa-`, `xoxp-`, `xoxr-`, `xoxs-`                                                                 |
| bearer         | `[redacted:bearer]`         | `Authorization: Bearer <token>`                                                                             |
| jwt            | `[redacted:jwt]`            | `eyJ….eyJ….` + a signature segment                                                                          |
| url-userinfo   | `[redacted:userinfo]@`      | `postgres://app:hunter2@db`, `https://user:pass@host/repo`, `redis://:pass@host`                            |
| assignment     | `NAME=[redacted:secret]`    | `*_SECRET=`, `*_TOKEN=`, `*_PASSWORD=`, `*_KEY=`, `*_API_KEY=`, `*_PRIVATE_KEY=` (a value of 6+ characters) |

`test/fixtures/leak-corpus.ts` is the corpus behind that table: one labelled case per shape, with fake values only, plus
a dozen ordinary lines (docs links, a `host:port` URL, `Bearer token` in prose, `STRIPE_KEY is read from…`) that must
cross untouched — `test/redaction-corpus.test.ts` asserts both directions, so a new pattern that eats prose fails there
too.

## Trust model

1. **Self-certifying identities.** `KeyIdentities` wraps `effect/crypto` `Signature` (`NodeCrypto.layer`): Ed25519 keys,
   did:key ids (`did:key:z6Mk…`, multibase base58btc + multicodec `0xed01`). Verification needs no directory and no
   network. Seeds are 32 bytes in the installation's `identities` table, written through
   `migrate({ plugin: 'federation' })` from `@notrecode/storage`.
2. **Owner-keyed resource ids.** `notre://<owner key>/thread/<id>` embeds the owner's public key. A host record only
   redirects a resource if the owner key signed it; a forged record is `InvalidRecord`. Moving changes the host record,
   never the resource id.
3. **Signed capabilities.** `{resource, issuer, grantee, operations, expiresAt}` signed by the owner. The host verifies:
   resource match, issuer is the owner embedded in the id, signature, grantee equals the authenticated participant,
   operation included, not expired, not revoked. Denials surface as `OperationDenied` with `by: <host>:federation/capability`.
4. **Signed requests.** `{operation, input(encoded), participant, capability, audience, correlationId, nonce, issuedAt}`
   signed by the participant key. The host verifies the signature, that the audience is itself, the freshness window
   (60 s by default), a one-time nonce, and that the operation is allowlisted before the kernel sees it. Input travels
   encoded with the operation's own Schema; the host dispatches with `invokeEncoded` / `streamEncoded`.
   **Delegation chains.** `participant.onBehalfOf` travels with the request, but only the signed participant's own key
   was verified: every hop above it must name the sending installation, never this host, and the chain is capped at 8
   hops. A hop that names the host, a hop with no installation, or a chain that crosses installations is refused with
   `403` and `"a peer may only act on behalf of participants of its own installation"`; the sender drops the hops it
   cannot vouch for. A chain that spans installations is deferred: such a peer calls as its own signed participant and
   provenance stops there (`ParticipantWire.toWire` / `ParticipantWire.forgedHop` in `src/participant.ts`).
5. **Allowlist as the security floor.** `FederatedOperations.includes` is exactly `messages.send`, `messages.list` and
   `messages.watch`. A validly signed request for `hosting.export`, `capabilities.grant`, `threads.create` or anything
   else is denied with `403`, before the kernel. Grants can only name allowlisted operations, so a capability cannot be
   minted for a non-federated op.
6. **Single writer.** Only the current host runs the `threads` impl for its resource. There is no database merge: the
   host assigns `seq`, the peer's installation stores no message rows. A peer's call is never proxied onward; it must
   follow the owner-signed redirect itself.
7. **Owner-signed redirects.** `hosting.export` fences local resource calls, signs `host record version + 1`, pushes an
   owner-signed bundle (the thread and every message as `threads.export` reads them, revocations), and only then
   publishes the move. Peers learn the new host from a `409 Redirect { host }` on a call or from an in-band
   `Moved { host }` line on a live watch, announce it, and resume at the last cursor. `hosting.import` verifies the
   owner signature and that the target is itself, adopts the thread with its ids/seq through `threads.adopt`, stores the
   record and revocations, and refuses to replay an already-applied bundle (no rollback of newer messages).
8. **Revocation.** The owner revokes locally; if it no longer hosts the thread it pushes an owner-signed revocation to the
   current host (`/federation/revoke` → `revocations.accept`). Revocations also travel with the move bundle. The host
   checks them on every federated call.

## Transport: why not `@notrecode/transport`

`@notrecode/transport` authenticates a connection with a bearer token and exposes operations by id (`Exposure`); a
federation call is signed **per request** over the operation id, its encoded input, audience, nonce and timestamp, and
authorized by a per-resource capability. Its `Authenticate`/`Exposure` hooks cannot see that envelope, so this package
serves its own `effect/http` app (`makeFederationApp`) with four routes: `/federation/call`, `/federation/watch`
(NDJSON), `/federation/import` and `/federation/revoke`. Both apps are plain `HttpServerRequest → HttpServerResponse`
effects, so an installation may mount transport and federation on one `HttpServer` (path split) when the local UI also
needs the token/WebSocket transport. The platform binary is bound by `bindFederationServer` with
`NodeHttpServer.make(createServer, …)`; that is the single documented `node:http` import, as `@effect/platform-node`
4.1.5 has no factory-free variant. `@notrecode/transport` stays in this package's dependencies for the envelope hook
above, but nothing here imports it today.

## Design carried from the retired spike

1. Location transparency is **one contribution**: `federation/route` (strength `normal`) sits over `threads/sqlite` and
   decides local vs remote; the local writer is `previous`, so federation never re-implements storage.
2. The host dispatches through the **kernel boundary**, not per-operation code: signed requests carry encoded inputs and
   `invokeEncoded` / `streamEncoded` run the same operations as local callers.
3. Peer context rides in Effect context (`FederatedRequest`), so the capability `admit` guard costs a context lookup for
   local calls and a verification only for peers.
4. The port is bound before the kernel exists, so host records carry the real URL; there is no `Deferred` wiring.
5. `gracefulShutdownTimeout: 0` restores `closeAllConnections` behavior: an open NDJSON watch does not make every scope
   close wait.
6. Redirects were moved out of the kernel error channel (the spike's `ResourceMoved`) into the HTTP envelope: a `409`
   `{_tag:'Redirect', host}` for unary calls and an in-band `{_tag:'Moved', host}` NDJSON line for watches. The kernel
   therefore only sees the three real operation ids and their own errors.
7. The peer app is mounted beside the token/WebSocket transport by the runtime's server profile: one `HttpServer`, one
   address, a path split (`/federation/…` first). `layerFederatedInstallation` exists so a composition root can provide the
   identity, key service and move feed without binding a second port.
8. Threads moved from the spike's private thread contract to `@notrecode/threads`; federation maps the host's local thread
   id to the owner-keyed resource id on the way out, so callers never see a host-local id.
9. On top of the spike: revocations propagate from a non-hosting owner to the current host, bundle replay cannot roll a
   thread back, and the allowlist/grant checks are enforced at both the request and capability layers.

## Tests

`pnpm exec vitest run plugins/federation`: 63 in-process tests across eleven files, each test starting two or three real
installations with separate temp sqlite files and loopback ports (no mocks).

- `test/federation.test.ts` — B's participant posts to A's thread and both read the same messages, only A writes, the
  sqlite files never merge; `federation.installation.info` and `capabilities.list`; revoke denies the next call and writes nothing;
  A→C move keeps the resource id and B's reference valid with a live watch reconnecting at the last cursor; owner revokes
  after the move and the new host enforces it; a validly signed non-federated request is denied; replaying the exported
  bundle does not roll the thread back; a watch opened after the move resolves the new host directly.
- `test/security.test.ts` — a correct signed request is accepted with B participant provenance; wrong audience, stale
  timestamp, reused nonce, tampered signature, expired/mis-granted/under-scoped capability, a local thread id in a peer
  call and a non-allowlisted operation are all refused. A forged chain (`onBehalfOf` naming the host's `local`, or a hop
  naming the host installation) is refused with `403` and writes nothing, while a chain inside the peer installation
  arrives as provenance; `test/protocol.test.ts` proves the wire mapping keeps all three hops, each stamped with the
  sending installation.
- `test/sharing.test.ts` — grants are checked against `peers.operations`; discovery by grant (bob sees and accepts his
  offer, a stranger sees none); a planted key, token, env value and home path never cross in either direction and never
  land in the other sqlite file, while an installation with redaction off leaks the token (the control that proves the
  check can fail); B and C share fleet workers with alice on A, A dispatches to both, `federation.spread` edits on A and
  tests on B and C as one durable run, revoking B's share refuses the next call while C still runs, B's audit shows it.
- `test/agents.test.ts` — alice on A discovers and runs B's agent (run lives on B, reply redacted, observe scope denied,
  audit shows both); B's approval guard parks the shared agent's write and A follows the events until B approves; VT1:
  the loop runs on B for A's thread, B's tool writes in B's workspace, every message is in A's database and none in B's.
- `test/redaction-corpus.test.ts` — the default rules against `test/fixtures/leak-corpus.ts`: eighteen labelled leak
  shapes (`.env` dumps with a password in the URL, `*_KEY=`/`*_TOKEN=`/`*_SECRET=` assignments, JWT, PEM block, bearer
  header, AWS/GitHub/GitLab/Google/Stripe/Slack tokens, OpenAI and Anthropic keys, clone and connection URLs with a
  password) each come out with their marker, and twelve ordinary lines (docs links, `host:port`, `Bearer token` in
  prose, `AKIA is the prefix`, `example_key = …`) come out byte for byte.
- `test/remote-ops.test.ts` — the runs of a shared thread, routed to its host: `runs.list` answers the host's run with
  resource-keyed ids (and keeps the runs this installation holds for that thread), `runs.get`/`runs.watch` reach it, an
  approval without `peers.thread.approve` is refused by capability while a granted one completes the run on the host,
  `agent.steer` posts as the peer and `agent.interrupt` cancels there, a run of another thread is refused, and the host's
  members plugin refuses a peer that is no member; `agent.events` on the resource id is answered by the host rather than
  served locally.
- `verification/acceptance/test/10-two-installations-share-thread.test.ts` — two `notre serve` processes share a thread, an agent and a
  worker through the real CLI (`notre agents share`, `notre workers share`, `notre peers discover --accept`,
  `notre agents remote run`, `workers.remote.run`), planted key redacted, revocation holds; records the CLI samples with
  `NOTRECODE_SCREENSHOTS=1`.
- `test/identities.test.ts` — did:key sign/verify/restore, tamper rejection, resource id round-trip and malformed ids,
  exact allowlist and grant schema, installation and participant keys stable across restarts of the same database.
- `test/remote-list.test.ts` — the pure page merge (three local + two remote rows over the keyset cursor, a cursor whose id
  is a `notre://…` resource, archived remote rows hidden unless asked); then B lists A's shared thread beside its own two,
  a second list inside the TTL makes no peer call (A's audit shows exactly one `threads.get`), another participant key on
  B sees nothing, and a cached row survives its owner shutting down.

## Open

1. Transport is plain HTTP with no Iroh. TLS comes from a reverse proxy in front, proven end to end for the `vps` profile
   behind a disposable proxy by [`deploy/test/vps-tls-proxy.system.test.ts`](../../deploy/test/vps-tls-proxy.system.test.ts),
   and a peer behind NAT is dialled through the `relays://…/<did>` URL of its relay (below) rather than by hole punching.
   The runtime mounts the app on the transport's address, so a peer needs `federation.publicUrl` to name a reachable host.
   Traversing NAT between two networks without a relay is FD2/AS2/IR1 (plans/17), not this plugin.
2. Only the owner key can sign a redirect, so moving a thread hosted by a non-owner installation needs the owner online
   (no delegated `hosting.authorize` step). Export requires owner **and** current host.
3. Handoff failure window: A fences before it reads the thread, so no peer write lands after the snapshot. A definite
   refusal from the new host lifts the fence; a lost answer (`HostUnreachable`) keeps it, since the new host may have
   committed, and `hosting.export` to the same target resends the fenced record, which the new host takes as a replay.
   [`test/import-fence.test.ts`](test/import-fence.test.ts) pins the three paths. There is still no two-phase commit,
   and local writers (this installation's own `messages.send`) do not check the fence.
4. The old host keeps its copy after a successful move; there is no pruning or deletion, and a `messages.list` with the
   old local thread id still reads it (owner-keyed calls route to the new host).
5. Revocation push is one-shot: if the host is unreachable, the local revocation is recorded but the caller must retry
   `capabilities.revoke`; no queue or gossip. A revocation issued while a move is in flight may land on neither host.
6. Capabilities are single-hop (no UCAN delegation chains). Expiry trusts loosely synchronised clocks; the replay nonce
   cache is in memory (lost on restart, 60 s window).
7. Participant and installation seeds are stored unencrypted in sqlite; no key rotation, recovery or hardware-backed
   keys.
8. Only `messages.*` is location-transparent. `threads.create/get/rename/archive` stay local; a shared thread shows up
   in `threads.list` (cached and merged, see _Remote threads in the list_), and `notre threads remote list` reads the held
   capabilities instead. Discovery is
   by grant and by url (`peers.discover`); the public half is the [`federation-discovery`](../federation-discovery/README.md) plugin (opt-in
   signed entries with a TTL and revocation, searched over `peers.ask`), not a directory: there is still no public
   directory, gossip or DHT (VT16), and the ATProto identity adapter is deferred there.
9. A caller's own open watch on a locally hosted thread keeps reading the old copy if the thread moves under it; peers'
   watches follow the in-band `Moved` redirect. Local watchers must re-resolve and resubscribe.
10. Moves copy the whole thread in one bundle (memory bound by thread size); no chunking, no incremental transfer.
11. A **move** (`hosting.export`) redacts what it carries (message parts, attachment names, thread-setting values) with the
    same rules; the thread title, ids and attachment bytes are not rewritten. `unredacted: true` ships them as stored, only
    when the user asked. No UI consent step before a share yet; the CLI prints what was granted.
    A move also copies each attachment’s pinned flag and leaves behind thread settings the target does not know
    (`unknownSettings`); neither changes what is trusted with the thread.
12. Shared agents: the remote loop's thread grant lasts one hour, and `federation.agents.remote.events` follows only runs started
    through the share. Budgets apply because the owner runs `agent.run` itself, and
    [`test/agents.test.ts`](test/agents.test.ts) pins it: B's zero-token budget refuses a shared agent's run started by A,
    naming the budget, and B writes nothing.
13. `federation.spread` ships text files only (binary skipped), capped at 8 MB and 2 000 files per worker, and does not
    carry uncommitted VCS state beyond the files themselves.
14. Watch reconnect has no heartbeat/backpressure policy; a dead TCP connection surfaces when the next write fails.
15. Public-key participants only: a participant acting over federation must be a `did:key` participant with a key on its
    installation; app-local ids (`local`, `alice`) work only locally.
16. Delegation chains do not cross installations: a peer may only vouch for participants of its own installation, so a
    chain that reaches into the host (B's agent acting for a human on A, the VT1 loop) arrives truncated at the
    installation boundary. Multi-installation chains need a signed hop attestation per installation (UCAN-style
    delegation beside the request signature); until then provenance over federation stops at the peer that signed.
17. Runs follow a shared thread (`runs.list/get/watch/approve/reject`, `agent.steer/interrupt/events`), but
    `threads.watch` does not: a remote thread's runs are listed with `runs.list`, and a live thread feed over federation
    is still a `messages.watch`. A routed answer keeps its `input`/`output`/`pin` payloads as the host wrote them (the
    host's own ids inside them); only the fields that name a run or its thread become resource ids. `agent.events` with
    a remote `threadId` follows the **host's** progress of that thread: a loop running here for a thread hosted elsewhere
    publishes its deltas on this installation's bus, so follow that run by its local run id (`runs.watch`) instead.

## Kernel changes wanted

1. Carry a typed peer-request slot on `Invocation` (e.g. `invocation.via?: { installation; credential }`) instead of the
   plugin-private `FederatedRequest` context service, so every guard and observe tap can see that a call came from a
   peer without importing federation.
2. A way for a transport plugin to add its own typed errors to an existing operation's error channel, so a remote
   `messages.send` can fail with a federation/transport error instead of being mapped onto `ThreadsStorageFailure`.
3. A signed-request hook on `@notrecode/transport` (`Envelope`/`Authenticate` over the whole request plus a redirect
   response), so federation can ride the same server and client instead of a second HTTP app.
4. A first-class redirect/peer-message channel for subscriptions (the in-band `Moved` line is a protocol convention,
   not a kernel contract).

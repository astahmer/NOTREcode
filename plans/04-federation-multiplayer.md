# Federation and multiplayer

## Requirements

1. **No centralized logical authority as a long-term default** (`MUST`, T:2473). No mandatory global server, identity authority, database, coordinator or cluster.
2. **Share individual agents, threads and workers across independent installations** (`MUST`, T:2477: "definitely yes, that's also part of the multiplayer story"). **Status:** threads, agents and fleet workers are shareable (2026-11-25: `federation.agents.share`, `workers.share`, `peers.discover`, redaction, [`plugins/federation`](../plugins/federation/README.md#sharing-an-agent-or-a-worker); F4/F5 in [14-gap-audit.md](14-gap-audit.md#5-multiplayer-p05-and-federation-p03)); a public directory and TLS/NAT transport remain.
3. **Multiplayer from day 1**: multiple people on one or several threads/projects (`MUST`, T:1113).
4. **Players are humans or agents** (`MUST`, T:2920): agents from other threads, API webhooks, MCP events, external bots (OpenClaw, Grok bot, OpenAI Dots …).
5. An installation works alone and connects to peers later.
6. Offline collaborative merging is `DEFERRED` (T:2052); do not make it impossible with unnecessary identity coupling.

## Direction (`DECIDED` 2026-11-23, assistant proposal T:2485 ratified)

**Federated, P2P-capable, resource-scoped authority.** Each installation hosts resources, shares selected ones, replicates selected data and uses other installations' compute. Authority is scoped per resource (thread, workspace, owner), not per network. Peers connect directly or through optional relays.

Borrowed ideas (the user asked "mirror atproto? torrents? iroh?"):

| Source     | Borrow                                                                          | Avoid                                                                                                      |
| ---------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| ATProto    | portable identity separate from hosting; signed repos                           | `did:plc` as a hard dependency (it relies on a centrally operated directory); public-by-default data model |
| Iroh       | QUIC peer connectivity, NAT traversal, relays, blobs, gossip                    | assuming it runs in browsers or Cloudflare Workers (no UDP there)                                          |
| BitTorrent | content addressing, swarms, seeders/leechers for artifacts, resources and tasks | copying its protocol                                                                                       |
| Git/JJ     | history, content-addressed snapshots                                            | —                                                                                                          |
| Matrix     | federated rooms as a reference                                                  | room-wide state resolution for everything                                                                  |

## Identity and addressing (`OPEN`, recommendation below)

1. Identity, hosting, discovery, authorization, replication and execution placement are separate concerns.
2. Stable resource identity never depends on the current host address.
3. Recommendation: self-certifying identities (`did:key`-style key pairs) for participants and installations; resource ids derived from the owner key plus a unique id; content hashes for immutable artifacts and plugin versions. The DID method is pluggable; `did:web` and `did:plc` are optional resolvers.
4. Key rotation and recovery must work without a central directory (`OPEN`).

## Participants (`MUST`)

Humans, local agents, remote agents, bots, services, external assistants, webhooks, MCP callers, automations and workers are participants. Every operation call carries the participant, delegation chain and correlation id, so provenance follows delegated actions across installations. Sharing a resource never implicitly shares credentials or unrelated resources.

`CANDIDATE` (2026-11-29): a verified chat author can act as a thread-scoped guest without a notrecode account. The chat binding scopes what a platform author may request; members and the resource owner's federation grants still authorize access. A remote bridge may attest the actor for audit, never impersonate a local member or inherit a user's private grants. See [chat bots](work/chat-bots.md#operations-and-authority) for the queue-vs-steer boundary and executor tests.

## Teams (`DECIDED` 2026-11-29)

**A team is a federated members org + a grant policy + a signed replica; no parallel identity, invite or grant
mechanism.** The org lives on the owner installation (resource-scoped authority, above); its members are participant
`did:key` identities, and an installation DID and URL are only where a participant is reached. Roles are `members`
roles; an invite is a `members.invite` delivered as an `invites.create` link; a visibility level is a rights preset
applied through `threads.share` / `threads.unshare` (which issue and revoke the federation capability); a join request
is `members.request` decided by an admin with `members.decide {confirm}`; a join policy is `invite | request | open`.
The signed roster is the only new piece: an owner-signed replica of `members.list(org)` plus the team's repositories and
join policy, so a member can verify their own standing without asking the owner on every call. Steer rights carry an
expiry; approving a run is never one of them. Decided with the retired team-space plan
rows TV1–TV14.

## The owner's own fleet (`DECIDED` 2026-12-11)

**A server the owner paired is the owner's fleet: its threads show in this server's list and open here with no share
step.** Federation stays the cross-owner path (one capability per thread); within one owner, the pairing token
(`web-app.servers`, the owner's own session there) is the trust. This server proxies over one reconnecting transport
socket per paired server, so the token never reaches a browser and a phone reaches only this server. Rows are
`server:<name>/<id>`, offered only to a caller rooted at the owner, and an offline server keeps its last-known rows.
Acting on such a thread spends that machine's accounts: allowed for the owner, never for a guest, and the run row names
the machine's account. How it works: [plugins/web-app/README.md](../plugins/web-app/README.md).

**A message from an agent shows the agent's name on a paired machine too** (`DECIDED`, orchestrator for the owner,
2026-12-26; the owner may veto). What a person writes arrives as the person's, what an agent writes as the agent's, marked
as another machine's (`agent:helper@paired`). A machine whose version cannot show that name is not written to: the agent
gets the reason and the one next step. How: [plugins/paired-servers/README.md](../plugins/paired-servers/README.md).

**The link that opens a paired machine signed in is the owner's** (`DECIDED`, orchestrator for the owner, 2026-12-26; the
owner may veto). A thread an agent starts there carries the agent's name and comes with its plain address, which opens for
a person who is signed in there. A project an agent adds or clones there carries the agent's name too.

What a person decides in a thread works the same there (`DECIDED` 2026-12-26, the orchestrator's decision): they answer a
question, approve or reject, stop a turn, run a plan and change the approval mode from here, and only a person does.

**Choosing a machine under "Runs on" makes it ready** (`DECIDED`, the orchestrator's decision, 2026-12-26). A person picks
any connected machine of the fleet. The click starts NOTREcode there over the connection the fleet already has, pairs it
with a one-time code that nobody sees, and gives it no more rights than a pairing by hand. The machine itself refuses a
caller that is not a person or that it has not joined, and this side refuses a machine that is not for threads or paused.
Allowed hours stop agents and not the owner, who can start a thread there at any time (`DECIDED` 2026-12-26, owner). A cancel or a failed start leaves no server and no pairing; a server that already ran is never stopped.
A message sent early waits on the open page only: with the page closed it is a draft again. How:
[plugins/fleet/README.md](../plugins/fleet/README.md#starting-notrecode-on-a-machine).

## Consistency per resource (`PREFERRED`)

| Resource                                   | Model                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------- |
| Thread event log, runs, approvals, billing | single authoritative writer per resource, ordered sequence, fencing tokens |
| Drafts, collaborative editors, whiteboards | CRDT (e.g. Yjs)                                                            |
| Artifacts, snapshots, plugin versions      | immutable, content-addressed                                               |
| Workspaces                                 | one writer (lease); JJ coordinator for integration                         |
| Configuration and compositions             | versioned documents with an owner                                          |

Runs continue when every browser disconnects. No universal CRDT, no global consensus, no distributed shared memory. Authority transfer (moving a thread from laptop to VPS) is an explicit handoff with fencing (`OPEN` protocol).

## Transport (`CANDIDATE`)

Pluggable transports: in-process, IPC, Iroh (native peers), HTTPS/WebSocket and WebTransport (browsers, serverless), optional overlays (Tailscale, Headscale, NetBird, Nebula — the user named Tailscale, T:2916). A VPN solves connectivity, not authorization. Discovery: invitations and links first; DHT/gossip (Pkarr) optional.

## Authorization (`CANDIDATE`, depth deferred with security)

UCAN-style delegated capabilities (e.g. "this agent may spend ≤ €2 on this workspace"). Caveats: revocation needs an online revocation check per issuer, and capabilities say nothing about sandboxing. See [08-security.md](08-security.md).

## Privacy when sharing (`OPEN`)

A shared thread carries tool outputs, file contents and possibly secrets in its transcript. Needs a redaction policy before sharing, and honesty that revocation cannot erase data a peer already copied.

## Effect Cluster

Optional intra-installation coordination plugin, **not** the federation protocol (T:2735–2767).

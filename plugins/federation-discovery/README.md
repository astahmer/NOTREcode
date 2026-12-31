# @notrecode/federation-discovery

Public discovery over federation: an installation opts in to publish what it offers — agents, skills, packs and compute
offers — as entries signed with its installation Ed25519 key, with a TTL and a signed revocation. Other installations
search those entries over the signed federation channel and verify every signature themselves, so another installation may relay an
entry but can never forge one. Closes **VT16** in
[plans/14-gap-audit.md](../../plans/14-gap-audit.md#18-recommendations-from-the-vision-intent-check-2026-11-24) for
discovery between installations; a public folder (DHT, gossip, ATProto) remains open.

Off by default: the built-in `federation-discovery` is `enabledByDefault: false`, and even enabled it publishes nothing
until a kind is listed in `federation-discovery.publish`. Its operations keep the `discovery.*` ids: other installations call
`discovery.peerSearch` across installations, so the plugin's id changed (2026-12-20, from `discovery`) and the wire did
not; a stored `plugins.builtin.discovery` entry moves to `plugins.builtin.federation-discovery` on the next boot. It depends on [`@notrecode/federation`](../federation/README.md) for identity and the signed federation
channel; publishing and listing work without federation loaded, search needs it.

## Operations

| Id                     | Kind     | What                                                                                                                                                                                                                                         |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery.publish`    | mutation | `{ kind, name, ref, description?, endpoint?, operations?, tags?, ttlSeconds? }`: sign an entry for what this installation offers. Refused `publishOff` unless `federation-discovery.publish` lists the kind.                                 |
| `discovery.list`       | query    | This installation's own entries, each with `verified` (the signature re-checked), `revokedAt` and its source; `includeRevoked` shows withdrawn ones.                                                                                         |
| `discovery.search`     | mutation | Search locally plus every other installation in `federation-discovery.peers` (or `peers`), over the signed federation channel. Every answer is verified here before it is shown; `sources` reports per-source counts, rejections and errors. |
| `discovery.revoke`     | mutation | `{ id, reason?, confirm: true }`: sign a revocation for an entry this installation published. Destructive (needs the opt-in); other installations drop it on their next search.                                                              |
| `discovery.peerSearch` | query    | Served to other installations: this installation's own unexpired, unrevoked entries plus its signed revocations. Internal; other installations reach it through `discovery.search`.                                                          |

One `exposeTools` declaration in [src/plugin.ts](src/plugin.ts): every published operation is an agent tool, an MCP tool,
a generated `notre discovery publish|list|search|revoke` command and a web palette action (the four declare the
`default` audience on their contracts, `exposure`).

Recorded CLI session: [artifacts/discovery-session.txt](artifacts/discovery-session.txt) (enable,
the opt-in refusal with its recovery hint, opt in, publish, list, search, revoke, list revoked, search again).

## Identity, TTL and revocation

1. **Signed by the installation key.** Entries are canonical-JSON signed with the same Ed25519 key federation, pools and
   task receipts use (`KeyIdentities`, `did:key`). The publisher's key is part of `publisher`, so verification needs no
   folder and no network round trip.
2. **TTL.** `expiresAt = createdAt + min(ttlSeconds ?? discovery.ttlSeconds, discovery.maxTtlSeconds)` (defaults: one
   day, 30 days max). Local reads prune expired rows and report how many went; other installations filter them too.
3. **Revocable.** `discovery.revoke` signs `{ entry, publisher, revokedAt, reason }`. `discovery.peerSearch` ships the
   publisher's revocations with its entries so a caller that saw an entry earlier drops it; a revocation is verified
   against the same publisher key before it is applied, and only the publisher can sign one for its own entry.
4. **Verification on every read.** `verifySignedEntry` / `verifySignedRevocation` ([src/verify.ts](src/verify.ts)) check
   the shape, the TTL (with a five-minute clock skew), the signature, and the revocation's publisher. Rows in the local
   sqlite are verified again on read: a tampered row is listed as `verified: false` and never reaches a search.
5. **Nothing leaks.** An entry carries a name, a description, a local ref, an optional endpoint, operation names and
   tags. No credential, account, token, workspace path or config value; `discovery.publish` has no field for them and the
   federation server redacts answers with the same rules as every other call to another installation.

## Search over federation

`discovery.search` asks each other installation through `peers.ask` — a resource-free signed request addressed to the other installation's did from
`/federation/info`. The other installation's `discovery.peerSearch` must be in its `peers.operations` allowlist (the plugin adds it with
`allowPeerOperations`, guarded by `whenLoaded`), so another installation that does not run discovery simply refuses and is reported as a
source error. Calls are bounded by `discovery.peerTimeoutMillis` (default 5 s) and run four at a time; a failed other installation never
fails the search. Results are local entries first, then other installation entries in source order, deduplicated by entry id and capped
by `limit`.

Config (`plugins.builtin.federation-discovery.config` / `federation-discovery.*`):

| Key                 | Default | What                                                     |
| ------------------- | ------- | -------------------------------------------------------- |
| `publish`           | `[]`    | Kinds this installation may publish. Nothing by default. |
| `peers`             | `[]`    | Other installation urls searched by default.             |
| `ttlSeconds`        | 86400   | Default TTL of a published entry.                        |
| `maxTtlSeconds`     | 2592000 | Longest TTL a publish may name (clamped).                |
| `maxEntries`        | 500     | Live entries kept before publish refuses `indexFull`.    |
| `peerTimeoutMillis` | 5000    | One other installation answer’s budget.                  |

Enable it with `notre plugins enable federation-discovery`, then for example:

```sh
notre config set federation-discovery.publish '["agent"]'
notre discovery publish agent reviewer --ref default --description "reviews diffs" --tags review
notre config set federation-discovery.peers '["http://127.0.0.1:7341"]'
notre discovery search reviewer
```

## Design decisions

1. **Opt-in twice, and the second gate is per kind.** The built-in is off (a default boot costs nothing), and publishing
   still refuses until `federation-discovery.publish` names the kind: installing discovery for search does not publish anything.
2. **Explicit entries, not an automatic inventory of everything.** Publishing is a user act with its own `ref`,
   description and TTL; a plugin that wants to advertise more can call `discovery.publish` itself. Auto-publishing local
   agents or skills would leak names the person never chose to share.
3. **A signed entry is the record; there is no folder server.** Other installations are urls, not a registry. That keeps the design
   inside the existing federation threat model (self-certifying did:keys, no central authority) and avoids a moderation
   surface and a network dependency. `peers.ask` is the generic resource-free signed call it needed.
4. **Revocations travel with answers, not as a broadcast.** A publisher signs a revocation; every asker receives it with
   the entries and filters locally. No push channel, no queue: another installation that never searches again needs nothing.
5. **SQLite locally.** The index is two tables (entries, revocations) in the installation's database; no extra file or
   service. Expired rows are pruned on publish and on local reads.
6. **Search is a mutation.** It makes network calls, so it is classified like `peers.discover`; it needs the person’s ask
   and its description says so.

## Optional ATProto identity adapter — deferred

ATProto (bluesky) identity is `did:plc` + a PDS account + a handle resolved through DNS/HTTPS. An adapter could publish
entries as custom lexicon records (`app.notrecode.discovery.entry`) to a person’s PDS and let other installations resolve
`did:plc` to those records.

**Verdict: defer, not adopt yet.** Reasons:

1. **A second identity system for one feature.** notrecode’s installations and participants are self-certifying
   `did:key`s; an ATProto identity is an account on someone else’s PDS, with OAuth app passwords, handle resolution and a
   network dependency. Today nothing else in the product needs it, and the discovery entry format already maps cleanly
   onto a lexicon record if a user brings a PDS.
2. **Trust shifts to the PDS.** Verification would become “this PDS serves this did:plc record”, which is weaker and
   harder to explain than “the did:key inside the record signed it”. Keeping the signature as the source of truth while
   also resolving did:plc would make every entry a two-authority object.
3. **Moderation and lifecycle cost.** A public network means abuse reports, takedowns, PDS availability and rate limits —
   a product surface this wave does not need. A future adapter can stay optional: publish the _same_ signed entry as an
   ATProto record and keep signature verification local; only the discovery step (handle → records) would use ATProto.

Open for that future: a `federation-discovery.bridges.atproto` config with a PDS url and a lexicon, behind the same
`verifySignedEntry`, would need no change to the entry schema. Not built now (no user demand, no PDS to test against).

## Verified

- `plugins/federation-discovery/test/discovery.test.ts` — nothing published without the opt-in (refused with the config key in the
  hint); a signed entry verifies, expires on its TTL, a tampered body is rejected; a revocation is signed and hides the
  entry from search and `peerSearch`; a tampered sqlite row is `verified: false` and never searched.
- `plugins/federation-discovery/test/federation.test.ts` — two real installations: A searches B by url and by `federation-discovery.peers`,
  verifies B's signature and reports the source; B's signed revocation removes the entry from A's next search; stray
  queries match nothing.
- `pnpm exec vitest run plugins/federation-discovery` — 6 tests, three consecutive green runs.
- `plugins/federation-discovery/artifacts/discovery-session.txt` — the real `notre` session above: `discovery publish` refuses before the
  opt-in and names the config key; after it the entry is signed, listed, searched, revoked and gone from the next search.

## Open

1. No public folder, DHT, gossip or LAN discovery: other installations are urls (the same limit federation has, VT16’s folder
   part). A folder could be a plugin that stores and serves entries without becoming a trust anchor.
2. No paging over another installation answer (the other installation caps at 50 by default and the asker caps the merged list); no cursor.
3. Entries are copied into an answer, not cached on the asker: no offline index, so a search always reaches the other installations.
4. No ranking: results keep source order; a future `discovery.rank` seam (like pools’ policies) could sort by tags,
   freshness or capability.
5. Publishing still has to be driven by the person or a plugin; no automatic “publish every shared agent” flow.

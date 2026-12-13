# Secret sharing across the owner's machines

Owner-approved design (agreed with the notrecode lead, 2026-12-05). A run on one of the owner's machines (cachyos, a fleet
worker, the Discord bridge) needs a key that lives in the owner's secret store on another machine. Today the only paths
are copying the key by hand, `notre drop` (one-time, a person opens it) or `accounts.provision` (a whole account, moved
for good). None of them answers "this run, on that machine, may read this key, and I can see and stop it".

## References and what we take

| Product                       | What it does                                                                          | Verdict                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1Password `op run` / Connect  | Resolves `op://` references at process start, injects env, masks values in output     | **Adopt**: per-process env injection and output masking, never a file on disk             |
| Infisical machine identities  | A machine has its own identity; access is granted per identity × environment          | **Adapt**: the machine is the federation installation key; scope is the run kind          |
| Vault leases                  | Every read gets a lease with an id; revocation ends the lease                         | **Adapt**: one lease per run resolution; revoke ends live leases, the worker re-checks    |
| SOPS + age                    | Values encrypted to a recipient key, decrypted only where that key lives              | **Adopt** for slice 2 (persistent grant at rest); slice 1 seals to an ephemeral run key   |

## Decisions

| #   | Decision                                                                                                                                                                                                                  | Status    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| D1  | A secret is the existing `secret:ALIAS` (name, value in the owner's store). Scopes are the run kinds a grant allows (`fleet`, `bridge`, `agent`, a plugin id): free strings, matched exactly.                           | DECIDED   |
| D2  | A grant is secret × machine × scope. Anyone may propose one (agent, peer, person); only a person who owns the installation approves it, from an approval card (web) or `notre secrets grants approve` (CLI, human-only). | DECIDED   |
| D3  | The machine is a federation installation (its `did:key`): the peer request is already signed by it (`peers.ask`), so the store knows which machine asks without a second credential.                                  | DECIDED   |
| D4  | A worker resolves per run (`secrets.share.resolve` over `peers.ask`). The store checks: grant active for (name, calling machine, scope), and the run is owner-rooted (its owner is the store's owner identity).         | DECIDED   |
| D5  | The answer is an envelope sealed to an ephemeral X25519 key the worker made for this run (drop's seal: X25519 + HKDF + AES-GCM). Federation redaction never sees a value, and nothing on disk can open it later.          | DECIDED   |
| D6  | The worker holds values in memory for that run's child process env only (`secrets.run`, `notre secrets run -- <cmd>`), and replaces every known value in stdout and stderr with `[redacted:ALIAS]`, including a value split across chunks.             | DECIDED   |
| D7  | One audit row per resolution: secret, machine, scope, run, lease, outcome, time. Never the value, its length or a hash.                                                                                                  | DECIDED   |
| D8  | Rotate in place: grants name the alias, not the value, so `notre secrets set --replace` keeps every grant; the next run reads the new value.                                                                               | DECIDED   |
| D9  | Revoke drops the grant and ends its live leases; the worker re-checks its lease while the process runs and stops the process when the lease ended.                                                                      | DECIDED   |
| D10 | Owner offline: the worker waits (`waiting for owner machine`) and retries on a schedule; there is no cached value and no fallback. A store that answers "no grant" fails at once with the command that proposes one.    | DECIDED   |
| D11 | No transitive grants: a resolution is answered only to the machine that signed the request; a machine cannot pass a lease or ask on another's behalf (federation already refuses a forged hop).                        | DECIDED   |
| D12 | Separate plugin `secret-sharing`, off by default, requiring `secret-stores`; the peer-facing resolve is one entry in federation's peer allowlist, so the plugin loads without federation.                              | DECIDED   |
| D13 | Persistent grant (slice 2): a value age-encrypted at rest to a machine key readable only by that machine's service user, for long-lived services. Not in slice 1.                                                         | DEFERRED  |
| D14 | An inbox notification when a proposal arrives (notify.publish, as drop does). Slice 1 shows proposals on the Secrets page and in `notre secrets grants`.                                                                    | DEFERRED  |
| D15 | Fleet `RunStream` and the chat bridge call `secrets.run`'s resolver instead of their own env: wiring after slice 1 lands.                                                                                                | DEFERRED  |

## Slice 1 chunks

| Chunk | What                                                                                                                                         | Proof                                                     | State   |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------- |
| S1    | This plan, indexed                                                                                                                           | —                                                         | done |
| S2    | `plugins/secret-sharing`: tables (grants, leases, audit), `secrets.grants.{list,propose,approve,revoke}`, `secrets.share.resolve`, `secrets.share.lease`, `secrets.audit` | `test/sharing.test.ts`: approve human-only, resolve checks grant + owner + machine, audit has no value, revoke ends leases; rotate in place is unverified | done |
| S3    | Worker side: masking stream, `secrets.run` (ephemeral key, waits for an offline owner, env only, `[redacted:ALIAS]` output, lease re-check)             | `test/mask.test.ts`, `test/sharing.test.ts`                   | done |
| S4    | CLI through exposure (`notre secrets grants …`, `notre secrets run`), built-in entry                                                             | built-in pinned lists, `regen --check`                    | done |
| S5    | Web Secrets page: aliases with a "Shared with" column, a grant dialog (secret, machine, scope), pending proposals with Approve              | page test + 1280 and 390 screenshots                       | done |

**Resume here:** slice 1 is done; next are the deferred rows (fleet `RunStream`, chat bridge, inbox card) and slice 2 (persistent grants). Research: `plugins/secret-sharing/README.md`.

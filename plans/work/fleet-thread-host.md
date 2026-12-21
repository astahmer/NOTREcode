# Fleet thread host and the M4 credential gateway

Status: `DECIDED` (owner approved the design as designed, 2026-12-21: "yeah that sounds nice"). Nothing is built yet;
§8 turns it into small executor slices with a falsifier and a check each. Asks covered: `^vrg7ztmj` (this plan),
`^qzwbajge` (mixed versions), `^a0etnp62` (fleet NOTREcode update), `^qbxhs5ap` (fleet harness updater).

## 1. Decision

Put the threads where the compute is and the credentials where they already live.

1. **One dedicated thread host** (an always-on Linux fleet machine; candidate `cachyos`, owner picks; `emi` is not
   touched) runs the whole installation: `notre serve`, SQLite, the project clone, per-thread jj workspaces, the native
   agent loop, official CLI runtimes and subagents. A thread is a thread on that host; `agent.delegate` children are
   child threads there too. The M4 runs no thread, turn, subagent, build, test or gate.
2. **The M4 keeps the credential gateway only.** It holds the subscription logins and provider keys, listens on the
   private network (or loopback behind an SSH/tunnel), and answers provider-wire requests from the thread host. The
   thread host runs official CLIs pointed at the gateway with a per-host gateway token. No OAuth state, auth file, refresh
   token or API key is copied to the thread host (or any other machine), and the gateway never returns a provider
   credential. No new credential store on the thread host; only a revocable gateway client token.
3. **Other fleet hosts land what the thread host pushes.** The thread host pushes branch bookmarks to `origin` with a
   branch-only deploy key and never pushes `main`. The landing queue (consumer + ledger moved onto a lander/queue host,
   gates on the existing landers) stacks, gates on lander hosts and CAS-pushes `main`; only the queue host has the
   `main` push credential. The M4 holds no queue role. Thread workspaces never share a filesystem with a lander.
4. **Gateway implementation:** adopt **CLIProxyAPI** (the owner's "cliapiproxy", MIT, actively maintained) as the
   credential holder on the M4, pinned by Nix in `nixfiles` and fronted by a thin `credential-gateway` plugin. The
   plugin owns the only exposed listener: per-host client tokens stored hashed, protocol handshake, metadata-only
   audit/spans, keep-awake lease and body/stream caps; it forwards `/credential-gateway/v1/*` over loopback to
   CLIProxyAPI, which speaks the provider wires and holds the logins. CLIProxyAPI is never exposed directly and its
   management console stays loopback/owner-only. It already owns what would otherwise be a large reimplementation:
   per-provider OAuth login/refresh, streaming and provider-compatible endpoints for Claude Code, Codex, OpenCode, Vibe
   and others. Its config and auth files stay on the M4 (0600, outside the repo, never in a profile export). Owner
   approved this reading of rule 7 on 2026-12-21 (§5).

```
device (browser/phone) ── private network ──▶ thread host ── branch push ──▶ origin refs ──▶ queue host + landers
                                              │  (threads, subagents,                   (fetch, gate, CAS push main)
                                              │   jj workspaces)
                                              │ provider wire + per-host token
                                              ▼
                                           M4: credential gateway (cli logins/keys, 0600)
                                               ▲ optional read-only UI client
```

The M4's old threads, database and workspaces are not migrated live: active M4 threads finish, the old home stays
readable, and the thread host starts on a fresh installation built from an exported profile/config (no accounts, no
secrets). This avoids copying a 2 GB live SQLite database and dozens of absolute-path workspaces across machines.

## 2. What exists today

| Fact | Evidence | Consequence for this plan |
| --- | --- | --- |
| A turn can run a CLI on a worker only through `agent.run { execution: { workerId, account, model } }` and an external runtime; the worker must hold `claude-profiles.json` and the token in its own secrets dir. | `plugins/agent-loop/src/contracts.ts` (`ExecutionBinding`), `plugins/fleet/src/worker-claude-profile.ts`, `plugins/agent-runtimes/src/remote-process.ts` | The existing remote-turn lane runs the CLI on the machine holding the profile, inside a workspace snapshot. It is not a credential gateway, and it does not make subagents remote. |
| `agent.delegate` tasks have no `execution` field. | `plugins/delegation/src/contracts.ts` (`DelegateTask`, `agentDelegate`) | Moving subagents to workers would need a contract change and native-loop execution support; moving the server avoids that. |
| `WorkspacePlacements` routes an allowlist of path operations to a worker, but the default is `noPlacements` (local) and only fleet tests provide `makeWorkspacePlacements`. | `plugins/fleet/src/workspace-operations.ts:50-67`, `plugins/fleet/test/workspace-worker.system.test.ts` | Routing file/shell tools to workers is not a production path; snapshots exclude `.jj`/`.git` and are discarded after the turn. |
| All AI accounts are host-local today. `remoteTurns` is off by default; `accounts.provision` policy sends CLI OAuth logins as `relay` only (the target signs in there); decision 12 rejects a copied rotating auth home. | `plugins/ai-accounts/README.md` "Turns on a remote worker", "Provisioning an account onto another machine", "Design decisions" 12; `plugins/ai-accounts/src/options.ts` (`remoteTurns`) | Per-host CLI sign-in (the old path) is rejected by the owner for this work and by the rotating-login race. The gateway is the alternative. |
| No harness CLI is installed or signed in on `emi`/`cachyos`; installing the binary is fine, signing in there is what we avoid. | Thread 78883032 reading; owner note | Thread host needs harness binaries installed (no login); the gateway supplies the provider identity. |
| Fleet wire-version negotiation exists: both sides list versions in `Hello`/`Welcome`, the coordinator picks the highest common one, refuses no-overlap before spending the token, and capabilities (`streams`, `sealKey`, `readsHost`) gate newer frames. Unknown legacy sides read as version 1. | `plugins/fleet/src/protocol.ts:83-113`, `plugins/fleet/src/coordinator.ts:646-701`, `plugins/fleet/README.md:155` | Mixed versions are designed for the WS lane, not yet proven across every pair or for the new gateway; slices S5 and S6 make it a tested contract. |
| `fleet.drain` stops placing work, waits for in-flight work, revokes the rejoin token and closes with 4001 so a drained worker does not come back. | `plugins/fleet/README.md` "Draining a worker" | This is the safe update primitive for S6. |
| The harness fleet updater already exists in ai-accounts: `harness.fleetPlan`, `harness.fleetUpdate`, `harness.grant`/`grantRevoke`, `harness.peerEnroll`/`peers`, `harness.receipts`; each target machine runs its own installer after its own grant check and its version is re-read. | `plugins/ai-accounts/src/maintenance.ts`, `maintenance-channel-federation.ts`, `test/harness-fleet.system.test.ts`, `test/harness-consent.system.test.ts` | `^qbxhs5ap` is mostly an answer ("it is `notre harness plan fleet` / `notre harness update fleet`"), plus the bridge for worker-only hosts that have no `notre serve` maintenance face. |
| Fleet-wide NOTREcode version update is not built: `installation.update` and `notre upgrade --run` are local, while `fleet.drain` and the worker join/rejoin protocol are the pieces needed to do it safely across hosts. | `apps/cli/src/commands/upgrade.ts`, `plugins/plugin-manager/README.md`, `plugins/fleet/README.md` | S6 adds the plan/apply operation and uses the mixed-version test matrix. |
| Landing already keeps one publisher boundary: the lander gates and leaves the verified commit; the queue host CAS-pushes `main`; workers never publish; origin role policy rejects a worker push. | `tooling/land-queue/README.md` §4 "The queue host pushes, never the lander", `docs/guide/fleet-worker-qualification.md` "The publication boundary" | The thread host becomes another non-main writer (its own branch refs only); nothing about landing needs a shared filesystem. |

## 3. References

Round 1 of `ask-rephrased` used one outside seat (DeepSeek Flash); the Opus seat hit its weekly spend limit and no
council Codex account listing `gpt-6.3-astra` was available, so this is a one-seat round recorded verbatim in
`.tmp/megacook/2026-12-21/r1/` (Flash answer; Opus refusal). The X posts were read through their oEmbed text (the
attached image/video itself was not inspected).

| Reference | What it does | Copy / adapt / skip |
| --- | --- | --- |
| David Sherret, X posts 2026-12-16 and 2026-12-21 (oEmbed text) | One repo describes machines, sandboxes, repos, automations, permissions and agent knowledge/skills; sessions are launched as worktrees in long-running sandboxes on the machine that fits; the network setup lets a session be launched on any machine from any device and continued from desktop to laptop to phone. | **Copy:** session lives on the host, device is a client; one declared machine/repo/role table; long-running session host. **Skip:** no claim about his exact network tooling (media not inspected); our private-mesh transport is ours. |
| Kevin Kern, X post 2026-12-20 (oEmbed text) | One orchestrator per project delegates tasks and sends each to the machine that fits; hybrid local Mac/Windows and cloud sandboxes. | **Copy:** one coordinator/thread host, placement by capability; explicit roles. **Skip:** cloud sandbox fleet, which is not needed for one owner's two-to-four hosts. |
| CLIProxyAPI (`router-for-me/CLIProxyAPI`, README read, MIT, ~61k stars, pushed 2026-12-20) | Proxy server exposing OpenAI/Gemini/Claude/Codex-compatible APIs from OAuth-logged-in CLI accounts and API keys; multiple accounts; client API keys; management API (`/v8/management`; `/v0/management` retires 2027-01-01). | **Copy:** provider-wire gateway shape, OAuth login/refresh per account, multi-account upstreams, per-client API keys. **Adapt:** pinned Nix package/service on the M4, config/auth 0600 outside the repo, bind private network only, disable/avoid its public management UI; wrap with `credential-gateway` operations. **Skip:** its own account store being a second source of truth for M4's local `ai-accounts`; thread use retires the old M4 profiles. |
| GitHub Actions runner / Buildkite agent (Flash round 1, recall) | Pull model: worker dials out, claims work, ephemeral checkout; a dedicated runner can be kept only for landing. | **Copy:** outbound links, no inbound port on the thread host; separate runner role for landers. **Skip:** YAML job model. |
| Coder, hosted sandbox agents such as Codex cloud/Claude Code web/OpenHands (Flash round 1, recall) | One workspace per thread on a spare box; template pinned per host so a stale machine still boots; browser terminal/phone access; session lives server-side, client is a thin viewer; branch/PR is the handoff. | **Copy:** per-thread workspace on the thread host, server-side session, device-independent viewer, pinned host templates. **Skip:** their server-side API-key credential model and Kubernetes/Terraform weight; our gateway keeps credentials off the thread host. |
| Tailscale + tmux/zellij or Remote-SSH (Flash round 1, recall; consistent with the owner's Dec 21 post) | Identity mesh, no port forwarding, durable session, phone client. | **Copy:** reach the thread host's server/CLI over the private mesh; M4 gateway also stays on the mesh/loopback tunnel. **Skip:** a hand-built scheduler; notrecode's own serve/fleet carries that. |
| Flash round 1 suggestion: loopback credential broker behind an ssh reverse tunnel, short-lived thread-scoped client token, workers hold no key | `.tmp/megacook/2026-12-21/r1/flash.out` | **Copy:** loopback/reverse-tunnel option, short-lived/revocable per-host client credential, no key on workers. **Skip:** relying on an ad-hoc laptop reverse tunnel as the normal path; the private-mesh listener (or the same tunnel as fallback) is explicit and supervised. |

The one non-obvious idea kept: **git refs are the only shared state between the thread host and the landers** (a branch
bookmark plus the queue ledger on the queue host); the thread host and landers need no shared database, clock or
filesystem, which is also what makes mixed versions tolerable.

## 4. Options compared

| Option | Runs threads/subagents off M4 | Credentials stay on M4, nothing copied | Workspace/jj | Landing | Effort / risk | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| **A. One thread host runs the whole installation; M4 is the credential gateway; other hosts land** | Yes; every thread, child thread and CLI is on the thread host | Yes; official CLIs on the thread host speak provider wire to the gateway with a client token | Native local repo + jj workspaces; subagents share/isolate workspaces as today; no per-turn snapshot | Thread host pushes branch bookmarks; queue host + landers gate and push `main` | Small product code (gateway wrapper, update, protocol proofs) plus an ops migration; reuses all thread and workspace machinery | **Chosen** |
| B. Keep the installation on M4; route turns and tools to fleet workers | Partly; M4 still owns DB, UI, scheduler, orchestration | Would need per-worker profiles or a gateway per worker | Needs `WorkspacePlacements` in prod (unused today), per-turn snapshots with no `.jj`, subagent execution plumbing, remote tool allowlist | M4 stays queue host | Large code surface across fleet/agent-loop/delegation/workspace; does not satisfy "one host dedicated to threads" | Rejected for now; the remote-turn path stays opt-in for tests/single turns |
| C. Provision accounts onto workers (copy profile or sign in per host) | Yes | No: OAuth login state copied or signed in on each host | Same as A | Same as A | Small code, but breaks the security constraint, ai-accounts decision 12 (rotating refresh race) and rule 7 | **Rejected** |
| D1. Gateway is a provider-wire proxy on M4 that holds the logins (CLIProxyAPI adopted) | Yes | Yes: credentials only on M4; gateway forwards with provider auth; thread host holds only a gateway client token | Same as A | Same as A | Medium ops + thin wrapper; provider auth is held by a non-provider process on M4, which is the rule-7 question in §5 | **Chosen for A, subject to owner's rule-7 ruling** |
| D2. Gateway is an official-CLI turn broker on M4 (runs the CLI there, streams its protocol to the thread host) | Tools could live on thread host, but every turn still spawns a CLI process on M4 | Yes, literally: the CLI holds its own login | No workspaces on M4 needed if tools bridge back, but tool bridging is new | Same as A | Medium-high; leaves M4 running every turn's CLI/subagent process (memory/CPU), opposite of the overload goal | Fallback and correctness oracle for D1 |
| D3. Build our own provider-wire gateway plugin in Effect using `ai-accounts` profiles | Yes | Yes | Same as A | Same as A | Reimplements OAuth refresh, streaming and provider quirks; macOS CLI logins can live in the Keychain, not a readable profile; duplicates CLIProxyAPI's core | Rejected for now; revisit only if CLIProxyAPI's security/lifecycle fails a test |
| E. Start a second thread host / replicas sharing threads | Yes | Yes | Needs shared state or a new sync engine | More landers | Large; a second installation can be paired later as its own thread host | Not in this plan; one host first |

## 5. Security

The threat model is: the thread host is a strong machine running untrusted model-generated commands; the M4 is the
credential holder. A compromised thread host must not yield a provider credential or access beyond what the gateway
will serve.

| Invariant | What enforces it | Failure if broken |
| --- | --- | --- |
| No OAuth state or provider key ever exists on the thread host or any lander | Official CLIs on the thread host are configured only with the gateway base URL and a gateway client token; no `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or auth files; deployment scan/doctor refuses a provider credential variable in the thread host service env; gateway never returns one | A stolen disk/process on the thread host yields a subscription login; rotating refresh would also invalidate the M4 pool |
| Gateway client tokens are per-host, revocable, scoped, and stored hashed on the M4 | `credential-gateway` operations: issue (owner-approved, prints/returns the token once, stores hash), list with last seen/protocol version, revoke; allowed providers/models/optional concurrency and daily token budget per client; repo profile carries only the endpoint, never the token (secret store on the thread host, 0600) | One stolen token spends all accounts unbounded, or survives a host rebuild |
| The plugin front is the only exposed gateway listener; CLIProxyAPI is loopback-only with one wrapper-held upstream key | The plugin authenticates the per-host token on every request, rejects unknown/revoked clients before forwarding, strips the client Authorization and injects the loopback key; CLIProxyAPI binds 127.0.0.1 and its management API is loopback/owner-only; the plugin records client, model, status, tokens and latency | A host reaches CLIProxyAPI directly or revoking one host takes down all hosts |
| The gateway is never public | Bind to loopback + private mesh interface only (Tailscale/LAN address), or loopback through an SSH tunnel; refusal to bind `0.0.0.0` unless the owner explicitly sets a private listen address; TLS from the mesh/VPN or SSH tunnel; firewall/default deny on the host; no port-forward; no management console exposed to the mesh | Prompt/credential path exposed to LAN/internet and exfiltration |
| Provider requests carry no payload logs or secrets | Gateway logs and our spans carry host, client id, account alias, model, status, latency and token counts only; no prompts, responses, Authorization headers, or keys; redaction tested with a canary in a scripted request; usage rows use existing attribution by host/thread/run | Prompts or keys leak into logs, traces, exports or error messages |
| Account selection, quota and budgets stay ours (eventually) | First slice: CLIProxyAPI pool routes upstream accounts, with gateway client per host; the wrapper reports pool health/version. Later slice: map per-account/thread affinity and budgets as far as CLIProxyAPI exposes, or route native-loop calls through our `models`/`ai-accounts` adapter with gateway-backed credentials; no duplicate passwords in repo or config | One host exhausts all accounts, or budgets only exist on M4's old UI while remote usage ignores them |
| No provider credential leaves the M4 even on error/crash | Gateway errors return typed provider-shaped failures with recovery hints; it never echoes the upstream request headers; client error output is stripped by CLI as today; gateway client sees only a short status/body allowed by provider | A crash dump or error page prints a provider token |
| M4 sleep/reboot or gateway outage fails closed, not open | Thread host turns park with a `credential gateway offline` notice and retry on a bounded schedule; no local login fallback; M4 holds a keep-awake lease while any gateway stream is active and releases after idle; in-flight streams fail once and may be retried by the CLI | Turns hang forever or a hidden local login silently bills another account |
| Access is least-privilege on the M4 | Gateway service user can read only its own config/auth dir; no `accounts.provision`, secrets UI, filesystem or shell; its loopback management API is disabled or owner-only; Nix manages the binary/version | A gateway bug reads other M4 secrets or writes elsewhere |

**Rule 7 decision (owner-approved, 2026-12-21):** the owner approved the design as designed ("yeah that sounds nice"):
the M4 gateway is the credential holder; the official CLIs run on the thread host pointed at it; no provider credential
leaves the M4. Golden rule 7's official-CLI posture is kept in substance (the CLIs own each turn and the gateway never
sends tokens to a client); the gateway process, not the CLI process, holds the provider grant on the M4. If the owner
reverses this reading, D2 (official-CLI turn broker on M4) is the recorded fallback and slices S1.x do not build.

Other policy facts: no OAuth login is copied; CLIProxyAPI's logins are established on the M4 through the provider's
official browser/device flow and stored only in its 0600 auth files there. API-key routes are the same gateway, not a
key copy to the thread host. Gateway installation/upgrades on the M4 are a machine-setup change in `nixfiles`, never a
global install; the pin carries license/provenance.

## 6. Workspaces, jj sync and landing

1. **Thread host layout.** One repository clone on the thread host; `notre` workspaces are jj workspaces of that clone
   (`notre workspaces create`, same as today). A thread's file tools and shell run against its workspace locally on the
   thread host. Subagents are child threads on the same host; `agent.delegate` `workspace: "shared"` shares the parent
   workspace and `"isolated"` creates a child jj workspace as it does today. No snapshot, no patch hand-back, no
   `WorkspacePlacements` lookup for thread-local tools.
2. **Origin handoff.** When a thread is ready to land, the thread host pushes its bookmark/branch to `origin` with a
   deploy key limited to its branch namespace (`thread/*` or the queue's existing `l-*` naming with the host suffix;
   pick one naming in S4). The thread host cannot push `main` or an existing lander's branch ref; origin's role policy
   (the same pattern as the qualification page's publication boundary) refuses that, so a compromised thread host can
   only propose branches. Change ids stay in commits via the lander's existing `carry_change_ids`.
3. **Landing elsewhere.** The landing queue ledger/consumer and the gate landers run on the fleet hosts that already
   do this (`m1-perso` and `emi-wsl`; a lander host owns the queue files once moved off M4). The thread host's Landing
   action calls the queue host's `landing.enqueue { id, bookmark }` over the paired-installation operation transport; if
   that remote call is not available in a slice, the queue host's UI/CLI enqueues the pushed bookmark — never a copied
   ledger or a shared filesystem. The lander stacks, gates, returns the verified commit; the queue host CAS-pushes
   `main`; conflicts/reds go back to the thread host as a refusal note with the usual command hint. No gate ever runs on
   the thread host as part of landing (its own turn-time tests are fine).
4. **Migration.** New threads live on the thread host; old M4 threads finish on the M4. Do not migrate SQLite or live
   workspaces. The thread host gets a fresh home from an exported profile/config (no accounts/secrets), then the repo
   clone fetched from `origin`. Old M4 threads/workspaces stay readable read-only until archived.
5. **UI/devices.** The thread host's `notre serve` is the thread server; desktop, laptop and phone use the private
   network URL/pairing/list (the owner's Dec 21 reference). The M4 remains available as a read-only UI client for the old
   home during migration, then only for the gateway.

## 7. Version skew, fleet and harness updates

Mixed versions are normal: one host is always ahead. No lockstep release, no shared database, no assumption that the
thread host, M4 gateway, queue host and landers run the same build.

| Contract | Current state | Required before cutover |
| --- | --- | --- |
| Fleet WebSocket worker | `Hello`/`Welcome` negotiates the highest common `wireVersions`; no overlap refuses before spending the enrollment token; capability flags gate streamed frames/host reads/sealed keys; legacy absent list means version 1. | Add a two-direction matrix (coordinator ahead and worker ahead; version 1 vs current; missing capability refused with a hint, never a hang); keep every new frame behind a capability or a new wire version with N/N-1 support; never remove a version without the deferred removal plan. |
| Gateway HTTP | New; CLIProxyAPI speaks provider wires on loopback. | The `credential-gateway` plugin front exposes `/credential-gateway/health` (`{ protocol, version, minClient, capabilities }`) and `/credential-gateway/v1/*`; clients send `x-notrecode-gateway-protocol`; accept current and previous protocol, refuse future/unknown with a hint naming both versions and the update command; provider-stream failures are retryable 503 only before bytes flow. |
| Thread host ↔ queue host remote op | Uses the kernel operation contract/version; remote `landing.enqueue` path is not yet proven from a second installation. | Operation contract already rejects a drifted call; add a compatibility pair test and a typed refusal hint; queue ledger TSV reads unknown columns/fields without failing (append-only events). A new queue host and old thread host (and the reverse) must enqueue/gate a doc line. |
| Landers | Lander runs the candidate tree's own checks; queue host and lander versions may differ; `fleet-versions.tsv` already skips a stale lander for gating and records `probated` rows. | Keep lander probing/`prod` gate over its own checkout; mixed queue-host/lander test; a lander ahead must not write new fields the queue host cannot read, and a lander behind refuses new gate modes with the step to update it. |
| Thread host harness CLIs | `harness.versions` / `harness.updatePlan` / `harness.update` exist locally; `harness.fleetPlan` / `harness.fleetUpdate` and grants/receipts exist on enrolled peers. | Use `harness.fleetPlan` + `harness.fleetUpdate` for the thread host and landers (`^qbxhs5ap`: the one-command updater exists; answer the owner with the command). Close the gap for a host that only runs a worker daemon (no `notre serve` maintenance face): enroll it through the fleet maintenance channel or run serve there; a missing grant shows the exact `notre harness grant` command and never runs anything. Version is re-read after the installer, an exit code is not success; Nix/manual installs are described, never modified. |
| NOTREcode versions on fleet hosts | Local `installation.update` and `notre upgrade --run` exist; `fleet.drain` exists; no one-command fleet update (`^a0etnp62`). | Add `fleet.upgradePlan` (query, preview per host: version, kind, busy/drain command, update command or Nix hint) and `fleet.upgrade` (person-only confirm): for each host, refuse if a landing lock is held or a thread turn is mid-commit; drain the worker/server, run the host's own `notre upgrade --run --yes` (or Nix-managed hint on the M4), verify the reported version after rejoin/restart, write a durable receipt. The M4 update is a `nixapply` step, never remote-executed by an agent. |

Update order: none is mandatory for correctness because the contracts stay N/N-1; the thread host and queue host may
run different versions during a rollout. A gateway protocol bump is the one case where clients are updated first or
the old protocol stays accepted until every client is upgraded (`minClient` names the floor). No update runs on the M4
during this planning task.

## 8. Executor slices (falsifier + check)

Each slice is one revision (one bookmark, one Flash `executor` thread in its own workspace) touching only its listed
files plus generated tables (`node --run regen` as the repo needs). Start each slice by writing its falsifier as a red
test, then make it green. Checks run on the fleet (`node --run test:remote -- unit|system <file>` with file filters)
and never on the M4; a live provider turn needs the owner's consent and records only the six qualification values plus
the gateway version. **Schedule hold:** do not start build work on m1-perso before ~13:30 CET on 2026-12-21 (owner is
on a call there); use another fleet worker or wait. Ops gates are owner/`fleet-machine-change` steps, not executor
slices.

### Ops gates (owner / fleet-machine-change; block the listed slices)

- **G0.1 — M4 CLIProxyAPI service** (nixfiles; blocks the S1 live check and G0.2). Pin the MIT release in Nix, run it
  as a supervised service bound to 127.0.0.1 with config/auth 0600 outside the repo, no console exposed; the owner signs
  each account in through its own official flow. Falsifier: any non-loopback interface answers provider wire, or a
  request without the plugin token reaches CLIProxyAPI. Check: local health answers on loopback; a connection to the M4
  mesh address is refused; the auth dir is 0600 and absent from every profile export.
- **G0.2 — Thread host provisioning** (candidate `cachyos`, owner picks; blocks S2 live proof, S3.1, G0.4). Nix toolchain
  and harness CLIs installed with no provider login; fresh `notre` home from the exported profile/config (no
  accounts/secrets, no M4 database); clone + jj workspace; private-network URL reachable from desktop and phone.
  Falsifier: the host holds a provider login/key/env or a copied M4 home, or the M4 still runs a thread process. Check:
  `notre doctor` on the host, process list/Host panel on M4, and a scan of the host home for auth/key files.
- **G0.3 — Origin policy and queue host** (blocks S4.1 and G0.4). Thread host deploy key restricted to its branch
  namespace; origin refuses main and lander refs from it; queue files/consumer moved to a lander/queue host, M4 holds no
  queue role. Falsifier: the thread host key can push main or a lander ref, or the queue still reads/writes M4 paths.
  Check: a dry-run push of main from the thread host is refused; `notre landing queue` reads the queue host's ledger.
- **G0.4 — Cutover and rollback** (owner; after all slices). Drain/finish active M4 threads, point devices at the thread
  host, make M4 gateway-only, archive the old home read-only, write the one-page rollback runbook. Falsifier: a thread
  or subagent process runs on M4 during a workday, or rollback loses thread data. Check: Host panel/process list on M4
  shows only the gateway; gateway audit lists only the thread host client; a thread created on the thread host survives
  the rollback check.

### S1 — Credential gateway plugin (M4 front; new plugin dir plugins/credential-gateway)

- **S1.1 — Plugin skeleton, options and `credentialGateway.status`.** New builtin off by default,
  `CredentialGatewayOptions` (endpoint, loopback upstream, client store, protocol), status query over Effect HTTP to the
  gateway health endpoint, typed errors with recovery hints, exposure and generated tables. Falsifier (red first):
  status reports healthy when the upstream is unreachable, or a canary secret sent in a response header/body appears
  in status or error output. Check: a real local HTTP test server in the new plugin's test/status.test.ts, run with
  `node --run test:remote -- unit plugins/credential-gateway/test/status.test.ts`.
- **S1.2 — Client tokens: join, clients, revoke, audit.** SQLite table with hashed tokens and metadata (host, label,
  protocol, last seen, revoked at); `join` returns a token once after owner approval, `clients` lists metadata, `revoke`
  disables at once, `audit` reads metadata rows; all writes person/owner-only. Falsifier: a revoked or unknown token is
  still accepted by the front, or a raw token/provider secret appears in DB/list/audit/log output. Check: new plugin's
  test/clients.test.ts with a real kernel and real SQLite temp home.
- **S1.3 — Exposed front proxy and streaming.** HTTP mount under `/credential-gateway` forwarding `/v1/*` to CLIProxyAPI
  loopback: authenticate per-host bearer token, reject before forwarding, strip client Authorization, inject the
  loopback upstream key, stream SSE chunks without buffering, cap request/response sizes, no payload logs. Falsifier:
  an unauthenticated/revoked request reaches the upstream, the upstream key appears in a client response/log, or the
  first SSE chunk arrives only after the upstream ends. Check: new plugin's test/proxy.test.ts with a real local HTTP
  upstream.
- **S1.4 — Gateway protocol and health handshake.** `GET /credential-gateway/health` returns protocol/version/minClient/
  capabilities; clients send `x-notrecode-gateway-protocol`; current and previous accepted, unknown/future refused with
  a typed hint naming both versions and the update command; CLIProxyAPI stays loopback. Falsifier: an unknown protocol
  is accepted or hangs, or a refusal lacks the versions and next step. Check: new plugin's test/protocol.test.ts.
- **S1.5 — Metadata audit, spans and redaction.** One audit row and one span per request (host, client id, model, status,
  latency, token counts only; never prompt/response/Authorization); canary redaction; no provider secret in errors.
  Falsifier: a canary prompt or header appears in a log/span/audit row. Check: new plugin's test/audit.test.ts.
- **S1.6 — Keep-awake lease.** The M4 holds a keep-awake lease while a gateway stream is active and releases after the
  configured idle grace; no lease while idle. Falsifier: the lease is held with no active stream or released
  mid-stream. Check: new plugin's test/keep-awake.test.ts (injectable clock, no sleeps).
- **S1.7 — Gateway offline and mid-stream failure.** Upstream down or closed before bytes yields a typed retryable 503
  with a recovery hint; a failure after bytes flow ends the stream instead of replaying; no provider secret in the
  error body. Falsifier: a retry after streamed bytes duplicates output, or the client cannot tell gateway offline from
  provider quota. Check: new plugin's test/offline.test.ts.

### S2 — Thread host client wiring

- **S2.1 — CLI runtime gateway environment.** Add the thread-host profile's gateway endpoint and client token to the
  lease/launch environment of official CLIs (base URL + gateway auth env/config per protocol) and remove provider
  credential variables; keep the token out of argv/logs. Scope: `plugins/agent-runtimes/src/turn.ts`,
  `plugins/agent-runtimes/src/protocols.ts`, `plugins/ai-accounts/src/accounts.ts` and their fixtures. Falsifier: a fake
  protocol CLI records `ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN`/provider token or no gateway base URL; the token
  appears in a printed command or span. Check: `node --run test:remote -- unit plugins/agent-runtimes/test/gateway-env.test.ts`.
- **S2.2 — Native-loop model accounts.** Validate and test `models.accounts` pointed at the gateway with a `secret:`
  client token for the providers threads use (known provider `baseUrl` already works; verify custom and known
  providers), with no local provider key in the thread-host profile. Falsifier: a models call bypasses the gateway base
  URL or uses a local provider key. Check: new plugin's test/models-gateway.test.ts against a real local HTTP upstream.
- **S2.3 — Doctor finding.** A `doctor` finding on the thread host fails when the profile holds a provider credential
  variable/auth file or the gateway is unreachable, and names the gateway health command; the gateway token itself is
  never printed. Falsifier: doctor says ok with a provider credential set or gateway down, or prints the token. Check:
  new plugin's test/doctor.test.ts.

### S3 — Subagents and workspaces

- **S3.1 — Thread-host subagent proof.** System test (two child threads, `agent.delegate` shared and isolated
  workspaces, fake provider upstream through the gateway fixture) proving every child turn and edit runs in the thread
  host home, reports back, and leaves no provider auth file/env; document the path in the plugin README. Falsifier: a
  child turn resolves outside the thread host, shares a workspace when isolated, or creates a provider credential file.
  Check: `node --run test:remote -- system plugins/credential-gateway/test/thread-host.system.test.ts`.

### S4 — Landing handoff

- **S4.1 — Thread host Landing calls the queue host.** Add an opt-in queue-host target (paired server/operation
  transport) to `plugins/integration-queue` so the thread host's Landing action forwards `landing.enqueue { id, bookmark }`
  to the queue host and reads the queue/verdict back; local file mode stays the default. Scope:
  `plugins/integration-queue/src/landing.ts`, `contracts.ts`, `plugin.ts`, exposures, generated tables. Falsifier: the
  thread host writes a local ledger or reports a line the queue host does not hold; a refused/unreachable queue host
  looks queued. Check: `node --run test:remote -- system plugins/integration-queue/test/remote-enqueue.system.test.ts`
  (two real installations/kernels, one queue host).

### S5 — Mixed-version fleet (`^qzwbajge`)

- **S5.1 — Fleet WS version matrix.** Extend the existing protocol tests (`plugins/fleet/test/wire-version.test.ts`) for
  coordinator ahead/worker behind and the reverse, legacy absent list, missing capability refusal with hint, and no
  enrollment spent on version mismatch; add the gateway handshake pair test beside it. Falsifier: a one-version-ahead
  host cannot join or a capability-less worker hangs instead of getting a typed hint. Check: `node --run test:remote --
  unit plugins/fleet/test/wire-version.test.ts` plus the new matrix test file.
- **S5.2 — Queue ledger/op compatibility.** Ledger TSV reads unknown columns/fields without failing; remote
  `landing.enqueue` refuses a contract mismatch with both sides' versions and the update command; a doc line enqueues
  with the queue host one version ahead and behind. Falsifier: an unknown event column breaks the read, or a drifted
  remote call fails without a recovery hint. Check: `node --run test:remote -- unit
  plugins/integration-queue/test/fleet-ledger-compat.test.ts` and the remote-enqueue system test.

### S6 — Fleet NOTREcode and harness updates (`^a0etnp62`, `^qbxhs5ap`)

- **S6.1 — `fleet.upgradePlan`.** Query listing connected hosts with version, install kind, busy/drain state and lock
  state, exact update command or Nix hint, and planned order; no state change. Falsifier: the plan says a host holding
  its lander lock or a live turn is upgradeable, or prints a secret/argv with a credential. Check: `node --run
  test:remote -- unit plugins/fleet/test/upgrade-plan.test.ts`.
- **S6.2 — `fleet.upgrade` apply and receipts.** Person-only confirm; per host refuse busy/lock with the lock and command
  in the hint; drain, run the host's own `notre upgrade --run --yes` (Nix hint on M4), verify the version after
  rejoin/restart, record durable receipts, one host at a time. Falsifier: success reported without the version changing,
  queued work lost, or a busy lander updated anyway. Check: `node --run test:remote -- system
  plugins/fleet/test/upgrade-apply.system.test.ts` on a scratch fleet of three real workers.
- **S6.3 — Harness updates for worker-only hosts.** Close the existing `harness.fleetPlan`/`harness.fleetUpdate` gap for
  a host that runs only a worker daemon (no `notre serve`/federation face): carry the grant-checked maintenance call
  through the fleet channel, still refusing without the target's grant and re-reading the version after its installer.
  Falsifier: a worker-only host is reported unreachable forever or is updated without a grant. Check: `node --run
  test:remote -- system plugins/ai-accounts/test/harness-fleet-worker.system.test.ts`.

## 9. Open items and risks

1. **Rule-7 reading approved 2026-12-21** (§5): the owner approved the design as designed; D2 remains the fallback if
   the owner reverses it. The architecture is otherwise settled and reversible in slices.
2. **M4 is a single point for generation:** while it sleeps/reboots, remote turns park. Mitigation in S1/S2: keep-awake
   lease plus typed offline refusals/retry; moving the gateway to an always-on host is later and requires moving the
   login store (not a copy), so it is not in this plan.
3. **Two account stores during transition:** M4's existing `ai-accounts` profiles and the gateway's own OAuth pool.
   Thread use goes through the gateway only; the old profiles are not copied or used by the thread host. A later slice
   can read gateway account health/budgets into the Accounts/Usage panels if the owner wants one view; do not fork a
   second provider credential into the thread host.
4. **CLIProxyAPI lifecycle:** pin and Nix-manage it; its management API versioning (`/v8/management`; `/v0` retiring
   2027-01-01) is a reason not to build automation on the retiring path; keep our wrapper on health/client/revoke and
   an append-only audit, not the vendor console. Re-run the qualification-style proof on every gateway or CLI bump
   (headers/model mapping/streaming/usage).
5. **Thread host size and sleep:** it needs enough RAM/CPU for the owner's parallel threads/subagents, a stable private
   network address and keep-awake while turns run; do not run land gates there as part of the queue.
6. **No code was built or tested in this change** (plan and slice list only per owner; M4 is overloaded). Evidence
   for the plan is the code/docs read above, the two X posts via oEmbed, the CLIProxyAPI README, and the one-seat Flash
   round saved in `.tmp/megacook/2026-12-21/r1/`. No visual council applies: this plan changes no UI. §8 slices S1.1–S6.3
   are not started; ops gates G0.1–G0.4 are owner/fleet-machine-change steps.

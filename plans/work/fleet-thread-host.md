# Fleet thread host and the M4 credential gateway

Status: `PREFERRED` (owner asked for the plan 2026-12-21; owner may veto the gateway interpretation or the host
choice). Nothing in this plan is built; the high-priority queue goes first. Asks covered: `^vrg7ztmj` (this plan),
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
   credential holder on the M4, pinned by Nix in `nixfiles` and supervised by a thin `credential-gateway` plugin
   (health, client enrollment/revocation, audit, no console exposed). It already owns what would otherwise be a large
   reimplementation: per-provider OAuth login/refresh, streaming and provider-compatible endpoints for Claude Code,
   Codex, OpenCode, Vibe and others. Its config and auth files stay on the M4 (0600, outside the repo, never in a
   profile export). See the rule-7 gate in §5.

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
| Gateway client key is not a provider credential; if CLIProxyAPI exposes only client API keys, issue one key per host from a wrapper-managed config and never reuse the owner console key | Gateway config generated by the wrapper; each host key disabled on revoke; per-client quotas at the wrapper or gateway config | Revoking one host would take down all hosts or require manual console use |
| The gateway is never public | Bind to loopback + private mesh interface only (Tailscale/LAN address), or loopback through an SSH tunnel; refusal to bind `0.0.0.0` unless the owner explicitly sets a private listen address; TLS from the mesh/VPN or SSH tunnel; firewall/default deny on the host; no port-forward; no management console exposed to the mesh | Prompt/credential path exposed to LAN/internet and exfiltration |
| Provider requests carry no payload logs or secrets | Gateway logs and our spans carry host, client id, account alias, model, status, latency and token counts only; no prompts, responses, Authorization headers, or keys; redaction tested with a canary in a scripted request; usage rows use existing attribution by host/thread/run | Prompts or keys leak into logs, traces, exports or error messages |
| Account selection, quota and budgets stay ours (eventually) | First slice: CLIProxyAPI pool routes upstream accounts, with gateway client per host; the wrapper reports pool health/version. Later slice: map per-account/thread affinity and budgets as far as CLIProxyAPI exposes, or route native-loop calls through our `models`/`ai-accounts` adapter with gateway-backed credentials; no duplicate passwords in repo or config | One host exhausts all accounts, or budgets only exist on M4's old UI while remote usage ignores them |
| No provider credential leaves the M4 even on error/crash | Gateway errors return typed provider-shaped failures with recovery hints; it never echoes the upstream request headers; client error output is stripped by CLI as today; gateway client sees only a short status/body allowed by provider | A crash dump or error page prints a provider token |
| M4 sleep/reboot or gateway outage fails closed, not open | Thread host turns park with a `credential gateway offline` notice and retry on a bounded schedule; no local login fallback; M4 holds a keep-awake lease while any gateway stream is active and releases after idle; in-flight streams fail once and may be retried by the CLI | Turns hang forever or a hidden local login silently bills another account |
| Access is least-privilege on the M4 | Gateway service user can read only its own config/auth dir; no `accounts.provision`, secrets UI, filesystem or shell; its loopback management API is disabled or owner-only; Nix manages the binary/version | A gateway bug reads other M4 secrets or writes elsewhere |

**Rule 7 gate (owner decision, one line to veto):** golden rule 7 says subscriptions are used only by wrapping each
provider's official CLI with a profile per account, never by extracting tokens. D1 has the official CLI run on the
thread host and the gateway (CLIProxyAPI) forward the provider HTTP requests using its own login store on the M4; this
is the owner's "cliapiproxy-like" idea and keeps every token on the M4, but the M4 process, not the CLI process, holds
the provider grant. Two readings:

- If this is accepted as "the gateway is the credential holder and the thread host runs only the official CLI", S1–S7
  proceed.
- If rule 7 requires the CLI process itself to hold the grant on the same host, D1 does not land; the fallback is D2
  (CLI turn broker on M4) or staying on M4. Do not silently weaken the rule; record the owner's answer in this plan and
  `PRINCIPLES.md`/`plans/09-decisions.md` before building S1.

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
| Gateway HTTP | New; CLIProxyAPI speaks provider wires. | Wrapper exposes a versioned `GET /health` (`{ protocol, version, minClient, capabilities }`); clients send `x-notrecode-gateway-protocol`; accept current and previous protocol, refuse future/unknown with a hint naming both versions and the update command; provider-stream failures are retryable 503 only before bytes flow. |
| Thread host ↔ queue host remote op | Uses the kernel operation contract/version; remote `landing.enqueue` path is not yet proven from a second installation. | Operation contract already rejects a drifted call; add a compatibility pair test and a typed refusal hint; queue ledger TSV reads unknown columns/fields without failing (append-only events). A new queue host and old thread host (and the reverse) must enqueue/gate a doc line. |
| Landers | Lander runs the candidate tree's own checks; queue host and lander versions may differ; `fleet-versions.tsv` already skips a stale lander for gating and records `probated` rows. | Keep lander probing/`prod` gate over its own checkout; mixed queue-host/lander test; a lander ahead must not write new fields the queue host cannot read, and a lander behind refuses new gate modes with the step to update it. |
| Thread host harness CLIs | `harness.versions` / `harness.updatePlan` / `harness.update` exist locally; `harness.fleetPlan` / `harness.fleetUpdate` and grants/receipts exist on enrolled peers. | Use `harness.fleetPlan` + `harness.fleetUpdate` for the thread host and landers (`^qbxhs5ap`: the one-command updater exists; answer the owner with the command). Close the gap for a host that only runs a worker daemon (no `notre serve` maintenance face): enroll it through the fleet maintenance channel or run serve there; a missing grant shows the exact `notre harness grant` command and never runs anything. Version is re-read after the installer, an exit code is not success; Nix/manual installs are described, never modified. |
| NOTREcode versions on fleet hosts | Local `installation.update` and `notre upgrade --run` exist; `fleet.drain` exists; no one-command fleet update (`^a0etnp62`). | Add `fleet.upgradePlan` (query, preview per host: version, kind, busy/drain command, update command or Nix hint) and `fleet.upgrade` (person-only confirm): for each host, refuse if a landing lock is held or a thread turn is mid-commit; drain the worker/server, run the host's own `notre upgrade --run --yes` (or Nix-managed hint on the M4), verify the reported version after rejoin/restart, write a durable receipt. The M4 update is a `nixapply` step, never remote-executed by an agent. |

Update order: none is mandatory for correctness because the contracts stay N/N-1; the thread host and queue host may
run different versions during a rollout. A gateway protocol bump is the one case where clients are updated first or
the old protocol stays accepted until every client is upgraded (`minClient` names the floor). No update runs on the M4
during this planning task.

## 8. Slices and done-when

Each slice is its own revision(s) after the high-priority queue; checks run on the fleet with
`pnpm test:remote -- <project> <file filters>` and never on the M4. No real provider turn in tests; a scripted provider
CLI/fake upstream covers the wire; a live turn needs the owner's consent and records only the six qualification values
(host, account alias, model, resume marker, setup receipt, diff digest) plus the gateway version.

| Slice | What | Done-when (proof) |
| --- | --- | --- |
| S1 — Gateway on M4 | Nix-package CLIProxyAPI (pinned, license/source noted) and a supervised service on the M4 with config/auth 0600 outside the repo; `credential-gateway` plugin operations: `status`, `join` (one-time code → per-host client token, stored hashed), `clients`, `revoke`, `audit`; private/loopback bind by default; management API loopback/owner-only. Scripted upstream for tests. | `credential-gateway` unit/system tests: unauthorized/revoked/expired client gets typed 401 with hint; allowed client reaches fake provider over loopback/private bind; provider auth never in response, log, span or config export; binding `0.0.0.0` refused unless explicitly configured private address; version/health handshake accepts N/N-1; M4 keep-awake lease held during a stream; a scratch host holding only the client token completes a CLI-shaped request and the host's secret scan finds no provider credential. |
| S2 — Native loop and CLIs on a thread host | Provision one dedicated thread host with Nix toolchain and harness CLIs (installed, no login), fresh `notre` home from exported profile/config, repo clone and jj workspaces; configure the model/CLI routes to use the gateway base URL + per-host token; docs/runbook for the host. | From the web UI on a phone/desktop over the private network, create a thread and run a scripted-model native-loop turn and a CLI-runtime turn on the thread host; `ranOn`/process/Host panel proves no process ran on the M4; workspace files are created in the thread host clone; `notre doctor` on the thread host names gateway health and prints no credential; killing the gateway mid-turn yields the offline notice and retry, not a fallback login. |
| S3 — Subagents and workspaces on the thread host | Verify `agent.delegate` child threads with shared and isolated workspaces all execute there; CLI runtime config stays gateway-only; remove any accidental local-account/remote-turn assumptions from the thread host profile; docs update for the new default path. | A coordinator thread on the thread host delegates N children (shared and isolated): every child turn runs on the thread host, its workspace path/diff is visible, a conflict/red child reports back, M4 shows no child process, and the thread host still has no provider auth files (scan). Existing `execution` binding stays available for opt-in remote workers. |
| S4 — Workspace/origin/landing handoff | Branch-only deploy key on the thread host; origin role policy/ref names; move the queue files/consumer off M4 onto a lander/queue host; thread host Landing action invokes queue-host `landing.enqueue` over the paired transport; read queue state/verdict back. | Thread host pushes a branch bookmark; origin refuses main and lander refs from that key; queue host enqueues it; a real lander gates a doc/test line and the queue host CAS-pushes `main`; the thread's Landing card shows the landed commit and a forced red shows the verdict/recovery hint; thread host holds no queue files and no main push key. |
| S5 — Mixed-version fleet (`^qzwbajge`) | Add/extend protocol version matrix tests and capability gates for every new frame; gateway protocol handshake; remote queue-op compatibility test; `fleet.drain` rolling restart proof; refusal messages name both versions, installed kind and next command. | System tests run one host ahead and one host behind in both directions for fleet WS, gateway, queue host/lander; no overlap refusal spends no enrollment; a worker missing a capability fails with a hint instead of hanging; a doc line lands while one side is a version ahead; `fleet.drain` + rejoin leaves no lost in-flight work. |
| S6 — Fleet NOTREcode and harness updates (`^a0etnp62`, `^qbxhs5ap`) | `fleet.upgradePlan` + `fleet.upgrade` (person-only confirm) using drain/restart, host install kinds, version verification, durable receipts; wire `harness.fleetPlan`/`harness.fleetUpdate` for the thread host and landers and close the worker-only host gap; Nix hint on M4. | In a scratch three-host fleet at mixed versions, one approved command updates all non-Nix hosts one at a time, keeps queued work, refuses a lander holding its lock with the lock/command in the hint, re-reads each version and records receipts; `notre harness plan fleet` then `notre harness update fleet --plan-id … --yes` updates harness CLIs with owner grants and re-read versions; M4 is described with its nix step, never auto-updated. |
| S7 — Cutover and demotion | Finish/drain active M4 threads; point devices at the thread host URL; make the M4 gateway-only (queue already moved in S4); archive old M4 home read-only; update onboarding/doctor/README and a one-page rollback runbook (point clients back to the M4 path; no data copied). | Owner runbook executed on real hosts: a full workday of threads/subagents on the thread host with M4 showing only the gateway service/process; phone and desktop can create/read/steer; gateway audit lists only the thread host client; old threads readable; rollback command restores M4 UI without touching thread data. |

## 9. Open items and risks

1. **Owner veto/ratification of the rule-7 gateway reading** (§5) before S1 lands; D2 is the fallback. This is the only
   decision that can change the plan's architecture; everything else is reversible in slices.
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
6. **No code was built or tested in this change** (plan only per owner; M4 is overloaded). Evidence for the plan is
   the code/docs read above, the two X posts via oEmbed, the CLIProxyAPI README, and the one-seat Flash round saved in
   `.tmp/megacook/2026-12-21/r1/`. No visual council applies: this plan changes no UI.

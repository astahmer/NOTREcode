# Security

Status: `DEFERRED` (user, 2026-11-23: "for now I wouldn't worry too much on the security stuff, I'm more interested in building the best harness possible").

Earlier user position (T:2056): trusted and sandboxed modes could both exist, delivered through plugins.

## Floor to keep from day 1

These cost almost nothing now and are expensive to retrofit:

1. Every operation call carries a participant, scope and correlation id.
2. The `admit` phase exists in every plan, so guards can be added later without new seams.
3. Secrets are referenced by name; credentials never appear in transcripts, configuration or shared resources by default.
4. **Project trust** (G9): a repository's config, hooks and plugins load only after the user trusts the directory. notrecode loads project plugins by design, so this is cheap now and expensive later.
   **Implemented.** `trust.status` / `trust.grant` / `trust.revoke` (`packages/runtime/src/trust.ts`) over `<home>/trust.json`, keyed by canonical project path and a SHA-256 fingerprint of the project config, every `.notrecode/` file (hooks and plugins included) and the plugin files of the directories that config declares. Grants need `confirm: true` and a `human` participant; agents are refused. `trust.default: "ask" | "trusted"`, `trust.reaskOnChange` (default true), and the `NOTRECODE_TRUST_ALL=1` CI escape hatch live in the installation file only. An untrusted project makes the runtime load the installation config only, skip `.notrecode/` sources, and report `runtime.info.trust` with a `notre trust` hint; `@notrecode/plugin-host` gets a `sourceTrust` predicate that fails closed (an untrusted source is never read, hashed, watched or created), and `trust.grant` starts serving and watching the project source without a restart (a revoke drops it). Tests: `packages/runtime/test/trust.test.ts`, `packages/plugin-host/test/trust.test.ts`.
   **Still open:** project config keys other than plugin sources apply at the next boot after a grant, and another process's grant is seen at the next boot of a long-running process.
5. **Transports expose an explicit set of operations.** `invokeEncoded` can reach every registered operation, so a transport facing peers or the network names which operations it serves (the retired `poc/federation` spike, now [`plugins/federation`](../plugins/federation/README.md), found `hosting.export` reachable by a peer before this check).
6. Configuring operations is itself an operation (`operations.configure`), so who may change compositions can be restricted later.
7. **Installed plugins run isolated with what the user granted** (gap P-1, 2026-11-24). **Implemented.** Two tiers: built-ins, plugin files in trusted sources and installed plugins granted `trusted` run in-process; every other installed plugin runs in its own `node --permission` child, one per generation, behind a Schema-framed JSON-lines bridge. Its contributions are proxies in the kernel (admit/prepare/around/impl/finalize/observe run in the child), with a call timeout and every crash, timeout or broken frame charged as a defect to the plugin (so probation reverts it). The manifest's `capabilities.access` requests `fs.read`/`fs.write` paths (`$data` = its own data directory), `process`, `net`, secret aliases and operations; `plugins.install` / `enable` / `update` take an explicit `grant` (the CLI lists and asks, `--yes` accepts; the web Install dialog lists them before "Grant and install"); grants are recorded in `plugins.lock.json`, an update that requests more is refused until granted again, and `plugins.permissions` shows tier, requested, granted and missing. Design, bench and tests: [packages/plugin-host/README.md](../packages/plugin-host/README.md#isolation-two-trust-tiers-gap-p-1).

   Threat model, what the child process **does** stop: reading or writing files outside the runtime roots (notrecode's own code and `node_modules`, so it can import the kernel and Effect), its content directory and its granted paths; spawning processes, workers, WASI and native addons unless granted; invoking an operation or resolving a secret its grant does not list (checked host-side on every request, `OperationDenied` with the manifest field to add); reading the host's environment (the child starts with an empty one); taking the kernel down (a crash fails its own calls only); **opening network connections unless granted `net`** (2026-11-24: the child runs under an OS wrapper, `sandbox-exec` with `(deny network*)` on macOS, `unshare --user --map-root-user --net` on Linux, shared as `denyNetworkWrapper` in `@notrecode/host`; all-or-nothing, since neither tool allows a host list; with no wrapper available the plugin is refused at load unless the installation sets `plugins.isolationNetwork.allowUnenforced`).

   What it does **not** stop: network access for a plugin granted `net` (to any host: no per-host allow list), or for every isolated plugin on an installation that set `allowUnenforced`; reading the runtime roots (public code, but a home placed inside the notrecode checkout would be readable — keep `NOTRECODE_HOME` outside it); CPU and memory abuse beyond the heap cap and call timeout; secrets it was granted (it holds their values); data the host passes it (operation inputs, its config); side channels and Node permission-model bypasses (Node documents the model as a seatbelt, not a security boundary against malicious code: symlinks created before start, already-open file descriptors). Plugin files a user drops into a trusted source run in-process by design: they are code the user wrote or chose.

## Later

1. Non-bypassable enforcement: the capability check mechanism lives in the kernel; policies are plugins, and only trusted scopes may install them. An untrusted plugin cannot remove its own constraints.
2. Sandbox modes per plugin and tool (worker, process, WASM, microVM). Process mode for installed plugins is done (floor item 7), with network denial through an OS wrapper; per-host network allow lists, worker and WASM modes remain.
3. Delegated capabilities (UCAN-style) and their revocation story.
4. Agent-authored compositions and plugins activated only after review or approval.
5. Codex-style trust pinned to the content hash of user-config hooks.
6. Untrusted shared compute: code and data exposure risks for owners and consumers, verification of results.
7. Redaction before sharing threads across installations.
8. **An OS sandbox for agent shell commands** (VISION 13.8). `DECIDED` for the contract and the Linux mechanism,
   `CANDIDATE` for macOS (`sandbox-exec` Seatbelt profile plus an `sandbox_init` helper) and Windows (restricted token,
   job object, AppContainer). `plugins.builtin.tools.config.sandbox` — `mode: off` by default, `enforce` to confine —
   rewrites `shell.run` into `bwrap --ro-bind / / --bind <workspace> <workspace> --tmpfs /tmp --unshare-pid
   --unshare-net … -- /bin/sh -c <command>` through a `prepare` contribution, and appends the `allowWrite` hint to a
   command whose write the read-only view refused. No mechanism means a refusal naming the install command and
   `mode: off`: there is no silent unsandboxed fallback. `plugins/tools-core/test/sandbox.system.test.ts` covers the
   contract (read-only disk, granted path, private netns, `RLIMIT_FSIZE`, refusal when the binary is missing,
   `mode: off`), and the `sandbox` CI job is what proves it: it installs bubblewrap, enables unprivileged user
   namespaces on a Linux runner and fails when any case skipped. Everywhere else five of the seven cases skip with
   their reason, so they prove nothing until that job ran (2026-11-29: the `system` runner had neither, and the Mac has
   no `bwrap` at all — [plans/17](17-verification-debt.md) P6). Design and follow-ups:
   [work/os-sandbox.md](work/os-sandbox.md).

## Relay threat model

Applies to [`plugins/relay`](../plugins/relay/README.md) (phone access through a relay, H23/F9). The relay is untrusted:
a Node process or a Cloudflare Durable Object someone else may operate.

What the relay operator **can** learn or do:

1. IP addresses of the installation and of every device, connection times and durations, and the size and timing of
   every frame (which hints at activity: a long stream is a running turn).
2. The rendezvous id (a hash of the installation's Ed25519 public key), and the public key itself, which the host
   presents to prove it owns the rendezvous. Because the rendezvous is stable, the operator can link all sessions of
   one installation over time.
3. The plaintext handshake: ephemeral X25519 public keys, the client nonce, the mode (`pair` or `resume`), the
   pending pairing id, and the installation's did and signature in its answer.
4. Deny service: drop, delay or close any connection, or refuse to forward. Every client of a rendezvous loses its
   session when the host link drops.
5. Inject, replay, reorder or truncate frames — all of which end the session (counter or tag mismatch) rather than
   reaching the transport.

What it **cannot** do:

1. Read any frame after the handshake: the transport `Hello` (with the device token), operation names, inputs, outputs
   and errors travel as AES-256-GCM records under keys derived from an X25519 secret it never sees. The relay test
   asserts no token, device seed, pairing secret, thread title, operation name or `Hello` appears in what it forwarded.
2. Impersonate the installation: the device pins the did from the pairing link, and the installation signs the
   whole transcript (both ephemeral keys and the client nonce); a swapped key fails the signature.
3. Impersonate a device: resuming needs the device's Ed25519 key (it signs the transcript hash) and then a token bound
   to that same device; pairing needs the one-time secret, which only the link carries (in the URL fragment, never
   sent to the page's server).
4. Replay a recorded session: the installation contributes a fresh ephemeral key per session, so recorded records do
   not decrypt in a new one (tested). Pairing secrets are single-use and burn after 5 failed handshakes.
5. Host the installation's rendezvous: only the key holder passes the challenge.
6. Learn the device token or reach any operation: exposure is per device (`@default` unless the pairing granted more,
   never `@admin` by default) and checked by the installation, not the relay.

Residual risks and their owners:

1. **The pairing link is a bearer secret** until used or expired (10 minutes by default). Anyone who sees the QR code
   or the link first can pair. Mitigation: short TTL, single use, `notre devices list` shows every device; revoke what you
   do not recognise.
2. **Device storage.** The browser keeps its Ed25519 seed and token in `localStorage`; script running on the app's
   origin can read them. Open item: a non-extractable WebCrypto key in IndexedDB.
3. **A stolen installation key.** Session keys are ephemeral, so it does not decrypt recorded sessions (forward
   secrecy); it lets the thief host the rendezvous and impersonate the installation to devices from then on. Recovery: rotate the installation key (`OPEN`, plan 04) and
   re-pair.
4. **Traffic analysis** (sizes, timing) is not padded.
5. **Revocation latency across processes.** `devices.revoke` in `notre serve` closes sessions at once; a revoke written by
   another process is seen within `revocationCheckSeconds` (default 30) and at the next handshake.

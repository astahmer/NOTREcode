# @notrecode/compute-microvm — provider `microvm`

MicroVMs on a machine you own, for [@notrecode/compute](../compute/README.md): the default way to get workers
(boat.dev-style, but self-hosted). Renting cloud VMs is the opt-in alternative ([compute-hetzner](../compute-hetzner)).

A host is this machine (`transport: "local"`) or one reached over ssh through the shared ssh layer
(`@notrecode/compute/ssh`, the one compute-ssh uses: absolute client path, `BatchMode=yes`, secrets on stdin only).
`create` probes the host read-only and takes the first engine it fully supports, strongest isolation first:

| Engine         | Needs on the host                                                                                                                                         | Isolation                                                                               | Token handover                                       | Fork                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------- |
| `firecracker`  | Linux, `/dev/kvm` usable, `firecracker`, `kernelImage`, `rootfsImage`, `curl`, `ip`; then `sudo -n` + `iptables`, or rootless: `unshare` + `relayCommand` | microVM (`firecracker+jailer` with sudo and `jailer`; `firecracker (rootless)` without) | MMDS: `printf` builtin → `curl --data-binary @-`     | yes (snapshot), batch |
| `smolvm`       | `smolvm` (libkrun: Linux + KVM, or Apple Silicon), `image`                                                                                                | microVM                                                                                 | `machine exec --secret-env` from the shell's env     | yes, batch, warm pool |
| `microsandbox` | `msb` (libkrun: Linux + KVM, or Apple Silicon), `image`                                                                                                   | microVM                                                                                 | `msb exec` stdin → 0600 guest file, read and removed | yes, batch            |
| `gvisor`       | docker with the `runsc` runtime registered, `image`                                                                                                       | gVisor sandbox                                                                          | `docker run --env NAME` (value only in docker's env) | no                    |
| `docker`       | docker, `image`, and the opt-in `allowPlainDocker: true`                                                                                                  | container (shared kernel) — **WEAK ISOLATION** warning                                  | same                                                 | no                    |

The choice is on the machine: `compute.get` shows `isolation { kind, via, warning }`; a fallback below a microVM says
why in `warning`, naming what each skipped engine lacks. `notre compute microvm probe` (operation
`compute.microvm.probe`, a read-only query on every channel) shows per host: OS, KVM, the engine it would use, its
isolation and whether it can fork.

## Operations and channels

1. `compute.provision --provider microvm`, `compute.list | get | release` (`confirm: true`) — from the compute plugin:
   durable provisioning run per machine (crash resumes, failure compensates by destroying), idle-TTL release, cost at the
   host's `costMicrosPerHour` recorded through `usage.record` so budgets count it.
2. `compute.fork { machineId, count }` — copies a ready Firecracker, smolvm or microsandbox machine and enrolls each
   copy as a new machine with its own one-time token, each through its own durable run. Optional in the contract:
   providers without `fork` do not advertise the capability.
   1. **smolvm / microsandbox**: `machine branch` / `msb fork` (copy-on-write memory and disk), then the worker the copy
      inherited is stopped (pid file in the guest).
   2. **Firecracker (snapshot/restore)**: the source is paused, its memory and device state written
      (`PUT /snapshot/create`, full) and its disk copied, then it resumes (a trap resumes it whatever failed); the
      snapshot lives under the source's directory (`snapshots/<tag>`). Each copy gets a new directory and network slot,
      a private copy of the disk and a hard link to the memory file (mapped copy-on-write, never written), and its
      `start` loads the snapshot paused onto its own tap (`network_overrides`), PUTs a fresh MMDS document (new machine
      id, new token; with the sudo network also the copy's own address) and resumes. The guest init sees the new
      document, stops the worker it inherited, moves eth0 when told and starts the copy's worker. A rootless copy
      listens for its guest on another port than its source (`generation`), so the inherited worker cannot reconnect
      first; a sudo copy's inherited worker still carries the source's address, whose replies go to the source's tap.
      The last copy to restore removes the snapshot; the copies keep their hard links.
   3. **Batch** (capability `fork-batch`): with `count > 1` all copies are made in one engine call first — smolvm
      `branch --name-prefix … --count N --no-wait-ready` (2 copies in 4 s measured), `msb fork --names …`, one
      Firecracker snapshot for all N — and each copy's own fork step then finds its machine (or snapshot). Batch
      copies cannot themselves be forked on smolvm (it refuses `--branchable` for batch children).
   4. **Warm pool** (`warmPool: N`, smolvm, off by default): after a source's fork, N pre-booted branches of it are kept
      (their inherited worker already stopped) under `<homeRoot>/pool/<source>`; the next fork takes one by atomic
      rename instead of booting a branch. The refill runs **after the fork returned**, in the plugin's scope: at most
      `warmPoolRefills` (default 2) at once, one per source (a second fork joins the running one; on the host a
      `mkdir` lock, taken over after 10 minutes), a failure reported to `health.list` (source
      `compute-microvm.warm-pool`, closed by the next successful refill) and only meaning the next fork branches cold.
      Releasing the source waits for its running refill, then deletes its pool.
3. `compute.microvm.probe { host? }` — what each host offers and what each engine still needs. Agent tool, MCP tool,
   `notre compute microvm probe`, palette action.
4. `compute.microvm.image.build { host?, recipe?, rebuild? }` — an ext4 rootfs for Firecracker, built on a host
   (default: the first) under `<homeRoot>/images/<hash>.ext4`: busybox and Node from the host (with the shared
   libraries `ldd` lists), the fleet worker bundled with rolldown (or `workerBundle`) as `/opt/notrecode/worker.mjs`
   behind a `notre` wrapper, the guest init as `/sbin/init`, and the recipe's `files`. The hash covers every input
   (recipe, worker bundle, guest init, the host's busybox, Node and libraries, the mke2fs version); an image with that
   hash is reused (`cached: true`) unless `rebuild`. Reproducible byte for byte: fixed umask, `SOURCE_DATE_EPOCH` and
   `E2FSPROGS_FAKE_TIME`, filesystem UUID and hash seed from the hash, system directories first on PATH. The answer
   names the path to set as the host's `rootfsImage`. Agent tool, MCP tool, `notre compute microvm image build`,
   palette action ([recorded](../../plugins/compute-microvm/artifacts/compute-microvm-image.txt)).

## Configuration

`fleet.compute.microvm` (schema `src/options.ts`):

```json
{
  "fleet": {
    "compute": {
      "enabled": true,
      "microvm": {
        "enabled": true,
        "sshPath": "/usr/bin/ssh",
        "hosts": [
          {
            "name": "pi",
            "target": "pi@worker-c.example",
            "kernelImage": "/var/lib/notrecode/vmlinux",
            "rootfsImage": "/var/lib/notrecode/rootfs.ext4",
            "image": "ghcr.io/me/notre-worker:1",
            "costMicrosPerHour": 2000
          },
          { "name": "mac", "transport": "local", "binaries": { "smolvm": "/opt/smolvm/smolvm" }, "image": "ghcr.io/me/notre-worker:1" }
        ]
      }
    }
  }
}
```

Options: `engines` (preference order), `isolation` (`auto` | `microvm` refuses to fall back | `container`),
`allowPlainDocker` (default **false**: a host with neither a microVM engine nor gVisor refuses, with a hint naming the
gVisor install and the opt-in), `firecrackerNetwork` (`auto`: sudo tap + NAT when `sudo -n` works, else rootless |
`sudo` | `rootless`), `jailer` (default true, sudo mode only), `warmPool` (default 0), `warmPoolRefills` (default 2),
`kvmDevice`, `networkPrefix` (Firecracker tap subnets, default `172.30`), `workerCommand`, `workerHome`, `tools`,
`workerBundle` (image builder); per host `binaries`, `relayCommand`, `engineArgs` (extra create arguments per engine),
`homeRoot`, `region`, `mke2fs`, `hostAlias`.

**Docker on this machine** (formerly the `compute-docker` plugin, provider `docker`): a host with `transport: "local"`,
`engines: ["docker"]` and `allowPlainDocker: true` runs a container `notrecode-<id>` per machine on the local daemon.
A loopback coordinator URL is rewritten to the host's `hostAlias` (default `host.docker.internal` on a local host,
none over ssh) with `--add-host …:host-gateway`; `null` keeps it. Removal accepts only exit 0 or docker's own
`No such container: <name>`; any other answer fails start (no replacement over a container that may still run) and
destroy (the machine directory stays). A `plugins.builtin.compute-docker` entry with a `dockerPath` is moved here on
read (`packages/runtime/src/legacy-config.ts`) unless compute-microvm already names hosts, engines or
`allowPlainDocker`; machines provisioned under provider `docker` are not carried over.

## Managed cloud (provider `microvm-cloud`)

The same microVM class on someone else's hardware: one libkrun microVM on
[Microsandbox's managed cloud](https://docs.microsandbox.dev/cloud/connect) per machine, driven through its own CLI
(`src/cloud.ts`). [Boat's machines](https://docs.boat.dev/machines) are a full VM, not this class, reached with
`compute-ssh`; the managed backend here is the documented remote CLI, not a vendored client.

`fleet.compute.microvmCloud` (schema `src/options.ts`), off by default:

```json
{
  "fleet": {
    "compute": {
      "enabled": true,
      "microvmCloud": {
        "enabled": true,
        "msb": "/usr/local/bin/msb",
        "image": "ghcr.io/me/notre-worker@sha256:<64 hex>",
        "apiKey": "secret:MSB_API_KEY",
        "coordinatorUrl": "wss://notre.example.com/fleet"
      }
    }
  }
}
```

Every value is explicit, and a wrong one is refused at load time with a hint naming it (`compute.providers` shows the
hint; no child runs, so a bad setting cannot spend anything):

1. `msb` is an **absolute** path to the pinned 0.8.x release — never looked up on PATH, never installed or upgraded here.
   `create` and `start` read `msb --version` and refuse another release.
2. `image` is an OCI **digest**, `repository@sha256:<64 hex>`, and carries the worker at `/usr/local/bin/notre`. A tag is
   refused: it can move under the machine between two provisions.
3. `apiKey` is a `secret:ALIAS` (default `secret:MSB_API_KEY`) resolved **per operation** into the CLI child's
   environment and nowhere else. The child runs with `extendEnv: false` and its own `MSB_HOME`, so no global profile,
   `MSB_PROFILE` or `MSB_BACKEND` of the person who started the server decides where a machine boots.
4. `coordinatorUrl` is the URL the worker in the sandbox dials. It is required: the enrollment URL is the coordinator's
   own view (often loopback) and would make the guest dial itself.

Every call carries `--remote`, so nothing can quietly boot locally. `create` records the sandbox name
(`notrecode-<machineId>`, lower-cased and stripped to what a name may hold) and the isolation
(`microvm` / `microsandbox-cloud (libkrun)`) **before** any provider call. `start` reuses a sandbox of that name only
when `msb inspect --remote` shows the handle label `notrecode.compute` equal to this machine id — never a stranger's, and
never by replacing one (`--replace` is not used). It then runs `create` from the pinned digest and launches the worker
with `exec --remote --stream --no-tty` on that name, through a fixed wrapper: one shell reads **one token from its
stdin**, exports it, and execs the quoted argv `/usr/local/bin/notre worker join <coordinatorUrl> --id … --home … --slots
… --tools …`. No token argument, no token file, no API key on any argv. That `exec` child lives in the plugin's scope:
it dies with the plugin, and an exit before the worker enrolls is reported to `health.list` instead of only becoming an
enrollment timeout. Enrollment itself stays the compute plugin's await.

`destroy` stops (`stop --remote --timeout <stopTimeoutSeconds>`, the managed backend has no `--force`) and removes
(`rm --remote`) **that exact name** — never a label-wide delete — then verifies absence with `inspect --remote`. An
answer that says the sandbox is already gone is a success; a refusal, a time-out or an answer that says nothing about
it fails the teardown, which the compute plugin records as `destroyFailed`, so the machine stays draining with its
receipt open and the next `compute.release` retries instead of writing off a VM that may still be running.

### Proof gate: unproved live

The adapter is proven against a scoped fixture, not the hosted API (`test/cloud-adapter.system.test.ts`: the refusal
cases with no child started; the exact lifecycle argv; and a whole lifecycle where a **real** worker enrolls on a real
coordinator, runs `fleet.run`, and the sandbox is removed and verified gone). Nothing in this repository has run it
against Microsandbox's cloud. It stays unproved until the owner:

1. opts in to the spend and supplies `MSB_API_KEY` as a secret on the server;
2. supplies the pinned `msb` 0.8.x binary and a pinned worker image reachable from the cloud with
   `/usr/local/bin/notre` in it;
3. sees one real remote microVM join, run work and disappear remotely (and pays for it, so it is a deliberate run, not a
   periodic check).

Until then it is a provider an installation must switch on with all of the above, not a default.

### Preparing a Firecracker host

1. Firecracker (and `jailer`) from the [release archives](https://github.com/firecracker-microvm/firecracker/releases)
   on PATH or in `binaries.firecracker`; the ssh user can open `/dev/kvm` (the `kvm` group or an ACL).
2. A guest kernel (`vmlinux`; Firecracker's CI kernels work, `CONFIG_IP_PNP` configures eth0 from the boot arguments)
   and an ext4 rootfs with `notre` (or a `notre` wrapper around Node + the bundled worker) and
   [`guest/notrecode-guest-init.sh`](guest/notrecode-guest-init.sh) as `/sbin/init`: as PID 1 it mounts what it needs,
   reads the enrollment from MMDS V2 (with curl, or one long-running Node `fetch` loop on a busybox-only rootfs),
   starts `notre worker join` and keeps watching MMDS (every second) for a new document, as a restored copy gets.
   `notre compute microvm image build` makes such a rootfs (no root needed: `mke2fs -d`); the CP6 check boots one it
   built on the Pi (CP7).
3. Network, one of:
   1. **sudo** — passwordless `sudo` for `ip`, `iptables`, `sysctl` (and `jailer`, `kill`, `rm` when jailed). Each
      machine gets a /24 (`<networkPrefix>.<slot>.0/24`) on tap `mvm<slot>` with NAT; slots are claimed with `mkdir`
      under `<homeRoot>/slots` and freed on destroy. The guest reaches the network.
   2. **rootless** — no sudo: `unshare` with unprivileged user namespaces, and `relayCommand` (the bundled
      `src/relay-main.ts`, `node relay.mjs`). Firecracker runs inside its own user + network namespace where the tap
      is made without privileges; a relay inside forwards `<networkPrefix>.0.1:<port>` to a unix socket, a relay outside
      forwards that socket to the coordinator. The guest reaches the coordinator and nothing else; the namespace and
      its tap vanish with the VM. No jailer (it needs root).

   The coordinator URL must be reachable from the host.

## Design decisions

1. **One provider, pluggable engines** (plans/09 "Self-hosted microVMs"): the user names hosts, not engines; the probe
   decides per host, so a Pi with KVM, a VPS without it and a Mac all work from the same config. The package keeps its
   `compute-microvm` name; the provider is `microvm`.
2. **Strongest isolation first, secure by default** (user ruling 2026-11-25): a shared-kernel docker container is
   used only with `allowPlainDocker: true`, like the network sandbox's opt-ins; it then carries a `WEAK ISOLATION`
   warning. Without the opt-in the host refuses, and the hint names the gVisor install and the opt-in.
3. **Read-only probe**: `uname`, `test`, `command -v`; `docker info` only when `runsc` exists, `sudo -n true` and
   `unshare -rn true` (an empty namespace, dropped at once) only when Firecracker is otherwise possible. Nothing is
   installed or changed by probing.
4. **Tokens on stdin, never argv**: every engine's start script reads the one-time token from stdin (ssh's or the local
   shell's) and hands it to the guest through a channel with no command line: MMDS, `--secret-env`, a removed 0600
   file, docker's environment. The token shape is checked (hex) before it is written into a JSON document.
5. **`--no-wait-ready` for smolvm branches**: `--wait-ready` (and every batch by default) waits for the source's main
   workload to run `smolvm-branch-ready`, which an `exec`-started worker cannot declare; it hung a real branch. The
   child accepts `exec` as soon as `branch` returns (smolvm 1.37.4). For the same reason the warm pool is plain
   branches, not `--hold` slots: `--hold` refuses `--no-wait-ready`.
6. **Fork = durable provisioning with a different create**: `compute.fork` reuses the provisioning run kind with a
   `from` input, so copies get the same crash recovery, compensation, TTL and cost accounting as any machine. A batch
   is a best-effort step before those runs, so a failed batch degrades to one branch per copy.
7. **Rootless Firecracker over sudo-less hosts**: most hosts the user owns grant no passwordless sudo (the Pi does
   not); a user namespace gives the tap without privileges, and a coordinator-only relay is a tighter guest network
   than NAT. The relay is an Effect program (`effect/socket`), bundled and copied to the host like the worker.
   `firecrackerNetwork: auto` still prefers the sudo tap + NAT when `sudo -n` works (user ruling 2026-11-25).
8. **Warm-pool refill after the fork** (wave 3 round 3): the refill booted branches inside the fork step, so a warm
   fork was not faster end to end (14.9 s on the M4 at load 30, of which 11.9 s was the refill). It is now a separate
   host script run in the background; the warm fork measured 3.2 s. Bounded (`warmPoolRefills`), one per source,
   failures to health, a release waits for it so no slot outlives its source.
9. **Firecracker fork = full snapshot + restore, not a diff snapshot or UFFD**: one memory file shared by hard link
   is copy-on-write through Firecracker's private file mapping, with no extra daemon; a full snapshot needs nothing
   enabled at boot. The source pauses for the memory write and the disk copy. The new identity reaches the guest the
   way the first did (MMDS), so the same guest init serves fresh and restored VMs.
10. **Image builder = recipe + content hash on the host, not an OCI pipeline**: a Firecracker rootfs needs only
    busybox, Node, the worker and the init; building where it boots avoids moving 300+ MB images, and the content
    hash both caches and names the result.

## Tests

1. `test/microvm.test.ts` (unit, 17): engine choice per host shape (complete KVM Linux → jailed Firecracker, no sudo →
   rootless Firecracker, Apple Silicon → smolvm/microsandbox, no KVM → gVisor, plain docker refused unless opted in,
   refusals naming every missing piece, `engines` order, `isolation` modes); probe is read-only; each engine's token
   handover never puts the token on argv; rootless scripts use no sudo; Firecracker teardown order; Firecracker
   snapshot (resume trap armed before the snapshot), fork (hard-linked memory, own snapshot without a batch) and
   restore start (load paused → MMDS → resume, token once); smolvm pool claim (no refill in the fork), refill and batch
   scripts; unconfigured provider and probe fail with hints. Mutation check: making `allowPlainDocker` default to true
   again turns the refusal test red.
2. `test/guest-init.system.test.ts`: the real guest init outside a VM (fake `curl` serving MMDS from files, fake `notre`
   and `ip`): starts the worker with the document's token; a new document stops it, moves eth0 to the given address
   and starts the new machine's worker.
3. `test/image.system.test.ts` (real mke2fs: `NOTRECODE_MKE2FS_PATH`, /sbin or /usr/sbin, else skipped with a log
   line): build, cached by content hash, `rebuild` gives the same sha256, a changed file gives a new hash, `debugfs`
   reads the init, the `notre` wrapper, the recipe file and the worker back. Mutation check: without the fixed time
   variables (and with `SOURCE_DATE_EPOCH` unset in the caller) the rebuilt sha256 differs and the test is red.
4. `plugins/compute-microvm/test/microvm.system.test.ts` (fake hosts behind a fake ssh, real worker processes, 5): Firecracker
   (fake `firecracker` plays the guest) provision → `fleet.run` → release with tap/NAT/slot removed and the cost in
   `usage.report`; Firecracker `compute.fork` of 2 (one snapshot between pause and resume, two copies restored on
   taps `mvm2`/`mvm3` with their own MMDS token and address, the prepared state carried over, the snapshot removed,
   everything gone after release); gVisor fallback with its warning, released by the idle reaper; smolvm +
   `compute.fork` of 2 through one batch branch; smolvm warm pool (a failed refill reaches `health.list` and the fork
   still succeeds; with the refill held on a FIFO the fork has returned and the pool is empty; the refill then fills
   it and reports recovery; the next fork takes the slot; releasing the source waits for the last refill and empties
   everything). Mutation check: running the refill inline (no `forkIn`) times the warm-pool test out.
5. `test/smolvm-real.system.test.ts` against a real smolvm (default `/tmp/boat-lab`, else skipped with a log line):
   create, token through `--secret-env`, cold fork, warm-pool fork, batch of 2, all keep the prepared state and stop
   the inherited worker, destroy all. Passed 2026-11-25 on the M4 (guest `Linux 6.18.60`, 68.5 s; 0 smolvm processes
   left). Warm-pool fork before the refill moved: 14 874 ms incl. refill (load 30); after: 3 233 ms, with the cold
   fork 5 075 ms and the refill of one slot 11 923 ms now off the fork's path (load 18–25).
6. `plugins/compute-microvm/test/microvm-real.system.test.ts` via `pnpm run verify:periodic --only compute/microvm-real`
   (ledger CP5): read-only probe of real hosts. 2026-11-25: Pi (Linux aarch64, KVM yes, docker, no
   firecracker/smolvm/msb/runsc) and VPS (Linux x86_64, no KVM, docker, no runsc)
   (results written to `verification/results/`, machine-local). With the secure default both now refuse until
   gVisor is installed or `allowPlainDocker: true` is set.
7. `plugins/compute/test/microvm-lifecycle.system.test.ts` (with `NOTRECODE_VERIFY_FC_FORK=1` also a fork; it logs each
   machine's console tail before destroying it) via `pnpm run verify:periodic --only
   compute/microvm-lifecycle` (ledger CP6): **a real Firecracker microVM**. Passed 2026-11-25 on the Raspberry Pi 4
   (no passwordless sudo, so rootless): resource gate (5197 MB available memory, 3428 MB free disk, load 0.86 on 4
   cores), Firecracker v1.18.0 + CI kernel 6.1.155 + a 308 MB busybox/Node rootfs under `~/.cache/notrecode-fc-check`,
   provision → the worker inside the VM enrolled through MMDS → `fleet.run` ran in the guest → release, 5.4 s; then
   the directory was removed and 0 processes, 0 tap devices were left
   (results written to `verification/results/`, machine-local). A bare Firecracker boot on the Pi takes 0.46 s.
8. `test/image-real.system.test.ts` (`NOTRECODE_VERIFY_FC_IMAGE=1`, run by the same check, ledger CP7):
   `compute.microvm.image.build` on the real host over ssh (the host's busybox, Node and their `ldd` libraries, the
   real mke2fs), then the same call finds it by hash (`cached: true`). The check points the lifecycle's
   `rootfsImage` at that image instead of building its own. Passed 2026-11-25 on the Pi: the built image booted,
   enrolled through MMDS and ran `fleet.run`; after cleanup 0 processes, 0 taps, 0 new network namespaces, directory
   gone (gate 5213 MB available, 3734 MB free disk, load 0.46 on 4 cores;
   results written to `verification/results/`, machine-local).

9. `test/cloud-adapter.system.test.ts` (the managed backend, `microvm-cloud`; a scoped `msb` fixture that records
   every argv and plays the sandbox, and a **real** `@notrecode/fleet/worker-main` behind the image's `notre`): an
   installation with no secret resolver, a bare-name `msb`, a floating tag or no `coordinatorUrl` is refused with the
   setting named and starts no child at all; the lifecycle argv is pinned (create by name from the digest,
   `exec --remote --stream --no-tty` with the launch wrapper, `stop`/`rm` by exact name, never `--label`); and one
   lifecycle runs end to end — create, start, a real worker enrolling, `fleet.run` returning the workspace's own
   payload from `vm-cloud-1`, then destroy, after which the recorded argv contain neither the enrollment token nor the
   API key while the key did reach the CLI child's environment. Mutation check: a token passed as an argument, or a
   teardown by label, turns it red.
10. `test/container.system.test.ts` (a fake `docker` on a local host, adapter `start`/`destroy`): the loopback URL
    rewrite and `--add-host`, `hostAlias: null`, both `No such container` answers count as removed, a daemon error or
    another container's absence fails start before any `run`, and a failed removal fails destroy and keeps the machine
    directory. Mutation check: the former `rm --force … >/dev/null 2>&1` turns three of them red.
11. `test/docker-real.system.test.ts` via `pnpm run verify:periodic --only compute/docker-real` (ledger CP1): a real
    container worker on the local daemon joins through `host.docker.internal`, runs `fleet.run` on demand and is
    removed by the idle reaper.

Recorded CLI output (`NOTRECODE_SCREENSHOTS=1`): [compute-microvm-session.txt](../../plugins/compute/artifacts/compute-microvm-session.txt),
[compute-microvm-gvisor.txt](../../plugins/compute-microvm/artifacts/compute-microvm-gvisor.txt),
[compute-microvm-fork.txt](../../plugins/compute-microvm/artifacts/compute-microvm-fork.txt),
[compute-microvm-probe-real.txt](../../plugins/compute-microvm/artifacts/compute-microvm-probe-real.txt),
[compute-microvm-image.txt](../../plugins/compute-microvm/artifacts/compute-microvm-image.txt) — render specs over real
in-process sessions, like the compute plugin's (plans/17 CP4). `notre compute microvm image build` is generated from the
exposure once the runtime loads the plugin (`notre ops exposed --refresh`), like `microvm probe`.

## Open

1. The sudo (tap + NAT) and jailer paths are proven only on a fake host; the Pi has no passwordless sudo.
2. No real worker has joined from inside a libkrun microVM (smolvm runs use a stand-in worker); the guest needs an
   image with Node + the bundled worker and a route to the coordinator.
3. smolvm checkpoints are not wired; microsandbox batch forks are proven on the fake host only. microsandbox's Docker
   Hub pulls fail on 0.8.2 (the lab used `docker save` + `msb load`).
4. **Firecracker forks have not completed on a real host.** On the Pi 4 the snapshot, the load onto the copy's tap,
   the MMDS document and the resume all succeed and the restored kernel runs, but its userland never wakes: aarch64
   timer interrupts are not re-armed after a restore (upstream
   [firecracker#6313](https://github.com/firecracker-microvm/firecracker/issues/6313)), so the copy never joins. The
   real fork step of CP6 is opt-in (`NOTRECODE_VERIFY_FC_FORK=1`) for an x86_64 KVM host (plans/17 CP8). Sudo-network
   and jailed sources are proven on the fake host only. The source is paused for the memory write plus the disk copy
   (a full copy, no reflink).
5. The image builder makes Firecracker rootfs images only (no OCI image for smolvm/microsandbox/gVisor), and a host
   does not build one on demand: `rootfsImage` is still set by hand from the answer. Files keep the builder's owner
   (only `/` is root-owned); a guest runs as root anyway.
6. A refill interrupted by a coordinator restart leaves its host lock for 10 minutes; the pool refills on the next fork
   after that.
7. **The managed backend (`microvm-cloud`) is unproved against Microsandbox's cloud**: no real remote microVM has booted
   from here. The proof gate is above — it needs the owner's spend opt-in, a real `MSB_API_KEY`, the pinned `msb` and a
   pinned worker image; until then the adapter is proven only against its fixture.

## Progress

Built 2026-11-25 (wave 3): shared ssh layer moved to `@notrecode/compute/ssh`, `Shell.containerRun` shared with
compute-docker, `Machine.isolation` / `forkedFrom`, `compute.fork` + `compute.adapter.fork` in the compute contract,
engines and fork here. Round 2: renamed from `compute-firecracker`, plain docker opt-in, `compute.adapter.forkBatch`,
smolvm warm pool, rootless Firecracker with the Effect relay, CP6 passed on the Pi. Round 3: warm-pool refill after
the fork (bounded, health-reported), Firecracker fork by snapshot/restore with the watching guest init,
`compute.microvm.image.build`.

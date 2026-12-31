---
work: plan
id: cfagp7an
workstream: rcjhw814
short: CloudflareAgents
audience: user
---

# Agents on Cloudflare

Owner's asks sge6gstm (any inference API, not only Mistral) and b0v7h22f (our loop in a Worker, or real CLIs in a Sandbox).
What each can do, costs and leaves out is in [the research page](../../research/cloudflare-agents-2026-12-27.md).

| #   | Decision | Status |
| --- | -------- | ------ |
| CF1 | Our loop in a Durable Object first, small; then one real task in a Sandbox, before any repository tools for the loop, because a coding harness mostly needs a shell (orchestrator, mail c896412e) | DECIDED |
| CF2 | The deploy profile requires limits on calls, spend and time. Without them the loop refuses to start and names the setting. The loop is off by default (orchestrator, mail c896412e) | DECIDED |
| CF3 | Pairing uses the pairing we have, no second one, and a Worker gets no more rights than a paired server (orchestrator, mail c896412e) | DECIDED |
| CF4 | API keys by reference only; no subscription sign-in and no owner token in a Worker or a Sandbox | DECIDED |
| CF5 | Going online, a key, an account call and a Sandbox are each a separate question to the owner (orchestrator, mail c896412e) | DECIDED |

- [x] The comparison and one turn without tools in local workerd: `deploy/test/agent-turn.system.test.ts` (asks sge6gstm, b0v7h22f) ^cfagpr0f
- [ ] Step 1, local only, three parts:
  - the loop as an opt-in of the deploy profile with the required limits: `deploy/src/agent-profile.ts`, six cases in `deploy/test/agent-turn.system.test.ts` (off serves no agent operation; on and unfinished answers `503` naming every setting; the three limits are the ones in force; a second turn refused once the day's calls are used; a call the day's dollars cannot pay for refused before the model is asked). Built 2026-12-27 (asks sge6gstm, b0v7h22f) ^cfagstp1
  - pairing, agreed by the orchestrator (mail f02e4ee3) with four points settled in [worker-pairing](../research/worker-pairing-2026-12-27.md):
    one yes admits one device bound to the key it showed and closes that offer; 8 waiting requests, 5 owner refusals and 15 minutes per
    offer, each with a red test, and a flood can neither hide the request the owner reads nor keep the object awake; a device writes as
    itself (`kind: device`) with a 32-byte credential shown once and stored hashed. Build order: (1) the host socket inside the object,
    (2) relay's device store and the participant registry on the object's SQLite, (3) `code` end to end with those limits, (4) `link`
    and the QR. (1) to (3) are done: `deploy/test/relay-host.system.test.ts` pairs by code through the relay plugin's own host and
    store in a Durable Object, which keeps its seed, devices and door on the object's SQLite and reconnects after a restart with
    only the granted operation. The earlier copies of the host and store under `deploy/src/`, with their frame-handler and
    silent-room tests, were removed (orchestrator, mail c6c08a57). (4) is not started
  - an alarm that takes up a run after a restart, proven with `^cfagrcv3`; not started
  - [x] Close the last call of the day, and let its turn finish: the day's calls are held by one place per model call, taken by
        one statement that writes it only while the day has room and never given back, so a turn's later calls each take their
        own; and the `calls` budget no longer pauses at 100 %, which had paused the very run that made the day's last call (a turn
        of two calls under a limit of two ended paused, at 2 of 2).
        Two tests in `deploy/test/agent-turn.system.test.ts`: two turns at once with one call left (the model is asked once, one
        run completes, the other is refused by name) and one turn of two calls (each takes a place, the next turn is refused).
        Both also pass on the code before this, whose statement counted the recorded calls and the places together, so they show
        that a day holds rather than telling the two designs apart.
        A call that answered and could not be recorded is noted (`agent_meter_faults`), and the next call is refused by name,
        so neither the dollar count nor the day's calls can drift while nothing is written. (orchestrator, mails cad5e81f,
        92f38557, bc2b87d1, 54c327d4) ^calrace2
  - [x] Rebase this line onto main once and clear its recorded conflicts: nothing in it is conflicted or divergent, the generated
        files were recorded again on the rebased tip (run `d15450eeb553cdf2`), and the named tests are green there (unit
        `f90c1a96e4f99446`, 325 tests; system `dffa3606e54b78ba`, 40 tests). `research/README.md` gained the two rows of this
        line's research pages and nothing else ^cfagcnf2
- [x] Separate the opt-in Cloudflare agent (ask b0v7h22f): ported onto main as one commit of its own (Worker host, profile, limits, meter fixes, agent-turn fixture), with no shared-work file, which main holds in its reworked shape. No deployment. ^cfagspt2
- [x] Separate relay pairing (ask b0v7h22f): ported onto main as the next commit (socket, identity, store, binding, pairing fixture). Device attribution before profile integration stays open with the store rows below. ^cfagspt3
- [ ] What the local stores do not do yet, from the store step's own list, one row each:
  - [x] Pair by code in local workerd through the relay host and the object's SQLite store (ask b0v7h22f). `deploy/test/relay-host.system.test.ts` on a fleet host covers matching codes, eight waiting requests, five refusals, one approval per offer, reconnect, a thread created under the device ID, a denied operation and the device row and rendezvous after restart. ^cfag0011
        Resume step 1 with the participant kind across the thread and transport contracts.
  - [x] Put the store in the deployment's plugin set, single use, opt-in (`NOTRECODE_PAIRING=on` with the `RELAY` binding): `deploy/src/pairing-profile.ts`, a device's own credential over HTTP in `deploy/src/device-auth.ts`; `deploy/test/worker-pairing.system.test.ts` pairs a device by code through the deployed entry, writes as it, refuses it outside its grant and after a revoke (fleet `a43f70774e5a0cbd`, with the six other deploy system files) ^cfag0012
  - [x] Give the store readers: `devices.list`, `pairing.requests` and `devices.revoke` for the owner's token, never a device's; proven by the same test ^cfagread
  - [x] Issue a credential in the store itself, shown once. The relay plugin's store mints it (32 random bytes, kept only as
        its sha-256, a later hand-over replaces the hash); the `keep` that recorded a caller's credential belonged to the
        copy under `deploy/src/` that was removed. The object pairs through that store (`deploy/src/pairing-host.ts`), and
        `deploy/test/relay-host.system.test.ts` resolves the handed-over credential to the admitted device ^cfagcred
  - [x] Revoking a paired device ends its open session at once and survives a restart: `deploy/src/pairing-host.ts`,
        `deploy/test/relay-host.system.test.ts` (red before, fleet `a1bbb5d04944eb2c`; green after, `8fccaa119f6895bb`) ^cfagrevk
  - [x] A per-address limit in front of the relay room: `deploy/src/room-gate.ts` with the work service's throttle, bound in `deploy/alchemy.cloudflare.ts`; `deploy/test/room-gate.test.ts` (fleet `2808ef8931d2f5f6`) ^cfagaddr
  - [ ] Care for the seed: a backup, a way to rotate it, and a word about losing the rendezvous with the row ^cfagseed
- [x] The Cloudflare stack keeps its deploy records in NOTREcode's own state store (`notrecode-state`, already made for the task server), never in the account's default store, so its first deploy needs no bootstrap and touches no other project (ask ewctfffv): `deploy/alchemy.cloudflare.ts` names `StateStore.workerName`, handover `999d8cff83fbb1ff` ^cfagstat
- [x] One outside security read of the deploy stack and the task server, by a read-only council seat, before either is called ready; its findings went by mail, and what it asked for first is on main in landing 4948 (ask ewctfffv) ^cfagsecr
- [ ] The outside read's follow-ups that a deploy with the agent loop and uploads off does not need, listed in its mail: each gets its own line when the agent loop or uploads are turned on in this profile, or after the first real deploy (ask ewctfffv) ^cfagnxt2
- [x] The exact deploy steps for the owner's yes: each command, what it changes on the account, how to undo it, and what other projects need afterwards: mailed; what a deploy makes is [below](#what-a-deploy-makes-and-how-to-undo-it) (ask ewctfffv) ^cfagstep
- [x] The pairing operations and `devices.revoke` declare their audience on the operation itself, like the others (ask ewctfffv). Decided against an owner-only audience: see the Pairing row in [31-deferred](../31-deferred.md) ^cfagwnr2
- [x] An unlabelled request belongs to the first installation `NOTRECODE_INSTALLATIONS` lists, so a bare `GET /health` answers 200 on a deployment with a list: `deploy/src/worker.ts`, `deploy/test/room-gate.test.ts`; redeployed from main on 2026-12-31, a bare `GET /health` answered 200 and an invoke without the token 401 (ask ewctfffv) ^cfaghea7
- [ ] One real task in a Sandbox: clone, change, test and push one repository; measure the start, the cost and what a sudden stop loses. Starts after step 1's limits and pairing, and only with the owner's yes to the cost and the key (asks sge6gstm, b0v7h22f) ^cfagsbx2
- [ ] Stop the object in the middle of a model call and of a tool call, and show what is repeated and what is reported. Starts after step 1 (asks sge6gstm, b0v7h22f) ^cfagrcv3
- [x] Say which of our tools can run on an adapter in a Durable Object and which cannot: [the section below](#which-of-our-tools-could-run-there-on-an-adapter), read from source and official documentation, nothing built (ask 8srn7n5q) ^cfagadpt
- [x] The deployed crew server answers on its own custom domain, through the task server's domain guard shared by both stacks, with a plan that only adds the domain; the stack takes `NOTRECODE_DOMAIN`, and a name another stack holds is refused before anything is written (owner via orchestrator, mail d50d697a; name picked in mail f8ba079d; proof: plan 1 update and no delete, then /health 200 and 401 on the new name) ^cfagdmn2
- [x] A person connects their client to a deployed Worker without editing files: Settings › Servers and `notre servers add` take an address and a token kept as a `secret:` reference, checked before it is saved (owner via orchestrator, mail d50d697a; proof: plugins/paired-servers/test/servers-pairing.test.ts and add-machine.effect.test.ts) ^cfagcnct
- [x] A connected client sees the Worker's threads change live: the Worker serves what the paired link reads for its thread list (owner via orchestrator, mail d50d697a; proof: deploy/test/paired-link.system.test.ts in workerd) ^cfagwtch
- [ ] One review of the connect flow, desktop and phone, before and after, sent to the orchestrator (owner via orchestrator, mail d50d697a) waits:cfagcnct ^cfagrvw2
- [ ] The agent loop on the crew deploy, with a key by reference and daily limits; deferred: the owner answered "Not yet" (31 December 2026), so nothing is built and no key is stored until the owner says yes, as its row in [31-deferred](../31-deferred.md) says (mail 1e062af9) ^cfagagnt
- [x] `GET /health` on a deployed Worker also answers the commit id it was built from, and nothing else about the deployment (no address, no host name), so a person can tell which build is live: `NOTRECODE_BUILD` at deploy time, refused unless it is a commit id; proof: `deploy/test/worker.system.test.ts` (orchestrator, mail a41140e3) ^cfagbdv3
- [ ] A redeployed Worker answers its commit id on `GET /health` right away: after a redeploy with the build bound, the answer still had no `build`, likely an installation object from before the deploy; starts again on the landing lead's choice between waiting for eviction and reading the id per request (mail 163f831e) ^cfagbdhv

### What a deploy makes, and how to undo it

`deploy/alchemy.cloudflare.ts` creates one Worker with its bindings and changes nothing else on the account. The address and the token of a
real deployment stay out of this repository.

| Resource | What |
| --- | --- |
| The Worker | on workers.dev unless a domain is configured |
| Durable Objects `ThreadsObject`, `RelayRoom` | SQLite classes of that Worker |
| Rate limits `ROOM_THROTTLE`, `REQUEST_THROTTLE` | bindings of that Worker |
| Deploy record | one per stage, in `notrecode-state` |

Undo, from `deploy/`: `pnpm exec alchemy destroy --config alchemy.cloudflare.ts --stage <stage> --yes` deletes the Worker, its objects' data,
its bindings and its record. Leave `notrecode-state` in place: the task server keeps its records there.

## Which of our tools could run there on an adapter

Asked by the owner on 28 December 2026 (ask 8srn7n5q): files, git and shell could use adapters made for Cloudflare, as Pi Roam is said to do.
Read from source and from Cloudflare's documentation that day. Nothing was built or deployed, so every "fits" below is arithmetic on published
limits; only the size of our own repository was measured.

**Short answer.** Files and small JavaScript can run inside the object. Git splits in two: Cloudflare
Artifacts can hold our whole repository on the paid plan, but working in a checkout of it needs a real machine. An emulated shell is
good for reading and cutting text and nothing else. Tests and builds need a real machine: a container, or the owner's own through the fleet.

### What the sources really do

- **Pi Roam** (`earendil-works/pi`, MIT, `apps/roam` at `d5c6ac060b29`): the public source has no Durable Object host. Its README describes a
  server on your machine with one worker per session, and tools elsewhere go through `packages/env`, a Rust daemon over SSH. The version in
  the post may exist unpublished; we cannot copy from it.
- **The same repository's parts for Cloudflare**: `packages/durable/src/storage/sqlite/cloudflare.ts` keeps a session on the object's SQLite,
  `packages/ai/src/api/cloudflare-ai-binding.ts` calls Workers AI, and `packages/codemode/src/cloudflare.ts` runs code in QuickJS compiled to
  WebAssembly, inline or in an object of a second Worker. That is not Dynamic Workers. Its README measured why the second Worker: ten
  seconds of computing delayed every other request of the session's object by ten seconds, also from a Dynamic Worker that object loaded.
- **`earendil-works/pi-durable-cloudflare`** (MIT, `b68bf924c666`): a chat sample. `src/tools.ts` has a weather tool that says its data is
  mocked, and a scheduler. No files, git, shell or code mode.
- **The nearest thing to the post is Cloudflare's own example**: `cloudflare/agents` (MIT, `1e22659ab14a`),
  `examples/next/harnesses/pi/src/{server,workspace}.ts`. Pi's loop in a Durable Object with Workers AI, files on the object's SQLite,
  JavaScript in a fresh Dynamic Worker without network, git through isomorphic-git. Its run tool tells the model "There is no shell, npm or
  package install".
- **The library under it**: `@cloudflare/computer` (`cloudflare/computer`, MIT, `f34343742d3f`). Its README calls files, the JavaScript runner
  and git stable; the emulated shell (just-bash, Apache-2.0, itself beta) and the container link are experimental, the container link
  not for production. It aims at "agent-scale workspaces, not full monorepos".

### Tool by tool

| Tool | What we can replace today | On Cloudflare | Free plan |
| ---- | ------------------------- | ------------- | --------- |
| Files: read, write, edit, list, search | `plugins/tools-core` asks for Effect's `FileSystem` and `Path`; a Worker has no such layer yet (`deploy/src/uploads.ts`) | A layer over the object's SQLite, or `@cloudflare/computer`; R2 for large files | Yes for small folders |
| Git | `vcs.*` operations in `plugins/workspace`, all of which start `git` or `jj` | To store: Cloudflare Artifacts, a Git remote. To work on: isomorphic-git (MIT) over those files for a small repository, real `git` in a container for ours. No `jj` | Artifacts: 32 MB per repository, 100 MB in all |
| Code mode | `plugins/codemode/src/sandbox.ts` has three backends, all of which start a process | A new backend: a Dynamic Worker, or QuickJS in WebAssembly | QuickJS yes; Dynamic Workers no |
| Shell | `plugins/tools-core/src/shell.ts` asks for Effect's `ChildProcessSpawner` | just-bash for text commands; a container for real programs | just-bash inline, unmeasured; containers no |
| Tests and builds | `plugins/fleet` runs them on named machines; `plugins/compute` makes machines through adapters | A container, or the fleet. Never emulated | Fleet: no Cloudflare cost for the build |

### Git on Artifacts

Asked by the owner on 28 December 2026 (ask 9hhc7xb3). [Artifacts](https://developers.cloudflare.com/artifacts/) speaks normal Git over HTTPS (clone, fetch, push)
and has a Workers binding and a REST interface, so a Worker reads files and commits without a clone.

- **Limits, paid plan**: 1 GB per repository created on or after 29 September 2026, 1 TB per account. **Free plan**: 32 MB per repository, 100 MB in
  all, 1,000 operations a day. **Both**: 64 MiB and 50,000 objects per push, 32 MiB per file.
- **Price, paid plan**: 10,000 operations a month included, then $0.15 per 1,000; 1 GB-month included, then $0.50 per GB-month over all repositories.
  A clone, a fetch or a push is one operation; 100 content reads are one.

Our repository against those limits, measured on main `a2e7d7a1b10d` in an existing copy (packed size; another packing gives other numbers):

| Question | Measured | Answer |
| -------- | -------- | ------ |
| Does the full history fit in 1 GB? | 755 MB, 14,894 commits, 273,038 objects | Yes, today |
| Does main alone fit, without history? | 290 MB, 21,515 objects | Yes |
| Can the first copy go in one push of 64 MiB? | Largest single commit 17.4 MB | No. The history needs at least 12 pushes; main alone is one commit and cannot be cut |
| Is any file over 32 MiB? | Largest ever on main 2.8 MB | No |

- **The history grows towards the limit**: 612 MB on 14 December, 629 MB on 21 December, 755 MB on 28 December. At last week's pace 1 GB is passed in about
  two weeks, at the pace of the week before in over three months. A copy without the older history avoids that.
- **An import** from a public HTTPS address, with a chosen branch and depth, would avoid our own push. The pages name no size limit for it.
- **ArtifactFS** shows a repository before all its files have arrived, but needs FUSE: a container or a machine, not a Durable Object.
- _Unverified_: an import, a push, a clone, and how fast each is.

### Two public projects, read for ideas

Asked by the owner on 28 December 2026 (ask ym9esr4r). Neither states a licence, so no code is taken from them.

| | cloudpid (`ian-pascoe/cloudpid`, archived, `8211d77f7879`) | saavy (`saavy1/saavy_cloud`, `edef4c210922`) |
| --- | --- | --- |
| Files | `@cloudflare/computer` on SQLite, in an object separate from the conversation's | On the person's machine, through a runner that dials out |
| Shell | just-bash for text commands, else a container, chosen per command | The machine's real shell, its output streamed back |
| Git | Five read-only commands in the Worker; every write, clone and push in the container | The machine's own git, through the shell |

1. **Keyed results** (saavy): every call to the machine carries a key, the machine keeps finished results for an hour and answers a repeat from them. An
   interrupted call is collected, not run twice (`^cfag0011`, `^cfagrcv3`). A runner that dies in the middle has no result; that call stays reported as interrupted.
2. **A short wait** (saavy): a call waits up to 30 seconds for the machine to dial in again, then says it is offline.
3. **Conversation and files apart** (cloudpid): two objects, so several sessions share one checkout.
4. **Only proven git commands** (cloudpid): a command runs in the Worker only when its output was tested equal to real git's.

Not taken: cloudpid's silent second run in the container. Our rule says a result names where it ran.

### Cost and limits

- **Free plan, per day**: 100,000 object requests, 13,000 GB-seconds, 5 million rows read, 100,000 rows written, 5 GB stored in total,
  10,000 Workers AI neurons. Past the rows, objects stop until midnight UTC. R2 gives 10 GB a month. An isolate has 128 MB of memory.
- **Our own repository does not fit**: 15,220 files and 354 MB for one version. At two or more rows per file, one checkout takes a third
  or more of a free day's writes, and a clone also has to hold its pack in 128 MB. Search over it would read those rows each time.
- **Dynamic Workers** need the paid plan ($5 a month): 1,000 different ones a month are included, then $0.002 each per day. Every new piece of
  code counts as one, so a thousand code-mode calls past the included ones cost about $2.
- **Containers** need the paid plan too. Computed from the list prices: about $0.07 an hour for the 4 GiB size and $0.40 for the 12 GiB size with
  all four processors busy. The included amount covers roughly an hour and a half of the larger one a month. Whether our typecheck fits
  in 12 GiB is unknown.
- **The fleet** costs nothing more, but needs a machine that is on, and a paired way to ask it (`^cfag0011`).

### What the agent must be told

No adapter pretends. A mock belongs in a test, never behind a tool an agent calls.

1. A tool that cannot run there is not offered. Called by name, it fails with a typed error naming what is missing and where it can run.
2. The emulated shell is a tool of its own, "text commands on stored files", never `shell.run` with another engine under it. Its description says it has no
   programs, packages, processes or network. An unknown command stays an error, never an empty success.
3. Every run result says where it ran (`emulated`, `container` or a named machine), as data the thread shows, not only text for the model.
4. Only a container or a fleet machine may answer a test, a typecheck or a build. "Checked" needs that run's id; an emulated result cannot
   carry one.
5. Git there says it is a separate copy without hooks or `jj`. A push asks first, as it does today, and the token stays outside the model's reach.
6. After a stop, reads may repeat. An edit, a commit or a command that was under way is reported as interrupted, never as done (`^cfagrcv3`).

### Smallest proof, and is it worth it

One test in local workerd, with nothing online: our unchanged read, write, edit and search tools over a `FileSystem` layer on the object's SQLite. One turn
with a scripted model edits a file, the object restarts, the edit is still there; the same turn asks for a shell and gets the typed refusal. It
also counts the rows written per file, the number the free plan depends on.

- **Files: worth it**, after the deployment has its stores (`^cfag0012`). It is one layer, and it proves golden rule 6 for the tools every agent uses most.
- **Code mode: next, if files hold.** QuickJS first, since it fits the free plan; it must not block the object while it computes.
- **Git: not yet.** Artifacts is worth a trial once an agent there works on code: one import, one clone and one push, timed. A checkout in the object stays
  for small repositories.
- **Emulated shell: not now.** It adds little over read and search, and it is the one an agent would most easily mistake for the real thing.
- **Tests and builds: through the fleet first.** The container is the question CF1 already keeps for the owner (`^cfagsbx2`).

This is a recommendation (`CANDIDATE`); CF1's order stands until the owner or the orchestrator changes it.

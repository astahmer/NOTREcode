---
work: plan
id: nkpan4bd
workstream: rcjhw814
short: Nativekeeper
audience: internal
---

# A native keeper for agent sessions (2026-12-24)

The owner (2026-12-24): "excellent. then do it in blood. and see if other parts could be rewritten in blood". The program,
its numbers and its limits: [plugins/agent-runtimes/native](../../plugins/agent-runtimes/native/README.md). Today's keeper
stays the default until a week of use without trouble.

`REJECTED` (owner, 2026-12-26: "Drop the Rust version."): a second version in Rust. It was a proof with the same answers,
memory and speed, and never landed. Nothing here waits for it: every open item below is about the Blood one, which stays.

- [x] The keeper in Blood, behind `agent-runtimes.keeperProgram`, with the built-in one as fallback ^nk4bdprt
- [x] First run of this version on a Mac: one, on m1, under the conditions below ^nkmacrvn
- [ ] Use it for a week on one installation, then decide the default: on the owner's Mac since 2026-12-25 22:55, so not before 2027-01-01 22:55 ^nkweek7d
- [ ] Ship it in our releases: a way to run the compiler in CI, Linux arm64 and Intel Mac builds, signing on macOS, and the license of the runtime Blood links in ^nksh2p5r
- [ ] Run the keeper's system tests against the native one in CI, once CI can build it ^nkc4test

## Protocol 4 (2026-12-27): built and compared on Linux only

A cleanup of ended sessions' logs relies on what the log itself says: where each run started reading (`Reader`), that a
reader went on before its start was on disk (`Unrecorded`), the session the CLI named (`Identity`) and an end with nothing
left to do (`Exit.settled`). The native keeper writes the same entries by the same rules, so `keeperProtocol` and
`PROTOCOL` are 4 in both. Built on Linux on 2026-12-27: 532,608 bytes, sha256
`5f8ae0c6c42ad1f10bcd1912bdd93da9f052d77577ce88b32f84e591716d69a1`. The one new call out of it is `fsync`.

On Linux the same day: 28 of 28 scenarios the same as the built-in keeper, and the built-in keeper's own tests pass against
it, 10 of 10 in `keeper-log.system.test.ts` and 8 of 8 in `keeper-shared-session.system.test.ts`. Not run on a Mac yet.

The program installed on the owner's Mac speaks protocol 3. Once a server with this version runs, that program is refused:
new sessions run under the built-in keeper, with one notice a day, until a new build is put in its place.
The week of real use starts again from then.

- [ ] Install protocol 5 on the Mac. The m1 round ended on 2026-12-28 with a CLI still running. Keep the built-in keeper until the failure is explained, the owner agrees and the server speaks protocol 5. ^nkpr4mac
- [x] A native keeper that does not match this server is recognised once per server start: one warning that names the next step, then the built-in keeper without a failed start on every turn (the lead, 2026-12-28; one server log held 557 identical refusals). `native/README.md` says who rebuilds the program when the format changes. Proof: `keeper-native.system.test.ts` red on the old code (`7939a4aa9560c3dc`), green on the new (`d6b05fe85210cab6`). ^nkrfsd1c

## Protocol 5 on Linux and m1 (2026-12-28)

Built from main `b05079aab322` on Linux, the Mac program twice, byte for byte the same: 574,736 bytes, sha256
`60d86168a51d526f41d11085e5274f0cee1d7ecf18f8a15ed2559e1cf16c1c2f`. Against the installed protocol 3 program the one new
call out of it is `fsync`.

On Linux the same day: 28 of 28 scenarios the same as the built-in keeper, and the built-in keeper's own tests against it:
73 of 73 in nine files, and the large file of Claude session tests four times, 107 of 107 twice and 106 of 107 twice. The
built-in keeper had 106 of 107 once and 107 of 107 three times. The three red tests are two known unreliable ones:

- "a wake whose start a draining server refused …" (AWK1 in [plans/17](../17-verification-debt.md)): once with each keeper. Not the keeper: a race in the
  re-arm of a refused wake, fixed 2026-12-31.
- "a session keeper killed while a background task is pending …" (KLV1): once, with the native one only. Its wait for the
  wake file to go, 15 s, ran out. That wait starts when the keeper is already dead. Alone it passed 10 of 10 with each
  keeper, six of them at once on two cores. The cause is not found.

It ran on m1 the same evening, in the proved sandbox, after the built-in keeper: 28 of 28 scenarios the same, and the ten
test files 174 of 180 with the native keeper, 175 of 180 with the built-in one. No process was left. The native round ran in
two parts, 23:25 and 23:27, because its script took another thread's test for a landing; no test ran twice.

- **Not proven on m1**, red with both, because the sandbox refuses `ps` and only `ps` tells when a process started (`nkpsm1gp`):
  "attaching to the record of a keeper that died before the connection stops its orphaned CLI", "the record of a dead keeper
  naming a pid that no longer exists stops nothing and logs nothing", "a pending wake another live process watches is not
  re-armed here", "a tool the killed CLI left running is ended before the session is resumed" and "a wake re-armed after its
  keeper died stops the CLI its record left running".
- Red with the native keeper only: KLV1, at its second wait. Ten seconds after the keeper was killed its CLI still ran, and
  the session's record was gone. The log does not show when the watcher connected or whether it could check the CLI's
  start time. See `nkrphnc7` below.

Steps 2 to 4 stay on hold pending review of the Mac failure and the owner's agreement.

1. Done on 2026-12-28, with the result above.
2. Copy the program into `~/.local/share/notrecode-native-keeper/60d86168a51d526f/`, check its hash there, and leave the protocol 3 folder where it is.
3. When the server speaks protocol 5: `notre config set agent-runtimes.keeperProgram <that path>`. The way back is `notre config unset agent-runtimes.keeperProgram`, the built-in keeper; the protocol 3 path is refused by such a server.
4. Start one new session and look at `notre health list`: no entry about the native keeper. The week of real use starts then.

## When the keeper dies during a connection (KLV1, 2026-12-29)

**DECIDED** for `nkrphnc7`. A background watcher that loses its first connection before `Welcome` follows the same
reconnect path as a reader that lost an established connection. While the OS still reports the keeper pid, the
watcher keeps trying. Once the keeper is gone, the watcher checks the recorded CLI's start time before stopping it.
A concurrent spool release keeps the record while either process still exists.

On cascade a scratch parent delayed reaping the killed keeper until the first probe. With each keeper the connection
failed before `Welcome`, the first probe saw the pid and the next one did not. The CLI's start time was readable.
Before the repair both keepers lost the record with the CLI still alive and failed the second wait in
`claude-live.system.test.ts` (run `6023896677dc0135`). After the repair both passed the same case, including wake
removal and the message about the lost task (run `a5a5de694d642ab4`). The original Mac log cannot establish
whether the same sequence occurred there.

**Resume here** for `nkwkf5r9`. The third wait starts after the CLI has ended. If the wake file remains, trace the
pending job through settlement and wake removal. Keep installation on hold.

## Runs on a Mac so far

The version with protocol 3, which puts a removed log back: built on Linux on 2026-12-25, twice, byte for byte the same,
541,504 bytes, sha256 `f8afcdb46f2248c1acb3348bfccdf02b321a9785d8c7762ca6474ca00ed6ab67`. The one new call out of it is
`link`. It ran on m1 that evening, in the same sandbox, three times:

- 20:19 to 20:22, everything: ten test files with the same numbers as the built-in keeper (the large file of Claude
  session tests 99 of 101 with both, the same two red with both), and 24 of 25 scenarios the same. The one that differed is
  the command left behind by a CLI that dies.
- 20:30 to 20:32, that scenario alone: 30 rounds, all different, then stopped for a landing check. The cause was the test
  setup: the sandbox refuses `ps`, and the folder of its stand-in was missing from the path the test hands over. On Linux
  with `ps` refused: 0 of 12 without that folder, 12 of 12 with it.
- 20:42 to 20:43, the same scenario with the folder put back: 48 of 48 the same, and both keepers asked the stand-in in
  every round. No process was left.

Not covered in that sandbox: the real `ps`, a real CLI, the network, a real home folder, and the tests of a session between
two turns, which ran with it on Linux only.

Then in real use, on the owner's Mac, the same evening, watched by the orchestrator: first two sessions at 22:41, and for
every new session since 22:55.

- A real Claude Code session at about 3 MB; seven helpers at 3 to 4 MB each.
- The real `ps` works: a running `sleep 120` was listed, and Stop ended it and the helper.
- Two messages after that were answered by one and the same helper, each text once.
- A quiet session's helper ended by itself, with its file, within 12 minutes.
- A turn with a running command went over a server restart on the same helper and wrote its answer once.

Not seen there yet: a CLI that dies while its command runs, a full disk, a Codex session, and memory over a day. Everything
below is about earlier versions.

An earlier build ran on m1 on 2026-12-24, 10:53 to 10:57, before it was reviewed: two comparisons with the built-in keeper
(19 of 19 scenarios the same) and two memory measurements. It was linked there with m1's own clang from object files
compiled on cascade; neither Blood's installer nor its compiler reached m1. macOS's sandbox let it write only in its
scratch folder and `/dev` and call out only to this machine, but it could read every file of the user, kept the login's
environment, and in the last two runs `ps` ran outside that sandbox. Nobody tested the sandbox itself.

The orchestrator allowed one run of this version on m1 (2026-12-24): our own part read in full first, the sandbox proved
with a plain program (a read, a write and a connection outside all fail), a clean environment, a scratch home, a stand-in
CLI, no account, `ps` denied, 5 minutes at most, nothing left afterwards.

The sandbox was proved on m1 on 2026-12-24 with a plain Node program, no Blood: it denies all it does not name. Reading a
dummy file outside, the real home, `~/.ssh`, `~/.codex`, `~/.claude` and the keychains, writing and deleting outside, a
connection to another machine, `ps` and a signal to a process outside were all refused; the same program without the
sandbox could do every one. What it still allows: any port on this machine, so also another program that listens there.

This version ran on m1 once, on 2026-12-24, 17:28:56 to 17:29:01, after the sandbox was proved again in the same script:
19 of 19 scenarios the same as the built-in keeper, no process left, no landing gate running. macOS logged 144 denied
calls in that window, none by the native keeper: they are the proof itself, and Node, `bash`, `curl` and `cat` asking for
the user's preferences, the terminal, the DNS settings and the launch service. One condition was not met: the sandbox also
refused `nice`, so the five seconds ran at normal priority. Not covered: memory and start time on a Mac, a real CLI, `ps`
(denied, so whatever needs it was not exercised), and more than these scenarios.

On 2026-12-25 the owner asked for it on their own Mac, and the version with protocol 2 ran on m1 between 13:12 and 13:20,
under the same proved sandbox. Built on Linux from `helper.blood` and `gate.blood`, twice, byte for byte the same:
501,152 bytes, sha256 `e14378d8f09e13f232375db832acfbbf8e39b70ad1de0d96d66203c00ec48e39`. The Blood runtime in it is the
one read on 2026-12-24; the one new call out of it is `connect`, from `gate.blood`.

- 25 of 25 scenarios the same as the built-in keeper, 20 MB of output among them, and the keeper's system tests green with
  it in place of the built-in one. The built-in one passed the same files there first. No process was left.
- Covered that way: a server replaced during a turn, a keeper killed during a turn, a full disk, and a command left behind
  by a CLI that dies or is stopped.
- For the command left behind, `ps` was a stand-in that listed only the test's own processes: the sandbox refuses the real
  one. The same scenario ran with the real `ps` on Linux.
- The large file of Claude session tests, with a stand-in CLI, 13:17 to 13:22: 99 of 101 green with the native keeper, and
  the same 99 with the built-in one. The same two fail with both, and the sandbox explains both: a command left behind is
  found through the refused `ps`, and a process outside the sandbox cannot be asked whether it lives. All 101 pass on Linux
  with the native keeper. On a Mac outside the sandbox these two have not run with it.

## What the program does, read and traced (2026-12-24)

- **Our own source** (3,463 lines) read in full. It starts programs in one place, connects in one place and listens in one
  place. The runtime Blood links in was compared with an empty program: 489 functions are identical, 16 differ.
- **Every system call of 160 keepers** recorded on Linux while the shared tests ran with it (27, 28, 90 and the 32 scenarios
  of the tools' address, all green). It listened on and connected to this machine only. It read `servers/served.json`,
  `cache/mcp-answers.json`, `/dev/urandom` and the C library; wrote its record, printed lines, ending and that cache;
  started the session's CLI, `nice` and `ps`; and sent signals only to its CLI's group and its own `ps`. It asks whether
  a server's process still lives (signal 0), nothing more.
- Removing a session's folder does not follow links: a link inside goes, what it points at stays.
- Not covered by the trace: a Mac, and any path the shared tests do not take.

Two versions of the tools' address were written that day. `gate.blood` was kept: it passes the same 32 scenarios as the
built-in one. The other, `tools.blood`, never compiled. Its one better idea was taken over: the address is also replaced in
the CLI's environment, where OpenCode reads it.

## What else could be in Blood (2026-12-24)

Worth it only for a small part with plain input and output that lives long and mostly waits, or that computes for long
after its TypeScript is already good. The keeper is the one clear case.

| Part | Today | In Blood | Verdict |
| ---- | ----- | -------- | ------- |
| Disk scan (`plugins/disk/src/walk.ts`) | **Measured**: 131,609 files in 16.2 s (6.4 to 40.9), 7.6 s of processor; 5 minutes for 9.6 M files on the Mac (2026-12-07) | **Measured**: 0.51 s. The same scan in plain Node: 1.04 s. Same answer from all three | Fix the TypeScript: it takes nearly all of the gain. Blood adds a factor of two and a program to ship |
| `notre mcp serve`, one per Codex or OpenCode turn | About 107 MB each | Not measured; it waits as the keeper does, so perhaps under 1 MB | Not worth it: the keeper already holds the tools address, so this process can go away instead |
| Processes that wait for a fleet run (`test:remote wait`) | About 25 at once on the Mac, 40 to 60 MB each, over 1 GB together | Not measured; perhaps under 1 MB each | Not worth it: a small Perl program stands in for the waiting command, 7.6 MB with its ssh (measured; 42 at once held 3.4 GB) |
| The hook around every shell command | 14 ms, a shell script | Not measured; a few ms at best | Not worth it: about 10 ms a command, for a program on every platform |
| `notre supervisor` | One process, 45 MB | Not measured | Not worth it: one per machine |
| Source scans of a web build, sizes of traced answers | 12 to 64 ms for 25 MB ([poc/native-cores](../../poc/native-cores/README.md)) | 2 to 43 ms | Not worth it: milliseconds per build |
| The server, the agent loop, the code sandbox | Large, change daily, need Node and its libraries | - | No |

The disk scan ran on Linux in the sandbox, files already in memory, five rounds in turns, load 20 to 30. A cold disk, a Mac
and files with several links were not measured. The plain Node version reads synchronously, so it must run beside the
server, not in it.

- [ ] Make the disk scan several times faster in TypeScript: read each folder synchronously in a process or worker of its own instead of one Effect per file; same answer on a tree with shared files, and measure a Mac ^dsk5cnfs
- [x] A command that waits for a fleet run holds no Node process: a small program stands in for it (instead of the watcher in the server first planned here) ^fwt4chrs
- [x] The native keeper writes the `Opened` entry (its token) before the first line of its spool, so a text recovered from a dead native session is stored once ^nkpn4t7x
- [x] The native keeper says on the thread when its disk refuses the log (`src/keeper/log-notice.ts`), and stays while lines no server has are unwritten ^nkfd7rmq
- [x] The native keeper puts a log back that somebody removed while the session runs, never over another session's, and removes its own before its record goes ^nkrm5vgd
- [ ] The native keeper goes on right after somebody cut its log short; the built-in one writes the lost lines again from memory. It does not write the starts of its readers again either, which a cleanup needs. Nothing cuts a log today; start it before the native keeper becomes the default ^nkct8fsh
- [ ] A keeper that cannot run `ps` at all says so in its log and in the error: today, when a CLI dies, it leaves that CLI's command running and says nothing. Seen with the native one in a sandbox that refuses `ps`; the built-in one does the same by its code. Waits because a normal machine has `ps`; start it before the native keeper becomes the default ^nkps8mte
- [ ] The five keeper tests that need `ps` are proven on a Mac with the native keeper (the lead, 2026-12-28: list them "as 'not proven on m1', not as passed"). They are named above. Waits because the sandbox stays as it is and refuses `ps`; starts again when a Mac run without that limit is agreed. ^nkpsm1gp
- [x] A background watcher stops the CLI when its keeper dies during the first connection (KLV1 in [plans/17](../17-verification-debt.md), second wait; on 2026-12-29 it also ran out on plain main with the default keeper, in 2 of 4 runs on m1). The gated case on cascade failed with both keepers in `6023896677dc0135` and passed with both in `a5a5de694d642ab4`. ^nkrphnc7
- [ ] Explain the KLV1 third wait on cascade (lead, 2026-12-28, “the Linux red with the leftover wake file stays its own open point”). The CLI had ended and the wake file remained for 15 s. It failed once in a whole-file run. Resume with the job and wake diagnostics above when it recurs. ^nkwkf5r9
- [x] Check where Blood runs for ag8e7ebp. The session helper ships. YumCSS and JSON sizing have experiments in poc/native-cores. The secret CLI checkout uses Swift. The TypeScript import experiment matched 9,833 scripts in fleet run 14b1d324b6a3213c ^b6sc4n7a
- [ ] Compare Blood with ModuleCut.outline for ag8e7ebp using poc/native-cores/outline.ts. Resume when test:remote can pin a networkless, homeless, secret-free sandbox on cascade with one Blood job and a cutoff above 80 °C. Its unit runner chose m1 and the existing Blood gate measures CSS eligibility ^b6sc4n7b

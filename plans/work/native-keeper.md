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

- [x] The keeper in Blood, behind `agent-runtimes.keeperProgram`, with the built-in one as fallback ^nk4bdprt
- [x] First run of this version on a Mac: one, on m1, under the conditions below ^nkmacrvn
- [ ] Use it for a week on one installation, then decide the default ^nkweek7d
- [ ] Ship it in our releases: a trusted way to run the compiler in CI, Linux arm64 and Intel Mac builds, signing on macOS, and the license of the runtime Blood links in ^nksh2p5r
- [ ] Run the keeper's system tests against the native one in CI, once CI can build it ^nkc4test

## Runs on a Mac so far

An earlier build ran on m1 on 2026-12-24, 10:53 to 10:57, before it was reviewed: two comparisons with the built-in keeper
(19 of 19 scenarios the same) and two memory measurements. It was linked there with m1's own clang from object files
compiled on cachyos; neither Blood's installer nor its compiler reached m1. macOS's sandbox let it write only in its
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

# What a connected machine does by default (2026-12-24)

Status: a proposal, not a decision. Council: round 1 median 5.5, round 2 median 7 (Opus 7, GPT 7, Flash gave no answer), below the 8 it needs. The text below already holds the changes round 2 asked for; no seat has read them.

Need: a person adds a second machine and expects work to go there. A contributor asked "does it by default not use my fleet?".
Method: a neutral question to two agents (Vibe, Claude Code), neither shown our design, then a council of two rounds on this text. The answers are kept outside the repository, in `.tmp/fleet-default/`.

## What NOTREcode does today

- `tests.run` lets the planner choose: here or on workers, whichever it estimates is faster.
- `fleet.run` picks a worker when one is eligible and runs here otherwise.
- An agent's ordinary shell command (`pnpm test`) never leaves the server's machine. Most work is that, so a connected machine looks unused. Until 2026-12-24 the page did not say so.
- A worker gets the workspace without `node_modules` and `.git`, in a folder deleted after the run. `pnpm test` there would need an install first, every time.

## What the leaders do

| Product                   | Rule taken                                                         | Not taken                               |
| ------------------------- | ------------------------------------------------------------------ | --------------------------------------- |
| Bazel remote execution    | remote by kind of action, an opt-out per target (`no-remote-exec`) | racing both sides: doubles side effects |
| Icecream                  | your own computer wins when it is free and nearly as fast          | a separate monitor app                  |
| Nix remote builders       | match the system and the tools before sending                      | a configuration file                    |
| GitHub runners (recall)   | Idle, Active, Offline and labels                                   | queueing without a reason               |
| Buildkite queues (recall) | a named queue is never silently replaced                           | per-step configuration                  |

Sources: https://bazel.build/remote/dynamic, https://bazel.build/reference/be/common-definitions, https://github.com/icecc/icecream, https://nix.dev/manual/nix/latest/advanced-topics/distributed-builds.html

## Proposal

1. **Recognised heavy work goes to a connected machine, also when this one is idle.** Heavy work is tests, type checks and lint. This machine runs it only when the command is small, when the worker would cost too much time, or when no worker fits.

   **How much slower a worker may be**

| This machine             | Read from                                                                                                                                                                      | Extra time a worker may take, on top of the real finish here | At most                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Free                     | none of the below                                                                                                                                                              | a quarter of the time here + 5 s                             | 30 s                                                                                                                                        |
| Busy                     | one heavy run already going here (known at once, no reading needed), or CPU over 60 % for 5 s until it is under 40 % for 15 s, or on battery or in a power-saving or hot state | the time here + 10 s                                         | 1 min                                                                                                                                       |
| Short of memory          | macOS pressure level "warning"; Linux memory stall `some avg10` over 5 %; or less free memory than the command used last time                                                  | 3 times the time here + 10 s                                 | 3 min                                                                                                                                       |
| Critical memory pressure | macOS pressure level "critical"; Linux memory stall `full avg10` over 5 %                                                                                                      | always, when one is free                                     | the caller's own time limit; without a worker the command waits here, then answers "Not run: memory is critical here and no worker is free" |

- **The real finish here** is the wait for a slot plus the time of the command alone. The extra is worked out from the time alone. Example: 20 s alone, 60 s wait, busy: a worker may take up to 110 s.
- **The caller's time limit** (an agent's shell often stops after 2 minutes) is passed along. No place is chosen that is expected to go past it. A cancelled command is stopped on the worker too.
- **Leaving a memory state** takes 20 s of quiet (macOS: normal level; Linux: `some` under 2 %, `full` under 1 %). The state is read again just before a start. The strictest state wins, for small commands too.
- **One heavy run at a time on this machine** once a worker is connected (two without one, as today).
- **Estimate:** the median of the last five warm runs of that command on that machine (same runner, flags and paths; forgotten when the lockfile or the tool changes), plus sending the changes, the wait for a slot there and the answer back. The first run after a cold start is kept apart. With no earlier run: the time from other machines times the machine's speed factor; with no time at all, a command that names files counts as small and any other goes to a warm worker that fits.
- **Small:** a command under 3 s here stays here while this machine is free. Later the limit is twice the measured round trip of that worker.
- **When a worker is available**, three separate checks: its owner is not using it (or shares it anyway), it has a free slot for its cores and memory, and its own processor and memory are not under pressure, whoever causes that.
- **Every limit in this table and list is a guess**: seconds, percentages and the size of "small". None was measured. They are settings, and the runs of point 7 replace them.

**What counts as recognised**

- A known runner or an approved project script, also behind `cd x &&`, `FOO=1` and `a && b` when every part is recognised.
- A list of allowed forms per runner, not of forbidden ones. First: `vitest run`, `jest --ci`, `tsc --noEmit`, `eslint` and `oxlint` without a fix flag. A bare `vitest` (it watches), `--ui`, `-u`, `--coverage`, `tsc -b` stay here.
- Flags that read git or a local cache (`--changed`, `--lf`) stay here until the base commit is sent along.

**What makes a worker fit**

- Same system where the project asks for one, same Node and package manager version, same lockfile, and a warm folder that holds exactly this snapshot, uncommitted changes included. Its own install of that lockfile is part of getting warm.
- Ignored files (`.env`, local databases) are never sent.
- The command gets a clean environment: a list of variables sent from here (`CI`, `TZ`, `LANG`, `NODE_OPTIONS` and those written before the command), a home folder of its own, and none of the worker's logins. `CI=true` is set, so no new snapshot file is written unseen.
- **Same result as here** is proven only in a proof run the person asks for, or against a result this machine already has for the same files. Nothing runs twice unasked. Compared: the tests that ran, the failures and the skips; for type checks and lint the list of messages; zero tests is a failure. A difference is looked at once more in the next proof run before the command is kept here, because a flaky test must not decide for good.

**What comes back**

- Output while it runs, the exit code, and paths written as the paths of this machine.
- The snapshot the run saw. If files changed meanwhile: "Ran on your files as of 14:03. 2 changed since."
- Files the command wrote are listed: "wrote 3 files on old-desktop, not copied". Bringing them back comes with builds (point 2).

2. On request, or "always" per project: builds and other scripts. A build's output has to come back, so it starts smaller.
3. Never: the agents themselves, edits, git writes, installs in your project, deploys, anything that needs a login.
4. Fall back here only when the command never started, and say why: "Ran here: old-desktop is offline since 14:02." The memory rule holds for a fallback too. A connection lost midway is reported and not run again: the project's rule is that nothing is repeated without being asked. A machine asked for by name is never replaced.
5. Every result names its machine and the reason.
6. A machine with allowed hours starts as "Only when asked".
7. **When it pays, decided before it is on by default.** Per worker, project and kind of work (tests, type checks, lint): at least 50 real runs, sent on request or as proof runs. Each records three things: the time here, the time there, and whether the result differed; the summary says how often it did. The time here comes from a proof run or from this machine's own warm runs of the same command. No proof run with a different result, and either the median finish is not later than here, or it is within the limits above and this machine spends at least 80 % less processor time. Runs that fell back or never started count too. Recorded for every run: estimate and real time, the reading that decided, CPU seconds and memory saved here, fallbacks. Looked at again after 100 runs per kind of work.

## Order

1. Done with this page's change: one line on the Fleet page that says what goes there today and how to send work.
2. The warm project folder on a worker, used on request. Expected, not measured: without it rule 1 is slower than running here for most commands.
3. Then rule 1, off until point 7 is met (AGENTS.md, Writing plugins 1), with a proof run after connecting: "Same result. Here 71 s, old-desktop 38 s."

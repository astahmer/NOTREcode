# What should a multi-project agent server do when it starts before any project is chosen?

Owner, 2026-12-16: after a stuck `notre serve --restart` from `$HOME`, the owner challenged the limitation that a
server needs a project directory. Run as `ask-rephrased` round 1 (neutral need, no repository names) → `replicate-best`
→ `ask-council` round 2 default and round 3 folded validation. Round artifacts were kept outside the repository
(`/tmp/council-serve-project`); only the decision and evidence belong here.

## The neutral question (round 1, sent to three seats)

A local developer workbench or agent daemon hosts many chat threads. Each thread works on one repository or folder
(its project), with file/shell tools and CLI coding agents scoped to that folder. The daemon is often started once from
a login service, a menu-bar app or the home directory, then threads for different repositories are opened from clients,
including folders not open anywhere yet. Multiple clients and concurrent threads share one daemon. The pain: starting
the daemon in a neutral directory made file/shell tools and agent environments disappear for every thread until the
operator restarted it from a repository directory.

## Round 1 answers (condensed, answers kept verbatim outside the repo)

| Seat               | Products named                                                                         | Main advice                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Opus 5.5    | OpenCode Server, VS Code Server / code-server, Jupyter Server, Codex/Claude agent SDKs | Per-request project context, canonical directory key, lazy per-project instances; ban `process.cwd()` in server code; thread carries an absolute realpath project; spawn agents with explicit `{cwd, env}`; "no project" is a thread state, never a global condition.                                                                               |
| GPT 6.3 Astra      | OpenCode Server, Codex App Server, VS Code Server / Remote SSH                         | OpenCode closest architecture (directory-scoped instances, lazy init), Codex closest protocol (explicit `cwd` on thread start); boot without a project, persist workspace identity, resolve on demand, inject explicit workspace context, enforce isolation; missing workspace fails that thread locally. Idea: immutable per-turn workspace lease. |
| DeepSeek 4.1 Flash | OpenHands, Coder, Daytona, DevPod                                                      | Copy session-bound workspace selection and server-cwd independence; resolve canonical folder and persist project identity; build each thread's execution context explicitly (cwd, env, writable roots); never fall back to home/install/daemon cwd when no project is chosen; test home/`/tmp`/install startup and concurrent projects.             |

All three converged on: **the daemon's startup directory has no project semantics; the thread/workspace carries the
project; no project is a per-thread error, not a server-wide failure.**

## Replicate-best: what the references actually do

Studied in the local reference checkouts (paths are relative to each checkout; product URLs marked recall where the
checkout is a fork or subset):

| Element                              | Best reference (evidence)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Copy / adapt / skip                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon independent of opened folders | OpenCode Server: request directory from `location[directory]`/`x-opencode-directory`, per-request `LocationMiddleware`, `locations.get(requestRef)` (`~/.references/opencode/packages/server/src/location.ts:59-82`); location services keyed by canonical directory and cached with lifecycle (`packages/core/src/location-service-map.ts:67-78`, `packages/core/src/location.ts:21-47`). Codex App Server carries `cwd` in the thread/start protocol (`~/.references/codex/codex-rs/tui/src/app_server_session.rs`, `ThreadStartParams`). | **Copy** per-call/per-thread project context and canonical keys; **skip** OpenCode's implicit `process.cwd()` fallback when no directory is supplied — that fallback is the failure we hit.                                     |
| Thread's workspace wins over project | T3Code: `threadWorkspaceRoot` returns the thread worktree path, else the project `workspaceRoot` (`~/.references/t3code/apps/server/src/project/threadWorkspaceRoot.ts:8-19`); turn starts use that root with a workspace lease (`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:2882`, `apps/server/src/workspace/workspaceLease.ts`).                                                                                                                                                                                       | **Adapt** existing NOTREcode thread-project wrapper and workspace plugin: recorded thread workspace → thread's absolute project → typed `WorkspaceRootMissing`. **Skip** a separate project registry/worker layer for this fix. |
| No project is a thread state         | OpenCode/Jupyter keep a server root separate from each session/kernel cwd; VS Code Server keeps workspace services per window/folder; OpenHands/Coder/Daytona bind a runtime/sandbox per session (recall; seat references).                                                                                                                                                                                                                                                                                                                 | **Copy**: server boots with null project; folderless thread fails its own tool calls; standalone non-thread calls may keep the runtime root when present. **Skip** container/sandbox-per-project now.                           |
| Environment isolation                | OpenCode/Jupyter kernels and VS Code terminals spawn with explicit cwd/env; T3Code serializes overlapping workspace work with leases.                                                                                                                                                                                                                                                                                                                                                                                                       | **Copy** explicit per-spawn cwd/env and reserved-variable stripping; **defer** per-turn immutable lease and login-shell/direnv env resolution.                                                                                  |
| Auto-creation without a boot project | Existing T3Code/workspace patterns bind a project per thread; our workspace builtin only needs the thread's project for auto-workspace.                                                                                                                                                                                                                                                                                                                                                                                                     | **Adapt**: auto-workspace uses the thread's absolute project (falls back to boot project only standalone); skip when the thread has no project.                                                                                 |
| Packaging / UI                       | N/A for this server-side fix.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | No project picker change in this slice.                                                                                                                                                                                         |

## Council validation

Round 2 showed the initial default; round 3 showed the folded changes. Scores and blockers:

| Seat               | Round 2 | Round 3 | Blocker / condition                                                                                                                                                                                                                      |
| ------------------ | ------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Opus 5.5    | 7/10    | 8/10    | Remove boot-project fallback for thread-bound calls (done); cheap per-turn `{project, workspace}` snapshot desired before land; note project `$HOME` containment follow-up.                                                              |
| GPT 6.3 Astra      | 8/10    | 9/10    | Remove thread-bound boot fallback (done); strip inherited `NOTRE_*` (done); keep broken workspace fail-closed (already true); land yes.                                                                                                  |
| DeepSeek 4.1 Flash | 7.5/10  | 9/10    | Remove boot fallback and stale env ingress (done); confirm `HOME` means `NOTRE_HOME` not bare `HOME` (yes); per-spawn env copy, no shared mutation (whole-command `unset`/`export` prefix per spawn); concurrent test requested (added). |

Disagreement recorded: one seat (Opus) wants a per-turn workspace snapshot; two seats and the owner's narrow bug fix
agree it can stay deferred. Current invocation scope already pins the thread's project at turn start; a workspace
change mid-turn still re-resolves per call and is labelled a follow-up rather than hidden.

## Decision

- **Daemon**: `notre serve` starts from any directory, including `$HOME`; `RuntimeLocations.project` stays null there,
  so the installation's `.notrecode` is never read as a project config or trust boundary. The previous refusal guard
  is removed.
- **Tools**: `tools-core` always loads, with a nullable boot root. A thread-bound call resolves strictly through the
  thread workspace → thread absolute project → typed `WorkspaceRootMissing`; the boot project never answers a
  thread-bound call. Standalone non-thread calls keep the boot root when one exists.
- **Environment**: `processEnvironment` and shared-server session environments strip reserved `NOTRE_*` names
  (`NOTRE_THREAD_ID`, `NOTRE_RUN_ID`, `NOTRE_PROJECT`, `NOTRE_WORKSPACE`, `NOTRE_HOME`, `NOTRE_CLI`); every `shell.run`
  command unsets them before exporting values from the current invocation, with no boot-project fallback for a
  thread. `HOME` is untouched.
- **Auto-workspace**: enabled without a boot project; uses the thread's absolute project; skips creation when the
  thread has none.
- **Deferred follow-ups**: per-turn immutable workspace snapshot/lease, OS sandbox/container per project, per-project
  worker processes and eviction, login-shell/direnv environment resolution, UI project picker changes, `$HOME` as a
  thread project `.notrecode` containment check.

Round 3 scores: Opus 8/10, Astra 9/10, Flash 9/10; two explicit land votes, one conditional on the deferred snapshot
and concurrent test (test added).

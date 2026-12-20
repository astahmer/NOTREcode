# @notrecode/references

Named outside directories or git repositories attached to a thread as read-only reference material: the agent reads documentation, another project or an upstream source without the thread running there. Ported from [`@dshfiles/references`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/references) 0.1.0 (MIT) ([plans/22-dsh-ports.md](../../plans/22-dsh-ports.md) #2).

## Operations

| Operation           | Kind                  | CLI (generated)                                                 | What it does                                                                                                     |
| ------------------- | --------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `references.list`   | query                 | `notre references list [--thread <id>]`                         | Saved references and the ones attached to a thread (the caller's by default).                                    |
| `references.save`   | mutation              | `notre references save <name> <directory-or-git-url> [--ref …]` | An absolute directory (or `~/…`) is read in place; a git URL is shallow-cloned into `<home>/references/<name>`.  |
| `references.remove` | mutation, destructive | `notre references remove <name> --confirm`                      | Forgets it and detaches it everywhere; deletes a clone this plugin made, never a directory.                      |
| `references.attach` | mutation              | `notre references attach <name> [--thread <id>]`                | Attaches it to a thread (the caller's by default): from the next model call it is in that thread's instructions. |
| `references.detach` | mutation              | `notre references detach <name> [--thread <id>]`                | Detaches it; the saved reference stays.                                                                          |

Plus one `finalize` on `instructions.resolve`: when the call is scoped to a thread with attached references, a document `notrecode:references/<thread>` lists each one's absolute path and origin, marked read-only. Recorded output: [plugins/references/artifacts/references-attach.txt](../../apps/cli/artifacts/).

## Configuration (`plugins.builtin.references.config`)

| Key               | Default             | Meaning                                                                         |
| ----------------- | ------------------- | ------------------------------------------------------------------------------- |
| `clonesDirectory` | `<home>/references` | Where git references are cloned (standalone default `~/.notrecode/references`). |
| `home`            | `$HOME`             | What `~/` expands to.                                                           |
| `git`             | `git`               | The git executable; an absolute path avoids a `PATH` lookup.                    |
| `cloneTimeoutMs`  | `300000`            | How long a clone may take (upstream's 5 minutes).                               |
| `instructions`    | `true`              | Add attached references to the thread's instructions.                           |

Off by default (`notre plugins enable references`): it migrates a table and adds five tools to every agent.

## Design decisions and deltas from upstream

1. **The prompt seam is `instructions.resolve`**, not a system-prompt registry: attached references are one more instruction document, so `agent.context` shows them (section `instructions`) and `instructions.list`-style tooling can explain them. This needed one change outside the package: the agent loop now asks for instructions **in the thread's scope** (`plugins/agent-loop/src/context.ts`, as it already did for `workspace.root`), so a contribution knows which thread the prompt is for. Proof: `plugins/agent-loop/test/references-context.test.ts` fails without that line.
2. **Every read goes to SQLite** (two tables, `references_saved`, `references_attached`); upstream kept an in-memory snapshot of its storage domain. A `notre references attach` in another process is in the server's next prompt.
3. **Ids, timestamps and paths are the operation's**, the thread defaults to the caller's scope (`NoThread` with a hint otherwise), errors are `Schema.TaggedError`s with a `hint` (upstream used dshx wire codes).
4. **git runs through Effect's `ChildProcess`** with `GIT_TERMINAL_PROMPT=0`, one span `references clone` (ref only, no URL); the clone happens before the write, so a slow clone holds no transaction.
5. The `/reference` slash command is the generated `notre references …` command; a reference is still **not a sandbox grant** (upstream limit kept): a mode that forbids reads outside the workspace still refuses them.

## Tests

`pnpm exec vitest run --project unit plugins/references` (6): kind detection and prompt text (ported upstream tests); directory save → attach (thread from the invocation scope) → only that thread's `instructions.resolve` carries it, across a restart; detach, remove detaches everywhere and leaves the directory; bad source, ref on a directory, missing directory, unknown name, no thread — each with a hint; a real `file://` shallow clone at a branch with `/usr/bin/git`, a failing clone, remove deleting the clone (15 s timeout: it spawns git three times); tool-schema shape. Mutation check: with `instructions: false` (the finalize not contributed) the first test fails.

## Provenance

`src/library.ts` ports `kindOf`, `promptText`, `prepare` and `gitClone` from `src/references.ts`; `src/contracts.ts` ports `src/reference-schema.ts` and the five methods of `src/api.ts`. MIT, `@dshfiles/references` 0.1.0, astahmer/dshfiles. The same package still imports through [dsh-compat](../dsh-compat/README.md) (as `dsh-references.*`, once compat stands in for `storageDomain` and `subprocess`).

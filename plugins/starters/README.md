# @notrecode/starters

Three starter tasks for an empty thread (VISION §2.14), derived from the thread's project. On by default on a phone. The empty
page is where a person decides what to do first; instead of an empty composer, it offers three prompts drawn from the
project's own facts: whether it can be checked at all (a test or verify script), what it already admits is unfinished (an
open `TODO` or `FIXME`), and what it is for (its README). Picking one writes the prompt into the composer and sends
nothing: the message stays the person's to edit and to send.

The read never lists a folder it was not given: a caller names the installation's own project (`runtime.info`) or one
`projects.list` knows, any other folder is refused (`StartersProjectNotFound`), and with none named it is the
installation's own. The answer carries no file, only a title, a prompt and the source that produced it; a `TODO`'s own
line is quoted in its prompt, which the person reads before sending.

## What it provides

| Operation       | Kind  | Notes                                                                                                                                                 |
| --------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starters.list` | query | `{ project, tasks, unreadable }`: exactly three tasks for `project` (default: the installation's), none without one. Read-only, the owner's page only |

Each task is `{ id, title, prompt, source }`. The `id` is stable for its subject (`run-tests`, `todo-src/queue.ts:41`,
`explain-project`), so a click, a test and a screenshot name the same row; `source` says which fact produced it
(`readme`, `scripts`, `tests`, `todos`, `project`).

## How the three are chosen

In order, and the first three that apply:

1. **Run the test suite** (`tests`): the project declares a test script. The prompt names the command the project's own package
   manager runs, and asks for the first failure fixed rather than every failure at once.
2. **Finish a TODO** (`todos`): the first open `TODO`/`FIXME` that opens a comment of a code file, in path order, with its file and line; documents never count. The prompt quotes it
   and asks for the smallest change that closes it, plus the checks that cover that file.
3. **Explain this project** (`readme`): the README's first heading and path, asking for what the project is for and where
   someone new should start, changing no file.
4. **Run a verify script** (`scripts`): `typecheck`, `check`, `lint`, `verify` and friends, when they are not the test
   script already named.
5. **Add a missing test** (`tests`): test files exist but no script runs them.
6. **Project-wide fallbacks** (`project`): map the project, fix one real bug, or write how to verify a change, so a
   project that says nothing about itself still gets three rows.

## Bounds

The read is bounded so an empty page never waits for a repository: 400 directories, 2 000 files, 4 MB read in total and
128 KB per file, and at most 24 TODO lines. `node_modules`, `.git`, `.jj`, `dist`, `build`, `out`, `coverage`, `.next`,
`.turbo`, `.cache`, `target`, `vendor`, `artifacts` and the other generated folders are skipped, so a dependency's TODO
never names a task. The answer is kept for ten minutes per project, so the next new thread reads no file; a failed read is
not kept. The page draws its message box first and adds the rows when the answer comes. `unreadable` counts what the scan could not read, so an empty list is never mistaken for a clean
project.

## Where it shows

On the web the plugin contributes a slot item to the composer region (`thread.composer`, between the send notices and the
card; [src/ui-metadata.ts](src/ui-metadata.ts)), drawn by its island ([src/ui/starters.ts](src/ui/starters.ts)), so the
page carries neither the operation's contract nor a row until an empty thread exists. The item's `when` keeps it to a new
thread on this server, on a phone, whose first-run card is gone (`firstRun: done`): the empty page keeps to one prompt at a
time (VISION §2.13). The rows follow the project picked for the new thread, and Settings › Page regions hides them.
Picking a row runs `page.composer.type` with its prompt; nothing is sent.

The setting **Where they show** (`screens`) is `phone` by default. `everywhere` draws the rows on a wide page too, and opens
the read past the owner's page: the terminal reads the plugin's
`DraftSuggestion` (the same file), draws the same three rows above the composer and takes `Ctrl+1`..`Ctrl+3`, or a
click, to fill it; it names no starters operation itself. The operation is also a
`notre starters` command, an MCP tool and a palette action, from the one exposure declaration
([src/exposures.ts](src/exposures.ts)).

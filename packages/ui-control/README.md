# @notrecode/ui-control

One control layer for every surface: the web UI and the TUI are driven by the same commands, described by the same
snapshot, and settled the same way. WebMCP, the TUI MCP, replay, Playwright tests and scene viewers are all _drivers_ of
this layer -- none of them reaches into a DOM, a terminal buffer or a component tree.

This package is the contract and its proof. It adds no adapter; the web and TUI adapters plug in next (see
[How an adapter plugs in](#how-an-adapter-plugs-in)).

## The four pieces

| Piece             | Module               | What it is                                                                                                                                                                                                    |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defineUiCommand` | `src/command.ts`     | One declared user action: an id, a label, the input `Schema`, an optional `when` precondition on the snapshot, an authority, and the state paths it affects.                                                  |
| `UiSnapshot`      | `src/snapshot.ts`    | What the surface shows, as data: revision, place (web route or TUI screen), open overlays, focus, the visible list items with their ids, the composer's _length_, and each island's state keyed by island id. |
| `UiCommandRecord` | `src/command-log.ts` | One line of the log a replay writes: seq, command id, caller, decoded input, outcome, and the revision before and after.                                                                                      |
| `UiController`    | `src/controller.ts`  | The interface everything drives: `commands()`, `snapshot()`, `run(id, input, caller)`, `settled()`, `records()`.                                                                                              |

`defineUiCommand` validates at load -- the id is `area.verb`, every affected path is a dotted state path, the label is
not blank -- so a plugin with a typo throws where it is declared instead of at the first click.

### Refusals are data

Every refused call is a `UiCommandRefused` with one of four codes, the command, the caller, a message and a **hint** (the
next step, in the user's words). The four codes are the whole vocabulary a driver branches on:

| Code              | When                                            | What the driver does next                                                                          |
| ----------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `unknown-command` | No command has that id on this surface.         | Read `commands()`; the hint lists the ids.                                                         |
| `invalid-input`   | The command's `input` Schema refused the value. | Send what the Schema declares.                                                                     |
| `precondition`    | `when(snapshot)` is false.                      | Move the surface to the state the command needs, or read `commands()` for what this frame permits. |
| `authority`       | A `human` command was called by an agent.       | Ask the user to run it, or use a command whose authority is `any`.                                 |

### `settled` is a signal, not a poll

`settled()` resolves when the queue is empty, every effect and kernel call a command started has finished, and the frame
is drawn: the snapshot `snapshot()` returns already includes them. A controller implements it on a deferred the last
pending call succeeds -- no sleep, no retry loop, no deadline. That is what lets every driver run a command and then read
the frame without racing it, and it is what makes a Playwright helper, a WebMCP tool call and a TUI key press behave the
same way under `TestClock`.

### The snapshot never carries text

A snapshot holds `composerLength`, never the composer's contents, and `decodeUiSnapshot` parses with
`onExcessProperty: 'error'`: a surface that tries to smuggle the typed text (or a token, or a draft) into a snapshot, and
so into a replay file or a remote driver, fails to decode. The same holds for a log record.

## The conformance kit

`conformanceChecks(fixture)` returns nine named checks; `runConformance(fixture)` runs them in order. A fixture describes
the controller it tests -- a `make` that builds a fresh one, and three commands: one any caller may run, one only a human
may run, one its `when` already refuses, plus a slow one whose work signals `started` and waits for `gate` so the kit can
watch `settled()` wait on real work.

| Check                                                                    | Proves                                                                                                                                   |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `lists its commands with authority, preconditions and affected paths`    | what a driver can discover without running anything                                                                                      |
| `publishes a frame the snapshot contract accepts`                        | `uiSnapshotFindings` is clean: unique ids, place and surface agree                                                                       |
| `refuses an unknown id and leaves the frame alone`                       | `unknown-command`, with the id named and no revision moved                                                                               |
| `decodes the input with the command's Schema`                            | `invalid-input` on a bad value; the log holds the **decoded** input                                                                      |
| `refuses a command whose precondition is false, and says why`            | `precondition`, with a reason and a next step                                                                                            |
| `refuses a human command for an agent caller`                            | `authority` for `{ _tag: 'agent' }`, and the same command runs for a person                                                              |
| `raises the revision on a state change and leaves it alone on a refusal` | the revision is the frame's identity                                                                                                     |
| `settles as a signal: after the work, without waiting on a clock`        | no clock advance on an idle controller, the published frame, pending work keeping it open, and two identical runs producing the same log |
| `records one entry per call, in order, for a replay`                     | one record per call, refusals included, numbered from 0                                                                                  |

`src/memory.ts` is the in-memory reference controller that passes all nine; `test/conformance.test.ts` runs the kit
against it, one test per check.

## The replay driver

`writeLog`, `readLog` and `replayLog` (`src/replay-driver.ts`) are the file-backed driver a replay adapter needs; they
add no protocol of their own.

| Function                             | What it does                                                                                                                                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `writeLog(file, records)`            | Writes the log as JSONL: one `UiCommandRecord` per line, in `seq` order, encoded through the contract so another process reads the same records.                                                                          |
| `readLog(file)`                      | Decodes every line back into a record. A line that is not JSON, a record with a key the contract does not name, and a log whose numbering skips all fail with `ReplayLogFailure`: the line, the reason and the next step. |
| `replayLog({ controller, records })` | Drives a fresh controller with the log, one call at a time, and returns `Matched` or the first `Diverged` call.                                                                                                           |

`Matched` carries how many calls the log held and the revision the re-run settled on. `Diverged` names the call that broke
first — `seq`, `id`, `caller`, and `expected`/`reached` with the outcome, the refusal code, the input and the revision on
both sides of it — plus a message naming the field that differs and the hint that follows from it.

Two traps the driver keeps:

- **A refused record replays as refused, with the same code.** Nothing is skipped: a log that recorded a refusal has to
  see that refusal again, and a controller that applies it instead diverges at that `seq`.
- **A human command replays for the caller it recorded.** An agent caller is refused with `authority` and never applies a
  command whose authority is `human`, so a log claiming otherwise diverges instead of driving the surface.

One requirement it makes visible: a log holds the input the command's Schema **decoded**, and a replay feeds that back
through the same Schema, so a replayable command's Schema has to accept its own output. `limit: Schema.Number` replays;
`Schema.NumberFromString` given the `5` it produced does not — the decoder wants a string.

`test/replay-driver.test.ts` proves the round trip, the divergent cases and both traps on the reference controller, and
`test/conformance.test.ts` replays the reference controller's own log through a file and asserts the re-run reproduces it
line for line. An adapter's replay test is the same three calls around the commands it declares.

## How an adapter plugs in

Every adapter is the same three steps, and the chunk that adds it only writes an adapter, not a new protocol:

1. **Describe the surface.** Map the commands it offers to `defineUiCommand` declarations, and build a `UiSnapshot` from
   what the surface shows: the web app from its route, its open islands and its lists; the TUI from its screen, focus and
   list rows. Publish the frame after every change with the revision raised once per applied command.
2. **Implement `UiController`.** `run` decodes the input with `decodeUiInput`, checks authority, checks `when`, applies
   the change, publishes the frame, starts the work (a kernel call through the operation registry), and settles the
   deferred the last pending call succeeds. `records()` returns the append-only log; the replay adapter writes it and
   compares a re-run against it.
3. **Run the kit.** Add a test file with a fixture and the same one-test-per-check loop. An adapter that fails a check
   names the contract it breaks, and no surface ships without a green kit.

From there each driver only needs its own thin bridge, all of them over one `UiController`:

- **WebMCP** and the **TUI MCP** expose `commands()`, `snapshot()` and `run()` as MCP tools; an agent caller arrives as
  `{ _tag: 'agent', name }`, so a `human` command is refused with `authority` on both. Both reach their surface through
  one relay (`@notrecode/ui-control/relay`): a caller parks one request, the surface's follow (`webmcp.offers`,
  `tui.offers`) gets its ticket, claims it once and finishes it once, and an idle surface sends nothing.
- **Playwright** and scene viewers wait on `settled()` and address rows by the ids in `snapshot().items`, so a selector
  moves between a desktop run, a phone run and the TUI unchanged.
- **Replay** writes `records()` and drives a fresh controller with it, comparing the frame it reaches and the revision on
  both sides of every call.

## The web and TUI adapters

Both surfaces run every action through their own `UiController`, and each passes the nine kit checks:

1. **Web.** `apps/web/src/web/ui-control/snapshot.ts` builds the frame (place, overlays, focus, items,
   `composerLength`, revision, never the draft), `commands.ts` declares the catalogue and the binding table, and
   `controller.ts` is the controller (`apps/web/test/ui-control-{snapshot,commands,controller}.test.ts`). A command's id is
   `page.<action name>`, which is also its WebMCP tool name, so a log, a tool call and a test share one vocabulary. Its
   authority follows `webmcpLocal`: an action registered as a page tool is one an agent may run, every other is `human`.
   Keys, palette rows and buttons are bindings that dispatch through `run`; a generated island row is a binding to
   `page.panel.open { kind }`, so a plugin that registers a panel kind needs no command id. A `page.<name>` tool call runs
   through the same controller, and `page.state` and every page action's answer carry the resulting frame as `frame`.
2. **TUI.** `apps/tui/src/app/ui-control.ts` is the terminal's frame, catalogue and controller
   (`apps/tui/test/ui-control.test.ts`); every key binding and `tui.call` go through it.

Decisions a person makes stay human and are refused to agents with `authority`: approving or rejecting a parked call, a
review verdict, sending in the composer, the file chooser, interrupting a run, resuming past a budget, choosing a theme,
filling a palette tool form; in the TUI, `approve`, `reject`, `steer-now`, `interrupt`, `quit` and `pairing`.

Not in the frame: island state (`UiSnapshot.islands` is `{}` on the web until each island has an id-addressed state; a
driver reads the layout through the layout actions, `page.layout.*`), and budgets, which `budgets.status` already lists.

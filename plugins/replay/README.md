# Replay

Record a terminal session to a `.notrereplay` and play one back offline, with no kernel, socket or file reached.
`packages/replay` is the archive library (codec, capture, scrub, scheduler); this plugin is the feature on top of it.

## Commands

1. `notre replay record [--out <file>] [--color <depth>] [--mouse]`: runs the full-screen TUI with every call, answer,
   input and frame captured, and writes the archive when the person quits (default
   `<home>/replays/<timestamp>.notrereplay`). A field no projector names is dropped and reported as a gap.
2. `notre replay play <file> [--color <depth>] [--frame-ms <ms>]`: draws the recorded frames full screen with
   play/pause (space), step (← →), jump (home/end) and quit (q). It boots nothing: every answer comes from the file.

## What the plugin owns

1. `src/tui/scene.ts`: the operations a TUI session calls (what a recording decodes through) and the projectors a
   capture writes through. A new TUI call is added here, with its projector, or it records as a gap.
2. `src/cli/replay.ts`: the two `cli` rows of the manifest, the file and the messages.
3. `src/tui/`: the recorder (`recorder.ts`, `connection.ts`, `writer.ts`), the fold (`player.ts`, `archive-connection.ts`),
   the full-screen player (`viewer.ts`) and the frames they draw (`frames.ts`).
4. `src/web/`: the offline web player, the `./page/replay` route (`?replay=<url>` loads a served archive, a bare
   `?replay` asks for a file). `player.ts` folds the archive through `threads`' real thread view, `transport.ts` answers
   its calls from the recording, `scene.ts` names the operations a web session decodes through, and `recorded-reads.ts`
   gives the thread view the agent-loop reads the shell would have named. Its tests and recordings are `test/web/`.

## What the shells still hold

The TUI loop and its raw terminal are `apps/tui` and `apps/cli` code, which a plugin may not import. The CLI lends them
through `TuiLoopHost` (`@notrecode/cli-plugin/tui`): the loop as data (`step`, `view`, the commands, the subscriptions,
the painter, the input decoder), the live TUI on a kernel with the recorder's taps, and the raw terminal. The tests that
fold a real session live in `test/replay*.test.ts` and drive the app's own loop through the TUI test boot
(`@notrecode/cli-plugin/testing/tui`, registered by `apps/tui/test/tui-boot.ts`).

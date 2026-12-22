import { Effect, Layer } from 'effect'
import * as Terminal from 'effect/Terminal'

/**
 * The raw-mode terminal every full-screen surface draws on: Esc, Ctrl+C and Ctrl+D are keys the TUI handles, so their
 * input never ends on them (`NodeTerminal.make(() => false)`). It is deliberately not the entry's `terminal`
 * (`apps/cli/src/start.ts`), which serves prompts and does end input on Ctrl-C: merging the two would make a screen that
 * reads Ctrl-C quit the command instead.
 *
 * It lives with the TUI, not with the CLI: `notre tui` is this package's own command now, and `notre replay`
 * (`apps/cli/src/tui-replay-host.ts`) takes it from here, the one place a screen's terminal is defined.
 *
 * The platform module loads when this layer is built, not when the module is imported: `notre --help`, an `ops` call and
 * every command that paints nothing never pay for it.
 */
export const rawTerminal = Layer.effect(
  Terminal.Terminal,
  Effect.flatMap(
    Effect.promise(() => import('@effect/platform-node/NodeTerminal')),
    module => module.make(() => false),
  ),
)

import { Command } from '@effect/ui'
import { Effect, Schema } from 'effect'

/**
 * Scrolls the timeline row a turn's mark points at to the top of its pane, as the turn rail's own marks do: DSH's
 * minimap press, and the composer statistics' jump list. The row's element id is the thread panel's own (`turnRowId`,
 * scoped per tab), so the command needs nothing else and two thread tabs never scroll each other.
 *
 * It lives here because a plugin's island runs commands, not its host panel's: `Command.map` gives each caller its own
 * message, so the panel and the statistics popover share this one definition instead of scrolling on their own
 * (golden rule 12: a typed, Schema-described command, never a view-only handler).
 */
export const ScrollToTurn = Command.make('ScrollToTurn', { args: { elementId: Schema.String } }, ({ elementId }) =>
  Effect.sync(() => {
    document.getElementById(elementId)?.scrollIntoView({ block: 'start' })
  }),
)

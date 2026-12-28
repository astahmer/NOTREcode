import { RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import { type ComposerRoute, composerSeat } from '@notrecode/web-plugin/composer-route'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Schema } from 'effect'

/**
 * The model this browser picked last, in any thread: the new-thread page starts on it (owner, 2026-12-13: "when i choose
 * a model in a thread, the same model should be pre-picked when i create a new one"), as t3code's sticky model and the
 * folder `start-memory.ts` keeps. Kept in this browser only, so a pick never changes what threads started elsewhere (the
 * CLI, an automation, a delegation) run on: that stays the installation's `agent-loop.modelRoute` (Use for new threads),
 * which pressing that button puts back here too. The role from the composer's agent select is not carried over.
 *
 * The composer's model seat (a `thread.composer.end` item) reports each pick it kept (`picker.applied`) and the panel
 * keeps it here, so the page learns the route from its own composer rather than from a page command named after the
 * picker.
 */

/** The storage key holding the model new threads start on in this browser. */
export const newThreadRouteKey = 'notrecode.newThread.model'

/**
 * A route as the composer's seat names it (`composerSeat.shown`): what a pick keeps for this browser's new threads, with
 * whether a person picked its account.
 */
export const ComposerRouteSchema = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
  pickedBy: Schema.optionalKey(RoutePickedBy),
})

const store = deviceStore(newThreadRouteKey, Schema.NullOr(ComposerRouteSchema), null)

/** Keeps `composerSeat.newThread` on what this browser's new threads start on. */
const published = (route: ComposerRoute | null) => {
  composerSeat.newThread.publish(route)
  return route
}

/** The model this browser's new threads start on; `null` when none is stored, it no longer decodes, or there is no storage. */
export const readNewThreadRoute = (): ComposerRoute | null => published(store.read())

/**
 * Stores the pick as what this browser's new threads start on, and tells the plugins that read it
 * (`composerSeat.newThread`); `null` forgets it, so the next new-thread page starts on the installation's route. Use for
 * new threads saves the installation's route and forgets this one (`NewThreadRouteForgotten`).
 */
export const writeNewThreadRoute = (route: ComposerRoute | null): void => store.write(published(route))

/**
 * A page publishes what it keeps for its new threads as this module loads, before any new-thread page opens: a plugin
 * that reads it (a backlog item's Start agent) has it after a reload that shows a thread, a panel of its own or nothing
 * else, as the shell's boot read gave it before the pick moved into this plugin.
 */
published(store.read())

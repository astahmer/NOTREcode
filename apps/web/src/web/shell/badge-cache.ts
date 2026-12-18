import { Command, Component } from '@effect/ui'
import type { BadgeCount } from '@notrecode/docklayout/ui/view'
import { Effect, Schema } from 'effect'
import { PanelBadgeTone } from '@notrecode/runtime-contracts/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'

/**
 * The rail's count pills as this device last saw them (owner r70 #3: Notifications and Update came 1–2 s after the page
 * drew, while the kinds registered and their queries answered). The first paint draws the last counts in place, and
 * each live answer replaces its own; a kind that answers 0 drops its pill as before.
 */

export const BadgeCounts = Schema.Record(Schema.String, Schema.Struct({ count: Schema.Int, tone: PanelBadgeTone }))

const store = deviceStore('notrecode.panel-badges', BadgeCounts, {})

/** The stored counts by kind id: none when nothing is stored, the storage is unreadable or holds another shape. */
export const readBadges = (): Readonly<Record<string, BadgeCount>> => store.read()

export const RememberBadges = Command.make('RememberBadges', { args: { badges: BadgeCounts } }, ({ badges }) =>
  Effect.sync(() => store.write(badges)).pipe(Effect.as(Component.noop)),
)

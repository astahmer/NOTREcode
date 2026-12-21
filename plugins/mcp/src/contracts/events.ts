import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** The event bus contracts (`events.*`): automations and the browser SDK both watch and publish through them. */

/** Something happened that automations may react to. MCP notifications are one source; any plugin may publish. */
export const HarnessEvent = Schema.Struct({
  /** Monotonic per process; pass it back as `after` to resume. */
  seq: Schema.Int,
  at: Schema.Int,
  /** `mcp:<server>` for MCP notifications, else the publisher's choice (`plugin:<id>`). */
  source: Schema.String,
  /** The MCP method for notifications (`notifications/tools/list_changed`, `notifications/resources/updated`, …). */
  type: Schema.String,
  /** What changed: a resource URI, a thread id, … */
  subject: Schema.NullOr(Schema.String),
  data: Schema.NullOr(Schema.Json),
})
export type HarnessEvent = typeof HarnessEvent.Type

export const EventFilter = Schema.Struct({
  /** Exact sources, or `prefix:*` (`mcp:*`). */
  sources: Schema.optionalKey(Schema.Array(Schema.String)),
  types: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Replay retained events with a larger `seq` first. */
  after: Schema.optionalKey(Schema.Int),
})
export type EventFilter = typeof EventFilter.Type

export const eventsWatch = defineOperation({
  id: 'events.watch',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Live events (MCP server notifications and anything plugins publish), filtered by source and type. Automations bind triggers to it; pass the last `seq` as `after` to resume.',
  input: EventFilter,
  output: HarnessEvent,
  onGenerationChange: 'restart',
  resume: { cursor: event => String(event.seq), from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

export const eventsRecent = defineOperation({
  id: 'events.recent',
  kind: 'query',
  exposure: ['admin'],
  description: 'The most recent retained events, oldest first, filtered like `events.watch`.',
  input: Schema.Struct({ ...EventFilter.fields, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))) }),
  output: Schema.Array(HarnessEvent),
})

export const eventsPublish = defineOperation({
  id: 'events.publish',
  kind: 'mutation',
  description: 'Publish an event to `events.watch` subscribers (automations, MCP resource subscribers). Runs only when the user or a plugin asked.',
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    type: Schema.NonEmptyString,
    subject: Schema.optionalKey(Schema.String),
    data: Schema.optionalKey(Schema.Json),
  }),
  output: HarnessEvent,
})

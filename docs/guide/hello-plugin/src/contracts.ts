import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** A typed error carries a `hint`: what to do next, never a dead end. */
export class NotMet extends Schema.TaggedError<NotMet>()('NotMet', { name: Schema.String, hint: Schema.String }) {}

export const helloGreet = defineOperation({
  id: 'hello.greet',
  kind: 'query',
  description: 'Greets someone by name with the configured greeting. Read-only.',
  input: Schema.Struct({ name: Schema.NonEmptyString, shout: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ text: Schema.String }),
})

export const helloMeet = defineOperation({
  id: 'hello.meet',
  kind: 'mutation',
  description: 'Remembers that you met someone. Runs only when the person asked.',
  input: Schema.Struct({ name: Schema.NonEmptyString }),
  output: Schema.Struct({ met: Schema.Array(Schema.String) }),
})

export const helloForget = defineOperation({
  id: 'hello.forget',
  kind: 'mutation',
  description: 'Forgets someone you met. Destructive: requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ name: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ met: Schema.Array(Schema.String) }),
  error: NotMet,
})

export const operations = [helloGreet, helloMeet, helloForget] as const

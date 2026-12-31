import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import {
  Caller,
  type CallerShape,
  CliFailure,
  Confirm,
  type ConfirmOptions,
  failure,
  Output,
  type OutputShape,
  Server,
  type ServerShape,
} from '@notrecode/cli-plugin'
import { Effect, Schema, Stream } from 'effect'
import { pair } from '../src/cli/relay.ts'

/**
 * `notre pair` on an installation whose relay plugin is off. The caller answers the way the CLI renders a call no loaded
 * plugin serves, which is what `requireRelay` catches, so the refusal and its hint are the ones a first-time owner reads.
 */
const disabled = failure('relay.status is not served by this installation', 'Run `notre ops` to list what this installation provides.', 'not_found')

const caller: CallerShape = {
  remote: false,
  invoke: () => Effect.fail(disabled),
  invokeTyped: () => Effect.fail(disabled),
  invokeEncoded: () => Effect.fail(disabled),
  stream: () => Stream.fail(disabled),
  streamEncoded: () => Stream.fail(disabled),
}

/** The refusal is built before any output, question or server call: these fill only the command's types. */
const stdout: OutputShape = {
  write: () => Effect.void,
  line: () => Effect.void,
  status: () => Effect.void,
  diagnostic: () => Effect.void,
}
const nobodyToAsk: (options: ConfirmOptions) => Effect.Effect<boolean, CliFailure> = () => Effect.fail(disabled)
const noServer: ServerShape = { invoke: () => Effect.fail(disabled) }

const refusal = pair
  .run({ args: {}, flags: {}, usage: 'notre pair', prepared: undefined })
  .pipe(
    Effect.provideService(Caller, caller),
    Effect.provideService(Output, stdout),
    Effect.provideService(Confirm, nobodyToAsk),
    Effect.provideService(Server, noServer),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.flip,
  )

describe('a relay that is not enabled', () => {
  it.effect('names `notre web sign-in` first, and keeps the relay settings for pairing another device over the internet', () =>
    Effect.gen(function* () {
      const refused = Schema.decodeUnknownSync(CliFailure)(yield* refusal)
      assert.strictEqual(refused.message, 'the relay is not enabled in this installation')
      assert.include(refused.hint, 'notre web sign-in')
      assert.isBelow(refused.hint.indexOf('notre web sign-in'), refused.hint.indexOf('notre plugins enable relay'), 'the local path comes first')
      assert.include(refused.hint, 'notre plugins enable relay')
    }),
  )
})

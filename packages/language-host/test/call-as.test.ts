import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { CallAs } from '@notrecode/plugin-host'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { makeLanguageHost } from '../src/index.ts'
import { demo, noGrant, platform } from './harness.ts'

/**
 * M73: a plugin in another language declares its notification kinds as data (M69) and, like an isolated one, could not
 * raise them: its kernel callbacks ran as whoever called it, and the center accepts a kind only from its producer's own
 * service. The host now says whose call each callback is (`callAs`, read from what the plugin declared): one runs as
 * the plugin's service on behalf of the caller, with none of the caller's grant, and one it refuses never runs.
 */

const whoami = defineOperation({
  id: 'demo.whoami',
  kind: 'mutation',
  description: 'Says who called it, and whether a grant restricted the call.',
  input: Schema.Struct({}),
  output: Schema.String,
})

const witness = definePlugin({
  id: 'witness',
  version: '1.0.0',
  operations: [whoami],
  setup: Effect.succeed([
    contribute(whoami).impl({
      name: 'witness',
      run: () =>
        Effect.gen(function* () {
          const { participant } = yield* CurrentInvocation
          const behalf = participant.onBehalfOf === undefined ? '' : ` for ${participant.onBehalfOf.kind}:${participant.onBehalfOf.id}`
          const grant = (yield* CallerGrant) === undefined ? 'none' : 'restricted'

          return `${participant.kind}:${participant.id}${behalf} grant:${grant}`
        }),
    }),
  ]),
})

const script = `
local function ask(ctx, operation)
  local value, err = notrecode.invoke(ctx, operation, {})
  if err ~= nil then return tostring(err._tag) .. ': ' .. tostring(err.hint) end
  return value
end
return {
  protocol = 1,
  plugin = { id = 'probe', version = '1.0.0' },
  operations = { { id = 'probe.run', kind = 'mutation', description = 'Calls back as it is told.', input = { type = 'object', properties = {} }, output = { type = 'string' }, expose = { internal = 'a test probe' } } },
  contributions = { { name = 'run', operation = 'probe.run', phase = 'impl', run = function(_, ctx) return ask(ctx, 'demo.whoami') .. ' | ' .. ask(ctx, 'demo.name') end } },
}`

const served = (callAs: CallAs | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lua-call-as-' })
    yield* fs.writeFileString(path.join(root, 'probe.lua'), script)
    const host = yield* makeLanguageHost()
    const spec = { id: 'probe', version: '1.0.0', kind: 'lua' as const, root, entry: ['probe.lua'], grant: { ...noGrant, operations: ['demo.*'] } }
    const kernel = yield* makeKernel([demo, witness, host.plugin(spec, [], callAs)])
    // A Lua plugin that failed to start is left out of the generation; the reason is here, not in the call's refusal.
    const generation = yield* kernel.generation
    assert.deepStrictEqual(generation.diagnostics, [], `the Lua plugin did not start: ${generation.diagnostics.join('; ')}`)
    // A person reaching the plugin through a token: their grant restricts what their own calls reach.
    return yield* kernel
      .invokeEncoded('probe.run', {})
      .pipe(
        withInvocation({ participant: { id: 'ada', kind: 'human' }, scope: {}, correlationId: 'call-as' }),
        Effect.provideService(CallerGrant, new Set(['probe.run', 'demo.whoami', 'demo.name'])),
      )
  })

describe('whose call a foreign-language plugin’s callback is (M73)', () => {
  it.effect('runs one the host marks as the plugin’s as its service on behalf of the caller, refuses one it refuses, and leaves the rest as they were', () =>
    Effect.gen(function* () {
      const callAs: CallAs = request =>
        request.operationId === 'demo.whoami' ? { _tag: 'AsPlugin' } : { _tag: 'Refused', reason: 'not this one', hint: 'declare it in notifications' }
      assert.strictEqual(yield* served(callAs), 'service:probe for human:ada grant:none | OperationDenied: declare it in notifications')
      assert.strictEqual(yield* served(undefined), 'human:ada grant:restricted | Ada', 'absent, every callback is the caller’s, as before')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

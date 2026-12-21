import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { toolsFor } from '../src/default-tools.ts'
import { resolveSettings } from '../src/settings.ts'

/**
 * An agent configured without `tools` gets the optional default tools a loaded plugin registered: the code viewer's
 * navigation (`code.definition`, `code.references`, `code.hover`, `code.outline`) once code-intel is loaded, as
 * `code.diagnostics` and `code.symbols` already are, and nothing a missing plugin would register.
 */

const query = (id: string) => defineOperation({ id, kind: 'query', description: `${id} for the test.`, input: Schema.Struct({}), output: Schema.Struct({}) })
const navigation = ['code.definition', 'code.references', 'code.hover', 'code.outline'] as const

const codeIntel = definePlugin({
  id: 'code-intel',
  version: '0.0.0',
  operations: navigation.map(query),
  setup: Effect.succeed([]),
})

describe('optional default tools', () => {
  it.effect("give an agent with the default tools code-intel's read-only navigation once code-intel registers it", () =>
    Effect.gen(function* () {
      const agent = yield* resolveSettings({}).agent(undefined)
      const loaded = yield* makeKernel([codeIntel], {})
      const tools = yield* toolsFor(agent).pipe(Effect.provideService(Kernel, loaded))
      for (const id of navigation) assert.include(tools, id)
      const bare = yield* makeKernel([], {})
      const without = yield* toolsFor(agent).pipe(Effect.provideService(Kernel, bare))
      for (const id of navigation) assert.notInclude(without, id)
    }),
  )
})

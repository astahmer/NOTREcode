import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import type { ModelRequest } from '@notrecode/models/contracts'
import { memoryNote } from '@notrecode/memory/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema, type Scope } from 'effect'
import { agentContext, agentRun } from '../src/index.ts'
import { toolsFor } from '../src/default-tools.ts'
import { resolveSettings } from '../src/settings.ts'
import { scratch, session } from './harness.ts'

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

const model = 'scripted/default'

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

/** Every test runs on the real platform (temp directories, SQLite files). */
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/**
 * The first local runtime boot in a worker loads every builtin plugin module through Vite: measured 444–1065 ms on a
 * loaded machine against 44–113 ms for the boots after it. Pay that once here, so the test's 2 s budget measures its own
 * turn; the 30 s hook timeout is only for this shared boot.
 */
describe('default tool list', () => {
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const dirs = yield* scratch
              yield* session({ home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] }, Effect.void)
            }),
            NodeServices.layer,
          ),
        ),
      ),
    30_000,
  )

  live('memory in prompts: the bounded digest follows the instructions and memory tools join the default allowlist', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.write('AGENTS.md', 'Always answer in English.')
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          memory: {},
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { text: ['noted'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          yield* kernel
            .invoke(memoryNote, { scope: 'personal', kind: 'user', text: 'The user prefers tabs over spaces.' })
            .pipe(withInvocation(human('local', { scope: { thread: threadId }, correlationId: 'note-1' })))
          const context = yield* kernel.invoke(agentContext, { threadId })
          assert.deepInclude(context.memory, { notes: 1, truncated: false })
          assert.include(context.system, 'The user prefers tabs over spaces.')
          assert.isBelow(
            context.system.indexOf('Always answer in English.'),
            context.system.indexOf('Memory: durable notes'),
            'the digest comes after the instruction files',
          )
          assert.deepStrictEqual(
            context.tools.map(tool => tool.name),
            [
              'fs_read',
              'fs_write',
              'fs_edit',
              'fs_applyPatch',
              'fs_glob',
              'fs_grep',
              'shell_run',
              'shell_output',
              'shell_kill',
              'memory_note',
              'memory_search',
              // The queue ships on by default, and its `landing.enqueue` is an optional default tool (`settings.ts`).
              'landing_enqueue',
              // Code mode ships on by default. This list counts its tool, but in the default `tools` mode it is removed from requests (`plugins/codemode/src/tool-mode.ts`).
              'codemode_run',
              'agent_delegate',
              'agent_children',
              'wake_me',
              'agents_send',
              'agents_read',
              'tools_search',
            ],
            'the default allowlist gains the memory tools only because the plugin is loaded',
          )
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.include(requests[0]?.system ?? '', 'The user prefers tabs over spaces.')
        }),
      )
    }),
  )
})

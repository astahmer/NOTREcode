import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'
const tools = ['fs.read', 'fs.grep', 'codemode.run', 'codemode.api']

const turn = (agent: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: agent })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
    return yield* kernel.invoke(agentRun, { threadId: thread.id, agent, wait: true })
  })

describe('tool modes', () => {
  // Boots the local runtime on SQLite files; no program runs, so nothing is spawned.
  it.live(
    'tools (the default) hides code mode, both adds codemode_run and the api next to the tools, an agent without codemode.run is untouched',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests = new Map<string, ModelRequest>()
        const answer = (agent: string) => (request: ModelRequest) => {
          requests.set(agent, request)
          return { text: ['ok'] }
        }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: {
              agents: [
                { id: 'plain', model, tools },
                { id: 'mixed', model, tools },
                { id: 'bare', model, tools: ['fs.read'] },
              ],
            },
            codemode: { agents: { mixed: 'both', bare: 'codemode' } },
            turns: [answer('plain'), answer('mixed'), answer('bare')],
          },
          Effect.gen(function* () {
            assert.strictEqual((yield* turn('plain')).state, 'completed')
            assert.strictEqual((yield* turn('mixed')).state, 'completed')
            assert.strictEqual((yield* turn('bare')).state, 'completed')
          }),
        )
        const plain = requests.get('plain')
        assert.deepStrictEqual(
          plain?.tools?.map(tool => tool.name),
          ['fs_read', 'fs_grep'],
        )
        assert.notInclude(plain?.system ?? '', '# Code mode')

        const mixed = requests.get('mixed')
        assert.deepStrictEqual(
          mixed?.tools?.map(tool => tool.name),
          ['fs_read', 'fs_grep', 'codemode_run'],
        )
        assert.include(mixed?.system ?? '', '# Code mode')
        assert.include(mixed?.system ?? '', 'grep(input: GrepInput): Promise<GrepOutput>')
        assert.notInclude(mixed?.system ?? '', 'readonly code:', 'code mode never offers itself inside the api')

        const bare = requests.get('bare')
        assert.deepStrictEqual(
          bare?.tools?.map(tool => tool.name),
          ['fs_read'],
        )
        assert.notInclude(bare?.system ?? '', '# Code mode')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three turns on a fresh runtime with SQLite files: a loaded fleet host can take longer than the default timeout.
    30_000,
  )

  it.live(
    'a default own-loop request lists the same tool names with the plugin loaded as with it off',
    () =>
      Effect.gen(function* () {
        const namesOf = (codemodeEnabled: boolean) =>
          Effect.gen(function* () {
            const dirs = yield* scratch
            let request: ModelRequest | undefined
            yield* session(
              {
                home: dirs.home,
                workspace: dirs.workspace,
                agentLoop: { agents: [{ id: 'coder', model, tools }] },
                codemode: {},
                codemodeEnabled,
                turns: [
                  seen => {
                    request = seen
                    return { text: ['ok'] }
                  },
                ],
              },
              Effect.asVoid(turn('coder')),
            )

            return request?.tools?.map(tool => tool.name) ?? []
          })
        const loaded = yield* namesOf(true)
        const off = yield* namesOf(false)
        assert.deepStrictEqual(loaded, off, 'code mode loaded by default changes no own-loop turn')
        assert.deepStrictEqual(loaded, ['fs_read', 'fs_grep'])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two turns, each on a fresh runtime with SQLite files.
    10_000,
  )

  it.live('search inside offers one executor without embedding declarations', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      let request: ModelRequest | undefined
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'coder', model, tools }] },
          codemode: { toolMode: 'codemode', searchInside: true },
          turns: [
            seen => {
              request = seen
              return { text: ['ok'] }
            },
          ],
        },
        Effect.asVoid(turn('coder')),
      )
      assert.deepStrictEqual(
        request?.tools?.map(tool => tool.name),
        ['codemode_run'],
      )
      assert.include(request?.system ?? '', 'await search(')
      assert.include(request?.system ?? '', 'Always there: fs.grep, fs.read.')
      assert.notInclude(request?.tools?.[0]?.description ?? '', '`api`', 'the description names what the program really has')
      assert.notInclude(request?.system ?? '', 'declare namespace')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'hybrid keeps the tools, offers codemode_run for batches of reads and leaves the typed api out of the prompt',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        let request: ModelRequest | undefined
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { agents: [{ id: 'coder', model, tools }] },
            codemode: { toolMode: 'hybrid' },
            turns: [
              seen => {
                request = seen
                return { text: ['ok'] }
              },
            ],
          },
          Effect.asVoid(turn('coder')),
        )
        assert.deepStrictEqual(
          request?.tools?.map(tool => tool.name),
          ['fs_read', 'fs_grep', 'codemode_run'],
        )
        const system = request?.system ?? ''
        assert.include(system, '# Code mode (hybrid)')
        assert.include(system, 'more than 5 independent reads or queries')
        assert.include(system, '`fs_read` → `api.fs.read`')
        assert.notInclude(system, 'grep(input: GrepInput)', 'the typed api is what made code mode cost more; hybrid leaves it out')
        assert.include(system, `Only batch independent reads or queries in \`codemode_run\`; never edit files inside \`codemode_run\``)
        const run = request?.tools?.find(tool => tool.name === 'codemode_run')
        assert.include(run?.description ?? '', 'Use it instead of more than 5 independent reads or queries')
        assert.include(run?.description ?? '', 'Never edit files inside it', 'the edit tasks are where hybrid cost more than tools')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One turn on a fresh runtime with SQLite files.
    10_000,
  )

  it.live(
    'the prompt asks for TypeScript on the process backend and for plain JavaScript on psychoscript',
    () =>
      Effect.gen(function* () {
        const systemOf = (backend: 'process' | 'psychoscript') =>
          Effect.gen(function* () {
            const dirs = yield* scratch
            let system = ''
            yield* session(
              {
                home: dirs.home,
                workspace: dirs.workspace,
                agentLoop: { agents: [{ id: 'coder', model, tools }] },
                codemode: { agents: { coder: 'codemode' }, backend },
                turns: [
                  request => {
                    system = request.system ?? ''
                    return { text: ['ok'] }
                  },
                ],
              },
              Effect.asVoid(turn('coder')),
            )

            return system
          })
        const typed = yield* systemOf('process')
        assert.include(typed, 'write the body of an async TypeScript function')
        const plain = yield* systemOf('psychoscript')
        assert.include(plain, 'write the body of an async plain JavaScript function (no type annotations')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two turns, each on a fresh runtime with SQLite files.
    10_000,
  )
})

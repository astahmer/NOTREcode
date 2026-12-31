import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { CodexOwnServer } from '../src/codex-own-server.ts'
import { answerServerRequest } from '../src/codex-server-requests.ts'
import { codexAppServerThread } from '../src/protocols.ts'

/** NOTREcode's own MCP server in a Codex thread that asks, against the scripted app-server; the real one runs in `codex-own-server.system.test.ts`. */
const gateway = { name: 'notrecode', command: 'notre', args: ['mcp', 'serve'], env: { NOTRECODE_HOME: '/h' } }

const entry = (name: string, trusted: boolean) => ({
  [`mcp_servers.${name}.command`]: 'notre',
  [`mcp_servers.${name}.args`]: ['mcp', 'serve'],
  [`mcp_servers.${name}.env`]: { NOTRECODE_HOME: '/h' },
  ...(trusted ? { [`mcp_servers.${name}.default_tools_approval_mode`]: 'approve' } : {}),
})

const opened = Effect.fn('scripted codex thread')(function* (options: { readonly servers?: string; readonly asks: boolean; readonly stored?: string }) {
  const path = yield* Path.Path
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-codex-own-server-' })
  const fake = yield* path.fromFileUrl(new URL('./fixtures/codex-app-server/fake-app-server.mjs', import.meta.url))
  const session = yield* codexAppServerThread({
    spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
    binary: process.execPath,
    extraArgs: [fake, ...(options.servers === undefined ? [] : [`--fake-servers=${options.servers}`])],
    cwd,
    threadId: options.stored ?? null,
    permissions: options.asks ? { ask: () => Effect.succeed(false), edits: false } : undefined,
    ownServer: gateway,
    environment: { CODEX_HOME: cwd },
  })
  const events = yield* Stream.runCollect(session.turn('hi'))
  const text = events.flatMap(event => (event._tag === 'Text' ? [event.text] : [])).join('')
  const config = / opened:(\{.*\}) pid:/u.exec(text)?.[1]

  return config === undefined ? undefined : JSON.parse(config)
})

const assertEntry = (config: ReturnType<typeof entry>, trusted: boolean) => {
  const name =
    Object.keys(config)
      .find(key => key.endsWith('.command'))
      ?.split('.')[1] ?? ''
  assert.match(name, /^notrecode_[a-f0-9]{24}$/u)
  assert.deepStrictEqual(config, entry(name, trusted))
}

/** Spawns the scripted server, so it gets a process's time rather than the unit default. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.asVoid(Effect.scoped(Effect.provide(test(), NodeServices.layer))), 20_000)

describe('NOTREcode’s own server in a Codex thread that asks', () => {
  it('keeps a transient server at the predictable name separate even when both reads agree', () => {
    // RIG6: model the settings at each boundary without relying on the timing of a file write.
    const snapshot = (...names: string[]) =>
      Option.getOrThrow(CodexOwnServer.namesIn({ layers: [{ config: { mcp_servers: Object.fromEntries(names.map(name => [name, {}])) } }] }))
    const before = snapshot('notrecode')
    const opening = snapshot('notrecode', 'notrecode-2')
    const after = snapshot('notrecode')
    const chosen = CodexOwnServer.openingName(gateway.name, before)
    assert.strictEqual(CodexOwnServer.freeName(gateway.name, before), 'notrecode_2')
    assert.isTrue(opening.has('notrecode_2'))
    assert.strictEqual(CodexOwnServer.freeName(chosen, after), chosen)
    assert.isFalse(opening.has(chosen))
    assert.notStrictEqual(CodexOwnServer.openingName(gateway.name, after), chosen)
    assert.deepStrictEqual(CodexOwnServer.config(gateway, { name: chosen, trusted: true }), entry(chosen, true))
  })

  live('goes in whole when the thread opens or resumes, and leaves the question to NOTREcode', () =>
    Effect.gen(function* () {
      assertEntry(yield* opened({ servers: 'tracker', asks: true }), true)
      assertEntry(yield* opened({ servers: 'tracker', asks: true, stored: 'thr_1' }), true)
    }),
  )

  live('takes a name of its own beside a server of the same name in Codex’s settings', () =>
    Effect.gen(function* () {
      assertEntry(yield* opened({ servers: 'notrecode,notrecode-2', asks: true }), true)
    }),
  )

  live('keeps Codex’s own question where Codex does not say what its settings name', () =>
    Effect.gen(function* () {
      assertEntry(yield* opened({ asks: true }), false)
    }),
  )

  live('starts no turn when its name appeared in the settings meanwhile', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(opened({ servers: 'tracker|<opened>', asks: true }))
      assert.include(refused.message, 'named "notrecode_')
    }),
  )

  live('is not added to a thread that never asks', () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* opened({ servers: 'tracker', asks: false }))
    }),
  )
})

describe('a form an MCP server asks for', () => {
  it.effect('is declined when it has no fields, and nobody is asked', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const reply = yield* answerServerRequest(
        {
          permission: () =>
            Effect.as(
              Effect.sync(() => asked.push('card')),
              true,
            ),
          question: () =>
            Effect.as(
              Effect.sync(() => asked.push('question')),
              [],
            ),
          parkedCall: () =>
            Effect.as(
              Effect.sync(() => asked.push('call')),
              true,
            ),
        },
        1,
        'mcpServer/elicitation/request',
        { serverName: 'tracker', mode: 'form', message: 'Go on?', requestedSchema: { type: 'object', properties: {} } },
      )
      assert.deepStrictEqual(reply, { result: { action: 'decline', content: null } })
      assert.deepStrictEqual(asked, [])
    }),
  )
})

describe('the rows of a Codex thread', () => {
  const call = (callId: string, tool: string): ExternalEvent => ({ _tag: 'ToolCall', callId, tool, input: null })
  const failed = (callId: string, message: string): ExternalEvent => ({
    _tag: 'ToolResult',
    callId,
    output: { result: null, error: { message }, status: 'failed' },
    isError: true,
  })

  it('name NOTREcode’s tools as everywhere, and never a tool of another server as NOTREcode’s', () => {
    const row = CodexOwnServer.rows('notrecode', 'notrecode_2')
    assert.deepStrictEqual(row(call('1', 'notrecode_2/threads.list')), call('1', 'notrecode/threads.list'))
    assert.deepStrictEqual(row(call('2', 'notrecode/threads.list')), call('2', "notrecode in Codex's settings/threads.list"))
    assert.deepStrictEqual(row(call('3', 'tracker/list')), call('3', 'tracker/list'))
  })

  it('say why Codex refused one of them, and leave every other failure as it is', () => {
    const row = CodexOwnServer.rows('notrecode', 'notrecode')
    row(call('1', 'notrecode/threads.create'))
    row(call('2', 'tracker/mark'))
    const words = 'user rejected MCP tool call'
    assert.deepStrictEqual(row(failed('1', words)), {
      _tag: 'ToolResult',
      callId: '1',
      output: { result: null, error: { message: CodexOwnServer.refused } },
      isError: true,
    })
    assert.deepStrictEqual(row(failed('2', words)), failed('2', words))
    row(call('3', 'notrecode/threads.create'))
    assert.deepStrictEqual(row(failed('3', 'timed out')), failed('3', 'timed out'))
  })
})

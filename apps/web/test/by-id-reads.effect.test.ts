// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlPlay } from '@effect/ui/html/testing'
import { TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { budgetPageCommands } from '@notrecode/budgets/ui-metadata'
import { UiContribution, uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Queue, Schema, Stream } from 'effect'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { IdPicker, LoadPickedIds } from '@notrecode/web-plugin/id-picker-component'
import { OperationFormLive } from '../src/web/views/operation-form-component.ts'
import { loadShellActions } from '../src/web/views/palette.ts'
import { PaletteBody } from '../src/web/views/palette-component.ts'
import { PaletteScopes } from '../src/web/views/palette-scopes.ts'
import { PaletteTools } from '../src/web/views/palette-tools-body.ts'

/**
 * 2026-12-19: a page re-sent reads it had in flight or had just read. A call by id with no `readOnly` is a write to the
 * transport client: never shared, and it marks every answer the page remembers stale. The page's reads by id say so.
 */

const scope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads',
  title: 'Threads',
  rank: 0,
  search: { operation: 'threads.search', input: { query: '{query}' }, target: 'id' },
  facts: { operation: 'threads.facts', input: { ids: '{targets}' }, match: 'id' },
  open: { command: 'page.threads.open', input: {} },
}

/** Answers the typed `ui.contributions` with one scope and `tools.list` with none, every call by id with one row, and records each by-id call, also into `seen` when given. */
const recording = (asked: Array<string>, seen?: Queue.Queue<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation =>
    Schema.decodeUnknownEffect(operation.output)(
      operation.id === uiContributions.id ? [scope] : operation.id === toolsList.id ? { tools: [], resources: [] } : [],
    ).pipe(Effect.orDie),
  invokeById: (operation, input, options) =>
    Effect.sync(() => asked.push(`${operation} ${JSON.stringify(options)}`)).pipe(
      Effect.andThen(seen === undefined ? Effect.void : Queue.offer(seen, operation)),
      Effect.as([{ id: 't1' }]),
    ),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const resumeCommand = (() => {
  const decoded = Schema.decodeUnknownSync(UiContribution)(budgetPageCommands.find(command => command.id === 'page.budgets.resume'))
  if (decoded._tag !== 'PageCommand') throw new Error(`expected a PageCommand, got ${decoded._tag}`)
  return decoded
})()

const paletteProps = {
  query: 'resume',
  tool: '',
  error: '',
  context: {
    threadId: '',
    followedThreadId: '',
    runId: '',
    busy: false,
    runFailed: false,
    pendingApproval: null,
    composerOpen: false,
    canSend: false,
    canAttach: false,
    enabledPlugins: [],
    pluginsLoaded: false,
  },
  object: null,
  objectOnly: false,
  sheet: false,
  capture: null,
}

const readOnly = (operations: ReadonlyArray<string>) => operations.map(operation => `${operation} {"readOnly":true}`)

describe("the page's reads by id", () => {
  it.effect('a palette scope reads its rows and their facts as reads', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      yield* PaletteScopes.read({ query: 'x', threadId: '' }).pipe(Stream.runDrain, Effect.provideService(KernelClient, recording(asked)))
      assert.deepStrictEqual(asked, readOnly(['threads.search', 'threads.facts']))
    }),
  )

  it.effect("a tool form's picker reads its list as a read", () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      yield* PaletteTools.readPicks(recording(asked), { list: 'models.list' })
      assert.deepStrictEqual(asked, readOnly(['models.list']))
    }),
  )

  it.effect("a page command's rows, an operation's contract and the id pickers' lists are reads", () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const seen = yield* Queue.unbounded<string>()
      const sent = (operations: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const waiting = new Set(operations)
          while (waiting.size > 0) waiting.delete(yield* Queue.take(seen))
        })
      const mounted = <A, E, R>(mount: Effect.Effect<A, E, R>) =>
        mount.pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, recording(asked, seen)))

      yield* mounted(HtmlPlay.make(OperationFormLive, { operation: 'shell.run' }))
      yield* sent(['operations.contracts'])

      const picker = IdPicker.pipe(Component.provide([LoadPickedIds.layer]))
      yield* mounted(
        HtmlPlay.make(picker, {
          id: 'setting-vision-model',
          label: 'vision.model',
          value: '',
          invalid: false,
          kind: 'model',
          requires: ['vision'],
          clearable: true,
        }),
      )
      yield* sent(['models.list', 'accounts.list', 'secrets.list', 'models.recommend'])

      yield* Effect.acquireUseRelease(
        Effect.sync(() => pageRegistry.registerPageCommand(resumeCommand)),
        () =>
          Effect.gen(function* () {
            yield* loadShellActions
            yield* mounted(HtmlPlay.make(PaletteBody, paletteProps))
            yield* sent(['budgets.status'])
          }),
        remove => Effect.sync(remove),
      )

      assert.includeMembers(asked, readOnly(['operations.contracts', 'models.list', 'accounts.list', 'secrets.list', 'models.recommend', 'budgets.status']))
    }),
  )
})

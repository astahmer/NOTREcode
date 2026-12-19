// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList, type RunSummary } from '@notrecode/runs/contracts'
import { Runs } from '@notrecode/runs/ui/runs'
import { type Thread, ThreadNotFound, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Ref } from 'effect'
import { type Process, processesList } from '../src/contracts.ts'
import { Processes } from '../src/ui/processes.ts'

/**
 * The Runs and Processes panels name a row by its thread's title. Each read a whole page of `threads.list` (200 threads,
 * archived included) on every load to find the few it drew. They now read `threads.get` for the threads they draw only,
 * through the page's one transport client with `maxAge`, so two panels drawing the same thread ask the server once.
 *
 * Red-first: before the change the server saw two `threads.list` reads and no `threads.get`.
 */

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: { id: 'alice', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})
const threads = new Map(
  [thread('t-login', 'Fix the login page'), thread('t-docs', 'Write the docs'), thread('t-other', 'Never drawn')].map(each => [each.id, each]),
)

const run = (runId: string, threadId: string | null): RunSummary => ({
  runId,
  kind: 'agent.turn',
  threadId,
  state: 'running',
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: 1,
  updatedAt: 1,
})

const process = (name: string, owner: string | null): Process => ({
  name,
  command: 'pnpm dev',
  cwd: '/work',
  thread: owner,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 0 },
  status: 'running',
  pid: 42,
  exitCode: null,
  restarts: 0,
  startedAt: 1,
  updatedAt: 1,
  log: '/work/dev.log',
  note: null,
  terminal: false,
})

/** A server that answers the panels' reads and counts each thread read it makes. */
const start = Effect.gen(function* () {
  const lists = yield* Ref.make(0)
  const gets = yield* Ref.make<ReadonlyArray<string>>([])
  const plugin = definePlugin({
    id: 'title-reads-fixture',
    version: '1.0.0',
    operations: [threadsList, threadsGet, runsList, processesList],
    setup: Effect.succeed([
      contribute(threadsList).impl({
        name: 'fixture',
        run: () => Ref.update(lists, count => count + 1).pipe(Effect.as({ threads: [...threads.values()], next: null, empty: [] })),
      }),
      contribute(threadsGet).impl({
        name: 'fixture',
        run: input =>
          Ref.update(gets, read => [...read, input.thread]).pipe(
            Effect.andThen(() => {
              const found = threads.get(input.thread)
              return found === undefined ? Effect.fail(new ThreadNotFound({ thread: input.thread, hint: 'notre threads list' })) : Effect.succeed(found)
            }),
          ),
      }),
      contribute(runsList).impl({ name: 'fixture', run: () => Effect.succeed([run('run-a', 't-login'), run('run-b', 't-docs'), run('run-c', null)]) }),
      contribute(processesList).impl({ name: 'fixture', run: () => Effect.succeed([process('dev', 't-login'), process('db', 't-gone')]) }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: [threadsList.id, threadsGet.id, runsList.id, processesList.id], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', alice]]))),
  )
  const client = yield* connect(server.wsUrl, { token: 'alice-token' })

  return { client, lists, gets }
})

/** Resolves once `predicate` holds for `element`: an island's Command answers on its own fiber. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const host = Effect.acquireRelease(
  Effect.sync(() => document.body.appendChild(document.createElement('div'))),
  created => Effect.sync(() => created.remove()),
)

describe('the panels that name rows by thread title', () => {
  it.live('read only the threads they draw, once per thread across panels', () =>
    Effect.gen(function* () {
      const t = yield* start
      const page = Layer.mergeAll(Layer.succeed(KernelClient, KernelClient.of(t.client)), Layer.succeed(IslandParams, IslandParams.of({})))
      const runsHost = yield* host
      const processesHost = yield* host

      yield* BrowserHost.mountEffect(Runs, {}, runsHost, { head: false }).pipe(Effect.provide(page))
      yield* BrowserHost.mountEffect(Processes, {}, processesHost, { head: false }).pipe(Effect.provide(page))
      yield* settled(runsHost, () => (runsHost.textContent ?? '').includes('Write the docs'))
      yield* settled(processesHost, () => (processesHost.textContent ?? '').includes('Fix the login page'))

      assert.strictEqual(yield* Ref.get(t.lists), 0, 'no page of threads.list')
      assert.deepStrictEqual([...(yield* Ref.get(t.gets))].sort(), ['t-docs', 't-gone', 't-login'], 'one threads.get per drawn thread')
    }).pipe(Effect.scoped, Effect.provide(NodeSocket.layerWebSocketConstructor)),
  )
})

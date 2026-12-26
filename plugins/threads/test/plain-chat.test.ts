import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { EventBuses } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, FileSystem, Layer, Schema } from 'effect'
import { threadsCreate, threadsFork, threadsSetProject } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { database } from './harness.ts'

/**
 * A plain chat (owner, 2026-12-04): a thread started with no folder records none, its file and shell tools ask the
 * person for one instead of working in the server's own folder, and `threads.setProject` gives it the folder later
 * without starting over. The file tool is a real operation under the id the guard selects (`fs.read`), so the threads
 * plugin needs no tools package.
 */
const fsRead = defineOperation({ id: 'fs.read', kind: 'query', input: Schema.Struct({ path: Schema.String }), output: Schema.String })
/** The root the prompt's instruction files, the turn checkpoint and a CLI runtime resolve through. */
const workspaceRoot = defineOperation({ id: 'workspace.root', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ root: Schema.String }) })
const files = definePlugin({
  id: 'files',
  version: '0.0.0',
  operations: [fsRead, workspaceRoot],
  setup: Effect.succeed([
    contribute(fsRead).impl({ name: 'echo', strength: 'default', run: input => Effect.succeed(`read ${input.path}`) }),
    contribute(workspaceRoot).impl({ name: 'server', strength: 'default', run: () => Effect.succeed({ root: '/server' }) }),
  ]),
})

const inThread = (thread: string) => withInvocation(human('alice', { scope: { thread }, correlationId: `corr-${thread}` }))

describe('plain chats', () => {
  it.live('a thread started with no folder records none, its file tool asks for one, and setProject gives it one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'plain-chat-' }))
      const kernel = yield* makeKernel([threadsPlugin, files])
      const chat = yield* kernel.invoke(threadsCreate, { title: 'Just talk', folder: 'none' })
      assert.deepStrictEqual({ project: chat.project, folder: chat.folder }, { project: null, folder: 'none' })

      const refused = yield* Effect.flip(kernel.invoke(fsRead, { path: 'README.md' }).pipe(inThread(chat.id)))
      assert.strictEqual(refused._tag, 'OperationDenied')
      assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'Pick a folder for this thread')
      assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', `notre threads set-project ${chat.id}`)
      // Nothing reads the server's folder for it either: the root the prompt and the checkpoint resolve is refused too.
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspaceRoot, {}).pipe(inThread(chat.id))))._tag, 'OperationDenied')

      const placed = yield* kernel.invoke(threadsSetProject, { thread: chat.id, project: folder })
      assert.deepStrictEqual({ project: placed.project, folder: placed.folder }, { project: folder, folder: undefined })
      assert.strictEqual(yield* kernel.invoke(fsRead, { path: 'README.md' }).pipe(inThread(chat.id)), 'read README.md')
      assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(inThread(chat.id))).root, '/server')

      // A thread that works in a folder never moves.
      const moved = yield* Effect.flip(kernel.invoke(threadsSetProject, { thread: chat.id, project: '/elsewhere' }))
      assert.strictEqual(moved._tag, 'ThreadProjectUnavailable')
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(database, NodeServices.layer, EventBuses.layerInProcess()))),
  )

  it.live('a fork of a chat without a folder has none either', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([threadsPlugin, files])
      const chat = yield* kernel.invoke(threadsCreate, { title: 'Just talk', folder: 'none' })
      const fork = yield* kernel.invoke(threadsFork, { threadId: chat.id })
      assert.strictEqual(fork.folder, 'none')
      const refused = yield* Effect.flip(kernel.invoke(fsRead, { path: 'README.md' }).pipe(inThread(fork.id)))
      assert.strictEqual(refused._tag, 'OperationDenied')
    }).pipe(Effect.provide(Layer.mergeAll(database, NodeServices.layer, EventBuses.layerInProcess()))),
  )

  it.live('a thread with no marker keeps today’s fallback: its tools run', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([threadsPlugin, files])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'From the CLI' })
      assert.isUndefined(thread.folder)
      assert.strictEqual(yield* kernel.invoke(fsRead, { path: 'a.txt' }).pipe(inThread(thread.id)), 'read a.txt')
    }).pipe(Effect.provide(Layer.mergeAll(database, NodeServices.layer, EventBuses.layerInProcess()))),
  )
})

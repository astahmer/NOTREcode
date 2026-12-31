import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { SharedPanelRefused, sharedPanelsSet } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsPlugin } from '@notrecode/shared-panels'
import { sharedPanelsGet } from '@notrecode/shared-panels/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsArchive, threadsCreate, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, Exit, Layer, Schedule, Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

const pageHtml = (body: string) => `<!doctype html><html><head><meta name="notre-page" content="trip"></head><body>${body}</body></html>`

const kernelWithPages = () =>
  Effect.gen(function* () {
    const dir = yield* scratch
    const kernel = yield* artifactsKernel({ scratch: dir, providers: [sharedPanelsPlugin()] })

    return { dir, kernel }
  })

const createThread = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

const putPage = (kernel: KernelShape, thread: string, body: string) =>
  kernel.invoke(artifactsPut, { text: pageHtml(body), mediaType: 'text/html', thread }).pipe(withInvocation(alice))

const setValue = (kernel: KernelShape, thread: string, artifact: string, value: boolean) =>
  kernel
    .invoke(sharedPanelsSet, { thread, kind: 'page', id: artifact, changes: [{ key: 'done', value }], write: { client: 'laptop', count: 1 } })
    .pipe(withInvocation(alice))

const stateOf = (kernel: KernelShape, thread: string) =>
  kernel.invoke(sharedPanelsGet, { thread }).pipe(
    withInvocation(alice),
    Effect.map(listed => listed.panels.map(each => [each.panel, each.values])),
  )

const sqlAt = (filename: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename }))
    return yield* SqlClient.SqlClient.pipe(Effect.provideContext(context))
  })

/** The threads whose deletion neither plugin has settled yet. */
const notesOf = (sql: SqlClient.SqlClient) => sql`SELECT thread FROM artifact_page_purging UNION ALL SELECT thread FROM shared_panel_purging`

describe('what a page keeps goes with its purged thread', () => {
  it.live('a thread deleted for good takes its page names and values, and another thread keeps its', () =>
    Effect.gen(function* () {
      const { dir, kernel } = yield* kernelWithPages()
      const gone = yield* createThread(kernel, 'Gone')
      const stays = yield* createThread(kernel, 'Stays')
      const gonePage = yield* putPage(kernel, gone.id, 'gone')
      const staysPage = yield* putPage(kernel, stays.id, 'stays')
      yield* setValue(kernel, gone.id, gonePage.id, true)
      yield* setValue(kernel, stays.id, staysPage.id, false)

      yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(alice))
      const purged = yield* kernel.invoke(threadsDelete, { threads: [gone.id], confirm: true }).pipe(withInvocation(alice))
      assert.deepStrictEqual(purged.purged, [gone.id])

      assert.deepStrictEqual(yield* stateOf(kernel, gone.id), [])
      assert.deepStrictEqual(yield* stateOf(kernel, stays.id), [['trip', { done: false }]])
      const sql = yield* sqlAt(dir.database)
      assert.lengthOf(yield* sql`SELECT thread FROM artifact_page WHERE thread = ${gone.id}`, 0)
      assert.lengthOf(yield* sql`SELECT key FROM shared_panel_value WHERE owner = ${gone.id}`, 0)
      assert.lengthOf(yield* sql`SELECT client FROM shared_panel_write WHERE owner = ${gone.id}`, 0)
      assert.lengthOf(yield* notesOf(sql), 0)

      const refused = yield* Effect.flip(setValue(kernel, gone.id, gonePage.id, false))
      assert.instanceOf(refused, SharedPanelRefused)
      assert.strictEqual(refused.reason, 'unknown-panel')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a purge that fails half way removes the deleted thread’s values, keeps the other’s and leaves no note', () =>
    Effect.gen(function* () {
      const { dir, kernel } = yield* kernelWithPages()
      const gone = yield* createThread(kernel, 'Gone')
      const stuck = yield* createThread(kernel, 'Stuck')
      const open = yield* createThread(kernel, 'Open')
      const gonePage = yield* putPage(kernel, gone.id, 'gone')
      const stuckPage = yield* putPage(kernel, stuck.id, 'stuck')
      yield* setValue(kernel, gone.id, gonePage.id, true)
      yield* setValue(kernel, stuck.id, stuckPage.id, false)
      yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsArchive, { thread: stuck.id }).pipe(withInvocation(alice))
      const sql = yield* sqlAt(dir.database)
      yield* sql`CREATE TRIGGER stuck_thread BEFORE INSERT ON thread_purging WHEN NEW.thread_id = ${sql.literal(`'${stuck.id}'`)}
        BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`

      const failed = yield* Effect.exit(kernel.invoke(threadsDelete, { threads: [open.id, gone.id, stuck.id], confirm: true }).pipe(withInvocation(alice)))
      assert.isTrue(Exit.isFailure(failed))

      assert.deepStrictEqual(yield* stateOf(kernel, gone.id), [])
      assert.deepStrictEqual(yield* stateOf(kernel, stuck.id), [['trip', { done: false }]])
      assert.lengthOf(yield* notesOf(sql), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a server that stopped in the middle removes the gone rows at its next start and keeps the existing thread’s', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const first = yield* Scope.make()
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [sharedPanelsPlugin()] }).pipe(Scope.provide(first))
      const gone = yield* createThread(kernel, 'Gone')
      const stays = yield* createThread(kernel, 'Stays')
      const gonePage = yield* putPage(kernel, gone.id, 'gone')
      const staysPage = yield* putPage(kernel, stays.id, 'stays')
      yield* setValue(kernel, gone.id, gonePage.id, true)
      yield* setValue(kernel, stays.id, staysPage.id, false)
      yield* kernel.invoke(threadsArchive, { thread: gone.id }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsDelete, { threads: [gone.id], confirm: true }).pipe(withInvocation(alice))
      yield* Scope.close(first, Exit.void)

      const sql = yield* sqlAt(dir.database)
      for (const table of ['artifact_page_purging', 'shared_panel_purging']) {
        yield* sql`INSERT INTO ${sql(table)} (thread) VALUES (${gone.id}), (${stays.id})`
      }
      yield* sql`INSERT INTO artifact_page (thread, artifact, page, version) VALUES (${gone.id}, 'planted-artifact', 'trip', 1)`
      yield* sql`INSERT INTO shared_panel_value (scope, owner, kind, panel, key, value, revision, client, updated_at)
        VALUES ('thread', ${gone.id}, 'page', 'trip', 'done', 'true', 1, 'laptop', 1)`
      yield* sql`INSERT INTO shared_panel_write (scope, owner, kind, panel, writer, client, count, gave_way, at)
        VALUES ('thread', ${gone.id}, 'page', 'trip', 'somebody', 'laptop', 1, '[]', 1)`

      yield* artifactsKernel({ scratch: dir, providers: [sharedPanelsPlugin()] })
      yield* notesOf(sql).pipe(Effect.repeat({ until: rows => rows.length === 0, schedule: Schedule.spaced('5 millis') }))
      assert.lengthOf(yield* sql`SELECT thread FROM artifact_page WHERE thread = ${gone.id}`, 0)
      assert.lengthOf(yield* sql`SELECT key FROM shared_panel_value WHERE owner = ${gone.id}`, 0)
      assert.lengthOf(yield* sql`SELECT client FROM shared_panel_write WHERE owner = ${gone.id}`, 0)
      assert.deepStrictEqual(
        (yield* sql`SELECT page FROM artifact_page WHERE thread = ${stays.id}`).map(row => row['page']),
        ['trip'],
      )
      assert.lengthOf(yield* sql`SELECT key FROM shared_panel_value WHERE owner = ${stays.id}`, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a thread archived only keeps everything', () =>
    Effect.gen(function* () {
      const { dir, kernel } = yield* kernelWithPages()
      const thread = yield* createThread(kernel, 'Archived')
      const page = yield* putPage(kernel, thread.id, 'archive')
      yield* setValue(kernel, thread.id, page.id, true)
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))

      assert.deepStrictEqual(yield* stateOf(kernel, thread.id), [['trip', { done: true }]])
      const sql = yield* sqlAt(dir.database)
      assert.lengthOf(yield* notesOf(sql), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

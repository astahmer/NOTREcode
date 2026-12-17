import { layoutGet, LayoutStorageFailure, layoutSet } from '@notrecode/docklayout/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate, type Migration } from '@notrecode/storage'
import { Clock, Effect, PubSub, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type View,
  ViewMissing,
  ViewRefused,
  viewsCreate,
  viewsDisable,
  viewsEnable,
  viewsList,
  viewsRemove,
  viewsServed,
  ViewsStorageFailure,
  viewsSwitch,
  viewsUpdate,
  viewsWatch,
  Workspace,
} from './contracts.ts'
import { viewsUi } from './ui-metadata.ts'
import { Workspaces } from './workspace.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-views-workspace',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // One row per installation (VP3): the workspace as JSON, whether the active view takes the next layout a device
          // reads (`seed`), and the order the views had before they were parked.
          sql`CREATE TABLE views_workspace (id INTEGER PRIMARY KEY CHECK (id = 1), workspace TEXT NOT NULL, seed INTEGER NOT NULL, parked_order TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
          // The devices whose layout the views served while they were on: turning views off hands each the active view's layout.
          sql`CREATE TABLE views_devices (device TEXT PRIMARY KEY)`,
        ]),
      ),
    ),
  },
]

const Row = Schema.Struct({ workspace: Schema.String, seed: Schema.Number, parked_order: Schema.String, updated_at: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const DeviceRow = Schema.Struct({ device: Schema.String })
const decodeDeviceRows = Schema.decodeUnknownEffect(Schema.Array(DeviceRow))
const WorkspaceJson = Schema.fromJsonString(Workspace)
const decodeWorkspace = Schema.decodeUnknownEffect(WorkspaceJson)
const encodeWorkspace = Schema.encodeEffect(WorkspaceJson)
const OrderJson = Schema.fromJsonString(Schema.Array(Schema.String))
const decodeOrder = Schema.decodeUnknownEffect(OrderJson)
const encodeOrder = Schema.encodeEffect(OrderJson)

const storageFailure = (cause: { readonly message: string }) =>
  new ViewsStorageFailure({
    message: `the views could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database is writable and not locked by another process, then retry; the stored views are unchanged.',
  })

/** A views storage failure, as the docklayout operation it happened under reports one. */
const asLayoutFailure = (failure: ViewsStorageFailure) => new LayoutStorageFailure({ message: failure.message, hint: failure.hint })

/** Turning views off could not give a device the active view's layout: views are off, that device shows its own. */
const handBackFailure = (device: string, message: string) =>
  new ViewsStorageFailure({
    message: `views are off, but the device ${device} did not get the active view's layout: ${message}`,
    hint: 'Turn views on and off again (`notre views enable`, then `notre views disable`) to hand it over, or arrange that device by hand.',
  })

const missing = (id: string, parked: boolean) =>
  new ViewMissing({
    message: parked ? `the view ${id} is parked while views are off` : `no view is named ${id}`,
    hint: parked ? 'Turn views on with `notre views enable`, then switch to it.' : 'List the views with `notre views list` and use one of their ids.',
  })

/** What the plugin keeps per installation: the workspace and the two facts beside it. */
interface Stored {
  readonly workspace: Workspace
  /** The active view takes the layout the next device reads (views just turned on, or never arranged). */
  readonly seed: boolean
  /** The ids in the order they were listed before `views.disable` parked them, so `views.enable` puts them back so. */
  readonly order: ReadonlyArray<string>
  readonly updatedAt: number
}

const exposures = exposeTools({
  name: 'views',
  entries: [
    {
      _tag: 'Tool',
      operation: viewsList.id,
      cli: { path: ['views', 'list'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          'views {enabled|map:true=on,false=off} · showing {active}',
          { each: 'list', lines: ['{id}\t{name}\t{color}'] },
          { each: 'parked', lines: ['{id}\t{name}\t{color}\tparked'] },
        ],
      },
    },
    { _tag: 'Tool', operation: viewsCreate.id, cli: { path: ['views', 'create'], positional: ['name'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsUpdate.id, cli: { path: ['views', 'update'], positional: ['id'], capabilities: [] } },
    {
      _tag: 'Tool',
      operation: viewsSwitch.id,
      cli: { path: ['views', 'switch'], positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: ['showing {active}; a page open shows its layout at once'] },
    },
    { _tag: 'Tool', operation: viewsRemove.id, destructive: true, cli: { path: ['views', 'remove'], positional: ['id'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsEnable.id, cli: { path: ['views', 'enable'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsDisable.id, cli: { path: ['views', 'disable'], capabilities: [] } },
  ],
})

/**
 * Views over SQLite, one workspace per installation, and the layout each view keeps. The shell keeps reading and writing
 * its layout through `docklayout.get`/`set`: while views are on, `around` contributions answer them from the active
 * view's layout and write into it; with views off (or this plugin off) they pass through untouched, so docklayout knows
 * nothing about views (architecture rule 2).
 */
export const viewsPlugin = () =>
  definePlugin({
    id: 'views',
    version: '0.1.0',
    operations: viewsServed,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'views', migrations })
      const changes = yield* PubSub.unbounded<Workspace>()
      // Every read-modify-write of the row takes it: a layout save racing a switch lands in one view or the other, whole.
      const lock = yield* Semaphore.make(1)

      const read = Effect.gen(function* () {
        const rows = yield* sql`SELECT workspace, seed, parked_order, updated_at FROM views_workspace WHERE id = 1`.pipe(
          Effect.flatMap(decodeRows),
          Effect.mapError(storageFailure),
        )
        const row = rows[0]
        // Nothing stored yet: today's single layout as the one implicit view, which takes the next layout a device reads.
        if (row === undefined) return { workspace: Workspaces.initial(), seed: true, order: [], updatedAt: 0 } satisfies Stored
        const workspace = yield* decodeWorkspace(row.workspace).pipe(Effect.mapError(storageFailure))
        const order = yield* decodeOrder(row.parked_order).pipe(Effect.mapError(storageFailure))

        return { workspace, seed: row.seed === 1, order, updatedAt: row.updated_at } satisfies Stored
      })

      const write = (stored: Omit<Stored, 'updatedAt'>) =>
        Effect.gen(function* () {
          const text = yield* encodeWorkspace(stored.workspace).pipe(Effect.mapError(storageFailure))
          const order = yield* encodeOrder(stored.order).pipe(Effect.mapError(storageFailure))
          const updatedAt = yield* Clock.currentTimeMillis
          const seed = stored.seed ? 1 : 0
          yield* sql`INSERT INTO views_workspace (id, workspace, seed, parked_order, updated_at) VALUES (1, ${text}, ${seed}, ${order}, ${updatedAt})
            ON CONFLICT (id) DO UPDATE SET workspace = excluded.workspace, seed = excluded.seed, parked_order = excluded.parked_order, updated_at = excluded.updated_at`.pipe(
            Effect.mapError(storageFailure),
          )
          yield* PubSub.publish(changes, stored.workspace)

          return { ...stored, updatedAt } satisfies Stored
        })

      /**
       * One change under the lock: `step` answers the next stored state (`null`: nothing changes) and what the call
       * returns; the stored state after it comes back beside the result.
       */
      const change = <A, E>(step: (stored: Stored) => Effect.Effect<{ readonly next: Omit<Stored, 'updatedAt'> | null; readonly result: A }, E>) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const stored = yield* read
            const { next, result } = yield* step(stored)

            return { result, stored: next === null ? stored : yield* write(next) }
          }),
        )

      /** A change whose caller wants the result alone. */
      const changed = <A, E>(step: Parameters<typeof change<A, E>>[0]) => Effect.map(change(step), done => done.result)

      const remember = (device: string) => sql`INSERT OR IGNORE INTO views_devices (device) VALUES (${device})`.pipe(Effect.mapError(storageFailure))

      return [
        whenLoaded(exposures),
        contributeUi({ plugin: 'views', entries: viewsUi }),
        contribute(viewsList).impl({ name: 'sqlite', run: () => Effect.map(read, stored => stored.workspace) }),
        contribute(viewsWatch).impl({
          name: 'sqlite',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribed before the current workspace is read, so a change between the two is not lost (it may repeat).
                const subscription = yield* PubSub.subscribe(changes)
                const current = yield* read

                return Stream.concat(Stream.make(current.workspace), Stream.fromSubscription(subscription))
              }),
            ),
        }),
        contribute(viewsCreate).impl({
          name: 'sqlite',
          run: input =>
            changed(stored =>
              Effect.gen(function* () {
                if (!stored.workspace.enabled)
                  return yield* new ViewRefused({
                    message: 'views are off, so there is one layout and no other view to add',
                    hint: 'Turn views on with `notre views enable`, then add the view.',
                  })
                const view = Workspaces.newView(stored.workspace, input)
                const workspace = {
                  ...stored.workspace,
                  list: [...stored.workspace.list, view],
                  active: input.activate === true ? view.id : stored.workspace.active,
                }

                return { next: { ...stored, workspace }, result: view }
              }),
            ),
        }),
        contribute(viewsUpdate).impl({
          name: 'sqlite',
          run: input =>
            changed(stored =>
              Effect.gen(function* () {
                const found = Workspaces.find(stored.workspace, input.id)
                if (found === undefined) return yield* missing(input.id, false)
                const { id: _id, ...fields } = input
                const view: View = { ...found, ...fields }

                return { next: { ...stored, workspace: Workspaces.replace(stored.workspace, view) }, result: view }
              }),
            ),
        }),
        contribute(viewsSwitch).impl({
          name: 'sqlite',
          run: input =>
            changed(stored =>
              Effect.gen(function* () {
                if (!stored.workspace.list.some(view => view.id === input.id))
                  return yield* missing(
                    input.id,
                    stored.workspace.parked.some(view => view.id === input.id),
                  )
                if (stored.workspace.active === input.id) return { next: null, result: stored.workspace }
                const workspace = { ...stored.workspace, active: input.id }

                return { next: { ...stored, workspace }, result: workspace }
              }),
            ),
        }),
        contribute(viewsRemove).impl({
          name: 'sqlite',
          run: input =>
            changed(stored =>
              Effect.gen(function* () {
                const view = Workspaces.find(stored.workspace, input.id)
                if (view === undefined) return yield* missing(input.id, false)
                const listed = stored.workspace.list.some(each => each.id === input.id)
                if (listed && stored.workspace.list.length === 1)
                  return yield* new ViewRefused({
                    message: `${view.name} is the last view: there is always one`,
                    hint: 'Add another view first (`notre views create <name>`), or turn views off with `notre views disable`.',
                  })
                // Without `confirm: true` the call is a preview: it names the view and changes nothing (golden rule 17).
                const removed = input.confirm === true

                return { next: removed ? { ...stored, workspace: Workspaces.without(stored.workspace, input.id) } : null, result: { view, removed } }
              }),
            ),
        }),
        contribute(viewsEnable).impl({
          name: 'sqlite',
          run: () =>
            changed(stored => {
              if (stored.workspace.enabled) return Effect.succeed({ next: null, result: stored.workspace })
              const workspace = Workspaces.restored(stored.workspace, stored.order)
              // The single layout a person kept arranging while views were off is the active view's again.
              return Effect.succeed({ next: { workspace, seed: true, order: [] }, result: workspace })
            }),
        }),
        contribute(viewsDisable).impl({
          name: 'sqlite',
          run: () =>
            Effect.gen(function* () {
              const workspace = yield* changed(stored => {
                if (!stored.workspace.enabled) return Effect.succeed({ next: null, result: null })
                const parked = Workspaces.parked(stored.workspace)
                const order = stored.workspace.list.map(view => view.id)
                return Effect.succeed({ next: { workspace: parked, seed: false, order }, result: parked })
              })
              if (workspace === null) return (yield* read).workspace
              // The active view's layout becomes each device's single layout (VP6). Views are off now, so these saves go
              // straight to docklayout; a device the views never served keeps its own.
              const layout = Workspaces.active(workspace).layout
              const devices = yield* sql`SELECT device FROM views_devices ORDER BY device`.pipe(
                Effect.flatMap(decodeDeviceRows),
                Effect.mapError(storageFailure),
              )
              if (layout !== null) {
                const kernel = yield* Kernel
                yield* Effect.forEach(
                  devices,
                  row =>
                    kernel.invoke(layoutSet, { device: row.device, document: layout }).pipe(
                      Effect.catchTags({
                        LayoutStorageFailure: failure => Effect.fail(handBackFailure(row.device, failure.message)),
                        LayoutDocumentInvalid: failure => Effect.fail(handBackFailure(row.device, failure.message)),
                      }),
                    ),
                  { discard: true },
                )
              }
              yield* sql`DELETE FROM views_devices`.pipe(Effect.mapError(storageFailure))

              return workspace
            }),
        }),
        // docklayout.get while views are on: the active view's layout. A view never arranged takes the device's own (the
        // layout a person had when views were turned on) and keeps it from then on.
        whenLoaded(
          contribute(layoutGet).around({
            name: 'active-view',
            wrap: next => input =>
              Effect.gen(function* () {
                const stored = yield* read.pipe(Effect.mapError(asLayoutFailure))
                if (!stored.workspace.enabled) return yield* next(input)
                yield* remember(input.device).pipe(Effect.mapError(asLayoutFailure))
                if (!stored.seed) return { document: Workspaces.active(stored.workspace).layout, updatedAt: stored.updatedAt }
                const own = yield* next(input)
                const seeded = yield* change(current => {
                  if (!current.seed || !current.workspace.enabled) return Effect.succeed({ next: null, result: undefined })
                  const view = Workspaces.active(current.workspace)
                  const workspace = Workspaces.replace(current.workspace, { ...view, layout: own.document ?? view.layout })
                  return Effect.succeed({ next: { ...current, workspace, seed: false }, result: undefined })
                }).pipe(Effect.mapError(asLayoutFailure))

                return { document: Workspaces.active(seeded.stored.workspace).layout, updatedAt: seeded.stored.updatedAt }
              }),
          }),
        ),
        // docklayout.set while views are on: the layout goes into the active view, and the device's own stays as it was.
        whenLoaded(
          contribute(layoutSet).around({
            name: 'active-view',
            wrap: next => input =>
              Effect.gen(function* () {
                const saved = yield* change(current => {
                  if (!current.workspace.enabled) return Effect.succeed({ next: null, result: false })
                  const view = Workspaces.active(current.workspace)
                  const workspace = Workspaces.replace(current.workspace, { ...view, layout: input.document })
                  return Effect.succeed({ next: { ...current, workspace, seed: false }, result: true })
                }).pipe(Effect.mapError(asLayoutFailure))
                if (!saved.result) return yield* next(input)
                yield* remember(input.device).pipe(Effect.mapError(asLayoutFailure))

                return { updatedAt: saved.stored.updatedAt }
              }),
          }),
        ),
      ]
    }),
  })

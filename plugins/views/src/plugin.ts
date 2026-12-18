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
  viewsDevicesList,
  viewsDevicesSet,
  viewsDisable,
  viewsEnable,
  viewsList,
  viewsMove,
  viewsOperations,
  viewsPresetsApply,
  viewsPresetsExport,
  viewsPresetsGet,
  viewsPresetsImport,
  viewsPresetsList,
  viewsPresetsRemove,
  viewsPresetsSave,
  viewsRemove,
  ViewsStorageFailure,
  viewsSwitch,
  viewsUpdate,
  viewsWatch,
  Workspace,
  WorkspaceArrangement,
  WorkspacePresetFile,
  WorkspacePresetInvalid,
  WorkspacePresetMissing,
  WorkspacePresets,
} from './contracts.ts'
import { Presets } from './presets.ts'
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
  {
    id: '002-views-presets',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      // Workspace presets (VP5), per installation: the arrangement as JSON under its name.
      Effect.asVoid(sql`CREATE TABLE views_presets (name TEXT PRIMARY KEY, workspace TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
    ),
  },
  {
    id: '003-views-devices-off',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // The revision `views.watch` answers: it moves when a views change replaces the layout a device reads.
          sql`ALTER TABLE views_workspace ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
          // The devices that turned views off for themselves (VP3): their layout passes through to docklayout untouched.
          sql`CREATE TABLE views_devices_off (device TEXT PRIMARY KEY)`,
        ]),
      ),
    ),
  },
]

const Row = Schema.Struct({
  workspace: Schema.String,
  seed: Schema.Number,
  parked_order: Schema.String,
  updated_at: Schema.Number,
  revision: Schema.Number,
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const DeviceRow = Schema.Struct({ device: Schema.String })
const decodeDeviceRows = Schema.decodeUnknownEffect(Schema.Array(DeviceRow))
const WorkspaceJson = Schema.fromJsonString(Workspace)
const decodeWorkspace = Schema.decodeUnknownEffect(WorkspaceJson)
const encodeWorkspace = Schema.encodeEffect(WorkspaceJson)
const PresetRow = Schema.Struct({ name: Schema.String, workspace: Schema.String, updated_at: Schema.Number })
const decodePresetRows = Schema.decodeUnknownEffect(Schema.Array(PresetRow))
const ArrangementJson = Schema.fromJsonString(WorkspaceArrangement)
const decodeArrangement = Schema.decodeUnknownEffect(ArrangementJson)
const encodeArrangement = Schema.encodeEffect(ArrangementJson)
const decodePresetFile = Schema.decodeUnknownEffect(WorkspacePresetFile)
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

const presetMissing = (name: string) =>
  new WorkspacePresetMissing({
    message: `no workspace preset is named ${name}`,
    hint: 'List the saved presets with `notre views presets list`, or save the current screen under this name with `notre views presets save <name>`.',
  })

const presetInvalid = (message: string) =>
  new WorkspacePresetInvalid({
    message: `the file is not a workspace preset: ${message}`,
    hint: 'Import a file `notre views presets export <name>` wrote, unchanged (`format: notrecode.views.preset`, `version: 1`); nothing was saved.',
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
  /** Moves when a views change replaces the layout a device reads; `views.watch` answers it. */
  readonly revision: number
}

/** What a change stores: the stamps (`updatedAt`, `revision`) are the write's own. */
type Next = Omit<Stored, 'updatedAt' | 'revision'>

/**
 * One step of a change: the next stored state (`null`: nothing changes), what the call returns, and whether the change
 * replaces the layout a device reads (a switch, a preset, views on or off), which moves the revision.
 */
interface Step<A> {
  readonly next: Next | null
  readonly result: A
  readonly replaced?: boolean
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
    {
      _tag: 'Tool',
      operation: viewsMove.id,
      cli: { path: ['views', 'move'], positional: ['id', 'to'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: 'list', lines: ['{id}\t{name}'] }] },
    },
    { _tag: 'Tool', operation: viewsRemove.id, destructive: true, cli: { path: ['views', 'remove'], positional: ['id'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsEnable.id, cli: { path: ['views', 'enable'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsDisable.id, cli: { path: ['views', 'disable'], capabilities: [] } },
    {
      _tag: 'Tool',
      operation: viewsDevicesList.id,
      cli: { path: ['views', 'devices', 'list'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['views {enabled|map:true=on,false=off} for this installation', { each: 'devices', lines: ['{device}\tviews {views}'] }],
      },
    },
    {
      _tag: 'Tool',
      operation: viewsDevicesSet.id,
      cli: { path: ['views', 'devices', 'set'], positional: ['device', 'views'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{device}: views {views}, {shown|map:true=view bar shown,false=its own single layout}'] },
    },
    {
      _tag: 'Tool',
      operation: viewsPresetsList.id,
      cli: { path: ['views', 'presets', 'list'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [{ each: 'presets', lines: ['{name}\t{views} views\tviews {enabled|map:true=on,false=off}\t{updatedAt|time}'] }],
      },
    },
    { _tag: 'Tool', operation: viewsPresetsGet.id, cli: { path: ['views', 'presets', 'get'], positional: ['name'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsPresetsSave.id, cli: { path: ['views', 'presets', 'save'], positional: ['name'], capabilities: [] } },
    {
      _tag: 'Tool',
      operation: viewsPresetsApply.id,
      cli: { path: ['views', 'presets', 'apply'], positional: ['name'], capabilities: [] },
      render: { _tag: 'Text', lines: ['showing {active}, views {enabled|map:true=on,false=off}; `notre views presets apply "<previous>"` undoes it'] },
    },
    {
      _tag: 'Tool',
      operation: viewsPresetsRemove.id,
      destructive: true,
      cli: { path: ['views', 'presets', 'remove'], positional: ['name'], capabilities: [] },
    },
    { _tag: 'Tool', operation: viewsPresetsExport.id, cli: { path: ['views', 'presets', 'export'], positional: ['name'], capabilities: [] } },
    { _tag: 'Tool', operation: viewsPresetsImport.id, cli: { path: ['views', 'presets', 'import'], capabilities: [] } },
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
    operations: viewsOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'views', migrations })
      const changes = yield* PubSub.unbounded<{ readonly workspace: Workspace; readonly revision: number }>()
      // Every read-modify-write of the row takes it: a layout save racing a switch lands in one view or the other, whole.
      const lock = yield* Semaphore.make(1)

      const read = Effect.gen(function* () {
        const rows = yield* sql`SELECT workspace, seed, parked_order, updated_at, revision FROM views_workspace WHERE id = 1`.pipe(
          Effect.flatMap(decodeRows),
          Effect.mapError(storageFailure),
        )
        const row = rows[0]
        // Nothing stored yet: today's single layout as the one implicit view, which takes the next layout a device reads.
        if (row === undefined) return { workspace: Workspaces.initial(), seed: true, order: [], updatedAt: 0, revision: 0 } satisfies Stored
        const workspace = yield* decodeWorkspace(row.workspace).pipe(Effect.mapError(storageFailure))
        const order = yield* decodeOrder(row.parked_order).pipe(Effect.mapError(storageFailure))

        return { workspace, seed: row.seed === 1, order, updatedAt: row.updated_at, revision: row.revision } satisfies Stored
      })

      const write = (stored: Next, revision: number) =>
        Effect.gen(function* () {
          const text = yield* encodeWorkspace(stored.workspace).pipe(Effect.mapError(storageFailure))
          const order = yield* encodeOrder(stored.order).pipe(Effect.mapError(storageFailure))
          const updatedAt = yield* Clock.currentTimeMillis
          const seed = stored.seed ? 1 : 0
          yield* sql`INSERT INTO views_workspace (id, workspace, seed, parked_order, updated_at, revision) VALUES (1, ${text}, ${seed}, ${order}, ${updatedAt}, ${revision})
            ON CONFLICT (id) DO UPDATE SET workspace = excluded.workspace, seed = excluded.seed, parked_order = excluded.parked_order, updated_at = excluded.updated_at, revision = excluded.revision`.pipe(
            Effect.mapError(storageFailure),
          )
          yield* PubSub.publish(changes, { workspace: stored.workspace, revision })

          return { ...stored, updatedAt, revision } satisfies Stored
        })

      /** One change under the lock: `step` answers a `Step`; the stored state after it comes back beside the result. */
      const change = <A, E>(step: (stored: Stored) => Effect.Effect<Step<A>, E>) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const stored = yield* read
            const { next, result, replaced } = yield* step(stored)

            return { result, stored: next === null ? stored : yield* write(next, stored.revision + (replaced === true ? 1 : 0)) }
          }),
        )

      /** A change whose caller wants the result alone. */
      const changed = <A, E>(step: Parameters<typeof change<A, E>>[0]) => Effect.map(change(step), done => done.result)

      const devicesOff = sql`SELECT device FROM views_devices_off ORDER BY device`.pipe(
        Effect.flatMap(decodeDeviceRows),
        Effect.map(rows => rows.map(row => row.device)),
        Effect.mapError(storageFailure),
      )

      /** Whether views show on `device`: the installation's switch, unless that device turned them off (VP3). */
      const shownOn = (workspace: Workspace, device: string | undefined) =>
        !workspace.enabled || device === undefined ? Effect.succeed(workspace.enabled) : Effect.map(devicesOff, off => !off.includes(device))

      const remember = (device: string) => sql`INSERT OR IGNORE INTO views_devices (device) VALUES (${device})`.pipe(Effect.mapError(storageFailure))

      /**
       * Views just turned off (VP6): the active view's layout becomes the single layout of each device the views served.
       * Views are off now, so these saves go straight to docklayout; a device the views never served keeps its own. The
       * devices stay known, so a preset applied later with views off reaches them too.
       */
      const handBack = (workspace: Workspace) =>
        Effect.gen(function* () {
          const layout = Workspaces.active(workspace).layout
          if (layout === null) return
          // A device that turned views off kept its own layout all along: it keeps it.
          const devices = yield* sql`SELECT device FROM views_devices WHERE device NOT IN (SELECT device FROM views_devices_off) ORDER BY device`.pipe(
            Effect.flatMap(decodeDeviceRows),
            Effect.mapError(storageFailure),
          )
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
        })

      const presets = sql`SELECT name, workspace, updated_at FROM views_presets ORDER BY updated_at DESC, name ASC`.pipe(
        Effect.flatMap(decodePresetRows),
        Effect.mapError(storageFailure),
      )

      const preset = (name: string) =>
        Effect.gen(function* () {
          const rows = yield* sql`SELECT name, workspace, updated_at FROM views_presets WHERE name = ${name}`.pipe(
            Effect.flatMap(decodePresetRows),
            Effect.mapError(storageFailure),
          )
          const row = rows[0]
          if (row === undefined) return yield* presetMissing(name)
          const workspace = yield* decodeArrangement(row.workspace).pipe(Effect.mapError(storageFailure))

          return { name: row.name, workspace, updatedAt: row.updated_at }
        })

      const savePreset = (name: string, arrangement: WorkspaceArrangement) =>
        Effect.gen(function* () {
          const text = yield* encodeArrangement(arrangement).pipe(Effect.mapError(storageFailure))
          const updatedAt = yield* Clock.currentTimeMillis
          yield* sql`INSERT INTO views_presets (name, workspace, updated_at) VALUES (${name}, ${text}, ${updatedAt})
            ON CONFLICT (name) DO UPDATE SET workspace = excluded.workspace, updated_at = excluded.updated_at`.pipe(Effect.mapError(storageFailure))

          return Presets.summaryOf(name, arrangement, updatedAt)
        })

      return [
        whenLoaded(exposures),
        contributeUi({ plugin: 'views', entries: viewsUi }),
        contribute(viewsList).impl({ name: 'sqlite', run: () => Effect.map(read, stored => stored.workspace) }),
        contribute(viewsWatch).impl({
          name: 'sqlite',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribed before the current workspace is read, so a change between the two is not lost (it may repeat).
                const subscription = yield* PubSub.subscribe(changes)
                const current = yield* read

                return Stream.concat(Stream.make({ workspace: current.workspace, revision: current.revision }), Stream.fromSubscription(subscription)).pipe(
                  Stream.mapEffect(frame => Effect.map(shownOn(frame.workspace, input.device), shown => ({ ...frame, shown }))),
                )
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

                return { next: { ...stored, workspace }, result: view, replaced: input.activate === true }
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
                const view: View = Workspaces.withScope({ ...found, ...fields })
                // A new project scope on the view shown changes the layout a page reads, so it reloads.
                const replaced = stored.workspace.active === view.id && view.projectScope !== found.projectScope

                return { next: { ...stored, workspace: Workspaces.replace(stored.workspace, view) }, result: view, replaced }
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

                return { next: { ...stored, workspace }, result: workspace, replaced: true }
              }),
            ),
        }),
        contribute(viewsMove).impl({
          name: 'sqlite',
          run: input =>
            changed(stored =>
              Effect.gen(function* () {
                if (!stored.workspace.list.some(view => view.id === input.id))
                  return yield* missing(
                    input.id,
                    stored.workspace.parked.some(view => view.id === input.id),
                  )
                const workspace = Workspaces.moved(stored.workspace, input.id, input.to)
                const same = workspace.list.every((view, index) => view.id === stored.workspace.list[index]?.id)

                // Only the order changes: the layout a page reads stays, so the revision does not move.
                return { next: same ? null : { ...stored, workspace }, result: workspace }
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
                const workspace = Workspaces.without(stored.workspace, input.id)

                return {
                  next: removed ? { ...stored, workspace } : null,
                  result: { view, removed },
                  replaced: workspace.active !== stored.workspace.active,
                }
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
              return Effect.succeed({ next: { workspace, seed: true, order: [] }, result: workspace, replaced: true })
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
                return Effect.succeed({ next: { workspace: parked, seed: false, order }, result: parked, replaced: true })
              })
              if (workspace === null) return (yield* read).workspace
              yield* handBack(workspace)

              return workspace
            }),
        }),
        contribute(viewsDevicesList).impl({
          name: 'sqlite',
          run: () =>
            Effect.gen(function* () {
              const stored = yield* read
              const off = yield* devicesOff

              return { enabled: stored.workspace.enabled, devices: off.map(device => ({ device, views: 'off' as const, shown: false })) }
            }),
        }),
        contribute(viewsDevicesSet).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const done = yield* change(stored =>
                Effect.gen(function* () {
                  const wasOff = (yield* devicesOff).includes(input.device)
                  const off = input.views === 'off'
                  if (wasOff === off) return { next: null, result: undefined }
                  yield* (
                    off
                      ? sql`INSERT OR IGNORE INTO views_devices_off (device) VALUES (${input.device})`
                      : sql`DELETE FROM views_devices_off WHERE device = ${input.device}`
                  ).pipe(Effect.mapError(storageFailure))

                  // The workspace is unchanged, but that device now reads another layout: the revision moves, its page reloads.
                  return { next: stored, result: undefined, replaced: true }
                }),
              )

              return { device: input.device, views: input.views, shown: yield* shownOn(done.stored.workspace, input.device) }
            }),
        }),
        contribute(viewsPresetsList).impl({
          name: 'sqlite',
          run: () =>
            Effect.gen(function* () {
              const rows = yield* presets
              const summaries = yield* Effect.forEach(rows, row =>
                Effect.map(decodeArrangement(row.workspace).pipe(Effect.mapError(storageFailure)), arrangement =>
                  Presets.summaryOf(row.name, arrangement, row.updated_at),
                ),
              )

              return { presets: summaries }
            }),
        }),
        contribute(viewsPresetsGet).impl({ name: 'sqlite', run: input => preset(input.name) }),
        contribute(viewsPresetsSave).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const arrangement = input.workspace ?? (yield* Effect.map(read, stored => Presets.arrangementOf(stored.workspace, stored.order)))
              return yield* savePreset(input.name, arrangement)
            }),
        }),
        contribute(viewsPresetsApply).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const applied = yield* change(stored =>
                Effect.gen(function* () {
                  const chosen = yield* preset(input.name)
                  // The screen it replaces is the preset `<previous>`: applying that undoes this, and applying it again redoes it.
                  yield* savePreset(WorkspacePresets.previous, Presets.arrangementOf(stored.workspace, stored.order))
                  const { workspace, order } = Presets.workspaceOf(chosen.workspace)
                  // A view never arranged takes the layout the next device reads, as when views are turned on.
                  const seed = workspace.enabled && Workspaces.active(workspace).layout === null

                  return { next: { workspace, seed, order }, result: undefined, replaced: true }
                }),
              )
              // Views off after it: the preset's active view's layout is each device's single layout, as `views.disable` leaves it.
              if (!applied.stored.workspace.enabled) yield* handBack(applied.stored.workspace)

              return applied.stored.workspace
            }),
        }),
        contribute(viewsPresetsRemove).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const found = yield* preset(input.name)
              const summary = Presets.summaryOf(found.name, found.workspace, found.updatedAt)
              // Without `confirm: true` the call is a preview: it names the preset and changes nothing (golden rule 17).
              if (input.confirm !== true) return { preset: summary, removed: false }
              yield* sql`DELETE FROM views_presets WHERE name = ${input.name}`.pipe(Effect.mapError(storageFailure))

              return { preset: summary, removed: true }
            }),
        }),
        contribute(viewsPresetsExport).impl({
          name: 'sqlite',
          run: input =>
            Effect.map(preset(input.name), found => ({
              file: { format: 'notrecode.views.preset' as const, version: 1 as const, name: found.name, workspace: found.workspace },
            })),
        }),
        contribute(viewsPresetsImport).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const file = yield* decodePresetFile(input.file).pipe(Effect.mapError(error => presetInvalid(error.message)))
              return yield* savePreset(input.name ?? file.name, file.workspace)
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
                if (!(yield* shownOn(stored.workspace, input.device).pipe(Effect.mapError(asLayoutFailure)))) return yield* next(input)
                yield* remember(input.device).pipe(Effect.mapError(asLayoutFailure))
                if (!stored.seed) return { document: Workspaces.active(stored.workspace).layout, updatedAt: stored.updatedAt }
                const own = yield* next(input)
                const seeded = yield* change(current => {
                  if (!current.seed || !current.workspace.enabled) return Effect.succeed({ next: null, result: undefined })
                  const view = Workspaces.active(current.workspace)
                  const workspace = Workspaces.replace(
                    current.workspace,
                    Workspaces.withScope({
                      ...view,
                      layout: own.document ?? view.layout,
                      // Scoped on either side wins: the view set from a channel, or the device's layout from its page.
                      projectScope: view.projectScope || (own.document?.layout.projectScope ?? false),
                    }),
                  )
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
                const saved = yield* change(current =>
                  Effect.gen(function* () {
                    if (!(yield* shownOn(current.workspace, input.device))) return { next: null, result: false }
                    const view = Workspaces.active(current.workspace)
                    // The page's own project-scope switch lives in the layout; the view reports what its layout says.
                    const workspace = Workspaces.replace(current.workspace, {
                      ...view,
                      layout: input.document,
                      projectScope: input.document.layout.projectScope ?? false,
                    })

                    return { next: { ...current, workspace, seed: false }, result: true }
                  }),
                ).pipe(Effect.mapError(asLayoutFailure))
                if (!saved.result) return yield* next(input)
                yield* remember(input.device).pipe(Effect.mapError(asLayoutFailure))

                return { updatedAt: saved.stored.updatedAt }
              }),
          }),
        ),
      ]
    }),
  })

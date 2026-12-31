import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate, type Migration } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  LayoutDocumentMissing,
  layoutGet,
  layoutReset,
  layoutSet,
  layoutOperations,
  LayoutPresetMissing,
  layoutPresetsGet,
  layoutPresetsApply,
  layoutPresetsList,
  layoutPresetsRemove,
  layoutPresetsSave,
  LayoutStorageFailure,
} from '@notrecode/runtime-contracts/layout-operations'
import { LayoutDocument, Documents, Layouts, type PresetShape } from '@notrecode/runtime-contracts/layout'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-docklayout-layouts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE docklayout_documents (device TEXT PRIMARY KEY, document TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
          sql`CREATE TABLE docklayout_presets (name TEXT PRIMARY KEY, document TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
        ]),
      ),
    ),
  },
  {
    // The package was `@notrecode/layout` (tables `layout_*`) until 2026-11-25; carry its saved layouts and presets over.
    id: '002-docklayout-from-layout',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        const tables = yield* sql<{
          readonly name: string
        }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('layout_documents', 'layout_presets')`
        const names = new Set(tables.map(table => table.name))
        if (names.has('layout_documents'))
          yield* sql`INSERT OR IGNORE INTO docklayout_documents (device, document, updated_at) SELECT device, document, updated_at FROM layout_documents`
        if (names.has('layout_presets'))
          yield* sql`INSERT OR IGNORE INTO docklayout_presets (name, document, updated_at) SELECT name, document, updated_at FROM layout_presets`
      }),
    ),
  },
  {
    // A save names the revision it was made on and its own id: one made on an older layout (another tab's) is not applied.
    id: '003-docklayout-revision',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE docklayout_documents ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE docklayout_documents ADD COLUMN save_id TEXT`,
        ]),
      ),
    ),
  },
]

const Row = Schema.Struct({ document: Schema.String, updated_at: Schema.Number })
const DeviceLayoutRow = Schema.Struct({ document: Schema.String, updated_at: Schema.Number, revision: Schema.Number, save_id: Schema.NullOr(Schema.String) })
const Written = Schema.Struct({ updated_at: Schema.Number, revision: Schema.Number })
const decodeDeviceLayoutRows = Schema.decodeUnknownEffect(Schema.Array(DeviceLayoutRow))
const decodeWritten = Schema.decodeUnknownEffect(Schema.Array(Written))
const PresetRow = Schema.Struct({ name: Schema.String, document: Schema.String, updated_at: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodePresetRows = Schema.decodeUnknownEffect(Schema.Array(PresetRow))
const encodeDocument = Schema.encodeEffect(Schema.fromJsonString(LayoutDocument))
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const storageFailure = (cause: { readonly message: string }) =>
  new LayoutStorageFailure({
    message: `the layout documents could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database is writable and not locked by another process, then retry; the stored layouts are unchanged.',
  })

/** Stored text goes back through the versioned decoder, so an old layout is migrated on read. */
const readDocument = (text: string) => parseJson(text).pipe(Effect.flatMap(Documents.decodeDocument))

/** A preset holds the arrangement alone, not the name of the preset a device's layout showed. */
const arrangementOf = (document: LayoutDocument): LayoutDocument => ({ version: document.version, layout: document.layout, states: document.states })

const countPanels = (document: LayoutDocument) => Object.keys(document.layout.panels).length

/** The docks a layout fills and its main area's groups: the layouts menu's small map of each row. */
const shapeOf = (document: LayoutDocument): PresetShape => {
  const layout = document.layout
  const docks = Layouts.docksOf(layout)
  const bottom = Layouts.bottomOf(layout)
  const filled = (dock: { readonly group: string | null; readonly collapsed: boolean }) => dock.group !== null && !dock.collapsed
  return { left: filled(docks.left), right: filled(docks.right), bottom: filled(bottom), main: Math.max(1, Layouts.mainGroups(layout).length) }
}

const DeviceRow = Schema.Struct({ device: Schema.String, document: Schema.String })
const decodeDeviceRows = Schema.decodeUnknownEffect(Schema.Array(DeviceRow))

const nothingSaved = (device: string | undefined) =>
  new LayoutDocumentMissing({
    message: device === undefined ? 'no device has saved a panel layout yet' : `the device ${device} has saved no panel layout yet`,
    hint: 'Open the web app and arrange its panels (they are saved as you go), then save or switch again; or pass a document.',
  })

const exposures = exposeTools({
  name: 'docklayout',
  entries: [
    { _tag: 'Tool', operation: layoutGet.id, cli: { path: ['docklayout', 'get'], capabilities: [] } },
    { _tag: 'Tool', operation: layoutSet.id, cli: { path: ['docklayout', 'set'], capabilities: [] } },
    { _tag: 'Tool', operation: layoutReset.id, destructive: true, cli: { path: ['docklayout', 'reset'], capabilities: [] } },
    {
      _tag: 'Tool',
      operation: layoutPresetsList.id,
      cli: { path: ['docklayout', 'presets', 'list'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: 'presets', lines: ['{name}\t{panels} panels\t{updatedAt|time}'] }] },
    },
    { _tag: 'Tool', operation: layoutPresetsGet.id, cli: { path: ['docklayout', 'presets', 'get'], positional: ['name'], capabilities: [] } },
    { _tag: 'Tool', operation: layoutPresetsSave.id, cli: { path: ['docklayout', 'presets', 'save'], positional: ['name'], capabilities: [] } },
    {
      _tag: 'Tool',
      operation: layoutPresetsApply.id,
      cli: { path: ['docklayout', 'presets', 'apply'], positional: ['name'], capabilities: [] },
      render: { _tag: 'Text', lines: ['device {device} is on the preset; a page open there shows it when it next loads'] },
    },
    {
      _tag: 'Tool',
      operation: layoutPresetsRemove.id,
      destructive: true,
      cli: { path: ['docklayout', 'presets', 'remove'], positional: ['name'], capabilities: [] },
    },
  ],
})

/** Layout documents per device and named presets over SQLite. */
export const layoutPlugin = () =>
  definePlugin({
    id: 'docklayout',
    version: '0.1.0',
    operations: layoutOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'docklayout', migrations })

      /** The layout `device` saved, or the one any device saved last: what "the current layout" means off the page. */
      const savedLayout = (device: string | undefined) =>
        Effect.gen(function* () {
          const query =
            device === undefined
              ? sql`SELECT device, document FROM docklayout_documents ORDER BY updated_at DESC LIMIT 1`
              : sql`SELECT device, document FROM docklayout_documents WHERE device = ${device}`
          const rows = yield* query.pipe(Effect.flatMap(decodeDeviceRows), Effect.mapError(storageFailure))
          const row = rows[0]
          if (row === undefined) return yield* nothingSaved(device)
          const document = yield* readDocument(row.document).pipe(Effect.mapError(storageFailure))

          return { device: row.device, document }
        })

      const presetSummaries = sql`SELECT name, document, updated_at FROM docklayout_presets ORDER BY updated_at DESC, name ASC`.pipe(
        Effect.flatMap(decodePresetRows),
        Effect.mapError(storageFailure),
        Effect.flatMap(rows =>
          Effect.forEach(rows, row =>
            readDocument(row.document).pipe(
              Effect.map(document => [{ name: row.name, panels: countPanels(document), shape: shapeOf(document), updatedAt: row.updated_at }]),
              // A preset an older or newer build cannot read is skipped from the list, not fatal to it.
              Effect.orElseSucceed(() => []),
            ),
          ),
        ),
        Effect.map(rows => ({ presets: rows.flat() })),
      )

      return [
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        whenLoaded(exposures),
        contribute(layoutGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const rows = yield* sql`SELECT document, updated_at, revision, save_id FROM docklayout_documents WHERE device = ${input.device}`.pipe(
                Effect.flatMap(decodeDeviceLayoutRows),
                Effect.mapError(storageFailure),
              )
              const row = rows[0]
              if (row === undefined) return { document: null, updatedAt: null, revision: 0, saveId: null }
              // A stored layout this build cannot read reads as none: the client shows its default and the next save replaces it.
              const document = yield* readDocument(row.document).pipe(Effect.orElseSucceed(() => null))

              return { document, updatedAt: row.updated_at, revision: row.revision, saveId: row.save_id }
            }),
        }),
        contribute(layoutSet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const text = yield* encodeDocument(input.document).pipe(Effect.mapError(storageFailure))
              const updatedAt = yield* Clock.currentTimeMillis
              // One statement decides and writes: a save made on `base` replaces the stored layout only while it is still at
              // that revision, so two tabs of one device never overwrite each other's newer arrangement with an older one.
              const unconditional = input.base === undefined ? 1 : 0
              const written = yield* sql`INSERT INTO docklayout_documents (device, document, updated_at, revision, save_id)
                VALUES (${input.device}, ${text}, ${updatedAt}, 1, ${input.saveId ?? null})
                ON CONFLICT (device) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at,
                  revision = docklayout_documents.revision + 1, save_id = excluded.save_id
                WHERE ${unconditional} = 1 OR docklayout_documents.revision = ${input.base ?? -1}
                RETURNING updated_at, revision`.pipe(Effect.flatMap(decodeWritten), Effect.mapError(storageFailure))
              const applied = written[0]
              if (applied !== undefined) return { updatedAt: applied.updated_at, revision: applied.revision, applied: true }
              const stored = yield* sql`SELECT updated_at, revision FROM docklayout_documents WHERE device = ${input.device}`.pipe(
                Effect.flatMap(decodeWritten),
                Effect.mapError(storageFailure),
              )

              return { updatedAt: stored[0]?.updated_at ?? updatedAt, revision: stored[0]?.revision ?? 0, applied: false }
            }),
        }),
        contribute(layoutReset).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            sql`DELETE FROM docklayout_documents WHERE device = ${input.device} RETURNING device`.pipe(
              Effect.map(rows => ({ removed: rows.length > 0 })),
              Effect.mapError(storageFailure),
            ),
        }),
        contribute(layoutPresetsList).impl({ name: 'sqlite', strength: 'default', run: () => presetSummaries }),
        contribute(layoutPresetsGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const rows = yield* sql`SELECT name, document, updated_at FROM docklayout_presets WHERE name = ${input.name}`.pipe(
                Effect.flatMap(decodePresetRows),
                Effect.mapError(storageFailure),
              )
              const row = rows[0]
              if (row === undefined)
                return yield* new LayoutPresetMissing({
                  message: `no layout is named ${input.name}`,
                  hint: 'List the saved presets with `notre docklayout presets list`, or save the current layout under this name first.',
                })
              const document = yield* readDocument(row.document).pipe(Effect.mapError(storageFailure))

              return { name: row.name, document, updatedAt: row.updated_at }
            }),
        }),
        contribute(layoutPresetsSave).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const document = arrangementOf(input.document ?? (yield* savedLayout(input.device)).document)
              const text = yield* encodeDocument(document).pipe(Effect.mapError(storageFailure))
              const updatedAt = yield* Clock.currentTimeMillis
              yield* sql`INSERT INTO docklayout_presets (name, document, updated_at) VALUES (${input.name}, ${text}, ${updatedAt})
                ON CONFLICT (name) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at`.pipe(Effect.mapError(storageFailure))

              return { name: input.name, panels: countPanels(document), shape: shapeOf(document), updatedAt }
            }),
        }),
        contribute(layoutPresetsApply).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const preset = yield* sql`SELECT document, updated_at FROM docklayout_presets WHERE name = ${input.name}`.pipe(
                Effect.flatMap(decodeRows),
                Effect.mapError(storageFailure),
              )
              const row = preset[0]
              if (row === undefined)
                return yield* new LayoutPresetMissing({
                  message: `no layout is named ${input.name}`,
                  hint: 'List the saved presets with `notre docklayout presets list`, or save the current layout under this name first.',
                })
              const device = input.device ?? (yield* savedLayout(undefined)).device
              const updatedAt = yield* Clock.currentTimeMillis
              // The device's layout names the preset it shows, so the page's layout chip reads it after the switch.
              const document = yield* readDocument(row.document).pipe(
                Effect.flatMap(read => encodeDocument({ ...read, preset: input.name })),
                Effect.mapError(storageFailure),
              )
              // A switch is a write like any save: a page's save made on the layout before it is not applied over it.
              yield* sql`INSERT INTO docklayout_documents (device, document, updated_at, revision, save_id) VALUES (${device}, ${document}, ${updatedAt}, 1, NULL)
                ON CONFLICT (device) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at,
                  revision = docklayout_documents.revision + 1, save_id = NULL`.pipe(Effect.mapError(storageFailure))

              return { device, updatedAt }
            }),
        }),
        contribute(layoutPresetsRemove).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            sql`DELETE FROM docklayout_presets WHERE name = ${input.name} RETURNING name`.pipe(
              Effect.map(rows => ({ removed: rows.length > 0 })),
              Effect.mapError(storageFailure),
            ),
        }),
      ]
    }),
  })

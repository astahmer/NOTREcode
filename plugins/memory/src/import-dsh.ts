import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { redactText } from '@notrecode/runtime-contracts/text'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { AnyNoteScope, MemoryImportFailure, NoteKind } from './contracts.ts'

/** One row of DSH's `notes` table, the columns `memory.import` reads. */
const DshNoteRow = Schema.Struct({
  id: Schema.Number,
  project: Schema.String,
  scope: Schema.String,
  category: Schema.String,
  text: Schema.String,
  hash: Schema.String,
  created_at: Schema.Number,
  superseded_by: Schema.NullOr(Schema.Number),
  archived_at: Schema.NullOr(Schema.Number),
  forgotten_at: Schema.NullOr(Schema.Number),
  valid: Schema.Number,
})

const DshTable = Schema.Struct({ name: Schema.String })

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(DshNoteRow))
const decodeTables = Schema.decodeUnknownEffect(Schema.Array(DshTable))
const decodeKind = Schema.decodeUnknownOption(NoteKind)
const decodeAnyScope = Schema.decodeUnknownOption(AnyNoteScope)

const failure = (message: string, hint: string) => new MemoryImportFailure({ message, hint })

/** A DSH row mapped onto a note this installation stores, before the rerun key is checked. */
interface ImportedDshNote {
  readonly sourceId: string
  readonly sourceHash: string
  readonly project: string
  readonly scope: AnyNoteScope
  readonly kind: NoteKind
  readonly text: string
  readonly redactions: number
  readonly createdAt: number
  readonly supersededBySourceId?: string
}

/** DSH's `scope` mapped per MH10: `global` → `personal`, `repo` and `path:<dir>` → `project`, `agent:<name>` → `role:<name>`. */
const scopeOf = (raw: string): AnyNoteScope | undefined => {
  if (raw === 'global') return 'personal'
  if (raw === 'repo' || raw.startsWith('path:')) return 'project'
  if (raw.startsWith('agent:')) {
    const parsed = decodeAnyScope(`role:${raw.slice('agent:'.length)}`)
    return parsed._tag === 'Some' ? parsed.value : undefined
  }
  return undefined
}

/**
 * Reads DSH's memory database (`$DSH_HOME/plugins/memory/memory.db`, table `notes`) read only and maps its rows to notes:
 * `category` → `kind` one to one, `scope` per MH10, `project` through the caller's mapping, and every text redacted
 * before it leaves this module. Archived, forgotten and `valid = 0` rows and rows of unmapped projects are skipped.
 * `superseded_by` stays a source id here; the plugin links the imported notes it names as `replaces`.
 */
export class DshImport {
  /** Where DSH keeps its memory database unless `DSH_HOME` says otherwise. */
  static readonly defaultPath = Effect.gen(function* () {
    const env = yield* InstallationDirectories.environment
    const maybePath = yield* Effect.serviceOption(Path.Path)
    if (maybePath._tag === 'None') {
      return yield* Effect.fail(failure('the path service is unavailable in this process', 'Pass `path` with the DSH memory database.'))
    }
    const path = maybePath.value
    // `harnessesOf` finds DSH's home from `DSH_HOME` or the person's home alone; the platform argument only picks the
    // XDG/AppData layout of directories this path never uses.
    const home = InstallationDirectories.harnessesOf({ env, platform: 'unix', path }).dsh
    if (home === undefined) {
      return yield* Effect.fail(failure('DSH home is unknown: neither DSH_HOME nor HOME is set', 'Pass `path` with the DSH memory database, or set DSH_HOME.'))
    }

    return path.join(home, 'plugins', 'memory', 'memory.db')
  })

  /** Every row of DSH's `notes` table, oldest first; a database without the table fails with a recoverable hint. */
  static readonly readNotes = (input: { readonly path: string }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'`
      const names = new Set((yield* Effect.orDie(decodeTables(tables))).map(row => row.name))
      if (!names.has('notes')) {
        return yield* Effect.fail(
          failure(
            `${input.path} is not a DSH memory database (missing table notes)`,
            'Pass the path of the DSH memory database (usually <DSH_HOME>/plugins/memory/memory.db).',
          ),
        )
      }
      const rows = yield* sql`SELECT id, project, scope, category, text, hash, created_at, superseded_by, archived_at, forgotten_at, valid
        FROM notes ORDER BY created_at ASC, id ASC`

      return yield* Effect.orDie(decodeRows(rows))
    }).pipe(
      Effect.provide(SqlitePlatform.open({ filename: input.path, readonly: true })),
      Effect.mapError(error =>
        error instanceof MemoryImportFailure
          ? error
          : failure(
              `could not read the DSH memory database at ${input.path}: ${error.message}`,
              'Check the path, or start DSH once so it writes its memory database.',
            ),
      ),
    )

  /** Maps decoded DSH rows to notes, counting the rows left alone; texts are redacted with the plugin's literals. */
  static readonly mapped = (input: {
    readonly rows: ReadonlyArray<typeof DshNoteRow.Type>
    readonly projects: Readonly<Record<string, string>>
    readonly redactLiterals: ReadonlyArray<string>
  }) => {
    const notes: Array<ImportedDshNote> = []
    let skipped = 0
    for (const row of input.rows) {
      if (row.archived_at !== null || row.forgotten_at !== null || row.valid === 0) {
        skipped += 1
        continue
      }
      const project = input.projects[row.project]
      if (project === undefined) {
        skipped += 1
        continue
      }
      const kind = decodeKind(row.category)
      if (kind._tag === 'None') {
        skipped += 1
        continue
      }
      const scope = scopeOf(row.scope)
      if (scope === undefined) {
        skipped += 1
        continue
      }
      const redacted = redactText(row.text, input.redactLiterals)
      notes.push({
        sourceId: String(row.id),
        sourceHash: row.hash,
        project,
        scope,
        kind: kind.value,
        text: redacted.text,
        redactions: redacted.count,
        createdAt: row.created_at,
        ...(row.superseded_by === null ? {} : { supersededBySourceId: String(row.superseded_by) }),
      })
    }

    return { notes, skipped }
  }
}

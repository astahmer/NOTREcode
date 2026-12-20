import { Effect, FileSystem, Option, Path, Record, Result, Schema } from 'effect'
import { parse } from 'yaml'
import { DshCompatError, type ProfileRow, type SkippedRow } from './contracts.ts'
import { DshNaming } from './naming.ts'

/**
 * DSH profiles (`$DSH_HOME/profiles/<name>/`) are Cordis Loader trees: `cordis.yml` holds the base rows and
 * `cordis.patch.yml` the user's patch layer (id-targeted overrides, disables, `insert` lists; `!!js` expressions). A
 * plugin package ships its own `cordis.patch.yml` with the rows it inserts or disables. This composes those layers the
 * way DSH documents them, for the rows that matter to notrecode: which packages load, enabled or not, with which config.
 */

/** A `!!js` expression: evaluated by DSH at boot; here it stays text and the row is reported as dynamic. */
interface Expression {
  readonly $js: string
}

const jsTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (text: string): Expression => ({ $js: text }),
}

/** A row field as YAML writes it: plain data, or a `!!js` expression (`{$js: text}`) the tag above yields. */
const RowValue = Schema.Json

const isExpression = (value: unknown): value is Expression => typeof value === 'object' && value !== null && '$js' in value

const Row = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(RowValue),
  config: Schema.optionalKey(RowValue),
  insert: Schema.optionalKey(Schema.Array(RowValue)),
})
type Row = typeof Row.Type
/** One composed row's config: YAML plain data, so the secret and key walks read a `RowValue`. */
type RowValue = typeof RowValue.Type

interface LoaderRow {
  readonly id: string
  readonly name: string
  /** `true`/`false`, or `dynamic` when a `!!js` expression decides at DSH boot (notrecode treats it as enabled). */
  readonly disabled: boolean | 'dynamic'
  readonly config: RowValue
}

const decodeRow = Schema.decodeUnknownOption(Row)

const parseRows = (text: string): ReadonlyArray<Row> => {
  const document: unknown = parse(text, { customTags: [jsTag], logLevel: 'silent' })
  return Array.isArray(document) ? document.flatMap(item => Option.toArray(decodeRow(item))) : []
}

const disabledOf = (value: RowValue | undefined): boolean | 'dynamic' => (isExpression(value) ? 'dynamic' : value === true)

/**
 * Applies patch rows to a row list: `insert` adds rows, an id-targeted row overrides `disabled` and replaces the whole
 * `config` (DSH semantics); a row naming a package the list lacks is added. A row targeting an id no layer defines here
 * (a bundle row) is returned as unresolved.
 */
const applyPatch = (rows: ReadonlyArray<LoaderRow>, patch: ReadonlyArray<Row>) => {
  const byId = new Map(rows.map(row => [row.id, row]))
  const unresolved: Array<string> = []
  const add = (row: Row) => {
    if (row.id === undefined || row.name === undefined) return
    byId.set(row.id, { id: row.id, name: row.name, disabled: disabledOf(row.disabled), config: row.config ?? {} })
  }
  for (const row of patch) {
    if (row.insert !== undefined) {
      for (const inserted of row.insert) Option.map(decodeRow(inserted), add)
      continue
    }
    if (row.id === undefined) continue
    const current = byId.get(row.id)
    if (current === undefined) {
      if (row.name === undefined) unresolved.push(row.id)
      else add(row)
      continue
    }
    byId.set(row.id, {
      ...current,
      ...(row.name === undefined ? {} : { name: row.name }),
      ...(row.disabled === undefined ? {} : { disabled: disabledOf(row.disabled) }),
      ...(row.config === undefined ? {} : { config: row.config }),
    })
  }
  return { rows: [...byId.values()], unresolved }
}

/** Every key of a config value at any depth, as dotted paths; values are never returned. */
const keysOf = (value: RowValue | undefined, prefix = ''): ReadonlyArray<string> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || isExpression(value)) return []
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`
    const nested = keysOf(child, path)
    return nested.length === 0 ? [path] : nested
  })
}

/** The config without secret-looking keys or `!!js` values, as JSON; what an import may pass to the plugin. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const safeConfig = (value: RowValue | undefined): Schema.Json => {
  if (isExpression(value)) return null
  if (Array.isArray(value)) return value.map(safeConfig)
  if (value !== undefined && isJsonObject(value))
    return Record.filterMap(value, (child, key) => (DshNaming.isSecretKey(key) || isExpression(child) ? Result.failVoid : Result.succeed(safeConfig(child))))
  if (value === undefined) return null
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null ? value : String(value)
}

const secretKeysOf = (value: RowValue) => keysOf(value).filter(key => key.split('.').some(DshNaming.isSecretKey))

const dynamicKeysOf = (value: RowValue | undefined, prefix = ''): ReadonlyArray<string> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`
    return isExpression(child) ? [path] : dynamicKeysOf(child, path)
  })
}

/**
 * Native DSH packages whose behavior a notrecode built-in already owns: a profile row loading one maps onto that built-in
 * instead of an import (unknown natives are skipped with a hint to port them).
 */
interface NativeEquivalents {
  readonly [packageName: string]: string
}

const nativeEquivalents: NativeEquivalents = {
  '@deepseek-ai/dsh-tool-bash': 'tools-core (shell.run)',
  '@deepseek-ai/dsh-tool-fs': 'tools-core (fs.read, fs.write, fs.edit, fs.glob, fs.grep)',
  '@deepseek-ai/dsh-tool-subagent': 'delegation (agent.delegate)',
  '@deepseek-ai/dsh-tool-ask-user': 'inbox (questions)',
  '@deepseek-ai/dsh-agent-preset': 'agent-loop presets (agent.run)',
  '@deepseek-ai/dsh-agent-default-model': 'models (models.invoke defaults)',
  '@deepseek-ai/dsh-mcp-client': 'mcp (mcp.servers.add)',
  '@deepseek-ai/dsh-goal': 'goals (goals.*)',
  '@deepseek-ai/dsh-schedule': 'triggers (triggers.*)',
  '@deepseek-ai/dsh-session-query-sqlite': 'threads (threads.search)',
  '@deepseek-ai/dsh-web-search-deepseek': 'web-tools (web.search)',
  '@deepseek-ai/dsh-client-connection': 'transport (built in)',
}

const readText = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.exists(file).pipe(
      Effect.flatMap(exists => (exists ? Effect.map(fs.readFileString(file), Option.some) : Effect.succeed(Option.none<string>()))),
      Effect.mapError(error => new DshCompatError({ message: `${file} could not be read: ${error.message}`, hint: 'Check the path and its permissions.' })),
    ),
  )

/** The profile directory's composed rows: `cordis.yml` (base) then `cordis.patch.yml` (user layer). */
const compose = Effect.fn('dsh profile compose')(function* (profile: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const resolved = path.resolve(profile)
  const isFile = yield* fs.stat(resolved).pipe(
    Effect.map(info => info.type === 'File'),
    Effect.mapError(
      () =>
        new DshCompatError({
          message: `${resolved} is not a DSH profile`,
          hint: 'Pass a profile directory such as $DSH_HOME/profiles/web (it holds cordis.yml and cordis.patch.yml).',
        }),
    ),
  )
  const directory = isFile ? path.dirname(resolved) : resolved
  const base = Option.match(yield* readText(path.join(directory, 'cordis.yml')), { onNone: () => [], onSome: parseRows })
  const patch = Option.match(yield* readText(path.join(directory, 'cordis.patch.yml')), { onNone: () => [], onSome: parseRows })
  if (base.length === 0 && patch.length === 0)
    return yield* new DshCompatError({
      message: `${directory} has no Loader rows`,
      hint: 'Pass a DSH profile directory whose cordis.yml or cordis.patch.yml lists rows ($DSH_HOME/profiles/<name>).',
    })
  const start = applyPatch([], base)
  const composed = applyPatch(start.rows, patch)
  yield* Effect.annotateCurrentSpan({ rows: composed.rows.length, unresolved: composed.unresolved.length })

  return { directory, rows: composed.rows, unresolved: [...start.unresolved, ...composed.unresolved] }
})

/** A package's own `cordis.patch.yml`: the Loader id it inserts for itself and the rows it disables. */
const packagePatch = Effect.fn('dsh package patch read')(function* (options: { readonly root: string; readonly packageName: string }) {
  const path = yield* Path.Path
  const rows = Option.match(yield* readText(path.join(options.root, 'cordis.patch.yml')), { onNone: () => [], onSome: parseRows })

  const inserted = applyPatch(
    [],
    rows.filter(row => row.insert !== undefined),
  ).rows
  const own = inserted.find(row => row.name === options.packageName)
  const disables = rows.flatMap(row => (row.id !== undefined && row.insert === undefined && row.disabled === true ? [row.id] : []))
  return { entry: own?.id ?? null, disables, others: inserted.filter(row => row.name !== options.packageName).map(row => row.name) }
})

/** Each composed row mapped onto notrecode. */
const plan = Effect.fn('dsh profile plan')(function* (options: { readonly profile: string; readonly pluginsRoot: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const composed = yield* compose(options.profile)
  const rows = yield* Effect.forEach(composed.rows, (row): Effect.Effect<ProfileRow> => {
    const common = { id: row.id, package: row.name, enabled: row.disabled !== true, configKeys: keysOf(row.config), secretKeys: secretKeysOf(row.config) }
    const native = nativeEquivalents[row.name]
    if (native !== undefined) return Effect.succeed({ ...common, action: 'native', target: native })
    if (!row.name.startsWith('@dshfiles/'))
      return Effect.succeed({
        ...common,
        action: 'skip',
        target: 'a native DSH package with no notrecode equivalent yet: port it as a native plugin (notre plugins create <id>)',
      })
    const directory = path.join(options.pluginsRoot, DshNaming.shortName(row.name))
    return fs.exists(path.join(directory, 'package.json')).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists): ProfileRow =>
        exists
          ? { ...common, action: 'import', target: directory }
          : { ...common, action: 'skip', target: `not found under ${options.pluginsRoot}; pass pluginsRoot where the dshfiles plugins live` },
      ),
    )
  })

  const patches: ReadonlyArray<SkippedRow> = composed.unresolved.map(id => ({
    kind: 'patch',
    name: id,
    reason: 'targets a row a bundle layer (package.json dsh.profile.bundles) defines; bundle layers are not composed here',
  }))
  return { profile: composed.directory, rows, patches }
})

/** The profile row for one package: its id (the settings namespace), whether it is enabled, and the importable config. */
const rowFor = Effect.fn('dsh profile row')(function* (options: { readonly profile: string; readonly packageName: string }) {
  const composed = yield* compose(options.profile)

  const row = composed.rows.find(each => each.name === options.packageName)
  if (row === undefined) return Option.none()
  return Option.some({
    id: row.id,
    enabled: row.disabled !== true,
    config: safeConfig(row.config),
    secretKeys: secretKeysOf(row.config),
    dynamicKeys: dynamicKeysOf(row.config),
  })
})

export const DshProfile = { compose, plan, rowFor, packagePatch, keysOf, safeConfig, parseRows, applyPatch }

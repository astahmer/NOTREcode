import {
  type ConfigExport,
  ConfigKeyUnknown,
  configDiff,
  configExport,
  configGet,
  configImport,
  configLocation,
  configSchema,
  configSearch,
  configSet,
  configUndo,
  configUnset,
  configWrite,
  type ConfigScope,
  type DiffEntry,
  type EffectiveSetting,
  type ImportChange,
  type ImportResult,
  type SectionChange,
  SectionName,
  type SetResult,
  type WriteScope,
} from '../contracts.ts'
import { Config, Effect, FileSystem, Option, Path, Schema, Terminal } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Caller, Confirm, type ConfirmOptions, defineCliCommand, failure, Output, readInput, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { TextKit } from '@notrecode/runtime-contracts/text'

export interface Where {
  readonly scope?: ConfigScope | undefined
  readonly thread?: string | undefined
}

/** `set` and `unset` also write the active profile. */
interface WriteWhere {
  readonly scope?: WriteScope | undefined
  readonly thread?: string | undefined
}

const whereOf = <S extends WriteScope>(options: { readonly scope?: S | undefined; readonly thread?: string | undefined }) => ({
  ...(options.scope === undefined ? {} : { scope: options.scope }),
  ...(options.thread === undefined ? {} : { thread: options.thread }),
})

const show = (value: Schema.Json) => (typeof value === 'string' ? value : JSON.stringify(value))

/** A value on the command line: JSON when it parses (`8080`, `true`, `["a"]`, `{"id":"me"}`), the plain string otherwise. */
/**
 * A digit-only value stays text: parsing `123456789012345678` as JSON would round a Discord id to a different number.
 * `config.set` reads it as a number when the setting refuses a string (`server.port 8080`).
 */
const parseValue = (text: string): Schema.Json =>
  /^-?\d+$/u.test(text) ? text : Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text), () => text)

const sourceLabel = (setting: EffectiveSetting) => (setting.modified ? setting.source : 'default')

/** The value in effect, in the words a listing uses for a default the plugin computes itself. */
const settingValue = (setting: EffectiveSetting) => (setting.hasDefault || setting.modified ? show(setting.value) : '(plugin default)')

/**
 * A description under the row it belongs to: `keyValues` wraps prose under its key column, so an unnamed key hangs the
 * text two cells in — four, under an indented row — and wraps it there instead of running off the terminal.
 */
const detail = (text: string, width: number, indent = ''): ReadonlyArray<string> =>
  text === '' ? [] : presentation.keyValues([{ key: ' ', value: text }], indent === '' ? { width } : { width, indent })

/** The terminal's width in cells: 80 when it cannot be read (a pipe, a CI job, a terminal reporting 0). */
const terminalWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns.pipe(Effect.orElseSucceed(() => 0))

  return columns > 0 ? columns : 80
})

const GAP = '  '

/**
 * One line per row, fitted to the terminal: every column as wide as its widest cell, except `flexible`, which takes the
 * room the others leave and ends a cell it cannot hold in `…`. A key and a source are never cut — a cut key is not the
 * setting's name and a cut source is not an answer — so only the value (a display field) gives up room.
 */
const table = (options: {
  readonly headings: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
  readonly flexible: number
  readonly width: number
}) => {
  const widths = options.headings.map((heading, column) =>
    Math.max(Array.from(heading).length, ...options.rows.map(row => Array.from(row[column] ?? '').length)),
  )
  const others = widths.reduce((total, each, column) => (column === options.flexible ? total : total + each), 0)
  const room = options.width - others - GAP.length * (widths.length - 1)
  let cut = false
  const fitted = widths.map((each, column) => {
    if (column !== options.flexible || each <= room) return each
    cut = true
    return Math.max(Array.from(options.headings[column] ?? '').length, room)
  })
  const fit = (cell: string, column: number) => {
    const wide = fitted[column] ?? 0
    const points = Array.from(cell)
    if (points.length <= wide) return cell.padEnd(wide)
    cut = true
    return `${points.slice(0, Math.max(0, wide - 1)).join('')}…`
  }
  const line = (cells: ReadonlyArray<string>) => cells.map(fit).join(GAP).trimEnd()
  return { lines: [line(options.headings), ...options.rows.map(line)], cut }
}

/**
 * `config get`'s listing: the key, the value in effect and the layer that answered, one row each under a heading row.
 * `*` marks a setting some layer writes; the source says which one produced the answer, so a project override reads
 * apart from the default it did not replace.
 */
const settingsTable = (settings: ReadonlyArray<EffectiveSetting>, width: number) =>
  table({
    headings: [' ', 'KEY', 'VALUE', 'SOURCE'],
    rows: settings.map(setting => [setting.modified ? '*' : ' ', setting.key, settingValue(setting), sourceLabel(setting)]),
    flexible: 2,
    width,
  })

/**
 * A mistyped key: the operation ranks the keys it probably meant, and the CLI turns the nearest one into the command that
 * answers — `notre config search <key>` prints it with its value and where that comes from. One suggestion, and nothing to
 * fill in by hand.
 */
const nearestKey = (error: ConfigKeyUnknown) => {
  const nearest = error.suggestions[0]
  return nearest === undefined
    ? failure(error.message, error.hint, 'operation_failed')
    : failure(
        error.message,
        `Did you mean ${nearest}? \`notre config search ${nearest}\` shows it with its value and where that comes from.`,
        'operation_failed',
      )
}

/** The same recovery line for `set` and `unset`, which fail on a mistyped key the same way `get` does. */
const knownKey = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.catchIf(Schema.is(ConfigKeyUnknown), error => Effect.fail(nearestKey(error))))

/** The listing under its heading row, and the one line that says where a cut value is read whole. */
const showListing = Effect.fn('show listing')(function* (settings: ReadonlyArray<EffectiveSetting>, width: number) {
  const out = yield* Output
  const listing = settingsTable(settings, width)
  for (const line of listing.lines) yield* out.line(line)
  if (listing.cut) yield* out.status('a value wider than its column ends in `…`: `notre config get <key>` prints it whole, and `--json` has every value.')
})

const appliesText = {
  live: 'live, without a restart',
  reconnect: 'live; clients of the old address reconnect',
  restart: 'at the next start of a running process',
} as const

/**
 * One setting: the value in effect, then the three facts a person checks it against (where it came from, what the plugin
 * computes, how a running process takes a change), then every layer that sets it and where that layer lives. The block
 * aligns its keys in one column and wraps a long value — a token list, a location — under its own start, so nothing is
 * cut and no line needs a wider terminal than the file it came from.
 */
const settingDetail = Effect.fn('setting detail')(function* (setting: EffectiveSetting, width: number) {
  const out = yield* Output
  yield* out.line(`${setting.key} = ${settingValue(setting)}`)
  const facts = presentation.keyValues(
    [
      { key: 'source', value: setting.source },
      { key: 'default', value: setting.hasDefault ? show(setting.default) : '(computed by the plugin)' },
      { key: 'applies', value: `${appliesText[setting.apply]}; scopes ${setting.scopes.join(', ')}` },
    ],
    { indent: '  ', width },
  )
  for (const line of facts) yield* out.line(line)
  const layers = presentation.keyValues(
    setting.layers.map(layer => ({
      key: layer.source,
      value: `${show(layer.value)}${layer.location === null ? '' : `  (${layer.location})`}${layer.active ? '' : '  [not loaded]'}`,
    })),
    { indent: '  ', width },
  )
  for (const line of layers) yield* out.line(line)
  for (const line of detail(setting.description, width)) yield* out.line(line)
  if (setting.note !== null) yield* out.status(setting.note)
})

const ask = (options: ConfirmOptions) => Effect.flatMap(Confirm, confirm => confirm(options))

const showSettings = Effect.fn('show settings')(function* (options: {
  readonly key?: string | undefined
  readonly plugin?: string | undefined
  readonly thread?: string | undefined
}) {
  const caller = yield* Caller
  const found = yield* caller
    .invokeTyped(configGet, {
      ...(options.key === undefined ? {} : { key: options.key }),
      ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
      ...(options.thread === undefined ? {} : { thread: options.thread }),
    })
    .pipe(knownKey)
  const only = options.key === undefined ? undefined : found.settings[0]
  const width = yield* terminalWidth
  yield* render(only ?? found, only !== undefined ? settingDetail(only, width) : showListing(found.settings, width))
})

/**
 * What a write says about the running server, in the words of the process that answered. A `--remote` write was applied by
 * the server that answered, and its `live` result says so. A one-shot command cannot see the running process, so it names
 * the watcher that picks the saved file up, and where a failure shows, instead of claiming the change is live: a bundled
 * plugin that failed to load made "applies now" a lie while the previous plugin set kept serving.
 */
const notAppliedLine = (failed: { readonly message: string; readonly hint: string }) => `Saved, but not applied: ${failed.message}. ${failed.hint}`

export const restartLine = (result: SetResult, remote: boolean) => {
  if (result.live?.failed) return ` ${notAppliedLine(result.live.failed)}`
  if (result.scope === 'thread') return ' Applies to this thread from its next call.'
  if (result.restartRequired)
    return ' A running `notre serve` or web app applies it at its next start (`runtime.info` lists it under pendingRestart); one-shot commands see it now.'
  if (result.apply === 'reconnect') return ' A running `notre serve` rebinds to it now; connected clients reconnect.'
  if (remote) return result.live === null ? ` ${unconfirmedLine}` : ' Live now.'
  return ' Saved. A running `notre serve` picks it up by itself; add --remote to have it confirm.'
}

/** A `--remote` write whose server gave no live answer: the change is saved, and nothing claims it is live. */
const unconfirmedLine = 'Saved on the server. It did not say whether the change is live yet.'

/** The line `notre config edit` prints after a written edit. */
export const editOutcomeLine = (result: Pick<SetResult, 'live' | 'restartRequired'>, remote: boolean): string => {
  if (result.live?.failed) return notAppliedLine(result.live.failed)
  if (remote) {
    if (result.live === null) return unconfirmedLine
    return result.restartRequired ? 'Live now; the restart-only settings apply at the next start of `notre serve`.' : 'Live now.'
  }
  return result.restartRequired
    ? 'Saved. A running `notre serve` picks up the rest by itself; the restart-only settings at its next start.'
    : 'Saved. A running `notre serve` picks them up by itself; add --remote to have it confirm.'
}

const writeSetting = Effect.fn('setting write')(function* (options: WriteWhere & { readonly key: string; readonly value: string }) {
  const caller = yield* Caller
  const out = yield* Output
  const value = parseValue(yield* readInput(options.value))
  const result = yield* caller.invokeTyped(configSet, { key: options.key, value, ...whereOf(options) }).pipe(knownKey)
  yield* render(
    result,
    Effect.gen(function* () {
      yield* out.line(`${result.key} = ${show(result.value)}  [${result.scope}: ${result.location}]`)
      // The note names the layer that wins and how to write there; the bare line only when nothing says more.
      if (result.note !== null) yield* out.status(result.note)
      else if (result.effective.source !== result.scope)
        yield* out.status(`effective value is ${show(result.effective.value)} from ${result.effective.source}.`)
      const running = restartLine(result, caller.remote).trim()
      if (running !== '') yield* out.status(running)
    }),
  )
})

const removeSetting = Effect.fn('setting remove')(function* (options: WriteWhere & { readonly key: string }) {
  const caller = yield* Caller
  const out = yield* Output
  const result = yield* caller.invokeTyped(configUnset, { key: options.key, ...whereOf(options) }).pipe(knownKey)
  yield* render(
    result,
    Effect.gen(function* () {
      yield* out.line(
        result.previous === null
          ? `${result.key} was not set at the ${result.scope} scope; it is ${show(result.effective.value)} [${result.effective.source}]`
          : `${result.key} reset: ${show(result.previous)} → ${show(result.effective.value)} [${result.effective.source}]`,
      )
      const running = restartLine(result, caller.remote).trim()
      if (result.previous !== null && running !== '') yield* out.status(running)
    }),
  )
})

/**
 * One diff row: the key, the value in effect and the layer that wrote it, with what the plugin would use instead. The row
 * stays one line while it fits the terminal; a value or a default that does not (a token list, a JSON object) moves under
 * it, wrapped, so the row is read whole instead of being folded by the terminal at an arbitrary cell.
 */
const diffRow = (options: { readonly setting: DiffEntry; readonly unloaded: ReadonlyArray<string>; readonly width: number }): ReadonlyArray<string> => {
  const setting = options.setting
  const head = `  ${setting.key} = ${show(setting.value)}  [${setting.source}]`
  const tail = `default ${setting.hasDefault ? show(setting.default) : '(plugin default)'}`
  const notes = options.unloaded.length === 0 ? '' : `  (${options.unloaded.join('; ')})`
  const one = `${head}  ${tail}${notes}`
  if (presentation.cellWidth(one) <= options.width) return [one]
  return [
    ...(presentation.cellWidth(head) <= options.width
      ? [head]
      : [`  ${setting.key}`, ...detail(`${show(setting.value)}  [${setting.source}]`, options.width, '  ')]),
    ...detail(tail, options.width, '  '),
    ...options.unloaded.flatMap(note => detail(note, options.width, '  ')),
  ]
}

const showDiff = Effect.fn('show diff')(function* (options: { readonly plugins: ReadonlyArray<string>; readonly thread?: string | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  const result = yield* caller.invoke(configDiff, {
    ...(options.plugins.length === 0 ? {} : { plugins: options.plugins }),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
  })
  yield* render(
    result,
    result.count === 0
      ? Effect.gen(function* () {
          const state = presentation.emptyState({
            subject: 'no setting differs from its default',
            next: { command: 'notre config get', why: 'lists every setting with the value in effect' },
          })
          for (const line of state) yield* out.line(line)
        })
      : Effect.forEach(
          result.groups,
          group =>
            Effect.gen(function* () {
              yield* out.line(group.plugin)
              for (const setting of group.settings) {
                const unloaded = setting.layers
                  .filter(layer => !layer.active)
                  .map(layer => `${layer.source} sets ${show(layer.value)}, not loaded until \`notre trust\``)
                for (const line of diffRow({ setting, unloaded, width })) yield* out.line(line)
              }
            }),
          { discard: true },
        ),
  )
})

/**
 * `config search`: one heading row, then each hit under it — its key, the value in effect and the layer that answered —
 * with the description wrapped beneath the row it belongs to. The description is the reason a person searched, so it is
 * printed whole (never cut, never beside a row too long to read) instead of trailing the row off the terminal.
 */
const findSettings = Effect.fn('settings find')(function* (options: {
  readonly words: ReadonlyArray<string>
  readonly modified: boolean
  readonly limit?: number | undefined
}) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  const result = yield* caller.invoke(configSearch, {
    query: options.words.join(' '),
    modified: options.modified,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  })
  yield* render(
    result,
    Effect.gen(function* () {
      if (result.total === 0) {
        const state =
          options.words.length === 0
            ? presentation.emptyState({
                subject: 'no setting is changed from its default',
                next: { command: 'notre config get', why: 'lists every setting with the value in effect' },
              })
            : presentation.emptyState({
                subject: `no setting matches "${options.words.join(' ')}"`,
                next: { command: 'notre config schema', why: 'lists every setting and what it takes' },
              })
        return yield* Effect.forEach(state, line => out.line(line), { discard: true })
      }
      const listing = table({
        headings: ['KEY', 'VALUE', 'SOURCE'],
        rows: result.hits.map(hit => [hit.setting.key, settingValue(hit.setting), sourceLabel(hit.setting)]),
        flexible: 1,
        width,
      })
      yield* out.line(listing.lines[0] ?? '')
      for (const [index, hit] of result.hits.entries()) {
        yield* out.line(listing.lines[index + 1] ?? '')
        for (const line of detail(hit.setting.description, width)) yield* out.line(line)
      }
      yield* out.status(`${TextKit.plural({ count: result.total, one: 'setting' })} found`)
    }),
  )
})

const isSchema = (value: Schema.Json | undefined): value is Readonly<Record<string, Schema.Json>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const fieldType = (schema: Schema.Json): string => {
  if (!isSchema(schema)) return 'json'
  const choices = schema['enum']
  if (Array.isArray(choices)) return choices.map(choice => JSON.stringify(choice)).join(' | ')
  const alternatives = schema['anyOf']
  if (Array.isArray(alternatives)) return alternatives.map(fieldType).join(' | ')
  return typeof schema['type'] === 'string' ? schema['type'] : 'json'
}

/**
 * `config schema`: one group per plugin — its id and what it is for — then one line per setting, the key beside what it
 * takes (type, scopes, apply mode, default) and its own description wrapped under the key. The key column is as wide as
 * the group's longest key, so a wall of settings reads as a table rather than as 60-cell sentences cut mid-word.
 */
const showSchema = Effect.fn('show schema')(function* (options: { readonly plugin?: string | undefined; readonly key?: string | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  const result = yield* caller.invoke(configSchema, {
    ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
    ...(options.key === undefined ? {} : { key: options.key }),
  })
  yield* render(
    result,
    Effect.forEach(
      result.plugins,
      plugin =>
        Effect.gen(function* () {
          for (const line of presentation.keyValues([{ key: `${plugin.id} —`, value: plugin.description }], { width })) yield* out.line(line)
          const column = plugin.settings.length === 0 ? 0 : Math.max(...plugin.settings.map(setting => presentation.cellWidth(setting.key)))
          for (const setting of plugin.settings) {
            const type = typeof setting.jsonSchema['type'] === 'string' ? setting.jsonSchema['type'] : 'json'
            // What the schema declares, so the row stays one line: a plugin that computes its own default declares none
            // here, and `notre config get <key>` says what the value in effect is.
            const declared = setting.hasDefault ? `default ${show(setting.default)}` : 'no default'
            const takes = `${type}${setting.secret ? ', secret refs' : ''}, ${setting.scopes.join('/')}, ${setting.apply}, ${declared}`
            for (const line of presentation.keyValues([{ key: setting.key, value: takes }], { width, indent: '  ', column })) yield* out.line(line)
            for (const line of detail(setting.description, width, '  ')) yield* out.line(line)
            const properties = setting.jsonSchema['properties']
            const required = setting.jsonSchema['required']
            if (isSchema(properties)) {
              for (const [name, field] of Object.entries(properties)) {
                const optional = Array.isArray(required) && required.includes(name) ? '' : ' (optional)'
                for (const line of detail(`${name}: ${fieldType(field)}${optional}`, width, '  ')) yield* out.line(line)
              }
            }
          }
        }),
      { discard: true },
    ),
  )
})

/** The export is JSON in every mode (the artifact); `--share` prints the paste-able string, `--out` writes a file. */
const exportDocument = Effect.fn('export document')(function* (options: {
  readonly plugins: ReadonlyArray<string>
  readonly keys: ReadonlyArray<string>
  readonly out?: string | undefined
  readonly share: boolean
  readonly includePlugins: boolean
  readonly full: boolean
  readonly sections: ReadonlyArray<string>
}) {
  const caller = yield* Caller
  const out = yield* Output
  const fs = yield* FileSystem.FileSystem
  const sections = yield* sectionNames(options.sections)
  const selection = {
    ...(options.plugins.length === 0 ? {} : { plugins: options.plugins }),
    ...(options.keys.length === 0 ? {} : { keys: options.keys }),
    includePlugins: options.includePlugins,
    ...(options.full ? { full: true } : {}),
  }
  const result = yield* caller.invoke(configExport, sections.length === 0 ? selection : { ...selection, sections })
  if (options.share && result.share === null)
    return yield* failure(
      `the export is ${result.bytes} characters, more than config.shareMaxBytes`,
      'Export fewer plugins (--plugin), share the JSON file (--out), or raise it: `notre config set config.shareMaxBytes <n>`.',
    )
  const text = options.share ? (result.share ?? '') : JSON.stringify(result.document, null, 2)
  if (options.out === undefined) yield* out.line(text)
  else {
    yield* fs
      .writeFileString(options.out, `${text}\n`)
      .pipe(Effect.mapError(error => failure(`${options.out} cannot be written: ${error.message}`, 'Pick a writable path.')))
    // The size names what a whole-setup export weighs; a settings-only one stays byte-identical wherever it runs.
    const size = result.document.sections === undefined ? '' : ` (${result.bytes} bytes)`
    yield* out.status(`wrote ${options.out}: ${exportedParts(result.document).join(', ')}${size}`)
  }
  if (result.document.secrets.length > 0)
    yield* out.status(`secrets are exported as references only: ${result.document.secrets.map(alias => `secret:${alias}`).join(', ')}`)
  if (result.redacted.length > 0) yield* out.status(`replaced values that looked like credentials: ${result.redacted.join(', ')}`)
  for (const skipped of result.skipped) yield* out.status(`left out ${skipped.section}: ${skipped.reason}`)
  if (result.machinePaths.length > 0)
    yield* out.status(`left out paths outside this home, which name nothing on another machine: ${result.machinePaths.join(', ')}`)
})

/** What a written export holds, part by part: the settings, then each section it carries. */
const exportedParts = (document: ConfigExport) => [
  TextKit.plural({ count: document.settings.length, one: 'setting' }),
  ...(document.sections?.layouts === undefined ? [] : [TextKit.plural({ count: document.sections.layouts.presets.length, one: 'layout' })]),
  ...(document.sections?.packs === undefined ? [] : [TextKit.plural({ count: document.sections.packs.packs.length, one: 'pack' })]),
  ...(document.sections?.skills === undefined ? [] : [TextKit.plural({ count: document.sections.skills.skills.length, one: 'skill' })]),
  ...(document.sections?.compositions === undefined ? [] : [document.sections.compositions.document === null ? 'no composition' : 'the active composition']),
]

const allSections: ReadonlyArray<SectionName> = ['layouts', 'packs', 'skills', 'compositions', 'themes']

/** `--section layouts,skills` (or `all`), checked against the sections an export knows. */
const sectionNames = (names: ReadonlyArray<string>) =>
  Effect.forEach(names, name =>
    name === 'all'
      ? Effect.succeed(allSections)
      : Schema.decodeUnknownEffect(SectionName)(name).pipe(
          Effect.map(each => [each]),
          Effect.mapError(() => failure(`${name} is not a section`, `Use ${allSections.join(', ')} or all.`, 'invalid_value')),
        ),
  ).pipe(Effect.map(lists => [...new Set(lists.flat())]))

const sectionLine = (change: SectionChange) =>
  `${(change.action === 'unchanged' ? 'same' : change.action).padEnd(6)} ${change.section}: ${change.item}${change.hint === null ? '' : `  (${change.hint})`}`

const actionLine = (change: ImportChange) => {
  switch (change.action) {
    case 'set':
      return `set    ${change.key} = ${show(change.to)}  [${change.scope}]${change.from === null ? '' : `  was ${show(change.from)}`}`
    case 'unset':
      return `unset  ${change.key}  [${change.scope}]  was ${show(change.from)}`
    case 'unchanged':
      return `same   ${change.key} = ${show(change.to)}  [${change.scope}]`
  }
}

const describeImport = Effect.fn('describe import')(function* (result: ImportResult, options: { readonly hint: boolean } = { hint: true }) {
  const out = yield* Output
  for (const plugin of result.installs)
    yield* out.line(
      plugin.integrity === null
        ? `install ${plugin.id}${plugin.version === null ? '' : ` ${plugin.version}`} from ${plugin.source}`
        : `installed ${plugin.id}${plugin.version === null ? '' : ` ${plugin.version}`} (${plugin.integrity})`,
    )
  for (const change of result.changes) yield* out.line(actionLine(change))
  for (const change of result.sections) yield* out.line(sectionLine(change))
  for (const plugin of result.unknownPlugins) yield* out.status(`unknown plugin ${plugin.id}: ${plugin.hint}`)
  for (const grant of result.pendingGrants) yield* out.status(`not granted ${grant.id}: ${grant.permissions.join(', ')}. ${grant.hint}`)
  if (result.missingSecrets.length > 0) yield* out.status(`missing secrets: ${result.missingSecrets.map(alias => `NOTRECODE_SECRET_${alias}`).join(', ')}`)
  if (options.hint) yield* out.status(result.hint)
})

/** A file or `-` holding the JSON document or the `notre1.` share string. */
const importDocument = Effect.fn('import document')(function* (options: {
  readonly source: string
  readonly apply: boolean
  readonly yes: boolean
  readonly replace: boolean
  readonly install: boolean
  readonly plugins: ReadonlyArray<string>
  readonly sections: ReadonlyArray<string>
}) {
  const caller = yield* Caller
  const fs = yield* FileSystem.FileSystem
  const sections = yield* sectionNames(options.sections)
  const text = (
    options.source === '-'
      ? yield* readInput('-')
      : options.source.startsWith('notre1.')
        ? options.source
        : yield* fs
            .readFileString(options.source)
            .pipe(
              Effect.mapError(() =>
                failure(`${options.source} cannot be read`, 'Pass the file `notre config export --out` wrote, a notre1. string, or - for stdin.', 'not_found'),
              ),
            )
  ).trim()
  const payload = text.startsWith('notre1.')
    ? { share: text }
    : {
        document: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
          Effect.mapError(() =>
            failure(`${options.source} is neither JSON nor a notre1. share string`, 'Pass what `notre config export` printed.', 'invalid_value'),
          ),
        ),
      }
  const unscoped = {
    ...payload,
    mode: options.replace ? ('replace' as const) : ('merge' as const),
    install: options.install,
    ...(options.plugins.length === 0 ? {} : { plugins: options.plugins }),
  }
  const base = sections.length === 0 ? unscoped : { ...unscoped, sections }
  const preview = yield* caller.invoke(configImport, base)
  if (!options.apply) return yield* render(preview, describeImport(preview))
  const pending =
    preview.installs.length +
    preview.changes.filter(change => change.action !== 'unchanged').length +
    preview.sections.filter(change => change.action === 'set' || change.action === 'install' || change.action === 'propose').length
  if (pending === 0) return yield* render(preview, describeImport({ ...preview, hint: 'Nothing was written: no applicable changes.' }))
  if (!options.yes) {
    const out = yield* Output
    yield* describeImport(preview, { hint: false }).pipe(Effect.provideService(Output, { ...out, line: line => out.status(line) }))
  }
  const accepted = yield* ask({
    yes: options.yes,
    question: `Write ${TextKit.plural({ count: pending, one: 'change' })} to your configuration?`,
    unattended: { message: `the import would write ${pending} changes and nobody can be asked`, hint: 'Re-run with --apply --yes to write them.' },
  })
  if (!accepted) return yield* failure('nothing was imported', 'Run the import again with --apply when you want it.')
  const applied = yield* caller.invoke(configImport, { ...base, apply: true, confirm: true })
  yield* render(applied, describeImport(applied))
})

/**
 * `notre config edit`: the scope's document in `$VISUAL`/`$EDITOR` (default `vi`), validated by `config.write` before it
 * replaces the file. An invalid edit is never written: a terminal may reopen it, and the temporary copy is removed either
 * way, so a refused edit leaves nothing behind.
 */
const editScope = Effect.fn('edit scope')(function* (options: Where) {
  const caller = yield* Caller
  const out = yield* Output
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  /** `$VISUAL`, then `$EDITOR`, then `vi`: a variable the provider cannot read is a failure with the fix, never a silent `vi`. */
  const editorVariable = (name: 'VISUAL' | 'EDITOR') =>
    Config.option(Config.String(name)).pipe(
      Effect.mapError(error => failure(`${name} could not be read: ${error.message}`, 'Set EDITOR (or VISUAL) to an editor on PATH.')),
    )
  const visual = yield* editorVariable('VISUAL')
  const editor = yield* editorVariable('EDITOR')
  const command = Option.getOrElse(
    Option.orElse(visual, () => editor),
    () => 'vi',
  )
  const where = whereOf(options)
  const current = yield* caller.invoke(configLocation, where)
  const directory = yield* fs.makeTempDirectory({ prefix: 'notre-config-' }).pipe(Effect.mapError(error => failure(error.message, 'Check TMPDIR.')))
  const file = path.join(directory, 'config.json')
  yield* fs.writeFileString(file, `${JSON.stringify(current.document, null, 2)}\n`).pipe(Effect.mapError(error => failure(error.message, 'Check TMPDIR.')))
  const invalidHint = 'Nothing was written: fix the edit and run `notre config edit` again.'
  const invalid = (message: string, hint = invalidHint) => failure(message, hint)
  const askAgain = (message: string, hint?: string) =>
    Effect.gen(function* () {
      const explanation = hint ?? invalidHint
      const again = yield* ask({
        yes: false,
        question: `invalid: ${message}${hint === undefined ? '' : `\n${hint}`}\nOpen the editor again?`,
        unattended: {
          message: `invalid: ${message}; nothing was written`,
          hint: explanation,
        },
      })

      if (again) return true

      return yield* invalid(`invalid: ${message}; nothing was written`, explanation)
    })
  // The whole edit runs under one teardown: an editor that exits non-zero, invalid JSON, a refused write and a written
  // edit all leave no `notre-config-*` directory in the system temp root.
  const edited = Effect.gen(function* () {
    for (;;) {
      const exit = yield* spawner
        .exitCode(
          ChildProcess.make('/bin/sh', ['-c', `${command} "$1"`, 'notre-config-edit', file], {
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
            extendEnv: true,
          }),
        )
        .pipe(Effect.mapError(error => failure(`${command} could not start: ${error.message}`, 'Set EDITOR (or VISUAL) to an editor on PATH.')))
      if (exit !== 0) return yield* invalid(`${command} exited with ${exit}; nothing was written`)
      const text = yield* fs.readFileString(file).pipe(Effect.mapError(error => invalid(error.message)))
      const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text)
      const checked = Option.isNone(parsed)
        ? Option.some('the file is not valid JSON')
        : yield* caller.invoke(configWrite, { ...where, document: parsed.value, dryRun: true }).pipe(
            Effect.as(Option.none<string>()),
            Effect.catch(error => Effect.succeed(Option.some(error.message))),
          )
      if (Option.isSome(checked)) {
        yield* askAgain(checked.value)
        continue
      }
      if (Option.isNone(parsed)) return yield* invalid('the file is not valid JSON')
      const written = yield* caller
        .invokeTyped(configWrite, { ...where, document: parsed.value })
        .pipe(Effect.catchTag('ConfigValueInvalid', error => askAgain(error.message, error.hint).pipe(Effect.as(undefined))))
      if (written === undefined) continue
      return yield* render(
        written,
        Effect.gen(function* () {
          if (written.changes.length === 0) return yield* out.line(`no change to ${written.location}`)
          for (const change of written.changes) yield* out.line(actionLine(change))
          yield* out.status(editOutcomeLine(written, caller.remote))
        }),
      )
    }
  })
  return yield* edited.pipe(Effect.ensuring(fs.remove(directory, { recursive: true }).pipe(Effect.ignore)))
})

const noFields = Schema.Struct({})
const scopes = ['installation', 'project', 'thread'] as const
const scope = Schema.optionalKey(
  Schema.Literals(scopes).annotate({
    description: "installation (default) | project (this project's .notrecode/config.json) | thread (needs --thread).",
  }),
)
const writeScope = Schema.optionalKey(
  Schema.Literals(['installation', 'profile', 'project', 'thread']).annotate({
    description:
      "installation | profile (the active user profile's own file) | project (this project's .notrecode/config.json) | thread (needs --thread). Default: where it wins, the layer that sets it, else your profile for what travels with you.",
  }),
)
const thread = Schema.optionalKey(
  Schema.String.annotate({
    description: 'Thread id: `set`/`unset` write that thread only (approvals.mode, agent-loop.modelRoute, …); `get` shows its layer.',
  }),
)
const pluginIds = Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated plugin ids (`notre config schema` lists them).' }))
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))
/** Comma lists are what the flags have always taken: `--plugin a,b` is two plugins, and a message names the operation. */
const commaList = (text: string | undefined) =>
  (text ?? '')
    .split(',')
    .map(each => each.trim())
    .filter(each => each !== '')

export const get = defineCliCommand({
  args: Schema.Struct({
    key: Schema.optionalKey(Schema.String.annotate({ description: 'One setting; omitted lists every setting (`*` marks non-defaults).' })),
  }),
  flags: Schema.Struct({
    plugin: Schema.optionalKey(Schema.String.annotate({ description: "Only this plugin's settings." })),
    thread,
  }),
  run: ({ args, flags }) => showSettings({ key: args.key, plugin: flags.plugin, thread: flags.thread }),
})

export const set = defineCliCommand({
  args: Schema.Struct({
    key: Schema.String.annotate({ description: 'Setting key, e.g. server.port or runs.pollIntervalMillis (`notre config search`).' }),
    value: Schema.String.annotate({ description: 'JSON (8080, true, ["a"], {"id":"me"}) or a plain string; - reads stdin.' }),
  }),
  flags: Schema.Struct({ scope: writeScope, thread }),
  run: ({ args, flags }) => writeSetting({ key: args.key, value: args.value, scope: flags.scope, thread: flags.thread }),
})

export const unset = defineCliCommand({
  args: Schema.Struct({
    key: Schema.String.annotate({ description: 'Setting key, e.g. server.port or runs.pollIntervalMillis (`notre config search`).' }),
  }),
  flags: Schema.Struct({ scope: writeScope, thread }),
  run: ({ args, flags }) => removeSetting({ key: args.key, scope: flags.scope, thread: flags.thread }),
})

export const undo = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    scope: Schema.optionalKey(
      Schema.Literals(['installation', 'profile', 'project', 'thread']).annotate({ description: 'Undo the last change in this layer only.' }),
    ),
  }),
  run: ({ flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const result = yield* caller.invokeTyped(configUndo, flags)
      yield* render(
        result,
        Effect.gen(function* () {
          const undone = result.undone
          if (undone === null) return yield* out.status(result.hint)
          yield* out.line(`${undone.key} = ${undone.value === null ? '(unset)' : show(undone.value)}  [${undone.scope}: ${undone.location}]`)
          yield* out.status(result.hint)
          if (undone.note !== null) yield* out.status(undone.note)
        }),
      )
    }),
})

export const diff = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({ plugin: pluginIds, thread }),
  run: ({ flags }) => showDiff({ plugins: commaList(flags.plugin), thread: flags.thread }),
})

export const search = defineCliCommand({
  args: Schema.Struct({
    words: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({ description: 'Words to find in keys, plugins and descriptions; @modified for non-defaults only.' }),
    ),
  }),
  flags: Schema.Struct({
    modified: toggle('Only settings that differ from their default.'),
    limit: Schema.optionalKey(Schema.Int.annotate({ description: 'Maximum hits (1–500, default 50).' })),
  }),
  run: ({ args, flags }) => findSettings({ words: args.words ?? [], modified: flags.modified === true, limit: flags.limit }),
})

export const schema = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    plugin: Schema.optionalKey(Schema.String.annotate({ description: 'One plugin.' })),
    key: Schema.optionalKey(Schema.String.annotate({ description: 'One setting.' })),
  }),
  run: ({ flags }) => showSchema({ plugin: flags.plugin, key: flags.key }),
})

export const exportConfig = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    plugin: pluginIds,
    key: Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated setting keys.' })),
    out: Schema.optionalKey(Schema.String.annotate({ description: 'Write the document to this file instead of stdout.' })),
    share: toggle('Print the short notre1. share string instead of JSON.'),
    noPlugins: toggle('Leave out the built-in switches and installed plugin list.'),
    full: toggle('List every built-in switch and plugin row, not only what differs from the defaults.'),
    section: Schema.optionalKey(
      Schema.String.annotate({ description: 'Comma-separated parts beyond settings: layouts, packs, skills, compositions, themes, or all.' }),
    ),
    all: toggle('The whole setup: every section (same as --section all).'),
  }),
  run: ({ flags }) =>
    exportDocument({
      plugins: commaList(flags.plugin),
      keys: commaList(flags.key),
      out: flags.out,
      share: flags.share === true,
      includePlugins: flags.noPlugins !== true,
      full: flags.full === true,
      sections: flags.all === true ? ['all'] : commaList(flags.section),
    }),
})

export const importConfig = defineCliCommand({
  args: Schema.Struct({
    source: Schema.String.annotate({ description: 'An export file, a notre1. share string, or - for stdin.' }),
  }),
  flags: Schema.Struct({
    apply: toggle('Write the changes (default: preview only).'),
    yes: toggle('With --apply: write without asking.'),
    replace: toggle('Unset local settings of the imported plugins that the document does not name (default: merge).'),
    install: toggle('Install the plugins the document lists and this installation lacks, from the source it names, then apply their settings.'),
    plugin: pluginIds,
    section: Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated sections to import (default: every one the document carries).' })),
  }),
  run: ({ args, flags }) =>
    importDocument({
      source: args.source,
      apply: flags.apply === true,
      yes: flags.yes === true,
      replace: flags.replace === true,
      install: flags.install === true,
      plugins: commaList(flags.plugin),
      sections: commaList(flags.section),
    }),
})

export const edit = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({ scope, thread }),
  run: ({ flags }) => editScope({ scope: flags.scope, thread: flags.thread }),
})

import { Effect, FileSystem, Path, Record, Schema } from 'effect'
import type { IsolationGrant } from '@notrecode/plugin-host'
import { ConfigFile, type JsonObject } from '@notrecode/runtime/config-file'
import { contentDirectory, contentHash, listFiles } from '@notrecode/runtime/content-hash'
import { Lockfile, LockEntry, PluginOperationFailed } from './contracts.ts'

const { failed, readJsonObject, writeText, writeJson, snapshot, restore, pluginSettings, withPluginSetting, describeChange } = ConfigFile

/** Any platform or crypto failure becomes a `PluginOperationFailed` with the recovery path. */
const orFail =
  (hint: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, error => (error instanceof PluginOperationFailed ? error : failed(error.message, hint)))

const copyTree = Effect.fn('copy tree')(function* (options: { readonly from: string; readonly to: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const file of yield* listFiles(options.from)) {
    const target = path.join(options.to, file)
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.copyFile(path.join(options.from, file), target)
  }
})

const JsonText = Schema.fromJsonString(Schema.Json)
export type { JsonObject } from '@notrecode/runtime/config-file'

/** Removes `plugins.installed.<id>` entirely. */
const withoutInstalled = (config: JsonObject, id: string): JsonObject =>
  withPluginSetting({
    config: withPluginSetting({ config, section: 'installed', id, key: 'enabled', value: undefined }),
    section: 'installed',
    id,
    key: 'config',
    value: undefined,
  })

const decodeLock = Schema.decodeUnknownEffect(Schema.fromJsonString(Lockfile))

const emptyLock: Lockfile = { lockfileVersion: 1, plugins: {} }

const readLock = Effect.fn('lock read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file))) return emptyLock
  return yield* decodeLock(yield* fs.readFileString(file)).pipe(
    Effect.mapError(error =>
      failed(`${file} is not a valid lockfile: ${error.message}`, 'Restore it from version control, or delete it and install the plugins again.'),
    ),
  )
})

const encodeLock = Schema.encodeSync(Schema.fromJsonString(Lockfile))

/** The text `encodeLock` printed, read back as plain JSON so it can be written out indented. */
const readBackJson = Schema.decodeUnknownSync(JsonText)

/** Sorted by id, so the same set of plugins always writes the same bytes. */
const writeLock = (file: string, lock: Lockfile) =>
  writeText(
    file,
    `${JSON.stringify(
      readBackJson(
        encodeLock({ lockfileVersion: 1, plugins: Record.fromEntries(Object.entries(lock.plugins).sort(([left], [right]) => left.localeCompare(right))) }),
      ),
      null,
      2,
    )}\n`,
  )

/** Every lock entry a plugin ever had, by integrity: what `plugins.revert` needs to write the lock of a version it serves again. */
const LockEntries = Schema.Record(Schema.String, LockEntry)
const decodeEntries = Schema.decodeUnknownEffect(Schema.fromJsonString(LockEntries))
const encodeEntries = Schema.encodeSync(Schema.fromJsonString(LockEntries))

const readEntries = Effect.fn('lock entries read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file))) return {}
  // A damaged record only costs the revert its lock rewrite, never the install that wrote it.
  return yield* Effect.orElseSucceed(
    Effect.flatMap(fs.readFileString(file), text => decodeEntries(text)),
    (): Record<string, LockEntry> => ({}),
  )
})

const rememberEntry = Effect.fn('lock entry remember')(function* (options: { readonly file: string; readonly entry: LockEntry }) {
  const fs = yield* FileSystem.FileSystem
  const known = yield* readEntries(options.file)
  yield* fs.writeFileString(options.file, encodeEntries({ ...known, [options.entry.integrity]: options.entry }))
})

/**
 * The plugin file the plugin host loads for an installed plugin. It points at an immutable, content-addressed directory,
 * so an update is a new file content (a new hot-plugin version, with history and revert) and every module it imports has a
 * new URL. With an `isolation` grant (the plugin is not trusted) it holds no import at all: it tells the host to run the
 * entry in its own permission-limited process, so a grant change is a new version too. A trusted shim hands through what
 * the host reads beside the plugin (its check, the notification kinds it declares), since the host never sees the entry;
 * every shim carries the kinds its manifest declared as data.
 */
/** What a trusted plugin written in another language may do: everything a TypeScript one in-process could. */
const trustedGrant: IsolationGrant = { read: [], write: ['/'], childProcess: true, net: true, secrets: [], operations: ['*'] }

/**
 * The kinds the manifest declared as data, as the export the host reads beside the plugin (M69): the shim is the only file
 * of an isolated or other-language plugin the host imports, and it holds data, never the plugin's code.
 */
const declaredKinds = (entry: LockEntry) =>
  entry.notifications === undefined ? '' : `export const notificationKinds = ${JSON.stringify(entry.notifications, null, 2)}\n`

const shimText = (options: { readonly id: string; readonly entry: LockEntry; readonly source: string; readonly isolation?: IsolationGrant }) => {
  const target = `./${contentDirectory(options.entry.integrity)}/${options.entry.entry}`
  const kind = options.entry.kind
  if (kind !== undefined) {
    const polyglot = {
      id: options.id,
      version: options.entry.version,
      kind,
      root: `./${contentDirectory(options.entry.integrity)}`,
      entry: kind === 'stdio' ? (options.entry.command ?? [options.entry.entry]) : [options.entry.entry],
      grant: options.isolation ?? trustedGrant,
    }
    return `// Generated by the plugin manager for ${options.id} from ${options.source}; a ${kind} plugin the language host runs confined to what the user granted (notre plugins permissions ${options.id}).
// integrity ${options.entry.integrity}
export const polyglot = ${JSON.stringify(polyglot, null, 2)}
${declaredKinds(options.entry)}`
  }
  if (options.isolation !== undefined) {
    const isolated = {
      id: options.id,
      version: options.entry.version,
      root: `./${contentDirectory(options.entry.integrity)}`,
      entry: options.entry.entry,
      grant: options.isolation,
    }
    return `// Generated by the plugin manager for ${options.id} from ${options.source}; it runs isolated with what the user granted (notre plugins permissions ${options.id}).
// integrity ${options.entry.integrity}
export const isolated = ${JSON.stringify(isolated, null, 2)}
${declaredKinds(options.entry)}`
  }
  return `// Generated by the plugin manager for ${options.id} from ${options.source}; edit config, not this file.
// integrity ${options.entry.integrity}
import * as entry from '${target}'

export default entry.default
export const check = entry.check
export const notificationKinds = entry.notificationKinds${options.entry.notifications === undefined ? '' : ` ?? ${JSON.stringify(options.entry.notifications)}`}
`
}

/** Files the plugin manager owns: content trees and their hashes, the lockfile, config file edits and shims. */
export class Store {
  static readonly failed = failed
  static readonly orFail = orFail
  static readonly listFiles = listFiles
  static readonly contentHash = contentHash
  static readonly copyTree = copyTree
  static readonly readJsonObject = readJsonObject
  static readonly writeJson = writeJson
  static readonly snapshot = snapshot
  static readonly restore = restore
  static readonly pluginSettings = pluginSettings
  static readonly withPluginSetting = withPluginSetting
  static readonly withoutInstalled = withoutInstalled
  static readonly readLock = readLock
  static readonly writeLock = writeLock
  static readonly contentDirectory = contentDirectory
  static readonly shimText = shimText
  static readonly readEntries = readEntries
  static readonly rememberEntry = rememberEntry
  static readonly describeChange = describeChange
}

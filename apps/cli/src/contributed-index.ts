import type { ArgumentCompletion, CommandEntry } from './command-table.ts'
import { contributedIndex } from './contributed.gen.ts'

/** A plugin's manifest row marks its everyday commands; every other row leaves the field out (`exactOptionalPropertyTypes`). */
const featuredOf = (entry: { readonly featured?: boolean }): Pick<CommandEntry, 'featured'> => (entry.featured === true ? { featured: true } : {})

/** The candidates a row's first argument takes (`thread` ids for `threads show`), so `notre __complete` loads no module. */
const completeOf = (entry: { readonly complete?: ArgumentCompletion | undefined }): Pick<CommandEntry, 'complete'> =>
  entry.complete === undefined ? {} : { complete: entry.complete }

/** A streaming row (`threads tail`) is not a REPL slash command; every other row leaves the field out. */
const replOf = (entry: { readonly repl?: boolean | undefined }): Pick<CommandEntry, 'repl'> => (entry.repl === false ? { repl: false } : {})

/** An interactive surface (`notre tui`): nothing it opens with depends on which plugins are on, so no boot decides it. */
const interactiveOf = (entry: { readonly interactive?: boolean | undefined }): Pick<CommandEntry, 'interactive'> =>
  entry.interactive === true ? { interactive: true } : {}

/** The shorthand a plugin declared on its own row, read beside the words it abbreviates (`notre t n` = `notre threads new`). */
const aliasOf = (entry: { readonly alias?: string | undefined }): Pick<CommandEntry, 'alias'> => (entry.alias === undefined ? {} : { alias: entry.alias })

/**
 * A manifest row reaches a server the same way a hand-written one does: `localOnly` stays in this process, `url` names
 * its server with its own flag (`notre fleet enroll --url`), and every other row takes `--remote` like a generated command.
 */
const remoteOf = (remote: { readonly localOnly: string } | { readonly url: string } | undefined): NonNullable<CommandEntry['remote']> => {
  if (remote === undefined) return { via: 'remote' }
  return 'localOnly' in remote ? { localOnly: remote.localOnly } : { via: 'url' }
}

export const contributedEntries: ReadonlyArray<CommandEntry> = contributedIndex.map(entry => {
  const replaces = entry.replaces
  const declared: CommandEntry = {
    path: entry.path.join(' '),
    summary: entry.summary,
    target:
      entry.operations.length === 0 && entry.remote !== undefined && 'localOnly' in entry.remote
        ? { kind: 'local', action: entry.remote.localOnly }
        : { kind: 'operations', operations: entry.operations },
    json: entry.json,
    plugin: entry.plugin,
    remote: remoteOf(entry.remote),
    ...featuredOf(entry),
    ...completeOf(entry),
    ...replOf(entry),
    ...interactiveOf(entry),
    ...aliasOf(entry),
  }
  return replaces === undefined ? declared : { ...declared, replaces }
})

export const contributedRoots = [...new Set(contributedIndex.map(entry => entry.path[0]))]

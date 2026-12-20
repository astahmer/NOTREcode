import { Effect, FileSystem, Path } from 'effect'

/**
 * The command files `apps/cli` may still hold, and why. Every other command is a plugin's `cli` contribution: it is
 * declared in the plugin manifest (so help, completion and the typo guard never load it) and its module lives in the
 * plugin's package (`@notrecode/budgets/cli/budgets`). A new hand-written file costs every `notre` boot and bypasses that
 * API, so adding one without a row here fails until the author moves it to the owning plugin — or records why the
 * bootstrap itself must keep it.
 *
 * Every reason starts with `keep:`: a row says what the bootstrap keeps and why, never that the file is still waiting for
 * a move. A row that says the latter is a move this list would hide, and the move deletes it instead.
 *
 * The rule is one module with one command (`node --run commands:check`, the `commands` step of `node --run lint`), so a
 * landing gate and the author's preview run the identical code; the fixture test drives the same rule, it never keeps a
 * second copy of the list.
 */
export const coreCommands = {
  'completion-scripts.ts': 'keep: installs shell completion',
  'completions.ts': 'keep: shell completion needs the command tree it completes',
  'guide.ts': 'keep: the guide is help text (`notre guide`)',
  'lkg.ts': 'keep: last-known-good recovery must run without a kernel',
  'logs.ts': 'keep: reads this CLI’s own shared-server log slot',
  'ops.ts': 'keep: registry introspection (`notre ops *`)',
  'plugin-history.ts': 'keep: `plugins revert` and `plugins forget` call the hot-plugin host, which is the boot a plugin cannot reach',
  'repl.ts': 'keep: the REPL entry',
  'serve-control.ts': 'keep: `notre serve status` and `notre serve stop` read and signal the serving process without booting a kernel',
  'serve-install.ts': 'keep: `notre serve install` writes the service unit',
  'serve-replace.ts': 'keep: `notre serve` meeting another build starts a local takeover from the invoking entry before booting a kernel',
  'serve-restart.ts':
    'keep: the managed-service restart an update owes is a module the update path calls, not a command (`notre serve install` keeps its own beside it)',
  'serve.ts': 'keep: `notre serve` entry',
  'setup-web.ts': 'keep: `notre setup --web` finds or starts this home’s `notre serve` before any plugin loads',
  'setup.ts':
    'keep: guided onboarding routes the walk before any plugin loads; the walk engine is the plugin manager’s (`@notrecode/plugin-manager/cli/setup-walk`)',
  'status.ts': 'keep: runtime.info is the runtime core, not a plugin',
  'tools.ts': 'keep: the generic any-operation call (`notre tool`)',
  'trust.ts': 'keep: trust gates plugin loading itself',
  'tui.ts': 'keep: the TUI entry',
  'upgrade.ts': 'keep: upgrade must run without a kernel',
} satisfies Readonly<Record<string, string>>

/** The one directory the rule reads, relative to the repository root. */
export const commandsDirectory = 'apps/cli/src/commands'

/** A file that may not stay, and the one move that settles it. */
interface UnlistedCommand {
  readonly file: string
  readonly problem: string
}

/** The rows by file name, so a file read off disk is judged by an exact lookup. */
const rowsOf = (core: Readonly<Record<string, string>>) => new Map(Object.entries(core))

const defaultRows = rowsOf(coreCommands)
interface CommandFiles {
  /** The `.ts` files on disk, sorted, repository-relative. */
  readonly files: ReadonlyArray<string>
  readonly unlisted: ReadonlyArray<UnlistedCommand>
}

const moveToPlugin =
  'declare it in that plugin’s `notrecode.cli` manifest and export a `defineCliCommand` module from `./cli/*`, so help never boots the plugin; only the bootstrap commands stay here, each with its reason in tooling/cli-commands/commands.ts'

/** What keeps a file on disk from being a bootstrap command, or a row from being a reason. */
const violationsOf = (input: { readonly files: ReadonlyArray<string>; readonly core?: Readonly<Record<string, string>> }) => {
  const declared = input.core === undefined ? defaultRows : rowsOf(input.core)
  // An empty list is a broken read, not a clean tree: the directory moved or the filter stopped matching.
  if (input.files.length === 0)
    return [{ file: commandsDirectory, problem: 'the directory holds no .ts file: read the rule again, or point it at where the commands live now' }]
  const found = new Set(input.files)
  const violations = input.files.flatMap(file => {
    const reason = declared.get(file)
    if (reason === undefined) return [{ file: `${commandsDirectory}/${file}`, problem: `a new hand-written command belongs in its plugin: ${moveToPlugin}` }]
    if (reason.startsWith('keep:')) return []
    return [
      {
        file: `${commandsDirectory}/${file}`,
        problem:
          'its row must open its reason with `keep:`: a row that says the file still moves to a plugin is a move this list hides, so delete the row when the move lands instead of recording it here',
      },
    ]
  })
  // A row whose file is gone is the other half of the loop: the list may only shrink by deleting the row the move emptied.
  const gone = [...declared.keys()]
    .filter(file => !found.has(file))
    .map(file => ({
      file: `${commandsDirectory}/${file}`,
      problem: 'its row names a file this directory no longer holds: delete the row, so the list keeps saying what the bootstrap keeps',
    }))

  return [...violations, ...gone]
}

/** The list this rule reads, and its own verdict: what a caller prints or asserts on. */
export class CliCommands {
  /** The rule, over the files a checkout holds and the list it is judged against. */
  static readonly judge = violationsOf
  static readonly check = (options: { readonly root: string }): Effect.Effect<CommandFiles, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* fs.readDirectory(path.join(options.root, commandsDirectory)).pipe(
        Effect.map(entries => entries.filter(entry => entry.endsWith('.ts')).toSorted()),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )

      return { files, unlisted: violationsOf({ files }) }
    })
}

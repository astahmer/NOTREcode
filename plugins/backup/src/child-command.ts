import { OwnEntry } from '@notrecode/host'
import { Effect, FileSystem, Option, Path } from 'effect'

/**
 * Where one of the plugin's own child entries runs from: `backup-main.ts` or `check-archive-main.ts`, the files the server
 * spawns so a snapshot, an archive or a reread stays off its event loop and outlives it.
 *
 * A checkout ships those files beside this module; a shipped bundle ships chunks, so naming `./backup-main.ts` beside
 * `dist/chunks/*.mjs` named a file no installation has and the child never started (the live server runs the bundle). The
 * rule is the keeper's (`plugins/agent-runtimes/src/keeper/client.ts`): the source file when it exists, else the running
 * bundle or binary re-entered by a hidden command (`__backup`, `__check-archive`), as `notre __keeper` is. When this build
 * can do neither, `command` answers `undefined` and the caller refuses out loud: a gate backup that silently ran inside the
 * server is the bug this design removes.
 */

/** One child entry: the source file beside this module, and the hidden command a bundle re-enters it with. */
export interface ChildEntry {
  readonly file: string
  readonly hidden: string
}

/** One child, ready to spawn: the executable and the arguments after it. */
export interface ChildCommand {
  readonly execPath: string
  readonly args: ReadonlyArray<string>
}

/**
 * The command that runs `input.entry`, or `undefined` when this build can reach it neither way: the source file when it is
 * there, the bundle re-entered with its hidden command when the running script is a `.mjs` or a compiled binary's `$bunfs`
 * entry. Pure, so both shapes are a test.
 */
const command = (input: {
  /** The source entry `input.entry.file` resolves to beside the module that starts it, when it resolves at all. */
  readonly source: string | undefined
  /** Whether that source file exists: in a bundle it does not. */
  readonly sourceExists: boolean
  readonly execPath: string
  /** `Host.script`: the script this runtime was started with, absent off Node. */
  readonly script: string | undefined
  readonly entry: ChildEntry
}): ChildCommand | undefined => {
  if (input.source !== undefined && input.sourceExists) return { execPath: input.execPath, args: [input.source] }
  const [execPath, ...args] = OwnEntry.reenter({ execPath: input.execPath, script: input.script, args: [input.entry.hidden] }) ?? []

  return execPath === undefined ? undefined : { execPath, args }
}

/**
 * The child's own arguments: a bundle re-enters the entry with its hidden command first, a source file does not carry
 * one, so an entry reads the same arguments either way.
 */
const args = (input: { readonly args: ReadonlyArray<string>; readonly entry: ChildEntry }) =>
  input.args[0] === input.entry.hidden ? input.args.slice(1) : input.args

/**
 * `command` for this process: reads the source file's existence beside the module and this runtime's script.
 */
const of = Effect.fn('backup child command')(function* (input: {
  readonly entry: ChildEntry
  readonly execPath: string
  readonly script: string | undefined
  /** The module whose neighbours the source entry sits beside: `import.meta.url` unless a test names another. */
  readonly moduleUrl?: string | URL | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const source = yield* path.fromFileUrl(new URL(`./${input.entry.file}`, input.moduleUrl ?? import.meta.url)).pipe(Effect.option)
  const sourceExists = Option.isSome(source) ? yield* fs.exists(source.value).pipe(Effect.orElseSucceed(() => false)) : false

  return command({
    source: Option.getOrUndefined(source),
    sourceExists,
    execPath: input.execPath,
    script: yield* OwnEntry.of(input.script),
    entry: input.entry,
  })
})

/** The plugin's two children, and how this build starts one: one place, so both entries read the same rule. */
export class Child {
  /** One gate backup (`backup-main.ts`), the child that outlives the server. */
  static readonly backup: ChildEntry = { file: 'backup-main.ts', hidden: '__backup' }
  /** The full check of one archive (`check-archive-main.ts`), kept off the server's event loop. */
  static readonly check: ChildEntry = { file: 'check-archive-main.ts', hidden: '__check-archive' }
  static readonly command = command
  static readonly args = args
  static readonly of = of
  /**
   * What `ps` shows of a running child: the source file's name, or the hidden command that re-entered the bundle. Both, so
   * a live child is proven live whichever way this build started it, and a reused pid is still proven not to be one.
   */
  static readonly marks = (entry: ChildEntry) => [entry.file.replace(/\.ts$/u, ''), entry.hidden]
}

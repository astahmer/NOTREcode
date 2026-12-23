import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * The Start pages whose runnable blocks run here, in this order. A block is runnable when the line above its fence is
 * `<!-- doc-run -->`, which expects exit 0, or `<!-- doc-run: exit N -->`, for a run the page documents as ending
 * non-zero (a piped `notre setup` on a home with no model prints the blocking step and exits 1, which is the behavior the
 * page promises an installer). `<!-- doc-skip: <reason> -->` says why a fence does not run (it downloads a release,
 * starts a server, needs a relay). Every fence must carry one of the three, so a new block cannot quietly go untested,
 * and the expected exit code is asserted exactly.
 */
const pages = ['docs/start/quick-start.md', 'docs/start/concepts.md'] as const

const transcript = 'docs/start/quick-start.transcript.txt'

/**
 * An output longer than `maxLines` keeps its first `keptLines` and `…`: the point is that the command ran. More rows of
 * `notre ops list` would make this file stale with every operation a plugin adds or describes better.
 */
const maxLines = 40
const keptLines = 3

interface Block {
  readonly page: string
  /** The line of the opening fence: what a failure names. */
  readonly line: number
  readonly tag: 'run' | 'skip' | 'none'
  readonly reason: string | undefined
  /** The exit code the page documents for this block: 0 unless its tag names another. */
  readonly exit: number
  readonly commands: ReadonlyArray<string>
}

/** Every shell block of a page, with the tag on the line above its opening fence and the commands it holds. */
export const blocks = (page: string, markdown: string): ReadonlyArray<Block> => {
  const lines = markdown.split('\n')
  const found: Array<Block> = []
  let open: { readonly line: number; readonly tag: Block['tag']; readonly reason: string | undefined; readonly exit: number } | undefined
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/u.test(line)) {
      if (open === undefined) {
        const above =
          lines
            .slice(0, index)
            .reverse()
            .find(candidate => candidate.trim().length > 0) ?? ''
        const run = /^\s*<!--\s*doc-run(?::\s*exit\s+(\d+))?\s*-->\s*$/u.exec(above)
        const skip = /^\s*<!--\s*doc-skip:\s*(\S.*?)\s*-->\s*$/u.exec(above)
        open = {
          line: index + 1,
          tag: run === null ? (skip === null ? 'none' : 'skip') : 'run',
          reason: skip?.[1],
          exit: run?.[1] === undefined ? 0 : Number(run[1]),
        }
        continue
      }
      found.push({ page, ...open, commands: commandsOf(lines.slice(open.line, index)) })
      open = undefined
      continue
    }
  }
  return found
}

const commandsOf = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.flatMap(line => {
    const command = line.replace(/^\s*\$\s+/u, '').trim()
    return command.length === 0 || command.startsWith('#') ? [] : [command]
  })

/** The arguments of one `notre …` line, quotes removed: the page writes shell, this runs the CLI. */
export const argsOf = (command: string): ReadonlyArray<string> => {
  assert.isTrue(/^notre(?:\s|$)/u.test(command), `a doc-run line must start with \`notre\`: ${command}`)
  const args: Array<string> = []
  let current = ''
  let quote: '"' | "'" | undefined
  for (const character of command.replace(/^notre\s*/u, '')) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      else current += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (/\s/u.test(character)) {
      if (current.length > 0) args.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (current.length > 0) args.push(current)
  return args
}

/**
 * A path as a pattern that also matches it wrapped: a key/value screen breaks a value past its width onto an indented
 * next line, and the temporary directory's length (long under macOS's /private/var/folders) decides whether it does.
 */
const wrappable = (path: string) =>
  new RegExp([...path].map(character => character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join(String.raw`(?:\n[ \t]*)?`), 'gu')

/** Ids, paths and durations change every run: they become the placeholders `apps/cli/artifacts/README.md` names. */
export const normalize = (text: string, dirs: Scratch): string =>
  text
    // `notre trust` prints the real path, which macOS prefixes with /private.
    .replace(wrappable(`/private${dirs.project}`), '<project>')
    .replace(wrappable(dirs.home), '<home>')
    .replace(wrappable(dirs.project), '<project>')
    .replace(/^notrecode local · boot \d+ ms$/gmu, 'notrecode local · boot <ms> ms')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, '<id>')
    // `notre runs list` prints the first 8 characters of the run and thread ids (e98d80a5f).
    .replace(/^[0-9a-f]{8}(\s+\S+\s+\S+\s+)/gmu, '<id>$1')
    .replace(/^(<id>\s+\S+\s+\S+\s+)[0-9a-f]{8}(?=\s)/gmu, '$1<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')

const cut = (output: string): ReadonlyArray<string> => {
  const lines = output.replace(/\n$/u, '').split('\n')
  return lines.length <= maxLines ? lines : [...lines.slice(0, keptLines), '…']
}

const header = [
  '# Executed doc commands: every `<!-- doc-run -->` block of the two Start pages, in page order.',
  '# One scratch installation (NOTRECODE_HOME + project), HOME pinned to it, nothing configured and no account on the',
  '# machine: no token, no network, no model. Regenerate with NOTRECODE_SCREENSHOTS=1.',
  '# A block the page documents as ending non-zero prints its code, `error:` and `hint:`; every other block exits 0.',
  `# Placeholders: <home>, <project>, <id> (a thread, run or message id), <time>, <ms>; \`…\` cuts an output past ${String(maxLines)} lines to its first ${String(keptLines)}.`,
]

describe('the Start pages run', () => {
  // One in-process `notre` boot per runnable block: seconds when idle, tens of seconds on a loaded machine.
  it.live(
    'every shell block is tagged, every <!-- doc-run --> block exits as the page documents, and the committed transcript matches',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repo = path.resolve(import.meta.dirname, '..', '..')
        const dirs = yield* scratch

        const recorded: Array<string> = [...header]
        for (const page of pages) {
          recorded.push('', `# ${page}`)
          const markdown = yield* fs.readFileString(path.join(repo, page))
          for (const block of blocks(page, markdown)) {
            assert.notStrictEqual(
              block.tag,
              'none',
              `${page}:${String(block.line)}: a shell block needs \`<!-- doc-run -->\`, \`<!-- doc-run: exit 1 -->\` or \`<!-- doc-skip: <reason> -->\` above it`,
            )
            if (block.tag === 'skip') {
              assert.isDefined(block.reason, `${page}:${String(block.line)}: a doc-skip block says why it is skipped`)
              continue
            }
            for (const command of block.commands) {
              const result = yield* runCliIn({
                home: dirs.home,
                project: dirs.project,
                args: argsOf(command),
                env: { NOTRECODE_OPEN: '0' },
              })
              assert.strictEqual(
                result.exitCode,
                block.exit,
                `${page}:${String(block.line)}: \`${command}\` exited ${String(result.exitCode)}, the page documents ${String(block.exit)}:\n${normalize(result.output, dirs)}`,
              )
              recorded.push(`$ ${command}`)
              // A command that printed nothing records no blank line: the exit code and hint below are its whole output.
              const printed = normalize(result.output, dirs)
              if (printed.trim().length > 0) recorded.push(...cut(printed))
              // A run the page documents as ending non-zero records the code and the recovery path the binary prints,
              // so a reader never takes the block for a clean one and the hint it promises is on the evidence too.
              if (block.exit !== 0) {
                assert.isDefined(result.failure, `${page}:${String(block.line)}: \`${command}\` exits ${String(block.exit)} with a failure`)
                recorded.push(
                  `# exit ${String(block.exit)}`,
                  `error: ${normalize(result.failure.message, dirs)}`,
                  `hint: ${normalize(result.failure.hint, dirs)}`,
                )
              }
            }
          }
        }

        const written = `${recorded.join('\n')}\n`
        const file = path.join(repo, transcript)
        const screenshots = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
        if (screenshots === '1') {
          yield* fs.writeFileString(file, written)
          return
        }
        const committed = yield* fs.readFileString(file)
        assert.strictEqual(
          written,
          committed,
          'the Start pages print something else than the committed transcript: regenerate with NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run docs/test/quick-start.system.test.ts',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000,
  )
})

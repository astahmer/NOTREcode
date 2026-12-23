import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre plugins revert <id>` declared its argument as an integer, so neither way a person names an entry worked. The
 * plugin id that `notre guide plugins` implies (`notre plugins revert hello`) answered with the parse error ("Expected a
 * string representing a finite number"), and so did the id `notre plugins history` prints (`#4`), whose description says
 * it is the one to pass. The command now reads the printed entry (`#4`) or its bare number, and says what to pass when
 * the value is neither.
 */

const files = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'spoke',
    name: 'Spoke',
    description: 'Says hello.',
    version: '1.0.0',
    entry: 'src/spoke.ts',
    capabilities: { operations: ['spoke.hello'] },
  }),
  'src/spoke.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const hello = defineOperation({
  id: 'spoke.hello',
  kind: 'query',
  description: 'Says hello.',
  input: Schema.Struct({}),
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'spoke',
  version: '1.0.0',
  operations: [hello],
  setup: Effect.succeed([
    contribute(hello).impl({ name: 'spoke', run: () => Effect.succeed({ text: 'hello' }) }),
    exposeTools({ name: 'spoke', entries: [{ _tag: 'Tool', operation: 'spoke.hello' }] }),
  ]),
})
`,
} as const

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

/** A plugin source directory inside this package, so its imports resolve the way an installed one's do. */
const writeSource = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }
  })

/** The newest history entry, spelled exactly as `notre plugins history` prints it. */
const printedEntry = (history: string) =>
  [...history.matchAll(/^#(\d+)\t\S+\t(\S+)(.*)$/gmu)].map(match => ({ printed: `#${match[1]}`, status: match[2], rest: match[3] })).at(-1)?.printed

/** The first entry a fresh home records: the boot before any plugin file existed. */
const emptyEntry = (history: string) => [...history.matchAll(/^#(\d+)\t\S+\t(\S+)\n?/gmu)].find(match => match[2] === 'good')?.[1]

describe('`notre plugins revert` names the entry `notre plugins history` prints', () => {
  live(
    'refuses a plugin id with a sentence, and reverts when handed the id the history printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'spoke-source')
        yield* writeSource(source)

        const installed = yield* notre(dirs, ['plugins', 'install', source, '--disabled', '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)
        const enabled = yield* notre(dirs, ['plugins', 'enable', 'spoke'])
        assert.isTrue(enabled.success, enabled.output)

        const history = yield* notre(dirs, ['plugins', 'history'])
        assert.isTrue(history.success, history.output)
        const printed = printedEntry(history.stdout)
        assert.isDefined(printed, history.stdout)

        // The plugin id, which is what the guide implies: a sentence naming the command, not the parse error.
        const wrong = yield* notre(dirs, ['plugins', 'revert', 'spoke'])
        assert.isFalse(wrong.success, wrong.output)
        assert.strictEqual(wrong.exitCode, 2)
        assert.include(wrong.failure?.message ?? '', 'spoke is not a history entry id')
        assert.include(wrong.failure?.hint ?? '', 'notre plugins history')
        assert.notInclude(wrong.failure?.message ?? '', 'Expected a string')

        // The entry as the history prints it (`#2`), which the argument description promises.
        const reverted = yield* notre(dirs, ['plugins', 'revert', printed])
        assert.isTrue(reverted.success, reverted.output)
        assert.include(reverted.stdout, 'is already serving', 'the outcome reads as a sentence, not as its Schema')
        assert.notInclude(reverted.stdout, '"_tag"', 'a person reads a sentence; --json is the machine path')

        // The version a fresh home records before any plugin existed holds no file: reverting to it deletes them all.
        const empty = emptyEntry(history.stdout)
        assert.isDefined(empty, history.stdout)
        const refused = yield* notre(dirs, ['plugins', 'revert', `#${empty}`, '--restore-files'])
        assert.isFalse(refused.success, refused.output)
        assert.include(refused.failure?.message ?? '', 'holds no plugin file')
        assert.include(refused.failure?.hint ?? '', 'notre plugins remove')
      }),
    120_000,
  )
})

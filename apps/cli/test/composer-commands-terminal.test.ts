import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SlashArgv } from '@notrecode/cli-plugin/argv'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { Effect, Schema } from 'effect'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { generatedInput } from '../src/exposed/call.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The REPL's `/fork`, `/handoff`, `/rewind`, `/inbox` and `/usage` are no longer the shell's: each is its plugin's
 * `ComposerCommand` (ownership-round-2 S3). Read from a real installation's `ui.contributions`, each one runs an operation
 * in a terminal, moves to the thread its answer names where it should, and takes the words its operation's `notre` command
 * takes: the short form (one positional its declared input leaves open) and the flag spell the same input.
 */

const expected = {
  fork: { plugin: 'threads', operation: 'threads.fork', opens: 'id', short: ['3'], long: ['--at-seq', '3'], usage: '/fork [at-seq]' },
  handoff: {
    plugin: 'handoff',
    operation: 'threads.handoff',
    opens: 'handoff.threadId',
    short: ['codex'],
    long: ['--agent', 'codex'],
    usage: '/handoff [agent]',
  },
  rewind: {
    plugin: 'checkpoints',
    operation: 'checkpoints.rewind',
    opens: 'conversation.threadId',
    short: ['cp-1'],
    long: ['--checkpoint-id', 'cp-1'],
    usage: '/rewind [checkpoint-id]',
  },
  inbox: { plugin: 'inbox', operation: 'inbox.list', opens: undefined, short: ['all'], long: ['--status', 'all'], usage: '/inbox [status]' },
  usage: { plugin: 'usage', operation: 'usage.report', opens: undefined, short: [], long: ['--group-by', 'thread'], usage: '/usage' },
} as const

describe('the plugin commands a terminal runs', () => {
  it.effect(
    'each of /fork /handoff /rewind /inbox /usage is its plugin’s, runs an operation, and parses its words with that operation’s notre grammar',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ui', 'contributions', '--json'] })
        assert.strictEqual(listed.failure, undefined, listed.stderr)
        const commands = ComposerCommands.read(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(listed.stdout))
        for (const [slash, want] of Object.entries(expected)) {
          const command = commands.find(each => each.slash === slash)
          assert.isDefined(command, `/${slash} is contributed`)
          if (command === undefined) continue
          assert.deepStrictEqual([command.plugin, command.operation, command.opens], [want.plugin, want.operation, want.opens], `/${slash}`)
          const generated = exposedPlan.forOperation({ operations: builtinOperations, operation: command.operation })
          assert.isDefined(generated, `${command.operation} has a notre grammar`)
          if (generated === undefined) continue
          const positional = generated.positionals.map(each => each.field.key.join('.'))
          assert.strictEqual(ComposerCommands.usage(command, positional), want.usage, 'help shows the short form')
          const declared = JSON.stringify(ComposerCommands.input(command, 't-1'))
          const read = (words: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const argv = SlashArgv.parse({ command: generated, words, preset: ComposerCommands.preset(command) })
              assert.isDefined(argv, `/${slash} ${words.join(' ')} parses`)
              if (argv === undefined) return undefined
              return yield* generatedInput({ command: generated, values: argv.values, positionals: argv.positionals, input: declared })
            })
          const long = yield* read(want.long)
          if (want.short.length > 0)
            assert.deepStrictEqual(yield* read(want.short), long, `/${slash} ${want.short.join(' ')} is /${slash} ${want.long.join(' ')}`)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a scratch installation through `notre ui contributions`.
    30_000,
  )
})

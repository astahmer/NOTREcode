import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { OperationFailed, resolutionError } from '@notrecode/kernel/errors'
import { Cause, Effect, Schema, type Scope } from 'effect'
import { type CliFailure, cliErrors } from '../src/errors.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * What a person reads when a command fails (TRACKER G6): one sentence saying what went wrong, then the recovery path
 * under it. The kernel kinds (`SchemaError`, `UnknownOperation`, `OperationFailed`), an Effect `Cause` and a value
 * nothing could name are the renderer's problem, never the reader's — and only with `--verbose` may it add the tag and
 * the cause chain, under the recovery path.
 */

/** Everything `notre` prints for a failure: the sentence, then the recovery path under it (cli.ts). */
const printed = (failure: CliFailure): string => [`error: ${failure.message}`, `hint: ${failure.hint}`].join('\n')

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

/** The sentence the renderer must print once: no tag, no `Cause([Fail(…)])`, no `[object Object]`. */
const assertOnePlainSentence = (failure: CliFailure, expected: string) => {
  const text = printed(failure)
  assert.strictEqual(failure.message, expected, `one sentence, got:\n${text}`)
  assert.strictEqual(occurrences(failure.message, expected), 1, `the sentence prints once, got:\n${text}`)
  for (const internal of ['_tag', 'Cause([', 'Fail(', 'SchemaError', 'ParseError', 'OperationFailed', '[object Object]']) {
    assert.notInclude(text, internal, `no internal name, got:\n${text}`)
  }
  assert.isTrue(text.split('\n').at(-1)?.startsWith('hint: '), `the hint is last, got:\n${text}`)
}

const internalName = /_tag|CliFailure|OperationFailed|SchemaError|ParseError|ResolutionError|Cause\(|Cause\./u

/** The lines `notre` prints for a failure on stderr: the sentence, then the recovery path under it (cli.ts). */
const block = (failure: CliFailure): ReadonlyArray<string> => [`error: ${failure.message}`, `hint: ${failure.hint}`]

/** What every failure must read like, whatever shape it arrived in. */
const assertPlain = (failure: CliFailure): void => {
  assert.notMatch(failure.message, /\n/u, 'one message line: a cause chain is not a paragraph')
  assert.isAbove(failure.message.length, 0)
  assert.isAbove(failure.hint.length, 0, 'every failure names its recovery path')
  assert.notMatch(failure.message, internalName, 'the sentence names no internal type')
  const lines = block(failure)
  assert.strictEqual(lines.length, 2, 'one sentence, one hint')
  assert.strictEqual(lines.at(-1), `hint: ${failure.hint}`, 'the hint comes last')
}

const decodeError = Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, name: Schema.String }))({})))

/** The same message at three depths: what `Cause.pretty` of a nested failure hands the renderer today. */
interface NestedFailure {
  readonly _tag: string
  readonly message: string
  readonly cause?: NestedFailure
}

const repeated = (message: string, depth = 3): NestedFailure =>
  depth === 1 ? { _tag: 'RunFailed', message } : { _tag: 'RunFailed', message, cause: repeated(message, depth - 1) }

describe('a failure renders as one plain sentence, then its hint', () => {
  it('a cause chain that repeats its message prints it once', () => {
    const same = () => Cause.fail({ _tag: 'ThreadNotFound', message: 'thread nope', thread: 'nope' })
    const chain = Cause.combine(same(), Cause.combine(same(), same()))
    assertOnePlainSentence(cliErrors.renderError(chain), 'thread nope')
    assertOnePlainSentence(cliErrors.renderError(new Error('thread nope', { cause: new Error('thread nope') })), 'thread nope')
  })

  it('a decode error says the operation got an answer it could not read', () => {
    const decoded = Schema.decodeUnknownExit(Schema.Struct({ id: Schema.String }))({ nope: 1 })
    assert.strictEqual(decoded._tag, 'Failure')
    const parseError = decoded._tag === 'Failure' ? Cause.squash(decoded.cause) : undefined
    assertOnePlainSentence(
      cliErrors.renderError(new OperationFailed({ operationId: 'threads.list', error: parseError })),
      'threads.list got an answer it could not read',
    )
    // A command that names its operation says the same sentence, without the tag either.
    const commandFailure = cliErrors.renderCommandError(new OperationFailed({ operationId: 'threads.list', error: parseError }))
    assert.strictEqual(commandFailure.message, 'threads.list got an answer it could not read')
    assert.notInclude(commandFailure.message, 'Missing key')
  })

  it('a failure nothing can name still reads as a sentence', () => {
    assertOnePlainSentence(
      cliErrors.renderError({ _tag: 'UnknownOperation', operationId: 'threads.lst' }),
      'threads.lst is not an operation this installation provides',
    )
    assertOnePlainSentence(cliErrors.renderError({ nothing: 'recognisable' }), '{"nothing":"recognisable"}')
  })

  it('--verbose alone adds the tag and the cause chain, and the hint stays last', () => {
    const chain = Cause.combine(
      Cause.fail({ _tag: 'ThreadNotFound', message: 'thread nope', thread: 'nope' }),
      Cause.fail({ _tag: 'ThreadNotFound', message: 'thread nope', thread: 'nope' }),
    )
    const quiet = cliErrors.renderError(chain)
    assert.notInclude(printed(quiet), 'ThreadNotFound', 'the tag is not a person’s answer')
    const verbose = cliErrors.renderError(chain, { verbose: true })
    assert.include(verbose.hint, 'ThreadNotFound')
    assert.strictEqual(verbose.message, 'thread nope', 'still one sentence')
    assert.isTrue(verbose.hint.startsWith(quiet.hint), 'the recovery path stays first')
    assert.match(verbose.hint, /^tag: ThreadNotFound$/m, 'the tag sits under the recovery path')
    assertOnePlainSentence(cliErrors.renderError(chain, { verbose: false }), 'thread nope')
  })
})

describe('a failure reads as one sentence', () => {
  it('prints a message repeated at three depths once', () => {
    const failure = cliErrors.renderError(new OperationFailed({ operationId: 'runs.start', error: repeated('the model timed out') }))
    assertPlain(failure)
    assert.strictEqual(failure.message, 'runs.start failed: the model timed out')
    assert.strictEqual(failure.message.split('the model timed out').length - 1, 1, 'said once')
  })

  it('says a message that arrived as a cause dump once, not as three lines', () => {
    const dumped = new Error('the model timed out\nthe model timed out\nthe model timed out')
    const failure = cliErrors.renderError(dumped)
    assertPlain(failure)
    assert.strictEqual(failure.message, 'the model timed out')
  })

  it('turns a decode error into a sentence, never a schema dump', () => {
    const failure = cliErrors.renderError(new OperationFailed({ operationId: 'runs.start', error: decodeError }))
    assertPlain(failure)
    assert.strictEqual(failure.message, 'runs.start got an answer it could not read')
    assert.include(failure.hint, 'notre doctor', 'with no manifest read, the version check is the recovery path')
    assert.notInclude(failure.message, 'Missing key')
  })

  it('says the same for a decode error that was never wrapped in a call', () => {
    const failure = cliErrors.renderError(decodeError)
    assertPlain(failure)
    assert.strictEqual(failure.message, 'the answer could not be read')
    assert.include(failure.hint, 'notre doctor')
  })

  it('keeps the operation id a command reads its decode error under, said once', () => {
    const failure = cliErrors.renderCommandError(new OperationFailed({ operationId: 'threads.list', error: decodeError }))
    assertPlain(failure)
    assert.strictEqual(failure.message, 'threads.list got an answer it could not read')
    assert.strictEqual(failure.message.split('threads.list').length - 1, 1, 'named once')
    assert.include(failure.hint, 'notre doctor', 'with no manifest read, the version check is the recovery path')
  })

  it('leaves an unknown operation one line with its recovery path, and no tag of the error itself', () => {
    const failure = cliErrors.renderError(
      resolutionError({ operationId: 'runs.retry', kind: 'UnknownOperation', involved: [], message: 'runs.retry is not registered in this generation' }),
    )
    assertPlain(failure)
    assert.include(failure.hint, 'notre plugins enable runs', 'the hint names the command that brings the plugin back')
  })

  it('flattens a schema issue that arrived with its own indented lines', () => {
    const failure = cliErrors.renderError(
      new OperationFailed({ operationId: 'runs.retry', error: { _tag: 'InvalidContract', message: 'Missing key\n  at ["runId"]' } }),
    )
    assertPlain(failure)
    assert.notInclude(failure.message, '\n  ')
  })
})

/**
 * `--verbose` is where the internals belong: the tag and the cause chain a maintainer needs are printed under the
 * recovery path, and never in the sentence a person reads.
 */
describe('only --verbose shows the tag and the cause chain', () => {
  const failed = () => new OperationFailed({ operationId: 'runs.start', error: repeated('the model timed out') })

  it('keeps them out of the quiet frame', () => {
    const failure = cliErrors.renderError(failed())
    assert.notInclude(failure.hint, 'tag:')
    assert.notInclude(failure.hint, 'cause:')
    assert.notInclude(failure.message, 'RunFailed')
  })

  it('prints the tag and every level under the recovery path', () => {
    const quiet = cliErrors.renderError(failed())
    const loud = cliErrors.renderError(failed(), { verbose: true })
    assert.strictEqual(loud.message, quiet.message, 'the sentence is the same at both settings')
    assert.isTrue(loud.hint.startsWith(quiet.hint), 'the recovery path stays the first thing read')
    assert.include(loud.hint, 'tag: RunFailed')
    assert.strictEqual(loud.hint.split('cause:').length - 1, 2, 'each nested level, once')
    assert.isAbove(loud.hint.indexOf('tag: RunFailed'), quiet.hint.length, 'the detail sits under the recovery path')
  })

  it('names the tag of a decode error nobody can act on', () => {
    const loud = cliErrors.renderError(decodeError, { verbose: true })
    assert.include(loud.hint, 'tag: SchemaError')
    assert.notInclude(loud.message, 'SchemaError', 'the sentence stays plain')
  })

  /**
   * The flag reaches the renderer where the failure happens — a command's `mapError` — not only where the printer holds
   * it, so the printer reads `CliSettings.verbose` once, before the command runs, and every render of the invocation
   * prints the same shape.
   */
  live(
    'the failure printer reads --verbose once, so a command’s own failure prints its tag with the flag and nothing without it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const quiet = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', 'nope'] })
        assert.strictEqual(quiet.exitCode, 4)
        assert.match(quiet.stderr, /^error: ThreadNotFound \(thread nope\)$/m)
        assert.notInclude(quiet.stderr, 'tag:', 'no internals without the flag')
        const loud = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', 'nope', '--verbose'] })
        assert.strictEqual(loud.exitCode, 4)
        assert.match(loud.stderr, /^error: ThreadNotFound \(thread nope\)$/m, 'the sentence is the same at both settings')
        assert.match(loud.stderr, /^tag: ThreadNotFound$/m, 'the tag is what the flag buys')
      }),
    20_000,
  )
})

/**
 * The unreadable-answer hint named `notre plugins update <first segment of the operation id>`, and `agent` is no plugin: a
 * reader ran a command that cannot work. The owner is the exposed manifest's `origin`, and nothing else.
 */
describe('a hint names the plugin the manifest records, never a guess', () => {
  /** The owners a default installation's manifest declares, from the generated snapshot the CLI ships. */
  const declared = cliErrors.ownersOf(builtinOperations)

  const unreadableFor = (operationId: string) => {
    const failure = cliErrors.renderError(new OperationFailed({ operationId, error: decodeError }))
    return { failure, hint: failure.hint }
  }

  it('does not read a plugin out of the operation id', () => {
    cliErrors.printWith({ verbose: false, owners: undefined })
    const { hint } = unreadableFor('agent.tools')
    assert.notInclude(hint, 'plugins update agent', 'no plugin is called `agent`')
    assert.include(hint, 'notre doctor', 'and it still says what to run to find the version that answered wrong')
  })

  it('sends a reader of a built-in plugin to `notre upgrade`, naming the plugin the manifest records', () => {
    cliErrors.printWith({ owners: declared })
    const { failure, hint } = unreadableFor('agent.tools')
    assert.strictEqual(failure.message, 'agent.tools got an answer it could not read')
    assert.include(hint, 'notre upgrade', 'a built-in plugin is updated with NOTREcode')
    assert.include(hint, 'agent-loop', 'the plugin the manifest says serves it')
    assert.include(hint, 'notre doctor', 'and the version check stays the fallback')
  })

  /**
   * The wiring, not just the resolver: a generated verb dispatches from the exposed table, so the invocation reads it
   * before the command runs, and the failure that command renders names the plugin that table recorded. Without an
   * invocation that read a manifest, the same failure cannot know and says `notre doctor` instead.
   */
  live(
    'arms the owners of the manifest the invocation read',
    () =>
      Effect.gen(function* () {
        cliErrors.printWith({ verbose: false, owners: undefined })
        assert.notInclude(unreadableFor('agent.tools').hint, 'agent-loop', 'nothing is armed before a manifest is read')
        const dirs = yield* scratch
        const ran = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['memory', 'search', 'hello'] })
        assert.strictEqual(ran.exitCode, 0)
        assert.include(unreadableFor('agent.tools').hint, 'agent-loop', 'the manifest this invocation read says who serves it')
      }),
    20_000,
  )

  it('sends a reader of an installed plugin to that plugin’s own update command', () => {
    cliErrors.printWith({ owners: new Map([['greeter.greet', { plugin: 'greeter', kind: 'installed' as const }]]) })
    const { hint } = unreadableFor('greeter.greet')
    assert.include(hint, 'notre plugins update greeter')
    assert.notInclude(hint, 'notre upgrade', 'an installed plugin is not notrecode’s to update')
  })

  /**
   * The same rule for the plugin an unknown operation would need: `integrations.watch` belongs to the
   * `integration-queue` plugin, and `integrations` is a group, not a plugin, so `notre plugins enable integrations` fails.
   */
  it('names the plugin the manifest records, not the id prefix', () => {
    cliErrors.printWith({ owners: new Map([['integrations.watch', { plugin: 'integration-queue', kind: 'builtin' as const }]]) })
    try {
      const failure = cliErrors.renderError(resolutionError({ operationId: 'integrations.watch', kind: 'UnknownOperation', involved: [], message: 'x' }))
      assert.include(failure.hint, 'notre plugins enable integration-queue', 'the plugin the manifest says serves it')
      assert.notInclude(failure.hint, 'notre plugins enable integrations', '`integrations` is a group, not a plugin')
    } finally {
      cliErrors.printWith({ owners: undefined })
    }
  })
})

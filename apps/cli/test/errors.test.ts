import { assert, describe, it } from '@effect/vitest'
import {
  ApprovalRequired,
  GenerationRejected,
  generationRejectedMessage,
  InvalidInput,
  OperationDenied,
  PlanDrift,
  ResolutionError,
  resolutionError,
} from '@notrecode/kernel/errors'
import { Schema } from 'effect'
import { errorHint } from '@notrecode/runtime-contracts/error-hints'
import { cliErrors } from '../src/errors.ts'

/**
 * `notre status`, `notre threads list` and `notre runs show` all boot the plugin set, so a rejected generation reaches them
 * before any command runs. The promise of the hint ("Fix each listed resolution error, each carries its own hint") is
 * only kept if the list is printed.
 */
describe('a rejected plugin generation', () => {
  const errors = [
    resolutionError({ operationId: 'agent.run', kind: 'UnknownOperation', involved: [], message: 'contributions target unknown operation agent.run' }),
    resolutionError({ operationId: 'agents.list', kind: 'UnknownOperation', involved: [], message: 'contributions target unknown operation agents.list' }),
  ]
  const rejected = new GenerationRejected({
    message: generationRejectedMessage(errors),
    errors,
    hint: 'Fix each listed resolution error (each carries its own hint); the previous generation stays live until then.',
  })

  it('prints every resolution error and its own recovery path, not just the tag', () => {
    const failure = cliErrors.renderError(rejected)
    assert.strictEqual(failure.code, 'not_applied')
    assert.include(failure.message, 'agent.run')
    assert.include(failure.message, 'agents.list')
    assert.include(failure.message, 'UnknownOperation')
    assert.include(failure.hint, 'Enable the plugin that defines agent.run')
    assert.include(failure.hint, 'Enable the plugin that defines agents.list')
  })

  it('carries a message on the error itself, so a log line or Cause.pretty names the cause too', () => {
    assert.isAbove(rejected.message.length, 0)
    assert.include(rejected.message, 'UnknownOperation')
  })
})

/**
 * A hint is something a person types. The registry's operation id (`runs.retry`, `threads.list`) is not a command, and
 * `Pass JSON matching the … input schema` told a reader to hand-write JSON (QA 2026-11-26, A17, B11.8).
 */
describe('an input failure names the command, not the operation', () => {
  const render = (error: InvalidInput) => cliErrors.renderError(error)

  // `runs.pause` has no hand-written command (`runs.retry` was the example until M52 gave it one, which the test below covers).
  it('uses the operation description instead of guessing a command', () => {
    for (const operationId of ['runs.pause', 'threads.create']) {
      const failure = render(new InvalidInput({ operationId, by: 'boundary', message: 'Expected string' }))
      assert.include(failure.hint, `notre ops describe ${operationId}`)
      assert.notInclude(failure.hint, 'notre chat')
      assert.notInclude(failure.hint, 'notre threads create')
      assert.notInclude(failure.hint, 'notre runs pause')
    }
  })

  it('names the hand-written command that stands in for the operation', () => {
    const failure = render(new InvalidInput({ operationId: 'runtime.info', by: 'boundary', message: 'Expected string' }))
    assert.include(failure.hint, 'notre status --help')
    // M52: `notre runs retry` places the run like `notre chat` places a turn, so it replaced the generated command.
    assert.include(render(new InvalidInput({ operationId: 'runs.retry', by: 'boundary', message: 'Expected string' })).hint, 'notre runs retry --help')
  })

  it('keeps a hint the operation wrote itself', () => {
    const failure = render(new InvalidInput({ operationId: 'runs.retry', by: 'operation', message: 'Expected string', hint: 'Pass a run id and retry it.' }))
    assert.strictEqual(failure.hint, 'Pass a run id and retry it.')
  })
})

/**
 * A recovery path is something a person types, and `approvals.setMode` is an operation id: the registry's spelling, not a
 * command, and `notre approvals` refuses it as an unknown group. A peer built before the wire carried a `hint` sends none,
 * so the CLI's own wording must land on a command that exists — `notre runs approve` for the parked call, `notre config set
 * approvals.mode` for the thread's mode (OO4).
 */
describe('an approval refusal names a command a person can run', () => {
  const refused = (hint: string | undefined) =>
    new OperationDenied({ operationId: 'fs.write', by: 'approvals', reason: 'shell:write outside the workspace', hint })
  const parked = (hint: string | undefined) => new ApprovalRequired({ operationId: 'fs.write', by: 'approvals', reason: 'write awaits a person', hint })

  it('a denial without a server hint names the command that changes the mode', () => {
    const failure = cliErrors.renderError(refused(undefined))
    assert.notInclude(failure.hint, 'approvals.setMode')
    assert.include(failure.hint, 'notre config set approvals.mode')
  })

  it('a parked call without a server hint names the same two commands', () => {
    const failure = cliErrors.renderError(parked(undefined))
    assert.notInclude(failure.hint, 'approvals.setMode')
    assert.include(failure.hint, 'notre runs approve')
    assert.include(failure.hint, 'notre config set approvals.mode')
  })

  it('keeps the wording a peer sent, and the classification either way', () => {
    const kept = cliErrors.renderError(refused('Ask the workspace owner to widen the guard.'))
    assert.strictEqual(kept.hint, 'Ask the workspace owner to widen the guard.')
    for (const failure of [kept, cliErrors.renderError(parked(undefined)), cliErrors.renderError(refused(undefined))]) {
      assert.strictEqual(failure.code, 'operation_failed')
      assert.strictEqual(cliErrors.exitCodeOf(failure), 1)
      assert.include(failure.message, 'fs.write')
    }
  })
})

/** One error→hint table (plan unify-duplicates D3): a wire error without its own hint reads the shared table's CLI words. */
describe('a hintless wire error takes the shared table', () => {
  const hintless = [
    new ResolutionError({ operationId: 'notes.write', kind: 'MissingImpl', involved: ['notes'], message: 'no implementation applies' }),
    new OperationDenied({ operationId: 'notes.write', reason: 'no writes', by: 'guard/no-writes' }),
    new PlanDrift({ expected: 'a', actual: 'b', added: [], removed: ['notes'] }),
  ]
  it.each(hintless)('renders $_tag with errorHint for the cli', error => {
    assert.strictEqual(cliErrors.renderError(error).hint, errorHint({ error, channel: 'cli' }))
  })
})

/** A tagged error whose subject is a list of ids: `ids` reads as the ids, not as the tag alone. */
class ItemsNotFound extends Schema.TaggedError<ItemsNotFound>()('ItemsNotFound', {
  ids: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/**
 * `notre inbox read <id…>` used to name the missing id by hand (`no inbox item named nope`). Its command is generated now,
 * so the one renderer says it: a tagged error's scalar field and its list of ids, kept to one line and bounded.
 */
describe('a tagged error names the subjects it was given', () => {
  const render = (ids: ReadonlyArray<string>) => cliErrors.renderError(new ItemsNotFound({ ids, hint: 'Run notre inbox --status all' }))

  it('prints the ids, not only the tag', () => {
    const failure = render(['nope', 'gone'])
    assert.strictEqual(failure.message, 'ItemsNotFound (ids nope, gone)')
    assert.strictEqual(failure.code, 'not_found')
    assert.strictEqual(failure.hint, 'Run notre inbox --status all')
  })

  it('keeps a long list to one line: three ids and how many more', () => {
    assert.match(render(['a', 'b', 'c', 'd', 'e']).message, /^ItemsNotFound \(ids a, b, c and 2 more\)$/u)
  })
})

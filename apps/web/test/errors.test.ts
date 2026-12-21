import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { isNotExposed } from '@notrecode/web-plugin/client'
import { describeError, explainError } from '../src/web/errors.ts'
import { RunControlMessage, RunControlPart } from '@notrecode/runs/web/run-control-part'

/** A decoded wire error as the transport sends it: a tag, its detail and the recovery hint. */
const wire = (fields: Readonly<Record<string, string>>) => fields

/** What the page used to open a failure with: the internal tag and a colon, which says nothing to the person reading. */
const internalTagOpener = /^[A-Z][a-zA-Z]+Error:/

/** Every line ends on something the person can do from this page. */
const actionable = /retry|Settings|⌘K/

describe('describeError', () => {
  it('says what happened in words, then the one step this page can take, for every tag the page knows', () => {
    const known: ReadonlyArray<readonly [string, string, string]> = [
      ['TransportError', 'socket closed', 'socket closed — the connection dropped; retry when the dot turns green'],
      ['Disconnected', 'the stream closed', 'the stream closed — the connection dropped; retry when the dot turns green'],
      ['RunNotFound', 'run-1 is gone', 'run-1 is gone — send a new message, or ⌘K › Traces to see how it ended'],
      ['AgentModelMissing', 'failed', 'no model is connected yet — add an AI account, or run notre setup on the host'],
      [
        'OperationDenied',
        'accounts.list is not exposed to this caller',
        'accounts.list is not exposed to this caller — this install does not allow it; ask the owner to expose it, or ⌘K › Traces to see the refusal',
      ],
      ['BudgetExceeded', 'the run spent its budget', 'the run spent its budget — resume it from the budget chip'],
    ]
    for (const [tag, message, expected] of known) {
      const text = describeError(wire({ _tag: tag, message }))
      assert.strictEqual(text, expected, `${tag} says what happened and what to do next`)
      assert.notMatch(text, internalTagOpener, `${tag} must not open with its internal tag`)
      assert.notInclude(text, tag, `${tag} belongs in data-error-tag, not in the sentence`)
    }
  })

  it('directs a signed-out browser to a fresh login link', () => {
    const text = explainError({ _tag: 'Unauthenticated' }).text
    assert.include(text, '`notre web login`')
    assert.notInclude(text, 'Accounts')
  })

  it('gives an unknown tag with no hint the one next step the page always has', () => {
    for (const tag of ['MysteryFailure', 'ResolutionError']) {
      const text = describeError(wire({ _tag: tag }))
      assert.notMatch(text, internalTagOpener, `${tag} must not open with its internal tag`)
      assert.match(text, actionable, `${tag} must end on a step this page can take`)
      assert.notInclude(text, tag, `${tag} belongs in data-error-tag, not in the sentence`)
    }
  })

  it('keeps the reason when the message is empty', () => {
    assert.strictEqual(
      describeError(wire({ _tag: 'ResolutionError', message: '', reason: 'no plugin serves it' })),
      'no plugin serves it — retry, or ⌘K › Traces to see why',
    )
  })

  // Multiplayer M67: an island that calls by id (`invokeById`) gets the operation's error inside `OperationFailed`, whose
  // own message is empty. Settings › Profiles showed only "Each listed row is shared with someone…" and no row: the
  // reason (what still shares) was in the wrapped error, which the CLI prints and the page did not.
  it('says the wrapped error of a call by id, then its hint, as the CLI does', () => {
    const hint = 'Each listed row is shared with someone: revoke the invitations and share links. Then `notre sharing stop` again.'
    const refused = {
      _tag: 'OperationFailed',
      operationId: 'profiles.use',
      error: {
        _tag: 'ProfileRefused',
        name: 'minimal',
        message: 'minimal is the solo set, and going back to solo failed: this installation still shares: 9 share links',
        hint,
      },
      hint,
    }
    assert.strictEqual(
      describeError(refused),
      `minimal is the solo set, and going back to solo failed: this installation still shares: 9 share links — ${hint}`,
    )
    assert.strictEqual(
      describeError({ _tag: 'OperationFailed', operationId: 'x.y', error: { _tag: 'XFailure', message: '', reason: 'storage' }, hint: 'retry' }),
      'storage — retry',
    )
    assert.strictEqual(
      describeError({ _tag: 'OperationFailed', operationId: 'x.y', error: 'plain', hint: 'retry' }),
      'retry',
      'a wrapped value with no words keeps the hint alone',
    )
  })

  it('keeps the server hint as the next step when the page has no remedy of its own', () => {
    assert.strictEqual(
      describeError(wire({ _tag: 'ProtocolError', message: 'the frame did not decode', hint: 'reload the page' })),
      'the frame did not decode — reload the page',
    )
  })

  it('says what happened, then the page remedy, for a policy denial', () => {
    assert.strictEqual(
      describeError(
        wire({
          _tag: 'OperationDenied',
          message: '',
          reason: 'traces.list is not exposed to this caller',
          hint: 'ask the owner for the exposure',
        }),
      ),
      'traces.list is not exposed to this caller — this install does not allow it; ask the owner to expose it, or ⌘K › Traces to see the refusal',
    )
  })

  it('says something went wrong when the wire error carries no words at all', () => {
    assert.strictEqual(describeError(wire({ _tag: 'JournalError' })), 'Something went wrong — retry, or ⌘K › Traces to see why')
  })

  it('gives a first turn with no model a remedy this page can act on, not the CLI command the server hint names', () => {
    assert.strictEqual(
      describeError(
        wire({
          _tag: 'AgentModelMissing',
          message: 'failed',
          hint: 'Run `notre setup` to connect a model, or `notre config set agent-loop.defaultModel <provider/model>` (`notre models list` shows the ids); a call may also pass model.',
        }),
      ),
      'no model is connected yet — add an AI account, or run notre setup on the host',
    )
  })

  it('sends a turn nothing picked a model for to the composer model picker, not to the CLI command the server hint names', () => {
    assert.strictEqual(
      describeError(
        wire({ _tag: 'TurnRouteMissing', thread: 't1', hint: 'Name what runs: agent.run { model | agent | route }, or give the thread a route first.' }),
      ),
      'this thread has no model yet — pick one in the composer’s model picker, then send again',
    )
  })

  it('falls back to one line when the value is not a wire error', () => {
    assert.strictEqual(describeError(new Error('boom')), 'Request failed; retry, or reload the page.')
  })
})

describe('explainError', () => {
  it('keeps the wire tag beside the words, for data-error-tag', () => {
    assert.deepStrictEqual(explainError(wire({ _tag: 'TransportError', message: 'socket closed' })), {
      text: 'socket closed — the connection dropped; retry when the dot turns green',
      tag: 'TransportError',
    })
  })

  it('has no tag when the value is not a wire error', () => {
    assert.deepStrictEqual(explainError(new Error('boom')), { text: 'Request failed; retry, or reload the page.', tag: '' })
  })
})

describe('a failed answer in the thread', () => {
  it('keeps the words and the wire tag apart, so the run control draws the tag as data', () => {
    const said = explainError(wire({ _tag: 'RunNotFound', message: 'run-1 is gone' }))
    const model = RunControlPart.update(RunControlPart.init('run-1'), RunControlMessage.Failed({ message: said.text, tag: said.tag })).model
    assert.strictEqual(model.error, 'run-1 is gone — send a new message, or ⌘K › Traces to see how it ended')
    assert.strictEqual(model.errorTag, 'RunNotFound')
  })
})

describe('isNotExposed', () => {
  it('names a read the transport refused for this page, and nothing a person can still be told about or retry', () => {
    const notExposed = new OperationDenied({ operationId: 'todos.get', by: 'transport', reason: 'todos.get is not exposed by this server' })
    assert.isTrue(isNotExposed(notExposed))
    assert.isTrue(
      isNotExposed(wire({ _tag: 'OperationDenied', operationId: 'processes.list', by: 'transport', reason: 'processes.list is not exposed by this server' })),
    )
    // A guest's Send or Approve: refused by a policy, which the page must say.
    assert.isFalse(isNotExposed(new OperationDenied({ operationId: 'agent.steer', by: 'members', reason: 'guest g has no steer grant on thread t' })))
    assert.isFalse(isNotExposed(wire({ _tag: 'Disconnected', message: 'socket closed' })))
    assert.isFalse(isNotExposed(wire({ _tag: 'TransportError', message: 'socket closed' })))
    assert.isFalse(isNotExposed(new Error('boom')))
  })
})

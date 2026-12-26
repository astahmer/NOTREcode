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

  it('asks for a retry, not for a permission, when a busy connection refused the call', () => {
    const denied = (by: string) => describeError(wire({ _tag: 'OperationDenied', by, reason: 'The server is busy and did not take this' }))
    assert.strictEqual(denied('transport/limits'), 'The server is busy and did not take this — try again in a moment')
    assert.include(denied('transport/session'), 'reload the page to sign in again')
    assert.include(denied('transport'), 'this install does not allow it')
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

  // Owner 2026-12-24: annotating a long selection showed `Expected a value with a length of at most 4000 at ["text"] —
  // Pass input matching the annotations.add input Schema; tools.list shows its JSON Schema.`
  it('says a refused input in plain words, never the Schema text or the hint for whoever writes the call', () => {
    const hint = 'Pass input matching the annotations.add input Schema; tools.list shows its JSON Schema.'
    const refused = (message: string) => describeError(wire({ _tag: 'InvalidInput', operationId: 'annotations.add', by: 'client', message, hint }))
    const tooLong = 'This is longer than the limit of 4,000 — shorten it'
    assert.strictEqual(refused('Expected a value with a length of at most 4000\n  at ["text"]'), tooLong)
    assert.strictEqual(refused('Expected a value with a length of at most 4000\n  at ["text"] (got 5000 characters, limit 4000)'), tooLong)
    const unaccepted = 'This was not accepted and nothing was changed — check what you entered'
    assert.strictEqual(refused('Missing key\n  at ["threadId"]'), unaccepted)
    assert.strictEqual(refused('Expected string, got null\n  at ["items"][0]'), unaccepted)
    assert.strictEqual(refused('a due day is YYYY-MM-DD\n  at ["due"]'), 'a due day is YYYY-MM-DD — correct it', 'a check with its own words keeps them')
    assert.strictEqual(
      describeError({ _tag: 'OperationFailed', error: { _tag: 'InvalidInput', message: 'Missing key\n  at ["id"]' }, hint }),
      unaccepted,
      'a call by id wraps the same refusal',
    )
  })

  // Owner 2026-12-24: nobody reading a page can act on a Schema, `tools.list`, a row id or a database's own error.
  it('never shows a hint written for whoever writes the call', () => {
    const forCallers = /Schema|tools\.list|operations\.explain|notre |SqlError|a1b2/
    const errors = [
      {
        _tag: 'OperationFailed',
        error: { _tag: 'X', message: 'it broke' },
        hint: 'Read the encoded `error` for the cause; the error Schema of x.y is listed by tools.list.',
      },
      { _tag: 'ResolutionError', message: 'x.y is not served', hint: 'Enable the plugin that defines x.y (plugins.list), or check the id against tools.list.' },
      { _tag: 'ThreadNotFound', thread: 'a1b2', hint: 'check the id; `notre threads list --all` lists every thread' },
      { _tag: 'ThreadArchived', thread: 'a1b2', hint: 'archived threads are read-only; `threads.unarchive` restores it' },
      { _tag: 'ThreadsStorageFailure', message: 'threads storage failed: SqlError', hint: 'check that the database file is writable' },
      { _tag: 'AnnotationStorageFailure', message: 'annotations storage failed: SqlError', hint: 'Check that the SQLite database file is writable' },
      { _tag: 'AnnotationThreadUnknown', message: 'no thread a1b2 to annotate', hint: 'Check the id: `notre threads list` prints the threads.' },
      {
        _tag: 'AnnotationNotFound',
        message: 'no draft annotation a1b2 on this thread',
        hint: '`notre annotations list <thread>` names the drafts that are left.',
      },
      { _tag: 'AnnotationLimit', message: 'this thread already holds 500 draft annotations', hint: 'delete some with `notre annotations remove <thread>`.' },
    ]
    for (const error of errors) {
      const text = describeError(error)
      assert.notMatch(text, forCallers, error._tag)
      assert.match(text, /retry|try again|reload|pick another|restore it|delete some/, `${error._tag} names a next step`)
    }
  })

  it('says a text over the size of one request is too large to send, not its bytes', () => {
    for (const message of [
      "the request frame would be 40000000 bytes, over the server's 33554432-byte limit; it was not sent",
      "the request frame is 40000000 bytes, over this server's 33554432-byte limit",
    ])
      assert.strictEqual(
        describeError(wire({ _tag: 'InvalidInput', message, hint: 'Send a smaller input, or raise server.maxFrameBytes on the server.' })),
        'This is too large to send at once — shorten it, or send its files one at a time',
      )
  })

  it('keeps a refused input that was written for a reader', () => {
    assert.strictEqual(
      describeError(wire({ _tag: 'InvalidInput', message: 'a message needs at least one part or attachment', hint: 'Write something first.' })),
      'a message needs at least one part or attachment — Write something first.',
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
      card: 'socket closed — the connection dropped; retry when the dot turns green',
      said: 'socket closed',
      tag: 'TransportError',
    })
  })

  it('says what happened for a file error that carries only a hint', () => {
    const missing = { path: 'reports/chart.png', hint: 'Check the spelling, then read it again.' }
    assert.strictEqual(explainError(wire({ _tag: 'FileNotFound', ...missing })).said, 'This file is gone.')
    const byId = { _tag: 'OperationFailed', operation: 'fs.readImage', error: { _tag: 'FileNotFound', ...missing } }
    assert.strictEqual(explainError(byId).said, 'This file is gone.')
    // The card in a picture's place says only that; a failure with no such sentence keeps its next step.
    assert.strictEqual(explainError(wire({ _tag: 'FileNotFound', ...missing })).card, 'This file is gone.')
    const noFolder = { _tag: 'FsFailure', path: 'a.png', message: 'this thread has no project folder', hint: 'choose a folder' }
    assert.strictEqual(explainError(wire(noFolder)).card, 'this thread has no project folder — choose a folder')
  })

  it('has no tag when the value is not a wire error', () => {
    assert.deepStrictEqual(explainError(new Error('boom')), {
      text: 'Request failed; retry, or reload the page.',
      said: 'The request failed.',
      card: 'Request failed; retry, or reload the page.',
      tag: '',
    })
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

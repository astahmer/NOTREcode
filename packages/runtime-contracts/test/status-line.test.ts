import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { defaultStatusLineItems, StatusLine, StatusLineSetting, TerminalTitle, TerminalTitleSetting, type StatusLineSession } from '../src/status-line.ts'

const session: StatusLineSession = {
  threadId: 't1',
  threadName: 'Build the status line',
  project: '/work/app',
  model: 'scripted/default',
  agent: 'default',
  effort: 'high',
  approval: 'auto-edit',
  branch: 'feat/statusline',
  contextUsed: 42.4,
  tokens: 1500,
  status: '▶ step 2',
  mode: 'plan',
  place: 'local',
  pairing: 'abcdef123456',
  notice: 'saved',
}

describe('the shared status line setting and renderer', () => {
  it('decodes the statusLine and terminalTitle settings, and refuses a malformed one', () => {
    const decoded = Schema.decodeUnknownSync(StatusLineSetting)({
      items: ['model', 'folder', 'plugin.item'],
      command: 'cat',
    })
    assert.deepStrictEqual(decoded, { items: ['model', 'folder', 'plugin.item'], command: 'cat' })
    assert.deepStrictEqual(Schema.decodeUnknownSync(StatusLineSetting)({ items: ['model'] }), { items: ['model'] })
    assert.deepStrictEqual(Schema.decodeUnknownSync(TerminalTitleSetting)({ items: ['thread-name', 'project-name'] }), {
      items: ['thread-name', 'project-name'],
    })
    for (const bad of [{ items: ['Not An Id'] }, { items: 'model' }, { items: ['model'], command: '' }]) {
      const decodedBad = Schema.decodeUnknownOption(StatusLineSetting)(bad)
      assert.isTrue(decodedBad._tag === 'None', `${JSON.stringify(bad)} is refused`)
    }
    assert.isTrue(Schema.decodeUnknownOption(TerminalTitleSetting)({ items: 'model' })._tag === 'None')
  })

  it('renders the configured items in order, omitting items the session has no value for', () => {
    const entries = StatusLine.render({
      setting: {
        items: ['model', 'effort', 'approval', 'folder', 'branch', 'context-used', 'tokens', 'thread-name', 'missing'],
      },
      session,
    })
    assert.deepStrictEqual(
      entries.map(entry => entry.text),
      [
        'default · scripted/default',
        'effort high',
        'approval auto-edit',
        'folder /work/app',
        'branch feat/statusline',
        'ctx 42%',
        'tokens 1.5k',
        'Build the status line',
      ],
    )
    assert.strictEqual(
      StatusLine.text(entries),
      'default · scripted/default · effort high · approval auto-edit · folder /work/app · branch feat/statusline · ctx 42% · tokens 1.5k · Build the status line',
    )
    assert.deepStrictEqual(StatusLine.render({ setting: { items: ['branch'] }, session: { ...session, branch: null } }), [], 'a missing fact draws nothing')
  })

  it('keeps the default TUI items and appends plugin status items, warnings before the rest', () => {
    const entries = StatusLine.render({
      setting: null,
      session,
      pluginItems: [
        { id: 'inbox.unread', text: '2 unread', tone: 'accent' },
        { id: 'budgets.thread', text: 'budget 100%', tone: 'warning' },
      ],
    })
    assert.deepStrictEqual(
      entries.map(entry => entry.id),
      [...defaultStatusLineItems, 'budgets.thread', 'inbox.unread'],
    )
    const picked = StatusLine.render({
      setting: { items: ['inbox.unread', 'model'] },
      session,
      pluginItems: [
        { id: 'inbox.unread', text: '2 unread', tone: 'accent' },
        { id: 'budgets.thread', text: 'budget 100%', tone: 'warning' },
      ],
    })
    assert.deepStrictEqual(
      picked.map(entry => [entry.id, entry.text, entry.plugin]),
      [
        ['inbox.unread', '2 unread', true],
        ['model', 'default · scripted/default', false],
      ],
    )
  })

  it.effect('runs a command through ChildProcess with the session JSON on stdin and keeps its first line', () =>
    Effect.gen(function* () {
      const echoed = yield* StatusLine.runCommand({ command: 'cat', session })
      assert.deepStrictEqual(echoed, { _tag: 'Text', text: JSON.stringify(session) })

      const first = yield* StatusLine.runCommand({ command: "printf 'first line\\nsecond line\\n'", session })
      assert.deepStrictEqual(first, { _tag: 'Text', text: 'first line' })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a failing command falls back to the item list with a one-line hint', () =>
    Effect.gen(function* () {
      const failed = yield* StatusLine.runCommand({ command: "printf 'boom\\n' >&2; exit 3", session })
      assert.strictEqual(failed._tag, 'Failed')
      if (failed._tag !== 'Failed') return
      assert.include(failed.hint, 'exit 3')
      assert.include(failed.hint, 'boom')
      assert.include(failed.hint, 'tui.statusLine.command')
      assert.notInclude(failed.hint, '\n')
      const fallback = StatusLine.fallback({
        setting: { items: ['model', 'folder'] },
        session,
        hint: failed.hint,
      })
      assert.strictEqual(fallback.text, 'default · scripted/default · folder /work/app')
      assert.strictEqual(fallback.hint, failed.hint)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a slow command is stopped at the timeout and falls back with a hint', () =>
    Effect.gen(function* () {
      const slow = yield* StatusLine.runCommand({ command: 'sleep 5; echo late', session, timeout: '150 millis' })
      assert.strictEqual(slow._tag, 'Failed')
      if (slow._tag !== 'Failed') return
      assert.include(slow.hint, 'timed out')
      assert.include(slow.hint, 'tui.statusLine.command')
      assert.notInclude(slow.hint, '\n')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('renders the terminal title only when set, and sanitizes untrusted text', () => {
    assert.isNull(TerminalTitle.render({ setting: null, session }))
    assert.isNull(TerminalTitle.render({ setting: { items: [] }, session }))
    const title = TerminalTitle.render({
      setting: { items: ['activity', 'thread-name', 'project-name'] },
      session: { ...session, status: 'running' },
    })
    assert.strictEqual(title, '⠋ · Build the status line · app')
    assert.strictEqual(TerminalTitle.sequence('app'), '\u001b]0;app\u0007')
    assert.strictEqual(TerminalTitle.sanitize('  a\u001b]0;b\u202e  c\u0007 '), 'a]0;b c')
    assert.strictEqual(TerminalTitle.sanitize('x'.repeat(300)).length, 240)
    assert.include(
      TerminalTitle.render({ setting: { items: ['activity', 'thread-name'] }, session: { ...session, status: 'waitingApproval' } }) ?? '',
      'Action Required',
    )
  })
})

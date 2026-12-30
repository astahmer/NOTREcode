import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expectTypeOf, it } from '@effect/vitest'
import type { RuntimeInfo } from '@notrecode/runtime/runtime-operations'
import { Effect, FileSystem, Path } from 'effect'
import { statusLines } from '../src/repl-loop.ts'

/**
 * The CLI's hand-written commands call operations by their contract, not by operation id and a local shape: a field a
 * contract renames then breaks this repository at typecheck, where a local `Schema.Struct` (or `Schema.Unknown`) accepted
 * any answer and left the disagreement to a person reading a status line. Each assertion below names one command whose
 * answer it used to guess.
 */
describe('a hand-written command reads its operation by contract', () => {
  it('the REPL `/status` renders fields every `runtime.info` answer has', () => {
    // `runtime.info` answers `RuntimeInfo` (packages/runtime/src/runtime-plugin.ts). The REPL reads it by id (the runtime
    // depends on cli-repl, not back), so this pins the fields it prints to the contract: renaming or narrowing
    // `approvals`, `home` or `project` there fails here at typecheck.
    expectTypeOf<RuntimeInfo>().toExtend<Parameters<typeof statusLines>[0]>()
    expectTypeOf(statusLines).returns.toEqualTypeOf<ReadonlyArray<string>>()
  })
})

const info = { project: '/work', home: '/home/ana/.notrecode', approvals: 'ask' }
const session = { threadId: 't1', runId: null, agent: undefined, model: 'scripted/default', project: '/work' }

describe('the REPL status line shares the statusLine setting', () => {
  it('renders the configured items through the same renderer as the TUI', () => {
    const lines = statusLines(info, session, {
      setting: { items: ['model', 'effort', 'approval', 'folder', 'branch', 'context-used', 'tokens', 'thread-name'] },
      facts: {
        effort: 'high',
        branch: 'feat/statusline',
        contextUsed: 42,
        tokens: 1500,
        threadName: 'Status line work',
      },
    })
    assert.deepStrictEqual(lines.slice(-1), [
      'default · scripted/default · effort high · approval ask · folder /work · branch feat/statusline · ctx 42% · tokens 1.5k · Status line work',
    ])
  })

  it('shows a command’s first line, and a failure falls back to the items with a hint', () => {
    const ok = statusLines(info, session, {
      setting: { items: ['model', 'folder'], command: 'echo from-command' },
      command: { _tag: 'Text', text: 'from-command' },
    })
    assert.strictEqual(ok.at(-1), 'from-command')

    const failed = statusLines(info, session, {
      setting: { items: ['model', 'folder'], command: 'false' },
      command: { _tag: 'Failed', hint: 'status line command failed (exit 1): fix tui.statusLine.command, or clear it to show the items again' },
    })
    assert.strictEqual(failed.at(-2), 'default · scripted/default · folder /work')
    assert.include(failed.at(-1) ?? '', 'hint: status line command failed')
  })

  it('draws a plugin status item by id', () => {
    const lines = statusLines(info, session, {
      setting: { items: ['inbox.unread', 'model'] },
      pluginItems: [{ id: 'inbox.unread', text: '2 unread', tone: 'accent' }],
    })
    assert.strictEqual(lines.at(-1), '2 unread · default · scripted/default')
  })
})

const artifacts = globalThis.process?.env['NOTRECODE_SCREENSHOTS'] === '1'

describe('recorded REPL status output', () => {
  it.effect('matches plugins/cli-repl/artifacts/status-line.txt', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const lines = statusLines(info, session, {
        setting: { items: ['model', 'effort', 'approval', 'folder', 'branch', 'context-used', 'tokens', 'thread-name'] },
        facts: { effort: 'high', branch: 'feat/statusline', contextUsed: 42, tokens: 1500, threadName: 'Status line work' },
      })
      const failed = statusLines(info, session, {
        setting: { items: ['model', 'folder'], command: 'false' },
        command: { _tag: 'Failed', hint: 'status line command failed (exit 1): fix tui.statusLine.command, or clear it to show the items again' },
      })
      const recorded = ['$ /status', ...lines, '', '== a failing command falls back ==', ...failed, ''].join('\n')
      const file = path.join(import.meta.dirname, '..', 'artifacts', 'status-line.txt')
      if (artifacts) yield* fs.writeFileString(file, recorded)
      assert.strictEqual(
        yield* fs.readFileString(file),
        recorded,
        'plugins/cli-repl/artifacts/status-line.txt drifted; refresh it with NOTRECODE_SCREENSHOTS=1',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

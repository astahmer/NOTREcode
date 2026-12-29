import { assert, describe, it } from '@effect/vitest'
import { codemodeCodeDescription, codemodeTurnFor, measuredCodemodeTurn } from '@notrecode/runtime-contracts/codemode-turn'
import { historyHint } from '@notrecode/threads/history-hint'

const base = {
  runtime: 'claude-code',
  model: 'claude-opus-5-6',
  setting: 'measured' as const,
  loaded: true,
  local: true,
  isolated: false,
  gateway: true,
}

describe('which turns get code mode by default', () => {
  it('only Claude Opus 5.6 in Claude Code was measured', () => {
    assert.isTrue(measuredCodemodeTurn({ runtime: 'claude-code', model: 'claude-opus-5-6' }))
    for (const other of [
      { runtime: 'claude-code', model: 'claude-opus-5-5' },
      { runtime: 'claude-code', model: 'claude-sonnet-5-6' },
      { runtime: 'claude-code', model: 'opus' },
      { runtime: 'claude-code', model: null },
      { runtime: 'claude-code', model: undefined },
      { runtime: 'codex', model: 'claude-opus-5-6' },
      { runtime: 'opencode', model: 'claude-opus-5-6' },
      { runtime: 'vibe', model: 'claude-opus-5-6' },
      { runtime: 'codex', model: 'gpt-5' },
    ])
      assert.isFalse(measuredCodemodeTurn(other), `${other.runtime}/${String(other.model)} is not a measured pair`)
  })

  it('a turn gets the one-tool gateway only when its model, setting, plugin and gateway all allow it', () => {
    assert.isTrue(codemodeTurnFor(base))
    assert.isFalse(codemodeTurnFor({ ...base, runtime: 'codex' }), 'Codex keeps its list')
    assert.isFalse(codemodeTurnFor({ ...base, runtime: 'opencode' }), 'OpenCode keeps its list')
    assert.isFalse(codemodeTurnFor({ ...base, runtime: 'vibe' }), 'Vibe keeps its list')
    assert.isFalse(codemodeTurnFor({ ...base, model: 'claude-opus-5-5' }), 'another Claude model keeps its list')
    assert.isFalse(codemodeTurnFor({ ...base, model: null }), 'a missing model keeps the list')
    assert.isFalse(codemodeTurnFor({ ...base, model: 'unknown' }), 'an unknown model keeps the list')
    assert.isFalse(codemodeTurnFor({ ...base, setting: 'off' }), 'codemode.cliTurns off gives every turn the list')
    assert.isFalse(codemodeTurnFor({ ...base, loaded: false }), 'a disabled codemode plugin changes nothing')
    assert.isFalse(codemodeTurnFor({ ...base, gateway: false }), 'no gateway means no one-tool list')
    assert.isFalse(codemodeTurnFor({ ...base, isolated: true }), 'an isolated turn has no gateway')
    assert.isFalse(codemodeTurnFor({ ...base, local: false }), 'a worker turn has no gateway')
  })

  it('the one listed tool description fits under Claude Code’s cut', () => {
    assert.isAtMost(codemodeCodeDescription.length, 1900)
    assert.isAbove(codemodeCodeDescription.length, 1500)
    assert.include(codemodeCodeDescription, '`await tools.<area>.<name>(input)`')
    assert.include(codemodeCodeDescription, '`return await search("a few words")`')
  })

  it('the history hint names the calls as tools.<namespace>.<name> inside a program only for a code-mode turn', () => {
    assert.include(historyHint('t1', { codeMode: true }), 'tools.messages.list')
    assert.include(historyHint('t1', { codeMode: true }), 'tools.threads.search')
    assert.include(historyHint('t1'), '`messages_list`')
    assert.notInclude(historyHint('t1'), 'tools.messages.list')
  })
})

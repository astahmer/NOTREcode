import { assert, describe, it } from '@effect/vitest'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { claudeCodeProtocol, codexProtocol, opencodeProtocol } from '../src/index.ts'
import { cliToolViews } from '../src/tool-views.ts'

/**
 * A CLI's own tools read like notrecode's in the timeline (gap 6 of the 2026-12-07 CLI runtime review): `Write a.ts`,
 * `Run pnpm test`, grouped as "Ran 2 commands", instead of a generic row with the raw input.
 */
const viewOf = (views: ReturnType<typeof cliToolViews>, tool: string) => {
  const found = views.find(view => view.tool === tool)
  assert.isDefined(found, `${tool} has a view`)
  return found ?? views[0]!
}

describe('CLI tool views', () => {
  it('are ToolView contributions of the runtime that runs the CLI', () => {
    const views = cliToolViews('agent-runtimes-claude-code', claudeCodeProtocol)
    for (const view of views) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(view), view)
    assert.deepInclude(viewOf(views, 'Write'), { plugin: 'agent-runtimes-claude-code', id: 'agent-runtimes-claude-code.view.Write', label: 'Write' })
  })

  it('summarise Claude Code, Codex and OpenCode calls the way notrecode’s own tools read, in the same groups', () => {
    const claude = cliToolViews('agent-runtimes-claude-code', claudeCodeProtocol)
    assert.strictEqual(ToolViews.summary(viewOf(claude, 'Write'), { input: { file_path: 'src/a.ts', content: 'x' } }), 'src/a.ts')
    assert.strictEqual(ToolViews.summary(viewOf(claude, 'Bash'), { input: { command: 'pnpm test', description: 'run tests' } }), 'pnpm test')
    assert.deepStrictEqual(viewOf(claude, 'Bash').activity, { verb: 'Ran', one: 'command', many: 'commands' })
    assert.deepStrictEqual(viewOf(claude, 'Edit').activity, { verb: 'Edited', one: 'file', many: 'files' })
    const codex = cliToolViews('agent-runtimes-codex', codexProtocol)
    assert.strictEqual(ToolViews.summary(viewOf(codex, 'shell'), { input: { command: 'ls' } }), 'ls')
    assert.strictEqual(ToolViews.result(viewOf(codex, 'shell'), { input: {}, output: { output: 'a', exitCode: 2, status: 'failed' } }), 'exit 2')
    const opencode = cliToolViews('agent-runtimes-opencode', opencodeProtocol)
    assert.strictEqual(ToolViews.summary(viewOf(opencode, 'read'), { input: { filePath: 'README.md' } }), 'README.md')
  })

  it('reads Claude Code’s subagent calls as dshfiles does: their own glyphs and one "coordinated subagents" share', () => {
    const claude = cliToolViews('agent-runtimes-claude-code', claudeCodeProtocol)
    const agent = viewOf(claude, 'Agent')
    assert.deepInclude(agent, { label: 'Subagent', icon: 'bot' })
    assert.strictEqual(
      ToolViews.summary(agent, { input: { description: 'Composer @ mentions everywhere', prompt: 'Fix it' } }),
      'Composer @ mentions everywhere',
    )
    assert.deepInclude(viewOf(claude, 'SendMessage'), { label: 'Send message', icon: 'users' })
    const viewOfTool = (tool: string) => claude.find(view => view.tool === tool)
    assert.strictEqual(
      ToolViews.groupLabel({ tools: ['Bash', 'Bash', 'Agent', 'SendMessage', 'TodoWrite'], viewOf: viewOfTool }),
      'Ran 2 commands, coordinated subagents, called 1 tool',
    )
  })
})

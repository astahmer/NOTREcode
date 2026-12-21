import { assert, describe, it } from '@effect/vitest'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { toolViews } from '../src/tool-views.ts'

/** The core tools describe their own timeline rows, through the same contribution as any plugin (PRINCIPLES 11). */

const viewOf = (tool: string) => {
  const found = toolViews.find(view => view.tool === tool)
  assert.isDefined(found, `${tool} has a view`)
  return found ?? toolViews[0]!
}

describe('tools-core tool views', () => {
  it('describes each agent-facing tool as a decodable contribution', () => {
    for (const view of toolViews) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(view), view)
    assert.deepStrictEqual(
      toolViews.map(view => view.tool),
      ['fs.read', 'fs.write', 'fs.edit', 'fs.applyPatch', 'fs.glob', 'fs.grep', 'shell.run', 'shell.output', 'shell.kill'],
    )
  })

  it('reads a call the way a person names it: the command, the file, the pattern and what came back', () => {
    const run = viewOf('shell.run')
    assert.strictEqual(run.label, 'Run')
    assert.strictEqual(ToolViews.summary(run, { input: { command: 'pnpm test' } }), 'pnpm test')
    assert.strictEqual(ToolViews.result(run, { input: {}, output: { status: 'exited', exitCode: 1 } }), 'exit 1')
    assert.strictEqual(ToolViews.result(run, { input: {}, output: { status: 'running', exitCode: null } }), 'running', 'still running: its status')
    assert.strictEqual(ToolViews.summary(viewOf('fs.read'), { input: { path: 'src/a.ts' } }), 'src/a.ts')
    assert.strictEqual(ToolViews.result(viewOf('fs.grep'), { input: {}, output: { matches: [], total: 12, truncated: false } }), '12 found')
  })
})

/**
 * What the approval card reads first (owner round 38, item 2; Claude Code's and Codex's prompts): the action and its
 * target, how risky it is, and what will change — never the tool's internal name, a raw temp path or key-values.
 */
describe('the approval card’s reading of a parked core tool call', () => {
  const cwd = '/var/folders/_p/mx79mqqn6ss8755q205k8_340000gn/T/notrecode-multiplayer-composer-mhNLut/outside'
  const reading = (tool: string, input: Schema.Json) => ToolViews.approval({ view: viewOf(tool), label: 'Tool', input, cwd })

  it('a write leads with Write and its file, previews its lines as additions, and is not risky inside the project', () => {
    const read = reading('fs.write', { path: 'notes.txt', content: 'plan\nretry three times\n' })
    assert.deepInclude(read, { verb: 'Write', noun: 'a file', target: 'notes.txt', risk: null })
    assert.deepStrictEqual(read.lines, [
      { sign: '+', text: 'plan' },
      { sign: '+', text: 'retry three times' },
    ])
  })

  it('an edit previews what goes and what comes; a path outside the project is flagged', () => {
    const read = reading('fs.edit', { path: '/etc/hosts', edits: [{ old: 'a', new: 'b' }] })
    assert.deepInclude(read, { verb: 'Edit', target: '/etc/hosts', risk: 'Outside the project' })
    assert.deepStrictEqual(read.lines, [
      { sign: '-', text: 'a' },
      { sign: '+', text: 'b' },
    ])
  })

  it('a command reads Run with the command line; a destructive one says so', () => {
    const run = reading('shell.run', { command: 'pnpm test' })
    assert.deepInclude(run, { verb: 'Run', target: 'pnpm test', risk: 'Runs a command' })
    assert.deepStrictEqual(run.lines, [{ sign: '$', text: 'pnpm test' }])
    assert.strictEqual(reading('shell.run', { command: 'rm -rf build' }).risk, 'Deletes files')
  })

  it('a patch names its files and keeps its diff lines; a deleted file is flagged', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n-old\n+new\n*** Delete File: src/b.ts\n*** End Patch'
    const read = reading('fs.applyPatch', { patch })
    assert.deepInclude(read, { verb: 'Patch', target: 'src/a.ts, src/b.ts', risk: 'Deletes files' })
    assert.deepStrictEqual(
      read.lines.filter(line => line.sign !== ' '),
      [
        { sign: '-', text: 'old' },
        { sign: '+', text: 'new' },
      ],
    )
    assert.strictEqual(reading('fs.applyPatch', { patch: '*** Begin Patch\n*** Add File: ../x.ts\n+x\n*** End Patch' }).risk, 'Outside the project')
  })

  it('a stop names the job; a redacted call keeps the verb and previews nothing', () => {
    assert.deepInclude(reading('shell.kill', { jobId: 'job-1' }), { verb: 'Stop', noun: 'a job', target: 'job-1', risk: null })
    assert.deepStrictEqual(reading('fs.write', '[redacted:arguments]'), { verb: 'Write', noun: 'a file', target: '', risk: null, lines: [] })
  })
})

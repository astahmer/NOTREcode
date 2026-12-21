import { assert, describe, it } from '@effect/vitest'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { processToolViews } from '../src/ui-metadata.ts'

/** The approval card reads a process call from the view this plugin declares, not from a shell's switch (golden rule 16). */

const viewOf = (tool: string) => {
  const found = processToolViews.find(view => view.tool === tool)
  assert.isDefined(found, `${tool} has a view`)
  return found ?? processToolViews[0]
}

describe('processes tool views', () => {
  it('declares start, restart and stop as decodable contributions', () => {
    for (const view of processToolViews) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(view), view)
  })

  it('a start names the process, previews its command and says it runs one; a destructive one says so', () => {
    const start = ToolViews.approval({ view: viewOf('processes.start'), label: 'Tool', input: { name: 'web', command: 'pnpm dev' }, cwd: null })
    assert.deepStrictEqual(start, { verb: 'Start', noun: 'a process', target: 'web', risk: 'Runs a command', lines: [{ sign: '$', text: 'pnpm dev' }] })
    const wipe = ToolViews.approval({ view: viewOf('processes.start'), label: 'Tool', input: { name: 'wipe', command: 'rm -rf dist' }, cwd: null })
    assert.strictEqual(wipe.risk, 'Deletes files')
  })

  it('a restart and a stop name the process', () => {
    assert.deepInclude(ToolViews.approval({ view: viewOf('processes.restart'), label: 'Tool', input: { name: 'web' }, cwd: null }), {
      verb: 'Restart',
      target: 'web',
      risk: 'Runs a command',
    })
    assert.deepStrictEqual(ToolViews.approval({ view: viewOf('processes.stop'), label: 'Tool', input: { name: 'web' }, cwd: null }), {
      verb: 'Stop',
      noun: 'a process',
      target: 'web',
      risk: null,
      lines: [],
    })
  })
})

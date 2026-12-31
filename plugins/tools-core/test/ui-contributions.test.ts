import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect } from 'effect'
import { workspace } from './harness.ts'

/** The base answer a host gives (`docklayout`'s, on the page): no entry of its own, each plugin adds its own. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('tools-core’s UI entries', () => {
  it.effect('reach ui.contributions once each: the palette’s Files tab, the @ files source, Go to file, Show in Finder and the folder ask', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ plugins: [uiBase] })
      const entries = yield* kernel.invoke(uiContributions, {})
      const ids = entries.filter(entry => entry.plugin === 'tools-core').map(entry => `${entry._tag}:${'id' in entry ? entry.id : ''}`)
      for (const expected of [
        'PaletteScope:tools-core.files',
        'MentionSource:tools-core.files',
        'PageCommand:page.toolscore.files.goto',
        'ComposerCommand:tools-core.permissions',
        'ComposerCommand:tools-core.clean',
        'StatusItem:approval-mode',
      ]) {
        assert.include(ids, expected)
      }
      const clean = entries.find(entry => entry._tag === 'ComposerCommand' && entry.id === 'tools-core.clean')
      if (clean?._tag !== 'ComposerCommand') return assert.fail('the clean composer command is declared')
      assert.deepStrictEqual(
        [clean.slash, clean.section, clean.needsThread, clean.run],
        ['clean', 'thread', true, { _tag: 'Operation', operation: 'shell.endThreadJobs', input: { threadId: '{threadId}' } }],
      )
      const status = entries.find(entry => entry._tag === 'StatusItem' && entry.id === 'approval-mode')
      if (status?._tag !== 'StatusItem') return assert.fail('the approval mode status item is declared')
      assert.strictEqual(StatusItems.text({ item: status, answer: { mode: 'auto-review', source: 'thread' } }), 'approval auto-review')
      assert.strictEqual(StatusItems.text({ item: status, answer: { mode: 'ask', source: 'default' } }), 'approval ask')
      assert.isTrue(
        entries.some(entry => entry.plugin === 'tools-core' && entry._tag === 'PageCommand'),
        'Show in Finder is a page command',
      )
      assert.strictEqual(new Set(ids).size, ids.length, `no entry twice: ${ids.join(', ')}`)
    }).pipe(Effect.scoped),
  )
})

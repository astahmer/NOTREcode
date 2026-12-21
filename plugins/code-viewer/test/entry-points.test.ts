import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { menuEntries } from '@notrecode/web-plugin/menu-items'
import { pathOpening } from '@notrecode/web-plugin/path-openers'
import { Option, Schema } from 'effect'
import { ViewerOpenCommandInput } from '../src/contracts.ts'
import { decodeSourceText } from '../src/source-param.ts'
import { openPullRequestEntry, openRangeEntry, openRevisionEntry, openThreadChangeSetEntry, viewerPathOpener, viewerUi } from '../src/ui-metadata.ts'

/**
 * "Open in viewer" wherever code is named: every entry decodes as a UI contribution, and each menu, opener and palette
 * row fills into an input `page.codeviewer.open` (and so `viewer.open`) accepts.
 */

const decodeOpen = Schema.decodeUnknownSync(ViewerOpenCommandInput)
const menuItems = viewerUi.flatMap(entry => (entry._tag === 'MenuItem' ? [entry] : []))

describe('viewer entry points', () => {
  it('are UI contributions any client decodes', () => {
    for (const entry of viewerUi) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(entry), entry)
  })

  it('open a revision, and the changes since trunk only where the history names a trunk', () => {
    const facts = { revision: 'abc123', root: '/repo', trunk: 'def456' }
    const entries = menuEntries({ items: menuItems, menu: 'revision', facts })
    assert.deepStrictEqual(
      entries.map(entry => entry.label),
      [openRevisionEntry.title, openRangeEntry.title],
    )
    assert.deepStrictEqual(decodeOpen(entries[0]?.input).source, { _tag: 'Revision', root: '/repo', revision: 'abc123' })
    assert.deepStrictEqual(decodeOpen(entries[1]?.input).source, { _tag: 'Range', root: '/repo', from: 'def456', to: 'abc123' })
    const noTrunk = menuEntries({ items: menuItems, menu: 'revision', facts: { ...facts, trunk: '' } })
    assert.deepStrictEqual(
      noTrunk.map(entry => entry.label),
      [openRevisionEntry.title],
    )
  })

  it("open a pull request row by its number, read as the thread's pull request", () => {
    const [entry] = menuEntries({ items: menuItems, menu: 'pull-request', facts: { number: '42', threadId: 't1' } })
    assert.strictEqual(entry?.label, openPullRequestEntry.title)
    const text = decodeOpen(entry?.input).sourceText ?? ''
    assert.deepStrictEqual(decodeSourceText(text), Option.some({ _tag: 'PullRequest', thread: 't1', number: 42 }))
  })

  it("open the focused thread's changes from its header, and nothing on a tab that is not a thread", () => {
    const [entry] = menuEntries({ items: menuItems, menu: 'tab', facts: { panel: 'p1', threadId: 't1' } })
    assert.strictEqual(entry?.label, openThreadChangeSetEntry.title)
    assert.deepStrictEqual(decodeOpen(entry?.input).source, { _tag: 'ChangeSet', thread: 't1' })
    assert.deepStrictEqual(menuEntries({ items: menuItems, menu: 'tab', facts: { panel: 'p1', threadId: '' } }), [])
  })

  it('open a file link pinned to a revision, and leave a live link to the other openers', () => {
    const pinned = pathOpening({ openers: [viewerPathOpener], facts: { path: 'src/a.ts', line: 7, threadId: 't1', revision: 'abc123' } })
    assert.deepStrictEqual(decodeOpen(pinned?.input), {
      source: { _tag: 'File', thread: 't1', revision: 'abc123', path: 'src/a.ts' },
      path: 'src/a.ts',
      line: 7,
    })
    assert.isUndefined(pathOpening({ openers: [viewerPathOpener], facts: { path: 'src/a.ts', line: 7, threadId: 't1' } }))
  })
})
